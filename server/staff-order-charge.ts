/**
 * A retail order placed by staff and charged to the customer's card on file (owner,
 * 2026-12-03: "We want to be able to place it on their behalf and have it charge").
 *
 * The order of events is the whole point, because a card is being charged:
 *
 *   1. Everything is checked and priced before anything is written: the customer, the
 *      products and flavors, the total the staff page showed (it must match the
 *      catalogue's), and that the card belongs to the customer.
 *   2. The attempt is written to retail_staff_charges, with the order exactly as it
 *      will be created, BEFORE Stripe is asked. A customer can have only one attempt
 *      open (asked, outcome not known) at a time; the database enforces it.
 *   3. Stripe is asked ONCE: one request, no automatic retries, never sent again.
 *      Its answer settles the attempt when it is an answer: the payment, a decline, or
 *      a refusal of that one request. No answer (a dropped connection, a timeout, a
 *      Stripe 5xx) settles nothing, and the attempt stays open.
 *   4. An open attempt is settled only by READING what Stripe has (checkStaffCharge):
 *      the payment carrying this attempt's id, if there is one. A failure to read
 *      changes nothing. Earlier this asked the same question again with the same
 *      idempotency key, and took a rate-limit or bad-key rejection of that second
 *      request for "nothing was charged" when the first had gone through (review,
 *      2026-12-03: a second charge followed). A rejected retry says nothing about the
 *      original, so there are no retries: Stripe's own guidance for an outcome that
 *      isn't known is to retrieve the object and reconcile, with a local id in its
 *      metadata to match it by. Finding no payment doesn't close an attempt either:
 *      Stripe can finish a request whose answer was lost, so an attempt with no payment
 *      after the wait stays open until an admin who has looked in Stripe closes it by
 *      hand (closeStaffChargeNotCharged; review, 2026-12-07).
 *   5. Only a succeeded payment makes an order (finalizeStaffOrderCharge), in one
 *      transaction with the attempt row locked. The Stripe webhook calls the same
 *      function, so a charge whose answer was lost still gets its order. Whoever gets
 *      there second finds the order already made.
 *
 * The order is a paid pickup order like one from the website: sales tax on the
 * prices, keg deposits untaxed, the payment's id on the order (which is what refunds
 * and cancel-with-refund work from), and the usual receipt to the customer.
 */
import Stripe from "stripe";
import { and, asc, eq, inArray } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { db } from "./db";
import { pool, storage } from "./storage";
import { retailStaffCharges, type RetailStaffCharge } from "@shared/schema";
import { PICKUP_POLICY, pickupDayFromYMD } from "@shared/pickup-policy";
import {
  dollars,
  staffOrderTotals,
  type CardOnFile,
  type StaffChargeProblem,
  type StaffOrderTotals,
  type UnsettledCharge,
  unsettledMessage,
} from "@shared/staff-order";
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
  | { ok: false; status: number; problem: StaffChargeProblem; message: string; totals?: StaffOrderTotals; earlier?: UnsettledCharge };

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

const refuse = (status: number, problem: StaffChargeProblem, message: string, extra: { totals?: StaffOrderTotals; earlier?: UnsettledCharge } = {}): StaffChargeResult =>
  ({ ok: false, status, problem, message, ...extra });

/**
 * A picked day ('YYYY-MM-DD') as the text of midnight in Seattle on that day, in UTC:
 * what a naive-UTC timestamp column takes. Null for no day, and for one that isn't
 * real: by the time an order is written the card has been charged, and the order has
 * to be made all the same.
 */
function pickupDayAsUtcText(ymd: string | null): string | null {
  const day = ymd ? pickupDayFromYMD(ymd) : null;
  return day ? day.toISOString().slice(0, 19).replace("T", " ") : null;
}

/** How long the one request to Stripe may take. Past this it is given up on, and the attempt is left open. */
const ASK_TIMEOUT_MS = 25_000;
/** An attempt asked less than this long ago may still have its request in the air. Longer than the timeout above. */
const IN_PROGRESS_MS = 35_000;
/**
 * How long after an attempt was last touched Stripe is given to show a payment for it
 * before staff are asked to look in Stripe themselves. Past it, no payment still doesn't
 * close the attempt: only an admin can, by hand (closeStaffChargeNotCharged).
 */
const SETTLE_AFTER_MS = 2 * 60 * 1000;
const OPEN: RetailStaffCharge["status"][] = ["pending", "uncertain"];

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

const asUnsettled = (attempt: RetailStaffCharge): UnsettledCharge => {
  const snapshot = attempt.snapshot as StaffOrderSnapshot;
  return {
    attemptId: attempt.id,
    cents: attempt.amountCents,
    card: attempt.cardLabel,
    startedAt: attempt.createdAt.toISOString(),
    staffName: snapshot.staffName,
    summary: snapshot.lines.map((l) => `${l.quantity} × ${l.name}`).join(", "),
  };
};
const clock = (at: Date) => formatInTimeZone(at, PICKUP_POLICY.timezone, "h:mm a");
const earlierMessage = (u: UnsettledCharge) => `${unsettledMessage(u)} Nothing new was charged.`;

/**
 * The customer's charge whose outcome isn't known, if there is one. The staff page
 * asks for it whenever the dialog opens, so it survives a reload, a closed tab and a
 * change of device, and nobody places the same order again on top of it (review,
 * 2026-12-03: the attempt's id lived only in the page).
 */
export async function unsettledChargeFor(userId: string): Promise<UnsettledCharge | null> {
  const [open] = await db
    .select()
    .from(retailStaffCharges)
    .where(and(eq(retailStaffCharges.userId, userId), inArray(retailStaffCharges.status, OPEN)))
    .orderBy(asc(retailStaffCharges.createdAt))
    .limit(1);
  return open ? asUnsettled(open) : null;
}

/** Place the order and charge the card, or say exactly why not. Never throws for a Stripe answer. */
export async function chargeStaffOrder(input: StaffChargeInput): Promise<StaffChargeResult> {
  if (!stripe) return refuse(503, "invalid", "Card payments aren't set up on this server. Nothing was charged.");

  // The same attempt arriving again is a question about it, never a second go at it.
  const [existing] = await db.select({ id: retailStaffCharges.id }).from(retailStaffCharges).where(eq(retailStaffCharges.id, input.attemptId));
  if (existing) return checkStaffCharge(input.attemptId, input.userId);
  // An earlier charge still open for this customer has to be settled first.
  const earlier = await unsettledChargeFor(input.userId);
  if (earlier) return refuse(409, "unsettled-earlier", earlierMessage(earlier), { earlier });

  // 1. Check and price. Nothing is written until all of this holds.
  const user = await storage.getUser(input.userId);
  if (!user || !user.email || user.deletedAt) return refuse(400, "invalid", "That customer wasn't found. Nothing was charged.");
  if (!user.stripeCustomerId) return refuse(409, "no-card", "This customer has no card on file. Nothing was charged.");
  // The pickup day has to be a real one before any money moves: it becomes the order's
  // date only after the payment has succeeded.
  if (input.pickupDate && !pickupDayFromYMD(input.pickupDate)) return refuse(400, "invalid", "That pickup date isn't a real day. Nothing was charged.");

  const lines: StaffOrderSnapshot["lines"] = [];
  const priced: { price: string; deposit: string | null; quantity: number }[] = [];
  for (const item of input.items) {
    const product = await storage.getRetailProduct(item.retailProductId);
    if (!product || !product.isActive) return refuse(400, "invalid", "One of those products isn't for sale any more. Nothing was charged.");
    // A flavor switched off on the Flavors page is off sale everywhere (owner,
    // 2026-09-23). The shop's list drops it; this goes by ids from a dialog that may
    // have been opened before it was switched off, and storage hands back a product's
    // flavors whether they are on or off (review, 2026-12-03). So: not a product that
    // IS a retired flavor, and not a retired flavor picked for one.
    if (product.flavor && product.flavor.isActive === false) {
      return refuse(400, "invalid", `${product.flavor.name} isn't being sold at the moment. Nothing was charged.`);
    }
    const offered = product.flavors ?? [];
    const chosen = item.selectedFlavorId ? offered.find((f) => f.id === item.selectedFlavorId) : undefined;
    if (item.selectedFlavorId && !chosen) return refuse(400, "invalid", `That flavor isn't offered for ${product.productName ?? product.unitDescription}. Nothing was charged.`);
    if (chosen && chosen.isActive === false) return refuse(400, "invalid", `${chosen.name} isn't being sold at the moment. Nothing was charged.`);
    if (product.productType === "multi-flavor" && offered.some((f) => f.isActive !== false) && !chosen) {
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
    return refuse(409, "total-changed", `The total is ${dollars(totals.totalCents)} now, not ${dollars(input.expectedTotalCents)}: a price changed. Nothing was charged. Check it and charge again.`, { totals });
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
    // Two rules can turn this away, and neither is an error: the same attempt written
    // a moment ago by a twin of this request, or another attempt open for this
    // customer (the one-open-per-customer index), started while this one was being
    // checked.
    .onConflictDoNothing()
    .returning();
  if (written.length === 0) {
    const [twin] = await db.select({ id: retailStaffCharges.id }).from(retailStaffCharges).where(eq(retailStaffCharges.id, input.attemptId));
    if (twin) return checkStaffCharge(input.attemptId, input.userId);
    const other = await unsettledChargeFor(user.id);
    if (other) return refuse(409, "unsettled-earlier", earlierMessage(other), { earlier: other });
    return refuse(409, "in-progress", "Another charge for this customer was being made at the same moment. Nothing was charged by this one. Close this and open it again.");
  }

  // 3. Ask Stripe, once.
  return askStripe(written[0]);
}

/**
 * The one request. No automatic retries: left at its default the library sends a
 * request up to three times, and the error it finally throws is the last try's, which
 * says nothing about whether an earlier try went through.
 */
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
        // The attempt's id travels with the payment: it is how an open attempt finds
        // its payment again, and how the webhook finds the attempt.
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
      // The key is a second guard: should this ever be sent twice, Stripe carries it out once.
      { idempotencyKey: `staff-order-${attempt.id}`, maxNetworkRetries: 0, timeout: ASK_TIMEOUT_MS },
    );
  } catch (e: any) {
    return settleRefusal(attempt, e);
  }
  return settle(attempt, intent);
}

/** Act on a payment's state, however it was learned: the answer to the request, or a later look. */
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
 * The one request threw. Because it is the only request ever sent for this attempt,
 * an error Stripe ANSWERED with settles it: a declined card, or a request refused
 * before anything was carried out (a bad parameter, a bad key, a rate limit). Nothing
 * was charged. Anything else is no answer (no connection, a timeout, a 5xx, a clash
 * of keys), says nothing about whether the card was charged, and leaves the attempt
 * open to be checked.
 */
async function settleRefusal(attempt: RetailStaffCharge, error: any): Promise<StaffChargeResult> {
  const intentId: string | null = error?.payment_intent?.id ?? error?.raw?.payment_intent?.id ?? null;
  const answered = ["StripeCardError", "StripeInvalidRequestError", "StripeAuthenticationError", "StripePermissionError", "StripeRateLimitError"].includes(error?.type);
  if (!answered) {
    await db.update(retailStaffCharges)
      .set({ status: "uncertain", failure: `No answer from Stripe: ${error?.message ?? error}`, updatedAt: new Date() })
      .where(eq(retailStaffCharges.id, attempt.id));
    await recordEvent({
      severity: "warn",
      kind: "staff-order.charge-uncertain",
      message: `Stripe gave no answer when ${attempt.cardLabel} was charged ${dollars(attempt.amountCents)} for an order placed by staff. It is settled by checking what Stripe has; if it went through, the order is also created when Stripe's notice arrives.`,
      detail: { attemptId: attempt.id, userId: attempt.userId, error: String(error?.message ?? error) },
    });
    return refuse(502, "uncertain", `Stripe didn't answer, so it isn't known whether the card was charged ${dollars(attempt.amountCents)}. Don't start a new charge. Press Check again.`);
  }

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

/** The payment Stripe holds for an attempt, found by the attempt's id in its metadata; null when there is none. */
async function findPayment(attempt: RetailStaffCharge): Promise<Stripe.PaymentIntent | null> {
  if (attempt.stripePaymentIntentId) return stripe!.paymentIntents.retrieve(attempt.stripePaymentIntentId);
  const since = Math.floor(attempt.createdAt.getTime() / 1000) - 600;
  let seen = 0;
  for await (const intent of stripe!.paymentIntents.list({ customer: attempt.stripeCustomerId, created: { gte: since }, limit: 100 })) {
    if (intent.metadata?.attemptId === attempt.id) return intent;
    if (++seen >= 1000) break;
  }
  return null;
}

/**
 * Settle an attempt by looking, never by asking again. It reads the payment Stripe
 * has for the attempt and acts on that: an order for a payment that succeeded, a
 * closed attempt for one that didn't. When the look itself fails, nothing is learned
 * and nothing changes. When Stripe has no payment for it, the attempt stays open; after
 * the wait an admin is asked to look in Stripe and close it by hand.
 */
export async function checkStaffCharge(attemptId: string, userId?: string): Promise<StaffChargeResult> {
  if (!stripe) return refuse(503, "invalid", "Card payments aren't set up on this server.");
  const [attempt] = await db.select().from(retailStaffCharges).where(eq(retailStaffCharges.id, attemptId));
  if (!attempt) return refuse(404, "invalid", "That charge isn't on record. Nothing was charged by it.");
  if (userId && attempt.userId !== userId) return refuse(409, "invalid", "That attempt belongs to another order. Nothing was charged. Close this and start again.");

  if (attempt.status === "succeeded" && attempt.stripePaymentIntentId) {
    const order = await finalizeStaffOrderCharge(attempt.id, attempt.stripePaymentIntentId);
    if (order) return { ok: true, order, charged: { cents: attempt.amountCents, card: attempt.cardLabel } };
  }
  if (attempt.status === "failed") return refuse(409, "declined", attempt.failure ?? "That charge didn't go through. Nothing was charged.");
  if (attempt.status === "pending" && Date.now() - attempt.updatedAt.getTime() < IN_PROGRESS_MS) {
    return refuse(409, "in-progress", "This charge is still being worked on. Give it a few seconds, then check again.");
  }

  let intent: Stripe.PaymentIntent | null;
  try {
    intent = await findPayment(attempt);
  } catch (e: any) {
    // Couldn't look. That is not an answer about the charge, whatever the reason
    // (a rate limit and a bad key included), so the attempt is left exactly as it is.
    return refuse(502, "uncertain", `Stripe couldn't be reached to check this charge, so it still isn't known whether the card was charged ${dollars(attempt.amountCents)}. Nothing has changed. Check again in a moment.`);
  }
  if (intent) return settle(attempt, intent);

  const settleAt = attempt.updatedAt.getTime() + SETTLE_AFTER_MS;
  if (Date.now() < settleAt) {
    return refuse(409, "uncertain", `Stripe has no payment for this charge so far. Payments can take a little while to show. Check again after ${clock(new Date(settleAt))}.`);
  }
  // No payment after the wait still doesn't prove there will never be one: Stripe can
  // finish a request whose answer was lost (review, 2026-12-07). So the attempt is never
  // closed on its own. It stays open, and this customer can't be charged again, until an
  // admin who has looked in Stripe closes it by hand (closeStaffChargeNotCharged).
  return refuse(409, "needs-review", needsReviewMessage(attempt));
}

const needsReviewMessage = (attempt: RetailStaffCharge) =>
  `Stripe still shows no payment for this charge of ${dollars(attempt.amountCents)} to ${attempt.cardLabel}, started ${clock(attempt.createdAt)}. ` +
  "That most likely means it never got there, but it can't be proven from here, so it stays open and this customer can't be charged again yet. " +
  "An admin can look in the Stripe dashboard for a payment from this customer since then, and if there is none, close it as not charged.";

/**
 * An admin closes an open attempt as not charged, after looking in Stripe themselves
 * (review, 2026-12-07: an empty lookup doesn't prove the card wasn't charged). Stripe is
 * read once more first: a payment that has turned up settles the attempt the usual way.
 * Refused while the attempt's request could still be in the air.
 */
export async function closeStaffChargeNotCharged(attemptId: string, adminUserId: string): Promise<StaffChargeResult> {
  if (!stripe) return refuse(503, "invalid", "Card payments aren't set up on this server.");
  const [attempt] = await db.select().from(retailStaffCharges).where(eq(retailStaffCharges.id, attemptId));
  if (!attempt) return refuse(404, "invalid", "That charge isn't on record. Nothing was charged by it.");
  if (!OPEN.includes(attempt.status)) return checkStaffCharge(attemptId);
  if (Date.now() < attempt.updatedAt.getTime() + SETTLE_AFTER_MS) {
    return refuse(409, "uncertain", "This charge is too recent to close. Its request may still be on its way to Stripe. Check again in a couple of minutes.");
  }
  let intent: Stripe.PaymentIntent | null;
  try {
    intent = await findPayment(attempt);
  } catch {
    return refuse(502, "uncertain", "Stripe couldn't be reached for a last look, so nothing has changed. Try again in a moment.");
  }
  if (intent) return settle(attempt, intent);

  const message = "Closed by an admin as not charged, after Stripe showed no payment for it.";
  const closed = await db.update(retailStaffCharges)
    .set({ status: "failed", failure: message, updatedAt: new Date() })
    .where(and(eq(retailStaffCharges.id, attempt.id), inArray(retailStaffCharges.status, OPEN)))
    .returning({ id: retailStaffCharges.id });
  // Settled by something else in the meantime (the webhook): report how it stands now.
  if (closed.length === 0) return checkStaffCharge(attemptId);
  await recordEvent({
    severity: "warn",
    kind: "staff-order.charge-closed-by-hand",
    message: `An admin closed a staff card charge of ${dollars(attempt.amountCents)} to ${attempt.cardLabel} as not charged; Stripe showed no payment for it.`,
    detail: { attemptId: attempt.id, userId: attempt.userId, stripeCustomerId: attempt.stripeCustomerId, amountCents: attempt.amountCents, closedBy: adminUserId, startedAt: attempt.createdAt.toISOString() },
  });
  return refuse(409, "not-charged", "Closed as not charged. This customer can be charged again.");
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
          // Date parameter is written in the server's own zone. The text is midnight in
          // Seattle on the day picked, like every other dated retail order; the bare
          // 'YYYY-MM-DD' passed here before was midnight UTC, the afternoon before.
          pickupDayAsUtcText(snapshot.pickupDate),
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
