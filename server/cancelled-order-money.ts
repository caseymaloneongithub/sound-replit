/**
 * Money still held on a cancelled retail order (owner's task, 2026-12-22).
 *
 * Cancelling used to be read as "nothing kept": an order with no stored paid amount read
 * as paid nothing once it was cancelled, whatever had become of its payment. That is right
 * when cancel-with-refund's refund goes through, and wrong every other way an order can end
 * up cancelled with the money still here:
 *
 * - cancelled from the status box, which refunds nothing;
 * - cancelled with a refund Stripe refused, or one that was never confirmed and never made;
 * - cancelled with a refund Stripe accepted and failed afterwards.
 *
 * The rule now, one for all of them: **cancelling writes down what the order had been
 * paid** (server/storage.ts, PAID_AS_CANCELLED), and only a refund takes it off again.
 *
 * - A cancellation's refund that Stripe accepts brings the figure down; one Stripe fails
 *   puts it back (server/refund-failures.ts).
 * - A refund made in the Stripe dashboard leaves the figure alone, as on any order, and
 *   readers take it off (refundedOutsideBooks, server/keg-deposits.ts).
 * - Money paid back some other way, cash or a check, is recorded here: an admin's action,
 *   which brings the figure down and leaves a 'paid_back' row for the customer's page.
 *
 * What is left is what the customer's page calls kept and the sales export calls
 * amount_paid; on a cancelled order the staff pages call it "not refunded".
 *
 * An order cancelled before this was written has no stored figure and still reads as
 * nothing kept: the site can't tell whether it was refunded. The customer's page says so.
 *
 * The same record is kept for an order that isn't cancelled and reads Overpaid (owner,
 * 2026-12-22): the difference after an edit, where the card couldn't take the refund and
 * the customer was paid another way. Until then nothing could record that, and the order
 * went on reading Overpaid for good. It is the off-Stripe twin of "Refund to card": up to
 * what the order shows as overpaid, off the paid amount, with a row of its own kind
 * ('overpayment_paid_back'). recordPaidBack does both.
 */
import type { Express, RequestHandler } from "express";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { CANCEL_MONEY_LOCK, gotCancelMoneyLock } from "./cancel-money-lock";
import { retailOrders, retailOrderRefunds } from "@shared/schema";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { recordEvent } from "./ops-events";
import { effectiveAmountPaid, OrderEditError, overpaidAmount } from "./retail-order-edits";
import { OVERPAYMENT_PAID_BACK_KIND, PAID_BACK_KIND, refundedOutsideBooks, type Op } from "./keg-deposits";

const cents = (n: number) => Math.round(n * 100);
const usd = (n: number) => `$${n.toFixed(2)}`;

type OrderMoney = Parameters<typeof effectiveAmountPaid>[0] & Parameters<typeof refundedOutsideBooks>[0];

/**
 * What is still held of a cancelled order's payment: what its books say it was paid, less
 * the refunds made in Stripe that the books never took in. 0 for an order that isn't
 * cancelled, whose money is its payment and not something to hand back.
 */
export function notRefundedOnCancelled(order: OrderMoney, ops: Op[]): number {
  if (order.status !== "cancelled") return 0;
  return Math.max(0, cents(effectiveAmountPaid(order)) - cents(refundedOutsideBooks(order, ops))) / 100;
}

/** The same for a page of orders, in one read: order id to what is not refunded, cancelled orders with something held only. */
export async function notRefundedByOrder(orders: Array<OrderMoney & { id: string }>): Promise<Map<string, number>> {
  const cancelled = orders.filter((o) => o.status === "cancelled" && effectiveAmountPaid(o) > 0);
  const held = new Map<string, number>();
  if (cancelled.length === 0) return held;
  const rows = await db
    .select({ orderId: retailOrderRefunds.orderId, kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount })
    .from(retailOrderRefunds)
    .where(inArray(retailOrderRefunds.orderId, cancelled.map((o) => o.id)));
  for (const o of cancelled) {
    const left = notRefundedOnCancelled(o, rows.filter((r) => r.orderId === o.id));
    if (left > 0) held.set(o.id, left);
  }
  return held;
}

/** One cancelled order's, read on its own. */
export async function notRefundedOnOrder(orderId: string): Promise<number> {
  const [order] = await db.select().from(retailOrders).where(eq(retailOrders.id, orderId));
  if (!order) return 0;
  return (await notRefundedByOrder([order])).get(order.id) ?? 0;
}

/**
 * "Cancel order with refund" found nothing to refund: Stripe shows the payment as refunded
 * in full already, or what is left of it is covered by what was handed back outside Stripe.
 * Either way none of it is held, and the cancelled order's paid amount is made to say so,
 * as it is when a cancellation's refund goes through (cancellationRefundMade,
 * server/refund-failures.ts): all that stays on the books is what they never took in, a
 * refund made in Stripe outside the app, which readers take off themselves.
 *
 * Usually this changes nothing. It matters where the books are behind Stripe: a refund made
 * in its dashboard whose notice never got here, or an order refunded and opened again
 * before cancelling wrote the paid amount down. Those would read as not refunded for good.
 */
export async function nothingLeftToRefund(orderId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [order] = await tx.select().from(retailOrders).where(eq(retailOrders.id, orderId)).for("update");
    if (!order || order.status !== "cancelled") return;
    const ops = await tx
      .select({ kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount })
      .from(retailOrderRefunds)
      .where(eq(retailOrderRefunds.orderId, orderId));
    const stays = refundedOutsideBooks(order, ops).toFixed(2);
    if (order.amountPaid != null && Number(order.amountPaid).toFixed(2) === stays) return;
    await tx.update(retailOrders).set({ amountPaid: stays, updatedAt: new Date() }).where(eq(retailOrders.id, orderId));
  });
}

/**
 * For "Record as paid back" on an order that reads Overpaid: what Stripe shows refunded on
 * it outside the app that the order's books have not taken in. Such a refund leaves the
 * order reading Overpaid (it may be a goodwill credit as easily as the difference, so staff
 * decide: server/refund-notices.ts). Recorded as paid back as well, it would be counted
 * twice: off what is kept, and again off a later cancellation's refund. The page says so
 * before an admin records anything. Order id to amount, for the orders that have some.
 */
export async function refundedInStripeOnOverpaid(orders: Array<OrderMoney & { id: string }>): Promise<Map<string, number>> {
  const overpaid = orders.filter((o) => o.status !== "cancelled" && overpaidAmount(o) > 0);
  const refunded = new Map<string, number>();
  if (overpaid.length === 0) return refunded;
  const rows = await db
    .select({ orderId: retailOrderRefunds.orderId, kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount })
    .from(retailOrderRefunds)
    .where(inArray(retailOrderRefunds.orderId, overpaid.map((o) => o.id)));
  for (const o of overpaid) {
    const outside = refundedOutsideBooks(o, rows.filter((r) => r.orderId === o.id));
    if (outside > 0) refunded.set(o.id, outside);
  }
  return refunded;
}

export type PaidBack = {
  orderNumber: string;
  /** What was recorded. */
  amount: number;
  /** What is still not refunded on a cancelled order afterwards, or still overpaid on any other. */
  left: number;
  /** The money was a cancelled order's payment. False: it was what an order showed as overpaid. */
  cancelled: boolean;
  /** This request had been recorded already: nothing was written again. */
  already: boolean;
};

/**
 * Record that money went back to the customer outside Stripe: cash, a check, any way the
 * site can't see. Nothing is refunded and nobody is emailed. The order's paid amount comes
 * down by it, and a row keeps the day, the amount and who recorded it, which the customer's
 * page lists with the refunds. Two kinds of money can be recorded:
 *
 * - on a cancelled order, what was taken for it and is still held, or part of it
 *   ('paid_back');
 * - on any other order, what it shows as overpaid, or part of it
 *   ('overpayment_paid_back'). That is the same figure "Refund to card" would send, read
 *   under the same lock, so the two can't both hand one overpayment back.
 *
 * Under the order's lock. `key` is the page's own for this one request (a uuid made when
 * its dialog opens): asked twice, by a second click or a retry, it is recorded once.
 * `amount` null means all of it.
 *
 * Refused while a refund is still on its way, the app's own or one made in Stripe: either
 * can still go through, and the customer would have the money twice. Refused as well while
 * the order is in the middle of being cancelled with a refund (server/cancel-money-lock.ts).
 */
export async function recordPaidBack(orderId: string, amount: number | null, key: string, byUserId: string | null): Promise<PaidBack> {
  const idempotencyKey = `paid-back:${orderId}:${key}`;
  const done = await db.transaction(async (tx): Promise<PaidBack> => {
    const [order] = await tx
      .select()
      .from(retailOrders)
      .where(and(eq(retailOrders.id, orderId), isNull(retailOrders.deletedAt)))
      .for("update");
    if (!order) throw new OrderEditError(404, "Order not found");
    const ops = await tx
      .select({ kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount, idempotencyKey: retailOrderRefunds.idempotencyKey })
      .from(retailOrderRefunds)
      .where(eq(retailOrderRefunds.orderId, orderId));
    const cancelled = order.status === "cancelled";
    // What can be recorded: a cancelled order's money still held, or what any other order
    // shows as overpaid.
    const held = cancelled ? notRefundedOnCancelled(order, ops) : Math.max(0, overpaidAmount(order));
    const mine = ops.find((op) => op.idempotencyKey === idempotencyKey);
    if (mine) return { orderNumber: order.orderNumber, amount: Number(mine.amount), left: held, cancelled: mine.kind === PAID_BACK_KIND, already: true };

    // A cancellation with a refund is in the middle of its work on this order: the refund
    // it is making is not on the record yet, so what reads as held may be on its way to
    // the card (server/cancel-money-lock.ts). Asked without waiting, and kept until this
    // record is written, so a cancellation that starts now reads it.
    const asked = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${CANCEL_MONEY_LOCK}), hashtext(${orderId})) AS free`);
    if (!gotCancelMoneyLock((asked.rows[0] as { free?: unknown } | undefined)?.free)) {
      throw new OrderEditError(409, "This order is being cancelled with a refund right now, so the money may be on its way to the card. Nothing was recorded. Look at the order again in a moment.");
    }

    if (ops.some((op) => op.status === "pending")) {
      throw new OrderEditError(409, "A refund is still on its way on this order, and it can still go through. Record this once that refund has gone through or failed.");
    }
    if (held <= 0) {
      throw new OrderEditError(409, cancelled
        ? "Nothing is recorded as still held on this order."
        : "Nothing shows as overpaid on this order, so there is nothing to record as paid back.");
    }
    const paidBack = amount ?? held;
    if (!(paidBack > 0)) throw new OrderEditError(400, "Enter the amount that was paid back.");
    if (cents(paidBack) > cents(held)) {
      throw new OrderEditError(400, cancelled ? `Only ${usd(held)} is still held on this order.` : `Only ${usd(held)} is overpaid on this order.`);
    }

    const now = new Date();
    const [written] = await tx
      .insert(retailOrderRefunds)
      .values({
        orderId,
        kind: cancelled ? PAID_BACK_KIND : OVERPAYMENT_PAID_BACK_KIND,
        amount: paidBack.toFixed(2),
        idempotencyKey,
        status: "done",
        createdByUserId: byUserId,
        completedAt: now,
      })
      .onConflictDoNothing({ target: retailOrderRefunds.idempotencyKey })
      .returning({ id: retailOrderRefunds.id });
    if (!written) return { orderNumber: order.orderNumber, amount: paidBack, left: held, cancelled, already: true };

    const day = now.toLocaleDateString("en-US", { timeZone: PICKUP_POLICY.timezone });
    const note = cancelled
      ? `${usd(paidBack)} recorded as paid back to the customer outside Stripe (${day})`
      : `Overpayment of ${usd(paidBack)} recorded as paid back to the customer outside Stripe (${day})`;
    await tx
      .update(retailOrders)
      .set({
        amountPaid: (Math.max(0, cents(effectiveAmountPaid(order)) - cents(paidBack)) / 100).toFixed(2),
        notes: `${order.notes ? order.notes + " — " : ""}${note}`,
        updatedAt: now,
      })
      .where(eq(retailOrders.id, orderId));
    return { orderNumber: order.orderNumber, amount: paidBack, left: (cents(held) - cents(paidBack)) / 100, cancelled, already: false };
  });
  if (!done.already) {
    void recordEvent({
      severity: "info",
      kind: "refund.paid_back",
      message: done.cancelled
        ? `${usd(done.amount)} on cancelled order ${done.orderNumber} recorded as paid back to the customer outside Stripe`
        : `Overpayment of ${usd(done.amount)} on order ${done.orderNumber} recorded as paid back to the customer outside Stripe`,
      detail: done.cancelled
        ? { byUserId, amount: done.amount, stillNotRefunded: done.left }
        : { byUserId, amount: done.amount, overpayment: true, stillOverpaid: done.left },
      ref: { type: "retail_order", id: orderId },
    });
  }
  return done;
}

export function registerCancelledOrderMoneyRoutes(app: Express, deps: { isAuthenticated: RequestHandler; isAdmin: RequestHandler }) {
  const { isAuthenticated, isAdmin } = deps;
  const body = z.object({
    // Dollars, to the cent. Left out: all that is held, or all that is overpaid.
    amount: z.number().positive().max(100000).refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6).optional(),
    key: z.string().uuid(),
  });

  // Recording money as handed back is money: an admin's (owner, 2026-12-10).
  app.post("/api/retail/orders/:id/paid-back", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const parsed = body.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ message: "Enter the amount that was paid back, in dollars and cents." });
      const actor = (req.originalUser || req.user)?.id ?? null;
      const done = await recordPaidBack(req.params.id, parsed.data.amount ?? null, parsed.data.key, actor);
      const still = done.cancelled ? "still not refunded" : "still overpaid";
      res.json({
        success: true,
        ...done,
        message: done.left > 0
          ? `${usd(done.amount)} recorded as paid back on #${done.orderNumber}. ${usd(done.left)} is ${still}.`
          : `${usd(done.amount)} recorded as paid back on #${done.orderNumber}.`,
      });
    } catch (e: any) {
      if (e instanceof OrderEditError) return res.status(e.status).json({ message: e.message });
      console.error("Paid back outside Stripe: couldn't record it:", e);
      res.status(500).json({ message: "Couldn't record that. Nothing was changed: try again." });
    }
  });
}
