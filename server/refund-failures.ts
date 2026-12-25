/**
 * One of the app's own retail refunds that Stripe failed after accepting it.
 *
 * The app's refunds (a keg deposit, the difference after an edit, a cancellation) are
 * recorded, taken off what the order has been paid, and emailed to the customer the moment
 * Stripe accepts them. Stripe can still fail one afterwards: the card was closed, the bank
 * sent the money back, or the refund sat pending on a short Stripe balance for 45 days.
 * Stripe then returns the money to the account's balance and sends refund.failed (and
 * refund.updated). A refund canceled in the Stripe dashboard arrives the same way, as
 * 'canceled'. Until 2026-12-10 the webhook skipped the app's own refunds, so nothing
 * followed: the order and the customer's email both went on saying refunded.
 *
 * What happens now, once per refund, however often and in whatever order Stripe sends its
 * events:
 *
 * - A refund operation (runRetailRefund's 'deposit' and 'overpayment', traced by the
 *   operation id in the refund's metadata) is marked failed, and what settling it did to
 *   the order is undone under the same order lock: the amount goes back onto what the
 *   order has been paid, and a deposit is no longer stamped as returned. The order is then
 *   where it stood before the refund: a deposit held (Keg Deposits, where it can be handed
 *   back another way and recorded), or an overpayment (the order's summary, where it can be
 *   recorded as paid back another way). The operation's row is the exact
 *   record of what settling did, which is what makes undoing it safe. One that had not
 *   been settled yet changed nothing, so it is only closed as failed. Refunding the card
 *   again is not what the alert advises: in a test Stripe turned a second refund down at
 *   once (see cardAgain), which the refund routes report and which changes nothing.
 * - A cancellation's refund has no operation, and its order can't be un-cancelled (the
 *   stock went back on the shelf). The order is left cancelled. The refund has a row of
 *   its own, kind 'cancellation', written as made when Stripe accepted it
 *   (cancellationRefundMade): that row is marked failed, or written as failed where
 *   Stripe's word that it failed got here first. A failed row stays failed, which also
 *   keeps this to once. The order's paid amount, written down when it was cancelled and
 *   brought down when Stripe accepted the refund, goes back up, since the money is held
 *   again: the order then reads as not refunded (server/cancelled-order-money.ts).
 *
 * Either way the order gets a note saying the customer wasn't refunded, and Site Events an
 * alert (kind refund.app_failed) saying what to do. The operation or row, the order and
 * the event are written in one transaction, so a webhook that fails halfway leaves nothing
 * behind and Stripe's retry does all of it.
 *
 * Stripe's word usually comes by webhook (followUpAppRefund). It can also come in Stripe's
 * own answer to the call that is settling the refund, which then follows it up from there
 * (failOperationRefund, or failCancellationRefund for a cancellation) and reports the
 * refund as not made. Whichever gets here first does the work; the other finds it done.
 *
 * A cancellation's refund has one more row, before either of those: 'unconfirmed', written
 * with the cancellation and taken off when the refund goes on the record here, as made or
 * as failed. While it is there the order is held as it is (server/cancel-money-lock.ts).
 *
 * Not done here: the customer is not emailed that the refund failed (staff contact them,
 * the alert says so), and nothing is refunded again by itself.
 *
 * A refund that hasn't failed is also looked at from here, for one thing: whether Stripe is
 * holding it as pending on a short balance, which Site Events then says, and later that it
 * went through (heldOrSent; server/refund-pending.ts).
 */
import type Stripe from "stripe";
import { and, eq, lte } from "drizzle-orm";
import { db } from "./db";
import { CANCEL_REFUND_UNCONFIRMED } from "./cancel-money-lock";
import { refundedOutsideBooks } from "./keg-deposits";
import { retailOrderRefunds, retailOrders } from "@shared/schema";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { RECORD_OVERPAYMENT_PAID_BACK, RECORD_PAID_BACK } from "@shared/refund-wording";
import { recordEventInTransaction } from "./ops-events";
import { CANCEL_REFUND_METADATA_KEY, OPERATION_REFUND_METADATA_KEY } from "./refund-notices";
import { heldForBalance, heldRefundWentThrough, refundHeldPending } from "./refund-pending";

/**
 * A cancellation's refund on its order's record: 'done' from the moment Stripe accepts it,
 * 'failed' if Stripe fails it, then or later. Never pending. One row per Stripe refund.
 * Before Stripe's word is on the record there is a row with no refund id, 'unconfirmed'
 * (refundUnconfirmedOn, below).
 *
 * Until 2026-12-22 only a failed one had a row, so a refund that went through was nowhere
 * in the books: the customer's page listed no refund for a cancelled order and left it out
 * of what had been handed back (owner's task, that day).
 */
export const CANCELLATION_KIND = "cancellation";
/**
 * The row's key. Rows written before 2026-12-22 (failed ones only) carry
 * `cancel-refund-failed:<refund>`, so a refund's row is looked for by Stripe's refund id,
 * which both have.
 */
const cancellationKey = (refundId: string) => `cancel-refund:${refundId}`;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The row on an order that says its cancellation's refund was asked for and is not
 * confirmed (server/cancel-money-lock.ts, which says why it is there and what it holds).
 */
export const refundUnconfirmedOn = (orderId: string) => and(
  eq(retailOrderRefunds.orderId, orderId),
  eq(retailOrderRefunds.kind, CANCELLATION_KIND),
  eq(retailOrderRefunds.status, CANCEL_REFUND_UNCONFIRMED),
);

/**
 * A refund Stripe tells of by itself, in a notice or in its list, can be the refund of a
 * cancellation that asked for one no later than the refund was made, give or take the two
 * clocks. One order can be cancelled with a refund twice: its first refund failed, it was
 * opened again, and it was cancelled again a day or more later (inside a day Stripe hands
 * the first refund back to the same request, and makes no second). A late notice of the
 * first refund says nothing about the second.
 */
const CLOCKS_APART_MS = 5 * 60 * 1000;
export const canBeTheRefundOf = (askedAt: Date, refund: { created?: number | null }): boolean =>
  !refund.created || askedAt.getTime() <= refund.created * 1000 + CLOCKS_APART_MS;

/**
 * The refund's fate is on the order's record, so the row that said it wasn't known comes
 * off: in the transaction that put it there, under the order's lock.
 *
 * `reported` is a refund Stripe told of by itself, which settles only a cancellation it can
 * be the refund of (canBeTheRefundOf). Left out, the caller has Stripe's own answer to the
 * cancellation's request: whatever that says, nothing more is on its way.
 */
async function cancellationSettled(tx: Tx, orderId: string, reported?: { created?: number | null }): Promise<void> {
  await tx.delete(retailOrderRefunds).where(reported?.created
    ? and(refundUnconfirmedOn(orderId), lte(retailOrderRefunds.createdAt, new Date(reported.created * 1000 + CLOCKS_APART_MS)))
    : refundUnconfirmedOn(orderId));
}

/**
 * The cancel-with-refund route has Stripe's word that the cancellation made no refund:
 * Stripe turned it down, nothing was left to refund, or Stripe was never asked. Nothing is
 * on its way, so the order is no longer held for it. Never throws: where this can't be
 * written the row stays and the order stays held, which "Check refund" then ends.
 */
export async function noCancellationRefundMade(orderId: string): Promise<void> {
  try {
    await db.delete(retailOrderRefunds).where(refundUnconfirmedOn(orderId));
  } catch (e: any) {
    console.error(`[CANCEL ORDER] No refund was made for order ${orderId}, but its record still says one isn't confirmed: ${e?.message}`);
  }
}

export type RefundFollowUp =
  /** Not one of the app's refunds, or Stripe hasn't failed it: nothing to do. */
  | "nothing"
  /** The app's tag, but its operation or order isn't in this database (another copy of the site made it). */
  | "unknown"
  /** Followed up before: a repeated event, or the second of two events about one failure. */
  | "already"
  /** Recorded as failed, noted on the order and alerted, just now. */
  | "followed_up";

const dollars = (n: number) => `$${n.toFixed(2)}`;
const cents = (n: number) => Math.round(n * 100);
const brewDay = (at: Date) => at.toLocaleDateString("en-US", { timeZone: PICKUP_POLICY.timezone });

/** Stripe's two ways of saying the money never reached the customer. */
const neverArrived = (status: string | null) => status === "failed" || status === "canceled";

type Ending = { status: string | null; failure_reason?: string | null };

/** "failed at Stripe (expired or canceled card)" */
function howItEnded(refund: Ending): string {
  const reason = !refund.failure_reason ? ""
    : refund.failure_reason === "unknown" ? " (Stripe gave no reason)"
      : ` (${refund.failure_reason.replace(/_/g, " ")})`;
  return `${refund.status === "canceled" ? "was canceled in Stripe" : "failed at Stripe"}${reason}`;
}

type Reason = string | null | undefined;
/** The card itself is the reason: it can't take a refund any more. */
const cardIsGone = (reason: Reason) => reason === "expired_or_canceled_card" || reason === "lost_or_stolen_card";
/**
 * Why "refund it again" is not the advice. Tried in Stripe test mode on 2026-12-10: after a
 * refund failed, Stripe turned a second refund of that payment down at once ("A previous
 * attempt to refund charge ... to card ... failed"). Whether it does so after every kind of
 * failure isn't documented, so only a card that is gone is stated as certain.
 */
const cardAgain = (reason: Reason) =>
  cardIsGone(reason) ? "That card can't take a refund any more, so" : "Stripe may refuse another refund to that card: if it does,";
/** It sat pending on a short Stripe balance until Stripe gave up (45 days). */
const balanceWasShort = (reason: Reason) =>
  reason === "insufficient_funds" ? " Stripe's balance stayed too low to send it: add funds in Stripe before trying again." : "";

/** What staff do about a failed refund on an order that is cancelled, or was cancelled by it. */
function payCancelledOrder(amount: number, reason: Reason, lead: string): string {
  return (cardIsGone(reason)
    ? ` ${lead} and that card can't take a refund any more: pay the customer the ${dollars(amount)} another way.`
    : ` ${lead}, and the app can't refund it again: try the refund in the Stripe dashboard, and if Stripe refuses it, pay the customer the ${dollars(amount)} another way.`) +
    // Until it is recorded the order reads as not refunded (server/cancelled-order-money.ts).
    ` ${RECORD_PAID_BACK}` +
    balanceWasShort(reason);
}

/** Where a failed deposit or overpayment refund leaves its order, and what staff do next. */
function nextStep(o: { deposit: boolean; settled: boolean; cancelled: boolean; amount: number; reason: Reason }): string {
  if (o.cancelled) return payCancelledOrder(o.amount, o.reason, "The order is cancelled");
  if (o.deposit) {
    return (o.settled
      ? " The deposit is held again: it is back under Deposits held on Retail Orders, Keg Deposits."
      : " The deposit is still held: it is under Deposits held on Retail Orders, Keg Deposits.") +
      ` ${cardAgain(o.reason)} hand the deposit back another way and record it there.` +
      balanceWasShort(o.reason);
  }
  // Paid another way, the difference is on record only once an admin puts it there: until
  // then the order goes on showing it as overpaid (recordPaidBack,
  // server/cancelled-order-money.ts). Before 2026-12-22 nothing could record it, and the
  // alert said so.
  return (o.settled ? ` The order shows the ${dollars(o.amount)} as overpaid again.` : ` The order still shows the ${dollars(o.amount)} as overpaid.`) +
    ` ${cardAgain(o.reason)} pay the customer another way. ${RECORD_OVERPAYMENT_PAID_BACK}` +
    balanceWasShort(o.reason);
}

const paymentIntentOf = (refund: Pick<Stripe.Refund, "payment_intent">) =>
  typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id ?? null;

/**
 * Stripe's word on a refund: refund.created, refund.updated or refund.failed. Follows up
 * one of the app's own that Stripe has failed or canceled. Safe to call for every refund
 * event, any number of times.
 *
 * One thing is done for a refund that stands: a cancellation's refund is put on its order's
 * record if it isn't there. The cancel-with-refund route writes it the moment Stripe
 * answers, so this finds it written. It is for the times the route couldn't: Stripe's
 * answer never reached it (the admin was told the refund wasn't confirmed), or the server
 * stopped in between. Nobody is emailed from here: the route does that.
 */
export async function followUpAppRefund(refund: Stripe.Refund): Promise<RefundFollowUp> {
  const metadata = refund.metadata ?? {};
  const operationId = metadata[OPERATION_REFUND_METADATA_KEY];
  const cancelledOrderId = metadata[CANCEL_REFUND_METADATA_KEY];
  if (!neverArrived(refund.status)) {
    if (!operationId && cancelledOrderId) {
      const recorded = await cancellationRefundMade(cancelledOrderId, refund);
      if (recorded === "recorded") {
        console.log(`[REFUND] cancellation refund ${refund.id} of ${dollars(refund.amount / 100)} put on its order's record from Stripe's notice`);
      }
    }
    await heldOrSent(refund, operationId, cancelledOrderId);
    return "nothing";
  }
  if (operationId) return operationRefundFailed(operationId, refund);
  if (cancelledOrderId) return cancellationRefundFailed(cancelledOrderId, refund);
  return "nothing";
}

/**
 * One of the app's refunds that stands, as Stripe reports it. Two things are said in Site
 * Events from here (server/refund-pending.ts), and nothing else is done:
 *
 * - Stripe is holding it as pending because the account's balance doesn't cover it. Said
 *   only of a refund the books already show as made, which is what the notice says of it:
 *   a settled operation with this refund, or a cancellation's row. The call that made the
 *   refund says it too, from Stripe's own answer; whichever is first writes it. An operation
 *   still being settled is left to that call.
 * - A refund that was held has gone through.
 *
 * Never throws: Stripe's event is answered whether or not this could be written.
 */
async function heldOrSent(refund: Stripe.Refund, operationId: string | undefined, cancelledOrderId: string | undefined): Promise<void> {
  try {
    if (refund.status === "succeeded") {
      await heldRefundWentThrough(refund);
      return;
    }
    if (!heldForBalance(refund)) return;
    if (operationId) {
      const [op] = await db
        .select({
          orderId: retailOrderRefunds.orderId,
          kind: retailOrderRefunds.kind,
          status: retailOrderRefunds.status,
          amount: retailOrderRefunds.amount,
          stripeRefundId: retailOrderRefunds.stripeRefundId,
        })
        .from(retailOrderRefunds)
        .where(eq(retailOrderRefunds.id, operationId));
      if (!op || op.status !== "done" || op.stripeRefundId !== refund.id) return;
      if (op.kind !== "deposit" && op.kind !== "overpayment") return;
      // The call that settled it emailed the customer.
      await refundHeldPending({ orderId: op.orderId, refundId: refund.id, kind: op.kind, amount: Number(op.amount), customerEmailed: true });
      return;
    }
    if (cancelledOrderId) {
      const [row] = await db
        .select({ amount: retailOrderRefunds.amount, createdByUserId: retailOrderRefunds.createdByUserId })
        .from(retailOrderRefunds)
        .where(and(
          eq(retailOrderRefunds.orderId, cancelledOrderId),
          eq(retailOrderRefunds.kind, CANCELLATION_KIND),
          eq(retailOrderRefunds.stripeRefundId, refund.id),
          eq(retailOrderRefunds.status, "done"),
        ));
      if (!row) return;
      // The cancel route emails the customer once it has Stripe's answer, and puts its
      // admin's name on the row. A row written from Stripe's notice alone has no name yet,
      // and nothing says the customer was emailed.
      await refundHeldPending({
        orderId: cancelledOrderId,
        refundId: refund.id,
        kind: "cancellation",
        amount: Number(row.amount),
        customerEmailed: !!row.createdByUserId,
      });
    }
  } catch (e: any) {
    console.error(`[REFUND] Stripe's word on refund ${refund.id} (${refund.status}) couldn't be checked for a hold: ${e?.message}`);
  }
}

type Outcome = { result: RefundFollowUp; afterCommit?: () => void };

/** What following a failed refund up reads of it. */
type FailedRefund = { id: string; status: string | null; failure_reason?: string | null };

/**
 * The same follow-up for a caller that already knows whose refund it is: runRetailRefund,
 * when the refund Stripe hands back for an operation is one Stripe has failed or canceled
 * (an earlier attempt's, found again before Stripe's event about it was taken in). Does
 * nothing for a refund that hasn't failed, and nothing twice.
 */
export async function failOperationRefund(operationId: string, refund: FailedRefund): Promise<RefundFollowUp> {
  if (!neverArrived(refund.status)) return "nothing";
  return operationRefundFailed(operationId, refund);
}

/**
 * The same for the cancel-with-refund route, when the refund Stripe hands back for the
 * cancellation is one it has already failed, or one that was canceled (review, 2026-12-16:
 * the route answered "refunded" and emailed the customer). The route has emailed nobody at
 * that point and doesn't, and the alert says so. Does nothing for a refund that hasn't
 * failed, and nothing twice: Stripe's own event about the refund finds it followed up.
 * Should that event be taken in first, its alert reads as if the customer had been emailed;
 * it would have to get here before this server has read Stripe's answer to its own request.
 */
export async function failCancellationRefund(orderId: string, refund: Stripe.Refund): Promise<RefundFollowUp> {
  if (!neverArrived(refund.status)) return "nothing";
  return cancellationRefundFailed(orderId, refund, { atOnce: true });
}

/**
 * The same for "Check refund" (checkCancellationRefund, server/cancelled-order-money.ts),
 * which reads the refund in Stripe's list of the payment's refunds. Where the site had no
 * record of it, nobody was emailed that it went through, and the alert says so.
 */
export async function failCancellationRefundFound(orderId: string, refund: CancellationRefund): Promise<RefundFollowUp> {
  if (!neverArrived(refund.status)) return "nothing";
  return cancellationRefundFailed(orderId, refund, { byCheck: true });
}

async function operationRefundFailed(operationId: string, refund: FailedRefund): Promise<RefundFollowUp> {
  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    const [found] = await tx
      .select({ orderId: retailOrderRefunds.orderId })
      .from(retailOrderRefunds)
      .where(eq(retailOrderRefunds.id, operationId));
    if (!found) {
      console.warn(`[REFUND] Stripe refund ${refund.id} ${refund.status}: it names refund operation ${operationId}, which isn't in this database. Left alone.`);
      return { result: "unknown" };
    }
    // The order, then the operation: the order runRetailRefund locks them in. Whatever
    // that is doing to this refund has either committed or waits for this.
    const [order] = await tx.select().from(retailOrders).where(eq(retailOrders.id, found.orderId)).for("update");
    const [op] = await tx.select().from(retailOrderRefunds).where(eq(retailOrderRefunds.id, operationId)).for("update");
    if (!order || !op || (op.kind !== "deposit" && op.kind !== "overpayment")) return { result: "unknown" };
    // Followed up already. This is what keeps it to once: Stripe sends refund.failed and
    // refund.updated for one failure, repeats an event it got no answer to, and orders none of them.
    if (op.status === "failed") return { result: "already" };
    // Settled with another refund than the one that failed: that one is the operation's, and stands.
    if (op.stripeRefundId && op.stripeRefundId !== refund.id) {
      console.warn(`[REFUND] Stripe refund ${refund.id} ${refund.status}, but operation ${op.id} on ${order.orderNumber} was settled with ${op.stripeRefundId}. Left alone.`);
      return { result: "unknown" };
    }

    // 'done': the order was changed and the customer emailed. 'pending': Stripe failed it
    // before the app settled it (or the settling had failed and it was waiting to be
    // finished), so the order was never changed and nobody was emailed.
    const settled = op.status === "done";
    const amount = Number(op.amount);
    const deposit = op.kind === "deposit";
    const cancelled = order.status === "cancelled";
    const now = new Date();
    const how = howItEnded(refund);

    await tx
      .update(retailOrderRefunds)
      .set({ status: "failed", stripeRefundId: refund.id, completedAt: now })
      .where(eq(retailOrderRefunds.id, op.id));

    const patch: Partial<typeof retailOrders.$inferInsert> = { updatedAt: now };
    // Undo what settling did (runRetailRefund, step 3), and only that. A settled operation
    // always left the paid amount pinned; if it somehow isn't, there is nothing to add back to.
    // Settling took the amount off, never less: its floor at zero can't have applied to a
    // refund Stripe accepted, which is never more than the payment still holds.
    const paidRestored = settled && order.amountPaid != null;
    if (paidRestored) patch.amountPaid = ((cents(Number(order.amountPaid)) + cents(amount)) / 100).toFixed(2);
    if (settled && deposit) {
      patch.depositRefundedAt = null;
      patch.depositRefundedByUserId = null;
    }
    const noted = deposit
      ? `Keg deposit refund of ${dollars(amount)} ${how}; the customer wasn't refunded${settled && !cancelled ? " and the deposit is held again" : ""}`
      : `Refund of the ${dollars(amount)} difference ${how}; the customer wasn't refunded${settled && !cancelled ? ` and the ${dollars(amount)} counts as paid again` : ""}`;
    patch.notes = `${order.notes ? order.notes + " — " : ""}${noted} (${brewDay(now)})`;
    await tx.update(retailOrders).set(patch).where(eq(retailOrders.id, order.id));

    const emailed = settled && !!order.customerEmail;
    const emailAlert = await recordEventInTransaction(tx, {
      severity: "alert",
      kind: "refund.app_failed",
      message:
        `The ${dollars(amount)} ${deposit ? "keg deposit refund" : "refund of the difference"} on ${order.orderNumber} ${how}` +
        (settled
          ? emailed ? " after the customer was emailed that it went through." : " after it was recorded as refunded."
          : ". It hadn't been recorded as refunded yet, and the customer wasn't emailed.") +
        " The customer has not had the money back." +
        nextStep({ deposit, settled, cancelled, amount, reason: refund.failure_reason }) +
        (emailed ? " Contact the customer." : ""),
      detail: {
        operationId: op.id,
        refundKind: op.kind,
        amount,
        stripeRefundId: refund.id,
        status: refund.status,
        failureReason: refund.failure_reason ?? null,
        customerEmailed: emailed,
        undone: settled,
        paidRestored,
      },
      ref: { type: "retail_order", id: order.id },
    });
    return {
      result: "followed_up",
      afterCommit: () => {
        console.warn(`[REFUND] ${op.kind} refund ${refund.id} of ${dollars(amount)} on ${order.orderNumber} ${how}${settled ? "; the order was put back as it stood before the refund" : ""}`);
        emailAlert();
      },
    };
  });
  outcome.afterCommit?.();
  return outcome.result;
}

export type CancellationRefundRecorded =
  /** Not this database's to record: no such order here, or not cancelled, or on another payment. */
  | "unknown"
  /** On the order's record already, as made or as failed. */
  | "already"
  /** Written just now. */
  | "recorded";

/**
 * A cancellation's refund that Stripe has accepted goes on the order's record: a
 * 'cancellation' row, 'done', with what went back to the card and Stripe's refund id. Once
 * per refund, whoever gets here first: the cancel-with-refund route the moment Stripe
 * answers it, or Stripe's own notice of the refund (followUpAppRefund). The row is what the
 * customer's page lists under Refunds and counts as handed back.
 *
 * With the row goes what the cancelled order's stored paid amount says from then on (review,
 * 2026-12-22). An order edited before it was cancelled carries what it has been paid as a
 * stored figure, and cancelling changed only its status: the customer's page and the sales
 * export went on counting the money as kept after it had gone back. The refund is everything
 * left of the payment, so all that stays on the books is what they never took in, a refund
 * made in Stripe outside the app, which readers take off themselves (refundedOutsideBooks).
 * For nearly every order that is nothing. Cancelling writes the figure down for every order
 * paid through Stripe (2026-12-22: PAID_AS_CANCELLED in server/storage.ts). An order
 * cancelled before that has none and reads as nothing kept; it is left alone.
 *
 * All under the order's lock, and nothing at all once the refund has a row: it has been
 * recorded, or Stripe has failed it and the paid figure has been put back
 * (cancellationRefundFailed). The two can arrive in either order.
 *
 * `byUserId` is the admin who cancelled the order, where the caller knows. Stripe's notice
 * doesn't: if that wrote the row first, the route adds who it was.
 *
 * With the row, the word that the refund wasn't confirmed comes off the order
 * (cancellationSettled): the order is no longer held for it. `ownAnswer` is the route,
 * with Stripe's own answer to the cancellation's request.
 */
export async function cancellationRefundMade(
  orderId: string,
  refund: Pick<Stripe.Refund, "id" | "amount" | "payment_intent" | "created">,
  byUserId: string | null = null,
  o: { ownAnswer?: boolean } = {},
): Promise<CancellationRefundRecorded> {
  return db.transaction(async (tx): Promise<CancellationRefundRecorded> => {
    const [order] = await tx.select().from(retailOrders).where(eq(retailOrders.id, orderId)).for("update");
    // Another copy of the site (a test database) cancelled an order with this id, or the
    // order here isn't cancelled, or was paid by a different payment: not this database's
    // refund. The route cancels the order before it asks Stripe, so its own always passes.
    if (!order || order.status !== "cancelled" || !order.stripePaymentIntentId || order.stripePaymentIntentId !== paymentIntentOf(refund)) {
      return "unknown";
    }
    const ops = await tx
      .select({
        id: retailOrderRefunds.id,
        kind: retailOrderRefunds.kind,
        status: retailOrderRefunds.status,
        amount: retailOrderRefunds.amount,
        stripeRefundId: retailOrderRefunds.stripeRefundId,
        createdByUserId: retailOrderRefunds.createdByUserId,
      })
      .from(retailOrderRefunds)
      .where(eq(retailOrderRefunds.orderId, orderId));
    const row = ops.find((op) => op.kind === CANCELLATION_KIND && op.stripeRefundId === refund.id);
    if (row) {
      // On the record already. Where this is Stripe's own answer to the cancellation, it
      // still settles it: Stripe can hand an earlier refund back to the same request, and
      // then makes no other.
      if (o.ownAnswer) await cancellationSettled(tx, orderId);
      if (row.status === "done" && byUserId && !row.createdByUserId) {
        await tx.update(retailOrderRefunds).set({ createdByUserId: byUserId }).where(eq(retailOrderRefunds.id, row.id));
      }
      return "already";
    }
    const [written] = await tx
      .insert(retailOrderRefunds)
      .values({
        orderId: order.id,
        kind: CANCELLATION_KIND,
        amount: (refund.amount / 100).toFixed(2),
        idempotencyKey: cancellationKey(refund.id),
        stripeRefundId: refund.id,
        status: "done",
        createdByUserId: byUserId,
        // The day Stripe made the refund: its notice can come long after.
        completedAt: refund.created ? new Date(refund.created * 1000) : new Date(),
      })
      .onConflictDoNothing({ target: retailOrderRefunds.idempotencyKey })
      .returning({ id: retailOrderRefunds.id });
    if (!written) return "already";
    await cancellationSettled(tx, orderId, o.ownAnswer ? undefined : refund);
    if (order.amountPaid != null) {
      await tx
        .update(retailOrders)
        .set({ amountPaid: refundedOutsideBooks(order, ops).toFixed(2), updatedAt: new Date() })
        .where(eq(retailOrders.id, orderId));
    }
    return "recorded";
  });
}

/** What following a cancellation's failed refund up reads of it: Stripe's own object, or its line in Stripe's list. */
export type CancellationRefund = Pick<Stripe.Refund, "id" | "amount" | "payment_intent" | "created" | "status"> & { failure_reason?: string | null };

async function cancellationRefundFailed(orderId: string, refund: CancellationRefund, o: { atOnce?: boolean; byCheck?: boolean } = {}): Promise<RefundFollowUp> {
  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    const [order] = await tx.select().from(retailOrders).where(eq(retailOrders.id, orderId)).for("update");
    // Another copy of the site (a test database) cancelled an order with this id, or a
    // different payment: not this database's refund.
    if (!order || !order.stripePaymentIntentId || order.stripePaymentIntentId !== paymentIntentOf(refund)) {
      console.warn(`[REFUND] Stripe refund ${refund.id} ${refund.status}: it names order ${orderId} as cancelled, which this database doesn't have on that payment. Left alone.`);
      return { result: "unknown" };
    }
    const amount = refund.amount / 100;
    const now = new Date();
    // The refund's row. It was written as made when Stripe accepted the refund
    // (cancellationRefundMade) and becomes the failed one. With no row yet, Stripe's word
    // that it failed got here first, and the row is written as failed. Once per refund
    // either way: a failed row stays failed, and a second event waits on the order's lock
    // above, then finds it so.
    const [row] = await tx
      .select({ id: retailOrderRefunds.id, status: retailOrderRefunds.status })
      .from(retailOrderRefunds)
      .where(and(
        eq(retailOrderRefunds.orderId, order.id),
        eq(retailOrderRefunds.kind, CANCELLATION_KIND),
        eq(retailOrderRefunds.stripeRefundId, refund.id),
      ));
    // The word that the refund wasn't confirmed comes off the order with this
    // (cancellationSettled). The route has Stripe's own answer to its request (atOnce):
    // whatever is on the record already, nothing more is on its way.
    if (o.atOnce) await cancellationSettled(tx, order.id);
    if (row?.status === "failed") return { result: "already" };
    if (row) {
      await tx.update(retailOrderRefunds).set({ status: "failed", completedAt: now }).where(eq(retailOrderRefunds.id, row.id));
    } else {
      const [recorded] = await tx
        .insert(retailOrderRefunds)
        .values({
          orderId: order.id,
          kind: CANCELLATION_KIND,
          amount: amount.toFixed(2),
          idempotencyKey: cancellationKey(refund.id),
          stripeRefundId: refund.id,
          status: "failed",
          completedAt: now,
        })
        .onConflictDoNothing({ target: retailOrderRefunds.idempotencyKey })
        .returning({ id: retailOrderRefunds.id });
      if (!recorded) return { result: "already" };
      if (!o.atOnce) await cancellationSettled(tx, order.id, refund);
    }

    const how = howItEnded(refund);
    // The money is held again, and the order's paid amount says so: what the refund
    // carried, plus any refund made in Stripe that the books never took in. Cancelling
    // wrote the figure down and the refund brought it down when Stripe accepted it. Set
    // outright here, not added on, so it is right whether or not it had been brought down
    // yet: Stripe can fail a refund in its own answer, or by a webhook that gets here
    // before the route has.
    //
    // An order cancelled before cancelling wrote the figure down (2026-12-22) has none and
    // read as nothing kept. It gets one here the same way: it used to be left alone, and
    // the customer's page listed the failed refund beside an order with nothing held
    // (owner's task, 2026-12-22).
    const heldAgain = amount + refundedOutsideBooks(order, await tx
      .select({ kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount })
      .from(retailOrderRefunds)
      .where(eq(retailOrderRefunds.orderId, order.id)));
    await tx
      .update(retailOrders)
      .set({
        amountPaid: heldAgain.toFixed(2),
        notes: `${order.notes ? order.notes + " — " : ""}Cancellation refund of ${dollars(amount)} ${how}; the customer wasn't refunded (${brewDay(now)})`,
        updatedAt: now,
      })
      .where(eq(retailOrders.id, order.id));

    // The cancel-with-refund route emails the customer as soon as Stripe accepts the refund.
    // One that Stripe hands back already failed was never accepted: the route follows it up
    // from there (atOnce) and emails nobody. Nor was anybody emailed about one the site
    // had no record of until "Check refund" read it in Stripe's list (byCheck): the route
    // never had Stripe's answer.
    const unrecorded = !!o.byCheck && !row;
    const emailed = !o.atOnce && !unrecorded && !!order.customerEmail;
    const emailAlert = await recordEventInTransaction(tx, {
      severity: "alert",
      kind: "refund.app_failed",
      message:
        `The ${dollars(amount)} refund for cancelling ${order.orderNumber} ${how}` +
        (o.atOnce ? " as soon as it was asked for, so the customer wasn't emailed that it went through."
          : unrecorded ? ". The site had no record of this refund until Check refund asked Stripe, so the customer wasn't emailed that it went through."
            : emailed ? " after the customer was emailed that it went through." : ".") +
        " The customer has not had the money back." +
        payCancelledOrder(amount, refund.failure_reason, "The order stays cancelled") +
        (emailed ? " Contact the customer." : ""),
      detail: {
        refundKind: CANCELLATION_KIND,
        amount,
        stripeRefundId: refund.id,
        status: refund.status,
        failureReason: refund.failure_reason ?? null,
        customerEmailed: emailed,
        undone: false,
        // Whether the refund had been on the order's record as made.
        wasRecordedAsMade: !!row,
        ...(o.atOnce ? { failedAtOnce: true } : {}),
        ...(o.byCheck ? { foundByCheck: true } : {}),
      },
      ref: { type: "retail_order", id: order.id },
    });
    return {
      result: "followed_up",
      afterCommit: () => {
        console.warn(`[REFUND] cancellation refund ${refund.id} of ${dollars(amount)} on ${order.orderNumber} ${how}; the order stays cancelled`);
        emailAlert();
      },
    };
  });
  outcome.afterCommit?.();
  return outcome.result;
}
