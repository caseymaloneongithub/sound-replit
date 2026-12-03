/**
 * A retail order placed by staff and charged to the customer's card on file (owner,
 * 2026-12-03: "We want to be able to place it on their behalf and have it charge").
 *
 * The order of events is the whole point, because a card is being charged:
 *
 *   1. Everything is checked and priced before anything is written: the customer, the
 *      products, the total the staff page showed (it must match the catalogue's), and
 *      that the card belongs to the customer.
 *   2. The attempt is written to retail_staff_charges, with the order exactly as it
 *      will be created, BEFORE Stripe is asked. Its id comes from the staff page and
 *      is the stem of the Stripe idempotency key.
 *   3. Stripe is asked once. A decline is certain (nothing was charged) and the
 *      attempt is closed as failed, with no order. No answer at all (a dropped
 *      connection, a Stripe 5xx) is NOT a decline: the attempt is left uncertain and
 *      the same attempt is asked about again, which Stripe answers from its record of
 *      the first request rather than charging a second time.
 *   4. Only a succeeded charge makes an order (finalizeStaffOrderCharge), in one
 *      transaction with the attempt row locked. The Stripe webhook calls the same
 *      function, so a charge that succeeded while this process was down, or whose
 *      answer was lost, still gets its order. Whoever gets there second finds the
 *      order already made.
 *
 * The order is a paid pickup order like one from the website: sales tax on the
 * prices, keg deposits untaxed, the payment's id on the order (which is what refunds
 * and cancel-with-refund work from), and the usual receipt to the customer.
 */
import Stripe from "stripe";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { pool, storage } from "./storage";
import { retailStaffCharges, type RetailStaffCharge } from "@shared/schema";
import { dollars, staffOrderTotals, type CardOnFile, type StaffChargeProblem, type StaffOrderTotals } from "@shared/staff-order";
import { recordEvent } from "./ops-events";

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: "2025-10-29.clover" })
  : null;

/** The order as it will be created, fixed when the attempt is written. */
export type StaffOrderSnapshot = {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  lines: { retailProductId: string; selectedFlavorId: string | null; quantity: number; unitPrice: string; depositEach: string; name: string }[];
  totals: StaffOrderTotals;
  pickupDate: string | null; // 'YYYY-MM-DD'
  notes: string | null;
  staffName: string | null;
};

type PlacedOrder = { id: string; orderNumber: string; totalAmount: string };
export type StaffChargeResult =
  | { ok: true; order: PlacedOrder; charged: { cents: number; card: string } }
  | { ok: false; status: number; problem: StaffChargeProblem; message: string; totals?: StaffOrderTotals };

export type StaffChargeInput = {
  attemptId: string;
  userId: string;
  staff: { id: string; name: string } | null;
  items: { retailProductId: string; selectedFlavorId?: string | null; quantity: number }[];
  pickupDate: string | null;
  notes?: string;
  paymentMethodId: string;
  expectedTotalCents: number;
};

const refuse = (status: number, problem: StaffChargeProblem, message: string, totals?: StaffOrderTotals): StaffChargeResult =>
  ({ ok: false, status, problem, message, ...(totals ? { totals } : {}) });

/** An attempt that hasn't been touched for this long isn't being worked on by anyone. */
const IN_PROGRESS_MS = 20_000;
/** Stripe keeps an idempotency key for 24 hours; past that, asking again would be a new charge. */
const REPLAY_LIMIT_MS = 23 * 60 * 60 * 1000;

const cardLabel = (pm: Stripe.PaymentMethod) =>
  pm.card
    ? `${pm.card.brand.charAt(0).toUpperCase() + pm.card.brand.slice(1)} ···· ${pm.card.last4}`
    : `Link${pm.link?.email ? ` (${pm.link.email})` : ""}`;

/**
 * The cards a staff-placed order can be charged to: the customer's saved cards, and
 * Stripe Link wallets (how a card saved through the billing portal often arrives),
 * default first. Bank accounts are left out: a debit takes days to clear and can come
 * back, and this order is meant to be paid when it is placed.
 */
export async function cardsOnFile(stripeCustomerId: string | null | undefined): Promise<CardOnFile[]> {
  if (!stripe || !stripeCustomerId) return [];
  let defaultId: string | null = null;
  try {
    const customer: any = await stripe.customers.retrieve(stripeCustomerId);
    if (customer?.deleted) return [];
    const d = customer?.invoice_settings?.default_payment_method;
    defaultId = typeof d === "string" ? d : d?.id ?? null;
  } catch (e: any) {
    if (e?.code === "resource_missing") return [];
    throw e;
  }
  const methods = await stripe.paymentMethods.list({ customer: stripeCustomerId, limit: 10 });
  return methods.data
    .filter((pm) => pm.card || pm.link)
    .map((pm) => ({
      id: pm.id,
      label: cardLabel(pm),
      expires: pm.card ? `${pm.card.exp_month}/${pm.card.exp_year}` : null,
      isDefault: pm.id === defaultId,
    }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

export const staffChargesReady = () => !!stripe;

/** Place the order and charge the card, or say exactly why not. Never throws for a Stripe answer. */
export async function chargeStaffOrder(input: StaffChargeInput): Promise<StaffChargeResult> {
  if (!stripe) return refuse(503, "invalid", "Card payments aren't set up on this server. Nothing was charged.");

  const [existing] = await db.select().from(retailStaffCharges).where(eq(retailStaffCharges.id, input.attemptId));
  if (existing) return resumeAttempt(existing, input.userId);

  // 1. Check and price. Nothing is written until all of this holds.
  const user = await storage.getUser(input.userId);
  if (!user || !user.email || user.deletedAt) return refuse(400, "invalid", "That customer wasn't found. Nothing was charged.");
  if (!user.stripeCustomerId) return refuse(409, "no-card", "This customer has no card on file. Nothing was charged.");

  const lines: StaffOrderSnapshot["lines"] = [];
  const priced: { price: string; deposit: string | null; quantity: number }[] = [];
  for (const item of input.items) {
    const product = await storage.getRetailProduct(item.retailProductId);
    if (!product || !product.isActive) return refuse(400, "invalid", "One of those products isn't for sale any more. Nothing was charged.");
    const flavors = product.flavors ?? [];
    const chosen = item.selectedFlavorId ? flavors.find((f) => f.id === item.selectedFlavorId) : undefined;
    if (item.selectedFlavorId && !chosen) return refuse(400, "invalid", `That flavor isn't offered for ${product.productName ?? product.unitDescription}. Nothing was charged.`);
    if (product.productType === "multi-flavor" && flavors.length > 0 && !chosen) {
      return refuse(400, "invalid", `Choose a flavor for ${product.productName ?? product.unitDescription}. Nothing was charged.`);
    }
    // Named the way the website's receipt names a line.
    const flavorLabel = chosen?.name ?? product.flavor?.name ?? product.productName;
    lines.push({
      retailProductId: product.id,
      selectedFlavorId: chosen?.id ?? null,
      quantity: item.quantity,
      unitPrice: Number(product.price).toFixed(2),
      depositEach: Number(product.deposit ?? 0).toFixed(2),
      name: flavorLabel ? `${flavorLabel} - ${product.unitDescription}` : product.unitDescription,
    });
    priced.push({ price: product.price, deposit: product.deposit, quantity: item.quantity });
  }
  const totals = staffOrderTotals(priced);
  if (totals.totalCents !== input.expectedTotalCents) {
    return refuse(409, "total-changed", `The total is ${dollars(totals.totalCents)} now, not ${dollars(input.expectedTotalCents)}: a price changed. Nothing was charged. Check it and charge again.`, totals);
  }
  if (totals.totalCents < 50) return refuse(400, "invalid", "A card can't be charged less than $0.50. Nothing was charged.");

  let card: Stripe.PaymentMethod;
  try {
    card = await stripe.paymentMethods.retrieve(input.paymentMethodId);
  } catch (e: any) {
    if (e?.code === "resource_missing") return refuse(409, "no-card", "That card isn't on file any more. Nothing was charged. Close this and open it again to see what is.");
    return refuse(502, "invalid", `Stripe couldn't be reached to check the card, so nothing was charged. Try again in a moment. (${e?.message ?? "no answer"})`);
  }
  const owner = typeof card.customer === "string" ? card.customer : card.customer?.id ?? null;
  if (owner !== user.stripeCustomerId || !(card.card || card.link)) {
    return refuse(409, "no-card", "That card isn't on this customer's account. Nothing was charged. Close this and open it again to see what is.");
  }

  // 2. The attempt, before the money.
  const snapshot: StaffOrderSnapshot = {
    customerName: `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username,
    customerEmail: user.email,
    customerPhone: user.phoneNumber || "",
    lines,
    totals,
    pickupDate: input.pickupDate,
    notes: input.notes?.trim() || null,
    staffName: input.staff?.name ?? null,
  };
  const written = await db
    .insert(retailStaffCharges)
    .values({
      id: input.attemptId,
      userId: user.id,
      staffUserId: input.staff?.id ?? null,
      stripeCustomerId: user.stripeCustomerId,
      stripePaymentMethodId: card.id,
      cardLabel: cardLabel(card),
      amountCents: totals.totalCents,
      snapshot,
    })
    .onConflictDoNothing()
    .returning();
  if (written.length === 0) {
    // The same attempt arrived twice at once, and the other one wrote it first.
    const [theirs] = await db.select().from(retailStaffCharges).where(eq(retailStaffCharges.id, input.attemptId));
    return resumeAttempt(theirs, input.userId);
  }

  // 3. Ask Stripe, once.
  return askStripe(written[0]);
}

/** The same attempt, asked about again: answer from what is known, or ask Stripe the same question. */
async function resumeAttempt(attempt: RetailStaffCharge, userId: string): Promise<StaffChargeResult> {
  if (attempt.userId !== userId) return refuse(409, "invalid", "That attempt belongs to another order. Nothing was charged. Close this and start again.");
  if (attempt.status === "succeeded" && attempt.orderId) {
    const order = await finalizeStaffOrderCharge(attempt.id, attempt.stripePaymentIntentId!);
    if (order) return { ok: true, order, charged: { cents: attempt.amountCents, card: attempt.cardLabel } };
  }
  if (attempt.status === "failed") return refuse(409, "declined", attempt.failure ?? "That charge didn't go through. Nothing was charged.");
  if (attempt.status === "pending" && Date.now() - attempt.updatedAt.getTime() < IN_PROGRESS_MS) {
    return refuse(409, "in-progress", "This charge is still being worked on. Give it a few seconds, then check again.");
  }
  if (Date.now() - attempt.createdAt.getTime() > REPLAY_LIMIT_MS) {
    return refuse(409, "uncertain", `This attempt is too old to ask about again safely. Look for a ${dollars(attempt.amountCents)} payment on the customer in Stripe before doing anything else.`);
  }
  await db.update(retailStaffCharges).set({ status: "pending", updatedAt: new Date() }).where(eq(retailStaffCharges.id, attempt.id));
  if (attempt.stripePaymentIntentId) {
    // The payment is known: read how it stands now. (Asking the first question again
    // would only return the first answer.)
    try {
      return await settle(attempt, await stripe!.paymentIntents.retrieve(attempt.stripePaymentIntentId));
    } catch (e: any) {
      return markUncertain(attempt, e);
    }
  }
  return askStripe(attempt);
}

async function askStripe(attempt: RetailStaffCharge): Promise<StaffChargeResult> {
  const snapshot = attempt.snapshot as StaffOrderSnapshot;
  let intent: Stripe.PaymentIntent;
  try {
    intent = await stripe!.paymentIntents.create(
      {
        amount: attempt.amountCents,
        currency: "usd",
        customer: attempt.stripeCustomerId,
        payment_method: attempt.stripePaymentMethodId,
        off_session: true,
        confirm: true,
        description: `Order placed by staff for ${snapshot.customerName}`,
        metadata: {
          type: "staff_retail_order",
          attemptId: attempt.id,
          userId: attempt.userId,
          staffUserId: attempt.staffUserId ?? "",
          subtotal: (snapshot.totals.subtotalCents / 100).toFixed(2),
          taxAmount: (snapshot.totals.taxCents / 100).toFixed(2),
          depositAmount: (snapshot.totals.depositCents / 100).toFixed(2),
          totalAmount: (snapshot.totals.totalCents / 100).toFixed(2),
        },
      },
      { idempotencyKey: `staff-order-${attempt.id}` },
    );
  } catch (e: any) {
    return settleError(attempt, e);
  }
  return settle(attempt, intent);
}

/** Act on a payment's state. */
async function settle(attempt: RetailStaffCharge, intent: Stripe.PaymentIntent): Promise<StaffChargeResult> {
  if (intent.status === "succeeded") {
    try {
      const order = await finalizeStaffOrderCharge(attempt.id, intent.id);
      if (!order) throw new Error("the attempt's record is gone");
      return { ok: true, order, charged: { cents: attempt.amountCents, card: attempt.cardLabel } };
    } catch (e: any) {
      // Money taken, no order: the worst state there is. The payment's id is kept on
      // the attempt, someone is told at once, and both the webhook and "check again"
      // come back through finalize.
      await db.update(retailStaffCharges)
        .set({ status: "uncertain", stripePaymentIntentId: intent.id, failure: `Charged, order not created: ${e?.message ?? e}`, updatedAt: new Date() })
        .where(eq(retailStaffCharges.id, attempt.id));
      await recordEvent({
        severity: "alert",
        kind: "staff-order.paid-no-order",
        message: `${attempt.cardLabel} was charged ${dollars(attempt.amountCents)} for an order placed by staff, but the order couldn't be created (${e?.message ?? e}). It is retried when Stripe's notice arrives and when staff press Check again.`,
        detail: { attemptId: attempt.id, paymentIntentId: intent.id, userId: attempt.userId },
      });
      return refuse(500, "uncertain", `The card WAS charged ${dollars(attempt.amountCents)}, but the order couldn't be created. Don't charge again. Press Check again in a moment; an alert has gone out as well.`);
    }
  }
  if (intent.status === "processing") {
    await db.update(retailStaffCharges)
      .set({ status: "uncertain", stripePaymentIntentId: intent.id, failure: "Stripe is still processing the payment", updatedAt: new Date() })
      .where(eq(retailStaffCharges.id, attempt.id));
    return refuse(409, "uncertain", "Stripe is still processing this payment. Don't charge again. Press Check again in a minute; the order is created when it clears.");
  }
  // Anything else needs the cardholder (3-D Secure) or another card: this can't go
  // any further without them, so the payment is closed and nothing is owed.
  await stripe!.paymentIntents.cancel(intent.id).catch(() => {});
  const needsCustomer = intent.status === "requires_action" || intent.status === "requires_confirmation";
  const message = needsCustomer
    ? "The bank wants the cardholder to approve this payment themselves, which can't happen from here. Nothing was charged. They can order on the website, or this can be pay at pickup."
    : "The card didn't go through. Nothing was charged.";
  await db.update(retailStaffCharges)
    .set({ status: "failed", stripePaymentIntentId: intent.id, failure: message, updatedAt: new Date() })
    .where(eq(retailStaffCharges.id, attempt.id));
  return refuse(402, needsCustomer ? "needs-customer" : "declined", message);
}

/**
 * Stripe threw. A request Stripe refused charged nothing, and that is certain: a
 * declined card, a card that has gone, a bad request. Anything else (no connection, a
 * 5xx, the key still in use) says nothing about whether the card was charged.
 */
async function settleError(attempt: RetailStaffCharge, error: any): Promise<StaffChargeResult> {
  const intentId: string | null = error?.payment_intent?.id ?? error?.raw?.payment_intent?.id ?? null;
  const certain = ["StripeCardError", "StripeInvalidRequestError", "StripeAuthenticationError", "StripePermissionError", "StripeRateLimitError"].includes(error?.type);
  if (!certain) return markUncertain(attempt, error);

  // A declined off-session payment is left open by Stripe; closing it means it can
  // never be completed later by accident.
  if (intentId) await stripe!.paymentIntents.cancel(intentId).catch(() => {});
  const needsCustomer = error?.code === "authentication_required";
  const cardGone = error?.type === "StripeInvalidRequestError" && /payment ?method|customer/i.test(error?.message ?? "");
  const message = needsCustomer
    ? "The bank wants the cardholder to approve this payment themselves, which can't happen from here. Nothing was charged. They can order on the website, or this can be pay at pickup."
    : error?.type === "StripeCardError"
      // Stripe words its reasons to the cardholder ("Your card has insufficient funds.");
      // here they are read by staff, about someone else's card.
      ? `${String(error?.message || "The card was declined.").replace(/^Your card/, "The card").replace(/\.?$/, ".")} Nothing was charged.`
      : cardGone
        ? "That card isn't on the customer's account any more. Nothing was charged. Close this and open it again to see what is."
        : `Stripe refused the request, so nothing was charged. (${error?.message ?? error?.type})`;
  await db.update(retailStaffCharges)
    .set({ status: "failed", stripePaymentIntentId: intentId, failure: message, updatedAt: new Date() })
    .where(eq(retailStaffCharges.id, attempt.id));
  return refuse(needsCustomer || error?.type === "StripeCardError" ? 402 : 409, needsCustomer ? "needs-customer" : cardGone ? "no-card" : "declined", message);
}

async function markUncertain(attempt: RetailStaffCharge, error: any): Promise<StaffChargeResult> {
  await db.update(retailStaffCharges)
    .set({ status: "uncertain", failure: `No answer from Stripe: ${error?.message ?? error}`, updatedAt: new Date() })
    .where(eq(retailStaffCharges.id, attempt.id));
  await recordEvent({
    severity: "warn",
    kind: "staff-order.charge-uncertain",
    message: `Stripe gave no answer when ${attempt.cardLabel} was charged ${dollars(attempt.amountCents)} for an order placed by staff. If it went through, the order is created when Stripe's notice arrives.`,
    detail: { attemptId: attempt.id, userId: attempt.userId, error: String(error?.message ?? error) },
  });
  return refuse(502, "uncertain", `Stripe didn't answer, so it isn't known whether the card was charged ${dollars(attempt.amountCents)}. Don't start a new charge. Press Check again.`);
}

/**
 * Make the order for a charge that succeeded. Safe to call any number of times, from
 * the staff request and from Stripe's webhook at once: the attempt's row is locked,
 * and whoever comes second finds the order already there. Returns null when there is
 * no such attempt. Throws if the order can't be written, so the caller can raise it.
 */
export async function finalizeStaffOrderCharge(attemptId: string, paymentIntentId: string): Promise<PlacedOrder | null> {
  const client = await pool.connect();
  let order: PlacedOrder;
  let created = false;
  let attempt: any;
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT * FROM retail_staff_charges WHERE id = $1 FOR UPDATE", [attemptId]);
    attempt = found.rows[0];
    if (!attempt) {
      await client.query("ROLLBACK");
      return null;
    }
    const snapshot = attempt.snapshot as StaffOrderSnapshot;
    // An order already made for this attempt, or for this payment by any route: the
    // payment's id is unique on orders, so one payment can never make two.
    const already = await client.query(
      `SELECT id, order_number, total_amount::text AS total_amount FROM retail_orders
       WHERE id = $1 OR stripe_payment_intent_id = $2 LIMIT 1`,
      [attempt.order_id, paymentIntentId],
    );
    if (already.rows[0]) {
      order = { id: already.rows[0].id, orderNumber: already.rows[0].order_number, totalAmount: already.rows[0].total_amount };
    } else {
      const orderNumber = await storage.generateNextOrderNumber(client);
      const tail = `staff-entered${snapshot.staffName ? ` by ${snapshot.staffName}` : ""}, charged to ${attempt.card_label}`;
      const notes = snapshot.notes ? `${snapshot.notes} — ${tail}` : `${tail.charAt(0).toUpperCase()}${tail.slice(1)}`;
      const inserted = await client.query(
        `INSERT INTO retail_orders (
           order_number, user_id, customer_name, customer_email, customer_phone, status,
           subtotal, tax_amount, deposit_amount, total_amount, stripe_payment_intent_id,
           is_subscription_order, notes, fulfillment_method, pickup_date
         ) VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, false, $11, 'pickup', $12::timestamp)
         RETURNING id, order_number, total_amount::text AS total_amount`,
        [
          orderNumber, attempt.user_id, snapshot.customerName, snapshot.customerEmail, snapshot.customerPhone,
          (snapshot.totals.subtotalCents / 100).toFixed(2), (snapshot.totals.taxCents / 100).toFixed(2),
          (snapshot.totals.depositCents / 100).toFixed(2), (snapshot.totals.totalCents / 100).toFixed(2),
          paymentIntentId, notes,
          // The day as text, not a Date: this column is a naive UTC timestamp, and a
          // Date parameter is written in the server's own zone.
          snapshot.pickupDate,
        ],
      );
      for (const line of snapshot.lines) {
        await client.query(
          `INSERT INTO retail_order_items_v2 (order_id, retail_product_id, selected_flavor_id, quantity, unit_price, deposit_each)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [inserted.rows[0].id, line.retailProductId, line.selectedFlavorId, line.quantity, line.unitPrice, line.depositEach],
        );
      }
      order = { id: inserted.rows[0].id, orderNumber: inserted.rows[0].order_number, totalAmount: inserted.rows[0].total_amount };
      created = true;
    }
    await client.query(
      `UPDATE retail_staff_charges SET status = 'succeeded', order_id = $1, stripe_payment_intent_id = $2, failure = NULL, updated_at = now() WHERE id = $3`,
      [order.id, paymentIntentId, attemptId],
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  if (created) {
    const snapshot = attempt.snapshot as StaffOrderSnapshot;
    console.log(`[RETAIL] Staff order ${order.orderNumber} for ${snapshot.customerEmail}: ${dollars(attempt.amount_cents)} charged to ${attempt.card_label} (${paymentIntentId})`);
    // The customer's card was charged without them at a screen, so they are told, with
    // the same receipt a website order sends. Never fails the order.
    import("./email")
      .then(({ sendOrderReceiptEmail }) =>
        sendOrderReceiptEmail({
          customerEmail: snapshot.customerEmail,
          customerName: snapshot.customerName,
          orderNumber: order.orderNumber,
          orderItems: snapshot.lines.map((l) => ({ productName: l.name, quantity: l.quantity, unitPrice: l.unitPrice })),
          subtotal: snapshot.totals.subtotalCents / 100,
          taxAmount: snapshot.totals.taxCents > 0 ? snapshot.totals.taxCents / 100 : undefined,
          depositAmount: snapshot.totals.depositCents > 0 ? snapshot.totals.depositCents / 100 : undefined,
          total: snapshot.totals.totalCents / 100,
          orderType: "one-time",
        }))
      .catch((e) => console.error(`[RETAIL] Receipt for staff order ${order.orderNumber} didn't send:`, e?.message ?? e));
    void recordEvent({
      severity: "info",
      kind: "staff-order.charged",
      message: `${snapshot.staffName ?? "Staff"} placed order ${order.orderNumber} for ${snapshot.customerName} and charged ${dollars(attempt.amount_cents)} to ${attempt.card_label}.`,
      detail: { attemptId, paymentIntentId, userId: attempt.user_id, staffUserId: attempt.staff_user_id },
      ref: { type: "order", id: order.id },
    });
  }
  return order;
}
