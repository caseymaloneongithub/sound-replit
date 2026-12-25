/**
 * Said when it isn't known whether a refund was made. The server says it when something
 * goes wrong while Stripe is being asked (refundFailureAnswer, server/retail-order-edits.ts),
 * and the page says it when no answer of the server's comes back at all (refundErrorToast,
 * client/src/lib/refund-errors.ts). One sentence for both, kept here so they stay the same.
 *
 * Trying again is safe in each of those cases. A refund left half done is picked up and
 * finished under the same Stripe key, so Stripe hands back the same refund, and one that was
 * in fact finished is refused as already made. A refund made by hand instead could pay the
 * customer a second time.
 */
export const REFUND_NOT_CONFIRMED =
  "This refund wasn't confirmed, so it may or may not have gone through. Try again: that finishes the same refund and can't pay it twice. If it keeps failing, check the payment in Stripe before refunding any other way.";

/**
 * Said after "pay the customer another way", wherever the site says that of a cancelled
 * order: in the answer to the admin and in the alert kept in Site Events. The order reads as
 * not refunded until the money going back is on record, and a payment made outside Stripe
 * is only on record once an admin puts it there (server/cancelled-order-money.ts).
 */
export const RECORD_PAID_BACK = "Then record it on the order, under Retail Orders, Cancelled.";

/**
 * The same for an order that isn't cancelled, where the money is what the order shows as
 * overpaid: the difference after an edit, which the card couldn't take back. The order goes
 * on reading Overpaid until that is on record (recordPaidBack, server/cancelled-order-money.ts).
 * It names no tab: the order may be open or fulfilled by then.
 */
export const RECORD_OVERPAYMENT_PAID_BACK =
  "Then record it on the order: under Retail Orders, open the order and use Record as paid back, under Overpaid.";

/**
 * Said wherever the site says a cancellation's refund was not confirmed: in the answer to
 * the admin, in the alert kept in Site Events, and where recording a pay-back or changing
 * the order is refused meanwhile. Until Stripe has been asked, the site doesn't know
 * whether the money went back, so the order is held as it is (server/cancel-money-lock.ts)
 * and this is the way on.
 */
export const CHECK_REFUND = 'Use "Check refund" on the order, under Retail Orders, Cancelled: it asks Stripe whether the refund was made.';
