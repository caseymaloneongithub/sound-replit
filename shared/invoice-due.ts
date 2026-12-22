/**
 * When a wholesale invoice is due, and whether it is overdue: one rule for every screen
 * and every email (review, 2026-12-22: "Wholesale overdue figures disagree between pages").
 *
 * Before this the Invoices page and the customer's own Orders page set the stored due
 * moment against the clock, so an invoice due today was already "0 days overdue" there and
 * counted in the Overdue figure, while the customer's page and the reminder emails counted
 * calendar days and called it due today. The same customer read as $2,300 overdue on one
 * page and $600 on the other.
 *
 * The rule: an invoice is due on a calendar day (pickedDay, shared/picked-day.ts) and is
 * overdue from the day after, by the brewery's calendar. On the day itself it is "due
 * today", which is what the reminder sent that morning says. Days are whole calendar days.
 */
import { breweryToday } from "./material-health";
import { pickedDay, ymdInWords } from "./picked-day";

type DueDate = Date | string | null | undefined;

/** The calendar day an invoice is due on, "YYYY-MM-DD". Null with no due date. */
export const invoiceDueDay = (dueDate: DueDate): string | null => pickedDay(dueDate);

const utcDay = (ymd: string) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));

/**
 * Whole calendar days from the due day to `today` (the brewery's, "YYYY-MM-DD"): positive
 * once overdue, 0 on the due day, negative before it. Null with no due date.
 */
export function daysPastDue(dueDate: DueDate, today: string = breweryToday()): number | null {
  const due = invoiceDueDay(dueDate);
  return due ? Math.round((utcDay(today) - utcDay(due)) / 86_400_000) : null;
}

/** Unpaid and past its due day. Not on the due day itself. */
export function isOverdue(invoice: { dueDate?: DueDate; paidAt?: unknown }, today: string = breweryToday()): boolean {
  return !invoice.paidAt && (daysPastDue(invoice.dueDate, today) ?? 0) > 0;
}

/** The due day in words, the same wherever it is read: "Dec 23, 2026". Null with no due date. */
export function dueDayInWords(dueDate: DueDate, pattern = "MMM d, yyyy"): string | null {
  const due = invoiceDueDay(dueDate);
  return due ? ymdInWords(due, pattern) : null;
}

const count = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/**
 * How an unpaid invoice stands against its due day, in the words every screen uses:
 * "3 days overdue", "Due today", "Due in 1 day". Null with no due date.
 */
export function dueStanding(dueDate: DueDate, today: string = breweryToday()): { days: number; label: string; overdue: boolean } | null {
  const days = daysPastDue(dueDate, today);
  if (days == null) return null;
  if (days > 0) return { days, label: `${count(days)} overdue`, overdue: true };
  return { days, label: days === 0 ? "Due today" : `Due in ${count(-days)}`, overdue: false };
}
