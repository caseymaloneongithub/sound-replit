/**
 * A retail order placed by staff and charged to the customer's card on file (owner,
 * 2026-12-03: "We want to be able to place it on their behalf and have it charge").
 *
 * The total is the website's own for a pickup order: the prices, Washington sales tax
 * on the prices, and keg deposits untaxed. The staff page works it out to show the
 * person about to charge, the server works it out again from the catalogue, and the
 * card is charged only when the two agree.
 */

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
 * Why a charge didn't end in an order. The first two are certain: nothing was charged.
 * 'uncertain' is the one to be careful with: Stripe gave no answer, so the card may or
 * may not have been charged, and the same attempt is asked about again, never a new one.
 */
export type StaffChargeProblem =
  | "declined"
  | "needs-customer"
  | "uncertain"
  | "in-progress"
  | "total-changed"
  | "no-card"
  | "invalid";

export type StaffChargeFailure = { message: string; problem: StaffChargeProblem; totals?: StaffOrderTotals };
