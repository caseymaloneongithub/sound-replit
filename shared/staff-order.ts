/**
 * A retail order placed by staff and charged to the customer's card on file (owner,
 * 2026-12-03: "We want to be able to place it on their behalf and have it charge").
 *
 * The total is the website's own for a pickup order: the prices, Washington sales tax
 * on the prices, and keg deposits untaxed. The staff page works it out to show the
 * person about to charge, the server works it out again from the catalogue, and the
 * card is charged only when the two agree.
 */

import { formatInTimeZone } from "date-fns-tz";
import { PICKUP_POLICY } from "./pickup-policy";

/** Washington 6.5% + Seattle 3.85%, as charged at checkout. */
export const RETAIL_SALES_TAX_RATE = 0.1035;

export type StaffOrderTotals = { subtotalCents: number; taxCents: number; depositCents: number; totalCents: number };

/** In whole cents throughout, the way checkout rounds: each price to the cent, then tax on the subtotal. */
export function staffOrderTotals(lines: { price: string | number; deposit: string | number | null | undefined; quantity: number }[]): StaffOrderTotals {
  let subtotalCents = 0;
  let depositCents = 0;
  for (const line of lines) {
    subtotalCents += Math.round(Number(line.price) * 100) * line.quantity;
    depositCents += Math.round(Number(line.deposit ?? 0) * 100) * line.quantity;
  }
  const taxCents = Math.round(subtotalCents * RETAIL_SALES_TAX_RATE);
  return { subtotalCents, taxCents, depositCents, totalCents: subtotalCents + taxCents + depositCents };
}

export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** A card (or Stripe Link wallet) saved on the customer's account that a charge can go to. */
export type CardOnFile = { id: string; label: string; expires: string | null; isDefault: boolean };

/**
 * A charge that was started for a customer and whose outcome isn't known yet. While
 * there is one, that customer can't be charged again: it has to be checked first.
 * The server keeps it, so it is still there after a reload or on another device.
 */
export type UnsettledCharge = {
  attemptId: string;
  cents: number;
  card: string;
  startedAt: string; // an ISO instant
  staffName: string | null;
  /** What it was for: "2 × Mist - Twelve 12 oz cans". */
  summary: string;
};

/**
 * Why a charge didn't end in an order.
 *
 * Certain, nothing was charged: 'declined', 'needs-customer', 'not-charged' (it never
 * reached Stripe), 'no-card', 'total-changed', 'invalid'.
 *
 * Not known: 'uncertain' (Stripe gave no answer, so the card may or may not have been
 * charged), 'in-progress' (the request is still running) and 'unsettled-earlier' (an
 * earlier charge for this customer is one of those). None of these is ever answered by
 * starting a new charge: the attempt is checked, which only reads what Stripe has.
 */
export type StaffChargeProblem =
  | "declined"
  | "needs-customer"
  | "not-charged"
  | "uncertain"
  | "in-progress"
  | "unsettled-earlier"
  // Stripe still shows no payment after the wait. That doesn't prove the card wasn't
  // charged (review, 2026-12-07), so the charge stays open until an admin who has looked
  // in Stripe closes it by hand.
  | "needs-review"
  | "total-changed"
  | "no-card"
  | "invalid";

/** What staff are told about a charge that is still open, on the brewery's clock. */
export const unsettledMessage = (u: UnsettledCharge) =>
  `A charge of ${dollars(u.cents)} to ${u.card} for this customer, started ${formatInTimeZone(new Date(u.startedAt), PICKUP_POLICY.timezone, "EEE MMM d 'at' h:mm a")}${u.staffName ? ` by ${u.staffName}` : ""}, isn't confirmed yet (${u.summary}). It has to be checked before this customer is charged again.`;

/** The problems that leave a charge open: the page keeps it and offers Check again. */
export const leavesChargeOpen = (problem: StaffChargeProblem) =>
  problem === "uncertain" || problem === "in-progress" || problem === "unsettled-earlier" || problem === "needs-review";

export type StaffChargeFailure = {
  message: string;
  problem: StaffChargeProblem;
  totals?: StaffOrderTotals;
  /** With 'unsettled-earlier': the charge that has to be checked first. */
  earlier?: UnsettledCharge;
};
