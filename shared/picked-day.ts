/**
 * A stored value that means a DAY someone picked (a pickup day, a delivery day, the day an
 * invoice is due), read back as that day: "YYYY-MM-DD".
 *
 * The site stores such a day as a moment: midnight on whatever device picked it, so a day
 * chosen in Arizona sits an hour before the same day chosen in Seattle in winter, and
 * reading every value as Pacific time would put it on the evening before. Midnight
 * anywhere in the US is on the hour between 04:00 and 10:00 UTC of that same date, and a
 * day sent as plain YYYY-MM-DD is stored as 00:00 UTC of that date. So a value on the hour
 * from 00:00 to 10:00 UTC is its UTC date. Anything else was stamped with the time of day
 * (an invoice due "30 days from now") and is read as Pacific time.
 *
 * One copy of the rule, for the server and the pages alike: the nightly sales export, the
 * customer pages, retail deliveries and the due day of a wholesale invoice all read a
 * picked day through here, so no two of them can put the same value on different days.
 */
import { formatInTimeZone } from "date-fns-tz";
import { PICKUP_POLICY } from "./pickup-policy";

export function pickedDay(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(at.getTime())) return null;
  const onTheHour = at.getUTCMinutes() === 0 && at.getUTCSeconds() === 0 && at.getUTCMilliseconds() === 0;
  return onTheHour && at.getUTCHours() <= 10
    ? at.toISOString().slice(0, 10)
    : formatInTimeZone(at, PICKUP_POLICY.timezone, "yyyy-MM-dd");
}

/** A YYYY-MM-DD day in words ("Dec 23, 2026"). Read at noon UTC, so no time zone moves it. */
export function ymdInWords(ymd: string, pattern = "MMM d, yyyy"): string {
  const at = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(at.getTime()) ? ymd : formatInTimeZone(at, "UTC", pattern);
}

/**
 * Midnight on this device of a YYYY-MM-DD day: what a calendar picker holds for that day.
 * A picker shown a stored moment instead would open on the day before for a day that was
 * picked an hour or two to the east.
 */
export function localMidnightOf(ymd: string): Date {
  return new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));
}
