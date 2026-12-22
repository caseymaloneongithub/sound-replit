/**
 * One of the app's own retail refunds that Stripe is holding as pending because the
 * account's Stripe balance doesn't cover it (owner, 2026-12-22).
 *
 * Stripe pays a card refund out of the account's available balance. When that is short it
 * still accepts the refund, holds it as 'pending' with pending_reason 'insufficient_funds',
 * and sends it once the balance covers it; after 45 days short it fails the refund
 * (docs.stripe.com/refunds, read 2026-12-22). The app records a refund as made, and emails
 * the customer, the moment Stripe accepts it, so a held one reads as refunded here while the
 * customer has nothing yet. That is left as it is: holding the bookkeeping back would keep
 * the refund open on the order for days, and an order's edits wait on an open refund.
 *
 * What this adds is that someone hears of it: a Site Event (a warn, so it is in the next
 * morning's digest) that names the refund and says adding funds in Stripe releases it. Once
 * per refund, whoever sees it first: the call that made the refund, or Stripe's own notice
 * of it. When Stripe's notice says a held refund has gone through, a second event (info)
 * says so. One that fails instead is followed up as any failed refund is
 * (server/refund-failures.ts), and that alert says the balance stayed short.
 *
 * Neither function throws: a notice that can't be written must not fail the refund it is
 * about, nor the webhook that brought Stripe's word.
 *
 * Not covered: a refund pending for another reason (still processing, or its charge not
 * settled yet), which clears by itself; and a refund made in Stripe outside the app, whose
 * own pending state is kept on its row (server/refund-notices.ts).
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "./db";
import { opsEvents, retailOrders } from "@shared/schema";
import { recordEventInTransaction } from "./ops-events";

/** Stripe is holding one of the app's refunds until the account's balance covers it. */
export const REFUND_HELD_EVENT = "refund.app_pending";
/** A refund that was held has gone through. */
export const REFUND_SENT_EVENT = "refund.app_pending_cleared";

/** What Stripe gives as the reason for the hold. */
const SHORT_BALANCE = "insufficient_funds";

/** A refund as Stripe reports how it stands: in its answer to the request, its list, or an event. */
type Standing = { status?: string | null; pending_reason?: string | null };

/** Stripe accepted the refund and is holding it for want of balance. */
export const heldForBalance = (refund: Standing) => refund.status === "pending" && refund.pending_reason === SHORT_BALANCE;

/** Which of the app's refunds: a keg deposit, the difference after an edit, or a cancellation's. */
export type HeldRefundKind = "deposit" | "overpayment" | "cancellation";

const dollars = (n: number) => `$${n.toFixed(2)}`;

/** "the $30.00 keg deposit refund on RO-000123" */
function inWords(kind: string, amount: number, orderNumber: string): string {
  if (kind === "deposit") return `the ${dollars(amount)} keg deposit refund on ${orderNumber}`;
  if (kind === "cancellation") return `the ${dollars(amount)} refund for cancelling ${orderNumber}`;
  return `the ${dollars(amount)} refund of the difference on ${orderNumber}`;
}

/** An event of this kind about this Stripe refund. Read under the order's lock by both writers. */
const eventAbout = (kind: string, refundId: string) =>
  and(eq(opsEvents.kind, kind), sql`${opsEvents.detail}->>'stripeRefundId' = ${refundId}`);

export type HeldNotice =
  /** Written just now. */
  | "noticed"
  /** This refund's notice was written before. */
  | "already"
  /** No such order in this database. */
  | "unknown"
  /** It couldn't be written. Logged; the refund itself is not affected. */
  | "failed";

/**
 * Say in Site Events that Stripe is holding this refund. For a refund the site has already
 * recorded as made, which is what the notice says of it. Once per refund: the order's lock
 * keeps the call that made the refund and Stripe's notice of it from both writing.
 *
 * `customerEmailed`: the caller sent the refund email. Left out of the notice where the
 * order has no email address, or where the caller can't know.
 *
 * Should Stripe release a refund in the moment between its answer and this notice, its word
 * that the refund went through finds no notice to answer and this one stays as written.
 * A hold lasts until the balance changes, so that is a matter of seconds against hours.
 */
export async function refundHeldPending(o: {
  orderId: string;
  refundId: string;
  kind: HeldRefundKind;
  amount: number;
  customerEmailed?: boolean;
}): Promise<HeldNotice> {
  try {
    return await db.transaction(async (tx): Promise<HeldNotice> => {
      const [order] = await tx
        .select({ id: retailOrders.id, orderNumber: retailOrders.orderNumber, customerEmail: retailOrders.customerEmail })
        .from(retailOrders)
        .where(eq(retailOrders.id, o.orderId))
        .for("update");
      if (!order) return "unknown";
      const [seen] = await tx.select({ id: opsEvents.id }).from(opsEvents).where(eventAbout(REFUND_HELD_EVENT, o.refundId)).limit(1);
      if (seen) return "already";
      const emailed = !!o.customerEmailed && !!order.customerEmail;
      await recordEventInTransaction(tx, {
        severity: "warn",
        kind: REFUND_HELD_EVENT,
        message:
          `Stripe is holding ${inWords(o.kind, o.amount, order.orderNumber)} as pending: the Stripe balance doesn't cover it. ` +
          `The site has recorded it as refunded${emailed ? " and the customer was emailed that it went through" : ""}, ` +
          "but the money has not been sent to the card. Stripe sends it once the available balance covers it, so adding funds in Stripe releases it. " +
          "If the balance stays short for 45 days, Stripe fails the refund.",
        detail: {
          stripeRefundId: o.refundId,
          refundKind: o.kind,
          amount: o.amount,
          pendingReason: SHORT_BALANCE,
          customerEmailed: emailed,
        },
        ref: { type: "retail_order", id: order.id },
      });
      console.warn(`[REFUND] Stripe is holding ${o.kind} refund ${o.refundId} of ${dollars(o.amount)} on ${order.orderNumber} as pending: the Stripe balance doesn't cover it`);
      return "noticed";
    });
  } catch (e: any) {
    console.error(`[REFUND] Refund ${o.refundId} is held as pending by Stripe, and that couldn't be put in Site Events: ${e?.message}`);
    return "failed";
  }
}

export type SentNotice =
  /** Written just now. */
  | "noticed"
  /** The refund was never noticed as held, or hasn't gone through: nothing to say. */
  | "nothing"
  /** Said before. */
  | "already"
  /** It couldn't be written. Logged. */
  | "failed";

/**
 * Stripe's word that a refund has gone through. If it is one that was noticed as held, say
 * that it has now been sent, once. Every other refund, which is nearly all of them, is one
 * read and nothing written.
 */
export async function heldRefundWentThrough(refund: { id: string; status?: string | null }): Promise<SentNotice> {
  if (refund.status !== "succeeded") return "nothing";
  try {
    const [held] = await db
      .select({ orderId: opsEvents.refId, detail: opsEvents.detail })
      .from(opsEvents)
      .where(eventAbout(REFUND_HELD_EVENT, refund.id))
      .limit(1);
    if (!held?.orderId) return "nothing";
    const was = (held.detail ?? {}) as { refundKind?: string; amount?: number };
    return await db.transaction(async (tx): Promise<SentNotice> => {
      const [order] = await tx
        .select({ id: retailOrders.id, orderNumber: retailOrders.orderNumber })
        .from(retailOrders)
        .where(eq(retailOrders.id, held.orderId!))
        .for("update");
      if (!order) return "nothing";
      const [said] = await tx.select({ id: opsEvents.id }).from(opsEvents).where(eventAbout(REFUND_SENT_EVENT, refund.id)).limit(1);
      if (said) return "already";
      const amount = Number(was.amount ?? 0);
      const which = inWords(was.refundKind ?? "", amount, order.orderNumber);
      await recordEventInTransaction(tx, {
        severity: "info",
        kind: REFUND_SENT_EVENT,
        // "the $30.00 ..." opens the sentence.
        message: `${which.charAt(0).toUpperCase()}${which.slice(1)}, which Stripe was holding as pending, has gone through: Stripe has sent the money to the card.`,
        detail: { stripeRefundId: refund.id, refundKind: was.refundKind ?? null, amount },
        ref: { type: "retail_order", id: order.id },
      });
      console.log(`[REFUND] refund ${refund.id} of ${dollars(amount)} on ${order.orderNumber}, which Stripe was holding as pending, has gone through`);
      return "noticed";
    });
  } catch (e: any) {
    console.error(`[REFUND] Couldn't check whether refund ${refund.id}, now gone through, was one Stripe had been holding: ${e?.message}`);
    return "failed";
  }
}
