/**
 * Entering a whole count of materials at once (owner, 2026-12-03: "Add one-screen entry
 * for a materials count"), and what becomes of stock that moved between the counting
 * and the typing.
 *
 * A count is taken at one moment and typed in later. Recording it sets each material's
 * stock, so anything logged in between would be wiped: a batch brewed that afternoon, a
 * delivery received the next morning. So a count carries its own time, the page lists
 * what was recorded since, and each of those is either kept on top of the count (it
 * happened after the shelves were counted) or left to the count (the count already
 * reflects it). Stock becomes the count plus what is kept, and the difference written
 * to the ledger is still the real one: the count against what the system had at that
 * moment.
 *
 * The defaults lean toward less on the shelf, the safer mistake for a brewery:
 *   - a batch logged since the count is kept, since the floor checks batches off as
 *     they happen. One whose own day is before the count's was logged late, and isn't.
 *   - a delivery marked received since the count is not kept: deliveries are often
 *     marked late, and a count is what tends to remind someone.
 * Whoever types the count can turn any of them the other way.
 */
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { PICKUP_POLICY } from "./pickup-policy";

/** Something recorded after a count that moved material stock. */
export type StockMovement = {
  /** "batch:<production id>" or "delivery:<purchase-order receipt id>". */
  key: string;
  kind: "batch" | "delivery";
  /** When it was recorded: an ISO instant. */
  at: string;
  /** The recipe ("Brew:Sunbreak") or the supplier. */
  title: string;
  /** How much was made, for a batch: "150 gal". */
  detail: string | null;
  /** What it moved, signed: a batch's draw is negative, a delivery positive. */
  lines: { materialId: string; delta: number }[];
  /** Whether it stays on top of the count unless the person typing says otherwise. */
  keptByDefault: boolean;
  /** A batch whose own day is before the count's: logged late, so the count already reflects it. */
  lateLog: boolean;
};

/** A count or correction recorded for a material after the count being typed. */
export type Recount = { materialId: string; at: string; stockAfter: number };

export type MovementsSince = { since: string; movements: StockMovement[]; recounts: Recount[] };

/** One material's result when a count is saved. */
export type RecordedCount = {
  materialId: string;
  counted: number;
  /** What was kept on top of the count. */
  kept: number;
  stockBefore: number;
  stockAfter: number;
  /** stockAfter - stockBefore: the count against what the system had when it was taken. */
  delta: number;
};

/** The person's choice for a movement if they made one, else its default. */
export const isKept = (m: StockMovement, choices: Record<string, boolean>): boolean => choices[m.key] ?? m.keptByDefault;

/** Per material, the net of the movements kept on top of the count. */
export function keptByMaterial(movements: StockMovement[], choices: Record<string, boolean>): Map<string, number> {
  const kept = new Map<string, number>();
  for (const m of movements) {
    if (!isKept(m, choices)) continue;
    for (const line of m.lines) kept.set(line.materialId, (kept.get(line.materialId) ?? 0) + line.delta);
  }
  return kept;
}

/** How far back a count can be dated, and how far a device's clock may run ahead. */
export const COUNT_MAX_AGE_DAYS = 31;
export const COUNT_CLOCK_SLACK_MS = 10 * 60 * 1000;

// A count's day and time are the brewery's, whatever zone the person typing is in: the
// sheet was filled in on the brewery's clock.
const ZONE = PICKUP_POLICY.timezone;
/** "2026-12-08" and "08:00" at the brewery, as the instant they name; null when either is incomplete. */
export function breweryInstant(day: string, time: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const at = fromZonedTime(`${day}T${time}:00`, ZONE);
  return Number.isNaN(at.getTime()) ? null : at;
}
export const breweryDay = (at: Date): string => formatInTimeZone(at, ZONE, "yyyy-MM-dd");
export const breweryTime = (at: Date): string => formatInTimeZone(at, ZONE, "HH:mm");
/** "Tue Dec 8, 2:10 PM", on the brewery's clock. */
export const breweryWhen = (at: Date | string): string => formatInTimeZone(new Date(at), ZONE, "EEE MMM d, h:mm a");
