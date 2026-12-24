/**
 * One thing at a time with a retail order that is being cancelled with a refund (review,
 * 2026-12-24).
 *
 * "Cancel order with refund" cancels the order, then asks Stripe for the refund, and puts
 * the refund on the order's record only once Stripe has accepted it. For those seconds the
 * order is cancelled with its whole payment reading as not refunded, and two things could
 * come in between (both reproduced on a copy of the test database):
 *
 * - "Record as paid back" took the money: $80 recorded as paid back by hand while the same
 *   $80 was on its way to the card, $160 handed back against $80 paid. The cancellation
 *   reads what was handed back outside Stripe just before it asks, and that read was final
 *   only while nothing could be recorded on a cancelled order.
 * - An admin's page still showing the order as open marked it fulfilled. The refund then
 *   went to the card and was never put on the record, since the order was no longer a
 *   cancelled one: fulfilled, stock off the shelf, reading as paid in full, and refunded.
 *
 * So the cancellation holds this lock from before that read until its refund is on the
 * record, or answered as not made. Recording money as paid back (recordPaidBack,
 * server/cancelled-order-money.ts) and any change of the order's status
 * (updateRetailOrderStatus, server/storage.ts) ask for it without waiting: while a
 * cancellation holds it they are refused, and nothing is written.
 *
 * It is a transaction's lock (pg_advisory_xact_lock), held in a transaction of its own on
 * a connection of its own. It goes when that transaction ends, however it ends, and a
 * connection the database drops gives it up as well. A session's lock could be left behind
 * on a pooled connection.
 *
 * Those who ask without waiting take their order's row lock first. Two of them at once then
 * wait for each other on the row, as they always have, and neither finds the other's hold
 * here and reads it as a cancellation.
 *
 * Not covered, as before: a refund Stripe never answered about. The order is then
 * cancelled and reads as not refunded, the admin is told the refund isn't confirmed and
 * to look at the payment in Stripe, and the lock is let go with that answer.
 */
import type { createPool } from "./db-pool";

/** The first of the lock's two keys. The second is the order's id. */
export const CANCEL_MONEY_LOCK = "retail_cancel_money";

/** Hold an order's cancellation money. Resolves once it is held, with what lets it go again. */
export async function holdCancellationMoney(pool: ReturnType<typeof createPool>, orderId: string): Promise<() => Promise<void>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [CANCEL_MONEY_LOCK, orderId]);
  } catch (e) {
    client.release(true);
    throw e;
  }
  let held = true;
  return async () => {
    if (!held) return;
    held = false;
    try {
      await client.query("COMMIT");
      client.release();
    } catch (e: any) {
      // Closing the connection ends its transaction, and the lock goes with it.
      console.error("[CANCEL ORDER] The hold on a cancellation's money was let go by closing its connection:", e?.message);
      client.release(true);
    }
  };
}

/**
 * What the database answered a try for the lock with: true when this transaction has it
 * now. Every form a driver hands "true" back in counts (db-pool.ts, parseBoolean): read as
 * "no", a lock that was had would refuse every status change and every pay-back.
 */
export const gotCancelMoneyLock = (answer: unknown): boolean =>
  answer === true || answer === "t" || answer === "true" || answer === 1;

/**
 * For a transaction on a connection of its own that holds the order's row already: false
 * while a cancellation with a refund is in the middle of its work on the order. When true,
 * this transaction holds the lock until it ends, so a cancellation that starts now waits
 * for it and reads what it wrote.
 */
export async function cancellationMoneyIsFree(
  client: { query: (text: string, values?: any[]) => Promise<{ rows: any[] }> },
  orderId: string,
): Promise<boolean> {
  const { rows } = await client.query("SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS free", [CANCEL_MONEY_LOCK, orderId]);
  return gotCancelMoneyLock(rows[0]?.free);
}
