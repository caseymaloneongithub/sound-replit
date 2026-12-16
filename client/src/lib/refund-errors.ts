import { apiErrorMessage } from "@/lib/queryClient";
import { REFUND_NOT_CONFIRMED } from "@shared/refund-wording";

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
export function refundErrorToast(error: unknown): { title: string; description: string } {
  // apiRequest's errors read "409: {...}"; anything else never got an answer.
  const status = Number(/^(\d{3}): /.exec(String((error as any)?.message ?? ""))?.[1] ?? 0);
  if (status >= 400 && status < 500) {
    return { title: "Refund not finished", description: apiErrorMessage(error, "The refund was refused.") };
  }
  return { title: "Refund not confirmed", description: REFUND_NOT_CONFIRMED };
}
