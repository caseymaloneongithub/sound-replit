/**
 * Overdue wholesale invoice reminders (owner, 2026-10-07: "due today, 7 days
 * overdue, 2 weeks, 3 weeks, ..." — then every week until it's paid).
 *
 * One email per stage per invoice, checked once a day. Each invoice remembers
 * the stage of its last reminder, so a day the job missed (server down) sends
 * only the latest stage due, never the ones in between, and a restart can't
 * send a stage twice. Accounts can switch reminders off (payment_reminders).
 */
import cron from "node-cron";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { formatInTimeZone } from "date-fns-tz";
import { wholesaleOrders, type WholesaleOrder } from "@shared/schema";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { breweryToday } from "@shared/material-health";
import { daysPastDue, invoiceDueDay } from "@shared/invoice-due";
import { sendInvoiceReminderEmail, overdueWording } from "./email";
import { wholesaleOrderRecipients } from "./wholesale-recipients";
import { wholesalePayLink } from "./wholesale-pay-link";
import { recordEvent } from "./ops-events";

const DAY_MS = 24 * 60 * 60 * 1000;
/** When the daily run happens, on the brewery's clock: after the morning digest. */
const RUN_AT = { hour: 9, minute: 30 };

/** The reminder an invoice this many days overdue is on: due today (0), then
 *  a week (7), two (14), three (21) and every week after. Null before it's due. */
export function reminderStageFor(daysOverdue: number): number | null {
  if (daysOverdue < 0) return null;
  return daysOverdue < 7 ? 0 : 7 * Math.floor(daysOverdue / 7);
}

const utcDay = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));

/**
 * Whole calendar days from the day an invoice is due to `today` ("YYYY-MM-DD"). The due
 * day is read by the one rule every screen and the invoice itself go by
 * (shared/invoice-due.ts; review, 2026-12-22). Reading the stored moment as Pacific time
 * put a day picked an hour to the east on the evening before: the reminder called an
 * invoice "due today" on the day before the one its own PDF names.
 */
export function daysOverdueOn(dueDate: Date, today: string): number {
  return daysPastDue(dueDate, today) ?? 0;
}

/** What the reminders read of an invoice. */
type RemindedInvoice = Pick<WholesaleOrder, 'dueDate' | 'invoiceSentAt' | 'paidAt' | 'status' | 'paymentInitiatedAt' | 'paymentFailedAt' | 'paymentReminderStage' | 'paymentReminderDueDate'>;

/**
 * Whether the reminders follow an invoice at all. Only one that was emailed, is unpaid
 * and has a due date can be overdue; a bank debit already on its way needs no nudge.
 */
export function remindersFollow(order: RemindedInvoice): boolean {
  if (!order.dueDate || !order.invoiceSentAt || order.paidAt || order.status === 'cancelled') return false;
  if (order.paymentInitiatedAt && !order.paymentFailedAt) return false;
  return true;
}

/** The stage of the last reminder sent for the invoice's present due date, -1 when none was. */
function lastStageSent(order: RemindedInvoice, dueDate: Date): number {
  // The last stage counts only against the due date it was sent for: a new due
  // date starts the schedule over (review, 2026-10-07).
  const sameDueDate = order.paymentReminderDueDate != null && new Date(order.paymentReminderDueDate).getTime() === dueDate.getTime();
  return sameDueDate ? (order.paymentReminderStage ?? -1) : -1;
}

/** The reminder an invoice is due on `today` ("YYYY-MM-DD"), or null when it is due none. */
export function reminderDueOn(order: RemindedInvoice, today: string): { stage: number; days: number; dueDate: Date } | null {
  if (!remindersFollow(order)) return null;
  const dueDate = new Date(order.dueDate!);
  const days = daysOverdueOn(dueDate, today);
  const stage = reminderStageFor(days);
  if (stage === null) return null;
  if (lastStageSent(order, dueDate) >= stage) return null;
  return { stage, days, dueDate };
}

/** The brewery day of the next run: today until the run's time of day, tomorrow from then on. */
function nextRunDay(now: Date): string {
  const today = breweryToday(now);
  const [hour, minute] = formatInTimeZone(now, PICKUP_POLICY.timezone, 'HH:mm').split(':').map(Number);
  const runIsAhead = hour * 60 + minute < RUN_AT.hour * 60 + RUN_AT.minute;
  return runIsAhead ? today : new Date(utcDay(today) + DAY_MS).toISOString().slice(0, 10);
}

/**
 * The day the next reminder for an invoice goes out if nothing about it changes, and
 * whether that is the very next run. Null when the reminders don't follow it. A deleted
 * order is skipped by every run and taken up again once it is put back, which is why
 * putting one back asks this first (server/wholesale-deleted-orders.ts).
 */
export function nextReminder(order: RemindedInvoice, now: Date = new Date()): { day: string; atNextRun: boolean } | null {
  if (!remindersFollow(order)) return null;
  const firstRun = nextRunDay(now);
  const dueDate = new Date(order.dueDate!);
  // Stages are 0 on the due day and 7, 14, 21... days after it. The next one is the first
  // above the last sent, and it is due from its own day on: so the reminder goes out on
  // that day, or at the next run when that day has already passed.
  const last = lastStageSent(order, dueDate);
  const daysOverdue = last < 0 ? 0 : 7 * (Math.floor(last / 7) + 1);
  const earliest = new Date(utcDay(invoiceDueDay(dueDate) ?? breweryToday(dueDate)) + daysOverdue * DAY_MS).toISOString().slice(0, 10);
  const day = earliest > firstRun ? earliest : firstRun;
  return { day, atNextRun: day === firstRun };
}

export async function sendInvoiceReminders(now: Date = new Date()): Promise<{ sent: string[]; skipped: number }> {
  const today = breweryToday(now);
  const { orders } = await storage.getWholesaleOrders();
  const sent: string[] = [];
  let skipped = 0;

  for (const order of orders) {
    const due = reminderDueOn(order, today);
    if (!due) continue;
    const { stage, days, dueDate } = due;

    try {
      const customer = await storage.getWholesaleCustomer(order.customerId);
      if (!customer || customer.paymentReminders === false) {
        skipped++;
        continue;
      }
      const recipients = await wholesaleOrderRecipients(customer.id, order.locationId, order.contactEmail, order.contactEmailChosen);
      if (recipients.to.length === 0) {
        console.warn(`[INVOICE REMINDERS] ${order.invoiceNumber}: no address to send to (${recipients.label})`);
        skipped++;
        continue;
      }
      const canPayOnline = customer.allowOnlinePayment !== false || customer.allowCardPayment !== false;
      // The stage is for not repeating; the customer reads the real count — a
      // first run that was late says "3 days overdue", never "due today".
      await sendInvoiceReminderEmail({
        to: recipients.to,
        businessName: customer.businessName,
        invoiceNumber: order.invoiceNumber,
        poNumber: order.poNumber ?? null,
        amount: Number(order.totalAmount),
        dueDate,
        daysOverdue: days,
        paymentUrl: canPayOnline ? wholesalePayLink(order.id) : null,
      });
      await db
        .update(wholesaleOrders)
        .set({ paymentReminderStage: stage, paymentReminderAt: now, paymentReminderDueDate: dueDate })
        .where(eq(wholesaleOrders.id, order.id));
      sent.push(`${order.invoiceNumber} (${overdueWording(days)})`);
    } catch (error) {
      console.error(`[INVOICE REMINDERS] ${order.invoiceNumber} failed:`, error);
    }
  }

  if (sent.length) {
    void recordEvent({ severity: 'info', kind: 'invoice.reminders', message: `Invoice reminders sent: ${sent.join(', ')}` });
  }
  console.log(`[INVOICE REMINDERS] ${today}: ${sent.length} sent, ${skipped} skipped`);
  return { sent, skipped };
}

/** Daily at 9:30 AM Pacific — after the morning digest, on the brewery's clock. */
export function startInvoiceReminderCron() {
  console.log('[INVOICE REMINDERS] Scheduling daily check for 9:30 AM Pacific');
  cron.schedule(`${RUN_AT.minute} ${RUN_AT.hour} * * *`, async () => {
    try {
      await sendInvoiceReminders();
    } catch (error) {
      console.error('[INVOICE REMINDERS] run failed:', error);
    }
  }, { timezone: PICKUP_POLICY.timezone });
}
