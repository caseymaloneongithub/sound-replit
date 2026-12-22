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
