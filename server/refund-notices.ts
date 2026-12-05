/**
 * Refunds on retail orders, as the customer and the staff hear about them (owner,
 * 2026-12-04: "Add a refund email to the customer and should we be looking for refunds
 * in the Stripe dashboard?").
 *
 * - The app's own refunds (a cancellation, the difference after an edit, a keg deposit)
 *   email the customer where they are made: server/retail-order-edits.ts and the
 *   cancel-with-refund route. Each carries metadata that marks it as the app's.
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
 * runRetailRefund (server/retail-order-edits.ts, OP_METADATA_KEY); `retail_order_cancel`
 * by the cancel-with-refund route.
 */
export const APP_REFUND_METADATA_KEYS = ["retail_refund_op", "retail_order_cancel"] as const;
export const CANCEL_REFUND_METADATA_KEY = "retail_order_cancel";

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
  if (refund.status === "failed" || refund.status === "canceled") return;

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

  // Once per refund: the idempotency key is unique, so a repeated event inserts nothing.
  const [recorded] = await db
    .insert(retailOrderRefunds)
    .values({
      orderId: order.id,
      kind: "stripe",
      amount: amount.toFixed(2),
      idempotencyKey: `stripe-refund:${refund.id}`,
      stripeRefundId: refund.id,
      status: "done",
      completedAt: new Date(),
    })
    .onConflictDoNothing({ target: retailOrderRefunds.idempotencyKey })
    .returning({ id: retailOrderRefunds.id });
  if (!recorded) return;

  await db
    .update(retailOrders)
    .set({
      notes: `${order.notes ? order.notes + " — " : ""}Refunded ${money(amount)} in Stripe (${new Date().toLocaleDateString("en-US")})`,
      updatedAt: new Date(),
    })
    .where(eq(retailOrders.id, order.id));
  console.log(`[REFUND] ${money(amount)} refunded in Stripe on ${order.orderNumber}, outside the app: ${refund.id}`);
  void recordEvent({
    severity: "warn",
    kind: "refund.outside_app",
    message: `${money(amount)} refunded in Stripe on ${order.orderNumber}, outside the app. The customer was emailed; the order's total and status weren't changed.`,
    detail: { stripeRefundId: refund.id },
    ref: { type: "retail_order", id: order.id },
  });
  void emailRetailRefund({ orderId: order.id, amount, reason: "other", refundId: refund.id });
}
