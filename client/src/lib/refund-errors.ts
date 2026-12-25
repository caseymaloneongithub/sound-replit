import { apiErrorMessage } from "@/lib/queryClient";
import { REFUND_NOT_CONFIRMED } from "@shared/refund-wording";

/**
 * How long one of these stays up: long enough to read it slowly. An error's toast goes after
 * 8 seconds (use-toast), which is not enough for three sentences on what happened to a
 * customer's money and what to do about it. A short one keeps the 8 seconds, and any of them
 * can be closed sooner.
 */
const timeToRead = (text: string) => Math.min(40_000, Math.max(8_000, text.length * 90));

/**
 * What the red toast says when a refund request fails: the keg deposit, or the difference
 * after an edit.
 *
 * A refusal from the server (a 4xx) comes with its own sentence, which says what happened to
 * the money and what to do next. The heading over it says only that the refund wasn't
 * finished, because not every refusal means no money moved: one of them says Stripe took the
 * refund and the order couldn't be updated.
 *
 * Anything else leaves it unknown whether the refund was made: the server's own failure, or
 * no answer of its at all (the connection dropped, the server restarting, a gateway's error
 * page). The headings used to say the refund had failed there too, over the browser's
 * "Failed to fetch" or the raw error. Read that way, a refund that did go through gets made
 * a second time by hand, so both the heading and the sentence say it wasn't confirmed.
 */
export function refundErrorToast(error: unknown): { title: string; description: string; duration: number } {
  // apiRequest's errors read "409: {...}"; anything else never got an answer.
  const status = Number(/^(\d{3}): /.exec(String((error as any)?.message ?? ""))?.[1] ?? 0);
  if (status >= 400 && status < 500) {
    const description = apiErrorMessage(error, "The refund was refused.");
    return { title: "Refund not finished", description, duration: timeToRead(description) };
  }
  return { title: "Refund not confirmed", description: REFUND_NOT_CONFIRMED, duration: timeToRead(REFUND_NOT_CONFIRMED) };
}

/** Said when "Cancel order with refund" got no answer of the server's at all. */
const CANCEL_NOT_CONFIRMED =
  "The page got no answer, so it isn't known whether the order was cancelled or refunded. Look at the order. If it isn't cancelled, try again. If it is cancelled and reads \"Refund not confirmed\", use Check refund on it, which asks Stripe whether the refund was made. If it reads \"not refunded\", Site Events says why.";

/**
 * Said when the status box has cancelled an order that was paid for (owner's task,
 * 2026-12-22). The status box changes the status and nothing else, so the money is still
 * here, and the order reads as not refunded until it goes back. Nothing went wrong, so the
 * toast isn't red; it stays up long enough to read, where "Order updated" used to flash by.
 */
export function cancelledNotRefundedToast(amount: number): { title: string; description: string; duration: number } {
  const description =
    `The $${amount.toFixed(2)} taken for this order has not been refunded: the status box only changes the status. ` +
    "To refund it, move the order back to Pending and cancel it with the red button, which refunds the card, or refund the payment in Stripe. " +
    "If you pay the customer back another way, record it on the Cancelled tab.";
  return { title: "Order cancelled, not refunded", description, duration: timeToRead(description) };
}

/**
 * The same for "Cancel order with refund", which does two things: it cancels the order, then
 * refunds it. The order can end up cancelled with its refund not made, so the heading says
 * how the order stands and the sentence under it how the money does.
 *
 * - The server says the order was cancelled (orderCancelled) and how the refund stands
 *   (refund): its own sentence, under "not refunded" or "refund not confirmed".
 * - It refused before doing anything, or the cancelling itself failed: nothing changed.
 * - No answer of the server's: nothing is known, the order included.
 *
 * The heading used to be "Error" over the server's "Please manually issue refund in Stripe
 * Dashboard" and "Issue refund manually or retry this endpoint" (owner's task, 2026-12-16).
 */
export function cancelWithRefundErrorToast(error: unknown): { title: string; description: string; duration: number } {
  const text = String((error as any)?.message ?? "");
  const status = Number(/^(\d{3}): /.exec(text)?.[1] ?? 0);
  let body: any = null;
  try {
    body = JSON.parse(text.replace(/^\d{3}: /, ""));
  } catch {
    // Not the server's JSON: a dropped connection, or a gateway's page.
  }
  const said = typeof body?.message === "string" ? body.message : "";
  if (body?.orderCancelled === true && said) {
    return {
      title: body.refund === "unconfirmed" ? "Order cancelled, refund not confirmed" : "Order cancelled, not refunded",
      description: said,
      duration: timeToRead(said),
    };
  }
  if (body?.orderCancelled === false || (status >= 400 && status < 500)) {
    const description = said || apiErrorMessage(error, "The order wasn't cancelled.");
    return { title: "Nothing changed", description, duration: timeToRead(description) };
  }
  return { title: "Cancellation not confirmed", description: CANCEL_NOT_CONFIRMED, duration: timeToRead(CANCEL_NOT_CONFIRMED) };
}

/**
 * What "Check refund" found (a second review, 2026-12-24). An order cancelled with a refund
 * that was never confirmed is held as it is until Stripe has been asked, and this is the
 * answer: the server's own sentence, under a heading that says how the refund stands. Only
 * a refund Stripe failed is an error. That none was made is a finding the admin acts on, so
 * it stays up to be read and isn't red; "not known yet" changes nothing.
 */
export function checkRefundToast(answer: { outcome?: string; message?: string } | null | undefined): { title: string; description: string; duration: number; variant?: "destructive" } {
  const titles: Record<string, string> = {
    refunded: "Refund confirmed",
    failed: "Refund failed",
    not_made: "No refund was made",
    too_soon: "Not known yet",
    nothing_to_check: "Nothing to check",
  };
  const description = answer?.message || "The refund was checked.";
  return {
    title: titles[answer?.outcome ?? ""] ?? "Refund checked",
    description,
    duration: timeToRead(description),
    ...(answer?.outcome === "failed" ? { variant: "destructive" as const } : {}),
  };
}
