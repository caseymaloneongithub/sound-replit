/**
 * Coupon codes for one-time retail orders (owner, 2026-12-07: "Can we add a coupon code for
 * retail sales? Only visible when a code is active."). These are the rules the server and
 * the pages share; the database side is server/retail-coupons.ts.
 *
 * - A code takes a percent or a dollar amount off the products in a one-time web order.
 *   Keg deposits, shipping and subscriptions are never discounted.
 * - Sales tax is charged on the products after the discount.
 * - A code is live when it is switched on, today is inside its dates (calendar days in the
 *   shop's zone), and it has uses left. The checkout shows the code box only while some code
 *   is live.
 */
import { PICKUP_POLICY } from "./pickup-policy";

export type CouponKind = "percent" | "amount";
export const COUPON_KINDS: CouponKind[] = ["percent", "amount"];

/** Codes are stored in capitals, 3 to 32 letters, digits, dashes or underscores. */
export const COUPON_CODE_PATTERN = /^[A-Z0-9_-]{3,32}$/;

/** Stripe won't take a card payment under 50 cents. */
export const MIN_CARD_CHARGE_CENTS = 50;

/** The shop's calendar decides when a code starts and ends. */
export const COUPON_TIME_ZONE = PICKUP_POLICY.timezone;

/** What a customer typed, the way codes are stored: no spaces, capitals. */
export function normalizeCouponCode(raw: string): string {
  return raw.trim().replace(/\s+/g, "").toUpperCase();
}

/**
 * Cents a code takes off the products: a percent rounded to the cent, a dollar amount, and
 * never more than the products cost.
 */
export function couponDiscountCents(kind: CouponKind | string, value: number, productsCents: number): number {
  if (!(productsCents > 0) || !(value > 0)) return 0;
  const off = kind === "percent" ? Math.round((productsCents * Math.min(value, 100)) / 100) : Math.round(value * 100);
  return Math.max(0, Math.min(off, productsCents));
}

/** "15% off", "$5 off", "$2.50 off". */
export function couponLabel(kind: CouponKind | string, value: number): string {
  if (kind === "percent") return `${Number.isInteger(value) ? value : value.toFixed(2).replace(/0$/, "")}% off`;
  return `$${Number.isInteger(value) ? value : value.toFixed(2)} off`;
}

export type CouponState = "live" | "off" | "scheduled" | "ended" | "used-up";

export const COUPON_STATE_LABELS: Record<CouponState, string> = {
  live: "Live",
  off: "Switched off",
  scheduled: "Not started",
  ended: "Ended",
  "used-up": "Used up",
};

/** Where a code stands today. `today` and the dates are YYYY-MM-DD in the shop's zone. */
export function couponState(
  c: { isActive: boolean; startsOn: string | null; endsOn: string | null; maxUses: number | null },
  uses: number,
  today: string,
): CouponState {
  if (!c.isActive) return "off";
  if (c.startsOn && today < c.startsOn) return "scheduled";
  if (c.endsOn && today > c.endsOn) return "ended";
  if (c.maxUses !== null && uses >= c.maxUses) return "used-up";
  return "live";
}
