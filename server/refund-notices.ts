/**
 * Refunds on retail orders, as the customer and the staff hear about them (owner,
 * 2026-12-04: "Add a refund email to the customer and should we be looking for refunds
 * in the Stripe dashboard?").
 *
 * - The app's own refunds (a cancellation, the difference after an edit, a keg deposit)
 *   email the customer where they are made: server/retail-order-edits.ts and the
 *   cancel-with-refund route. Each carries metadata that marks it as the app's. One that
 *   Stripe fails after accepting it is followed up in server/refund-failures.ts.
 * - A refund made anywhere else on the Stripe account (the dashboard, or other software
 *   holding the key) reaches the app as Stripe's `refund.created` event. It is recorded
 *   on the order once, noted on it, shown in Site Events, and emailed to the customer.
 *   The order's total, paid amount and status are left alone: a refund made outside
 *   the app may be a goodwill credit as easily as a cancellation, so staff decide.
 *
 * Emails are best effort: a failed send never undoes or fails a refund. It is logged
 * and shows in Site Events.
 */
import type Stripe from "stripe";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "./db";
import { retailOrderRefunds, retailOrders, wholesaleOrders } from "@shared/schema";
import { recordEvent } from "./ops-events";
import { sendRetailRefundEmail, type RetailRefundReason } from "./email";

/**
 * Metadata the app puts on its own refunds. `retail_refund_op` is set by
 * runRetailRefund (server/retail-order-edits.ts, OP_METADATA_KEY) and holds the refund
 * operation's id; `retail_order_cancel` is set by the cancel-with-refund route and holds
 * the order's id. Both are how a refund Stripe fails later is traced back
 * (server/refund-failures.ts).
 */
export const OPERATION_REFUND_METADATA_KEY = "retail_refund_op";
export const CANCEL_REFUND_METADATA_KEY = "retail_order_cancel";
export const APP_REFUND_METADATA_KEYS = [OPERATION_REFUND_METADATA_KEY, CANCEL_REFUND_METADATA_KEY] as const;

const money = (n: number) => `$${n.toFixed(2)}`;

/** Email the customer about a refund on their order. Never throws. */
export async function emailRetailRefund(input: { orderId: string; amount: number; reason: RetailRefundReason; refundId: string }): Promise<void> {
  try {
    const [order] = await db
      .select({ email: retailOrders.customerEmail, name: retailOrders.customerName, number: retailOrders.orderNumber })
      .from(retailOrders)
      .where(eq(retailOrders.id, input.orderId));
    if (!order) return;
    if (!order.email) {
      void recordEvent({
        severity: "warn",
        kind: "refund.email_skipped",
        message: `No refund email for ${order.number}: the order has no customer email.`,
        ref: { type: "retail_order", id: input.orderId },
      });
      return;
    }
    await sendRetailRefundEmail({
      customerEmail: order.email,
      customerName: order.name || "there",
      orderNumber: order.number,
      amount: input.amount,
      reason: input.reason,
      refundId: input.refundId,
    });
  } catch (error: any) {
    console.error(`[REFUND EMAIL] Failed for order ${input.orderId}, refund ${input.refundId}: ${error?.message}`);
    void recordEvent({
      severity: "warn",
      kind: "refund.email_failed",
      message: `The refund went through, but the email to the customer failed: ${error?.message ?? "unknown error"}`,
      detail: { stripeRefundId: input.refundId },
      ref: { type: "retail_order", id: input.orderId },
    });
  }
}

/**
 * A refund Stripe reports (`refund.created`). The app's own are skipped: they are
 * recorded and emailed where they are made. Any other is recorded on its retail order
 * once (Stripe can send an event more than once), noted on the order, shown in Site
 * Events, and emailed to the customer. One on a wholesale invoice, or on a payment no
 * order matches, is shown in Site Events only.
 */
export async function recordOutsideRefund(refund: Stripe.Refund): Promise<void> {
  const metadata = refund.metadata ?? {};
  if (APP_REFUND_METADATA_KEYS.some((key) => metadata[key])) return;
  // Stripe doesn't send events in order (review, 2026-12-07): a refund can be seen failed
  // before its pending creation arrives. Its failure is recorded too, so the late pending
  // event finds the refund already settled and changes nothing.
  const failed = refund.status === "failed" || refund.status === "canceled";

  const amount = refund.amount / 100;
  const paymentIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id ?? null;
  if (!paymentIntentId) {
    void recordEvent({ severity: "warn", kind: "refund.outside_app", message: `${money(amount)} refunded in Stripe on a payment with no payment intent (${refund.id}).` });
    return;
  }

  const [order] = await db
    .select()
    .from(retailOrders)
    .where(and(eq(retailOrders.stripePaymentIntentId, paymentIntentId), isNull(retailOrders.deletedAt)))
    .limit(1);
  if (!order) {
    // A failed refund on a payment the app has no retail order for moved no money: nothing to say.
    if (failed) return;
    const [invoice] = await db
      .select({ id: wholesaleOrders.id, invoiceNumber: wholesaleOrders.invoiceNumber })
      .from(wholesaleOrders)
      .where(eq(wholesaleOrders.stripePaymentIntentId, paymentIntentId))
      .limit(1);
    void recordEvent({
      severity: "warn",
      kind: "refund.outside_app",
      message: invoice
        ? `${money(amount)} refunded in Stripe on wholesale invoice ${invoice.invoiceNumber}, outside the app. The invoice wasn't changed.`
        : `${money(amount)} refunded in Stripe on a payment no order in the app matches (${paymentIntentId}).`,
      detail: { stripeRefundId: refund.id, paymentIntentId },
      ...(invoice ? { ref: { type: "wholesale_order", id: invoice.id } } : {}),
    });
    return;
  }

  // A refund can still be on its way (Stripe: pending, or waiting on the customer) and can
  // then fail (review, 2026-12-07). It's recorded as it stands; the customer hears about it
  // once it has gone through, from here or from its refund.updated event (updateOutsideRefund).
  const done = refund.status === "succeeded";

  // Once per refund: the idempotency key is unique, so a repeated event inserts nothing.
  const [recorded] = await db
    .insert(retailOrderRefunds)
    .values({
      orderId: order.id,
      kind: "stripe",
      amount: amount.toFixed(2),
      idempotencyKey: refundKey(refund.id),
      stripeRefundId: refund.id,
      status: done ? "done" : failed ? "failed" : "pending",
      completedAt: done || failed ? new Date() : null,
    })
    .onConflictDoNothing({ target: retailOrderRefunds.idempotencyKey })
    .returning({ id: retailOrderRefunds.id });
  if (!recorded) {
    // Recorded already: a repeat of this event, or another event about the refund got here
    // first. Stripe can send them at the same moment (review, 2026-12-07: a refund.updated that
    // found no row lost its insert to the pending refund.created, and the refund stayed
    // pending), so a final status this event carries still applies to the recorded one.
    if (done || failed) await settleOutsideRefund(refund);
    return;
  }

  if (done) {
    await refundWentThrough(order, amount, refund.id);
    return;
  }
  if (failed) {
    // Seen failed before (or without) ever being seen pending: the customer was never told.
    await refundFailed(order, amount, refund, false);
    return;
  }
  await noteOnOrder(order, `Refund of ${money(amount)} started in Stripe, not through yet (${new Date().toLocaleDateString("en-US")})`);
  console.log(`[REFUND] ${money(amount)} refund started in Stripe on ${order.orderNumber}, still ${refund.status}: ${refund.id}`);
  void recordEvent({
    severity: "info",
    kind: "refund.outside_app",
    message: `${money(amount)} refund started in Stripe on ${order.orderNumber}, outside the app, and isn't through yet (${refund.status}). The customer is emailed when it goes through.`,
    detail: { stripeRefundId: refund.id, status: refund.status },
    ref: { type: "retail_order", id: order.id },
  });
}

type OrderNote = { id: string; notes: string | null; orderNumber: string };

async function noteOnOrder(order: OrderNote, line: string) {
  // Read fresh: an earlier note may have been added since the order was loaded.
  const [now] = await db.select({ notes: retailOrders.notes }).from(retailOrders).where(eq(retailOrders.id, order.id));
  const notes = now?.notes ?? order.notes;
  await db.update(retailOrders).set({ notes: `${notes ? notes + " — " : ""}${line}`, updatedAt: new Date() }).where(eq(retailOrders.id, order.id));
}

/** A refund made outside the app has gone through: note it, record it, email the customer. */
async function refundWentThrough(order: OrderNote, amount: number, refundId: string) {
  await noteOnOrder(order, `Refunded ${money(amount)} in Stripe (${new Date().toLocaleDateString("en-US")})`);
  console.log(`[REFUND] ${money(amount)} refunded in Stripe on ${order.orderNumber}, outside the app: ${refundId}`);
  void recordEvent({
    severity: "warn",
    kind: "refund.outside_app",
    message: `${money(amount)} refunded in Stripe on ${order.orderNumber}, outside the app. The customer was emailed; the order's total and status weren't changed.`,
    detail: { stripeRefundId: refundId },
    ref: { type: "retail_order", id: order.id },
  });
  void emailRetailRefund({ orderId: order.id, amount, reason: "other", refundId });
}

/**
 * Stripe's refund.updated and refund.failed events for a refund made outside the app
 * (review, 2026-12-07). One that was pending and has gone through is marked done and the
 * customer is emailed. One that failed or was canceled is marked failed and staff are told;
 * if the customer had already been told it went through, that is an alert. The app's own
 * refunds are skipped here: followUpAppRefund (server/refund-failures.ts) has those.
 */
export async function updateOutsideRefund(refund: Stripe.Refund): Promise<void> {
  const metadata = refund.metadata ?? {};
  if (APP_REFUND_METADATA_KEYS.some((key) => metadata[key])) return;

  const [row] = await db.select({ id: retailOrderRefunds.id }).from(retailOrderRefunds).where(eq(retailOrderRefunds.idempotencyKey, refundKey(refund.id)));
  if (!row) {
    // Its refund.created was missed or hasn't arrived yet (Stripe doesn't order events): record
    // it as it stands now, a failure included, so the late creation event changes nothing.
    await recordOutsideRefund(refund);
    return;
  }
  await settleOutsideRefund(refund);
}

const refundKey = (refundId: string) => `stripe-refund:${refundId}`;

async function orderNoteFor(orderId: string): Promise<OrderNote | null> {
  const [order] = await db
    .select({ id: retailOrders.id, notes: retailOrders.notes, orderNumber: retailOrders.orderNumber })
    .from(retailOrders)
    .where(eq(retailOrders.id, orderId));
  return order ?? null;
}

/**
 * Bring a recorded refund made outside the app to the final status Stripe reports, whichever
 * event brings it. Pending and gone through: marked done, the customer emailed. Failed or
 * canceled: marked failed, staff told, as an alert if the customer had been told it went
 * through. Each change happens once, and a failed refund stays failed.
 */
async function settleOutsideRefund(refund: Stripe.Refund): Promise<void> {
  const key = refundKey(refund.id);
  if (refund.status === "succeeded") {
    // Only the change from pending to done counts, so a repeated event emails once.
    const [moved] = await db.update(retailOrderRefunds)
      .set({ status: "done", completedAt: new Date() })
      .where(and(eq(retailOrderRefunds.idempotencyKey, key), eq(retailOrderRefunds.status, "pending")))
      .returning({ orderId: retailOrderRefunds.orderId, amount: retailOrderRefunds.amount });
    if (!moved) return;
    const order = await orderNoteFor(moved.orderId);
    if (order) await refundWentThrough(order, Number(moved.amount), refund.id);
    return;
  }

  if (refund.status === "failed" || refund.status === "canceled") {
    // What it was is read under the row's lock: a success landing at the same moment has
    // either been applied (the customer was told) or waits, then finds the refund failed.
    const was = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ status: retailOrderRefunds.status, orderId: retailOrderRefunds.orderId, amount: retailOrderRefunds.amount })
        .from(retailOrderRefunds)
        .where(eq(retailOrderRefunds.idempotencyKey, key))
        .for("update");
      if (!current || current.status === "failed") return null;
      await tx.update(retailOrderRefunds).set({ status: "failed", completedAt: new Date() }).where(eq(retailOrderRefunds.idempotencyKey, key));
      return current;
    });
    if (!was) return;
    const order = await orderNoteFor(was.orderId);
    if (order) await refundFailed(order, Number(was.amount), refund, was.status === "done");
  }
}

/**
 * A refund made outside the app failed or was canceled: note it on the order and tell staff.
 * `told`: the customer had already been emailed that it went through, which makes it an alert.
 */
async function refundFailed(order: OrderNote, amount: number, refund: Stripe.Refund, told: boolean) {
  const how = refund.status === "canceled" ? "was canceled" : "failed";
  const why = refund.failure_reason ? ` (${refund.failure_reason.replace(/_/g, " ")})` : "";
  await noteOnOrder(order, `Stripe refund of ${money(amount)} ${how}${why}; the customer wasn't refunded`);
  console.warn(`[REFUND] Stripe refund ${refund.id} on ${order.orderNumber} ${refund.status}${why}`);
  void recordEvent({
    severity: told ? "alert" : "warn",
    kind: "refund.outside_app_failed",
    message: told
      ? `The ${money(amount)} refund made in Stripe on ${order.orderNumber} ${how}${why} after the customer was emailed that it went through. Contact the customer.`
      : `The ${money(amount)} refund started in Stripe on ${order.orderNumber} ${how}${why}. The customer wasn't emailed about it.`,
    detail: { stripeRefundId: refund.id, status: refund.status, failureReason: refund.failure_reason ?? null },
    ref: { type: "retail_order", id: order.id },
  });
}
