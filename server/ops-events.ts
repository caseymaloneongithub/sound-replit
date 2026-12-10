/**
 * Operational events (owner, 2026-09-15: "events table and digest, super admin
 * consumption only").
 *
 * recordEvent() is called at the points that used to be a lone console line:
 * spam drops, receipts with nowhere to go, campaigns that gave up, refunds left
 * pending, webhook failures, billing runs. It never throws — an event write
 * failing must not break the thing it describes. 'alert' events are emailed to
 * super admins immediately; everything from the last day goes out in a digest
 * each morning. Reading the events is a super-admin page, nothing else.
 */
import cron from "node-cron";
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { opsEvents } from "@shared/schema";
import { storage } from "./storage";
import { PICKUP_POLICY } from "@shared/pickup-policy";

export type OpsSeverity = "info" | "warn" | "alert";

export type OpsEventInput = {
  severity: OpsSeverity;
  kind: string;
  message: string;
  detail?: Record<string, unknown>;
  ref?: { type: string; id: string };
};

const APP_URL = (process.env.APP_URL || "https://soundkombucha.com").replace(/\/+$/, "");

async function superAdminEmails(): Promise<string[]> {
  const admins = await storage.getUsersByRole("super_admin");
  return admins.map((u) => u.email).filter((e): e is string => !!e);
}

const eventRow = (input: OpsEventInput) => ({
  severity: input.severity,
  kind: input.kind,
  message: input.message.slice(0, 2000),
  detail: input.detail ?? null,
  refType: input.ref?.type ?? null,
  refId: input.ref?.id ?? null,
});

function emailAlert(id: string, input: OpsEventInput): void {
  void sendAlertEmail(id, input).catch((e) => console.error("[OPS] alert email failed:", e?.message));
}

/** Record an event. Alerts are also emailed at once. Never throws. */
export async function recordEvent(input: OpsEventInput): Promise<void> {
  try {
    const [row] = await db.insert(opsEvents).values(eventRow(input)).returning();
    if (input.severity === "alert") emailAlert(row.id, input);
  } catch (e: any) {
    console.error(`[OPS] could not record event ${input.kind}: ${e?.message}`);
  }
}

type EventTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Record an event as part of the caller's transaction, so it is written if what it
 * describes is written, and not otherwise. For a change whose event is the only way
 * anyone hears of it (a refund Stripe failed, server/refund-failures.ts): Stripe sends a
 * webhook again when its handler fails, and that only helps if the change and its event
 * can't come apart. Unlike recordEvent this throws, which fails the transaction.
 *
 * An alert's email can't be taken back by a rollback, so it isn't sent from in here:
 * call the function this returns once the transaction has committed.
 */
export async function recordEventInTransaction(tx: EventTransaction, input: OpsEventInput): Promise<() => void> {
  const [row] = await tx.insert(opsEvents).values(eventRow(input)).returning({ id: opsEvents.id });
  return () => {
    if (input.severity === "alert") emailAlert(row.id, input);
  };
}

async function sendAlertEmail(id: string, input: OpsEventInput): Promise<void> {
  const to = await superAdminEmails();
  if (to.length === 0) return;
  const { sendOpsEmail } = await import("./email");
  const detail = input.detail ? JSON.stringify(input.detail, null, 2) : "";
  await sendOpsEmail({
    to,
    subject: `[Alert] ${input.message.slice(0, 120)}`,
    heading: "Needs a look",
    lines: [
      `<strong>${escapeHtml(input.message)}</strong>`,
      `Kind: ${escapeHtml(input.kind)}`,
      detail ? `<pre style="white-space:pre-wrap;font-size:12px;background:#f5f5f5;padding:12px;border-radius:4px;">${escapeHtml(detail)}</pre>` : "",
      `<a href="${APP_URL}/admin/ops-events">Open the events page</a>`,
    ].filter(Boolean),
    text: `${input.message}\nKind: ${input.kind}\n${detail}\n\n${APP_URL}/admin/ops-events`,
  });
}

export type EventFilter = { since?: Date; severity?: OpsSeverity; openOnly?: boolean };
/** Keyset cursor: the id of the last row of the previous page (newest-first
 *  order). Its created_at is read back inside the query — the driver hands the
 *  app milliseconds while Postgres keeps microseconds, so a timestamp that made
 *  the round trip through JSON would skip rows sharing the same millisecond. */
export type EventCursor = string;

function filterConds(opts: EventFilter) {
  const conds = [];
  if (opts.since) conds.push(gte(opsEvents.createdAt, opts.since));
  if (opts.severity) conds.push(eq(opsEvents.severity, opts.severity));
  if (opts.openOnly) conds.push(isNull(opsEvents.acknowledgedAt));
  return conds;
}

/** One page, newest first. Pass the last row back as `before` for the next page. */
export async function listEvents(opts: EventFilter & { limit?: number; before?: EventCursor }) {
  const conds = filterConds(opts);
  if (opts.before) {
    conds.push(sql`(${opsEvents.createdAt}, ${opsEvents.id}) < (SELECT c.created_at, c.id FROM ops_events c WHERE c.id = ${opts.before})`);
  }
  return db
    .select()
    .from(opsEvents)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(opsEvents.createdAt), desc(opsEvents.id))
    .limit(Math.min(500, opts.limit ?? 200));
}

/** How many events match — the page shows this, not the size of the page it loaded. */
export async function countEvents(opts: EventFilter): Promise<number> {
  const conds = filterConds(opts);
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(opsEvents)
    .where(conds.length ? and(...conds) : undefined);
  return n;
}

export async function countOpenAlerts(): Promise<number> {
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(opsEvents)
    .where(and(eq(opsEvents.severity, "alert"), isNull(opsEvents.acknowledgedAt)));
  return n;
}

export async function acknowledgeEvent(id: string, userId: string): Promise<boolean> {
  const [row] = await db
    .update(opsEvents)
    .set({ acknowledgedAt: new Date(), acknowledgedByUserId: userId })
    .where(and(eq(opsEvents.id, id), isNull(opsEvents.acknowledgedAt)))
    .returning({ id: opsEvents.id });
  return !!row;
}

const DIGEST_SAMPLE = 8;

/** The last 24 hours, grouped by kind, as a super admin would want to read it.
 *  Counts and worst severity come from the WHOLE window (a burst of spam drops
 *  must not push a billing failure out of the digest); only the newest few
 *  messages per kind are quoted. */
export async function buildDigest(now = new Date()): Promise<{ subject: string; lines: string[]; text: string; total: number }> {
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const result = await db.execute(sql`
    SELECT kind, severity, message, rn, kind_count, worst, total FROM (
      SELECT kind, severity, message,
             row_number() OVER (PARTITION BY kind ORDER BY created_at DESC, id DESC) AS rn,
             count(*) OVER (PARTITION BY kind)::int AS kind_count,
             min(CASE severity WHEN 'alert' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END) OVER (PARTITION BY kind) AS worst,
             count(*) OVER ()::int AS total
      FROM ops_events
      WHERE created_at >= ${since}
    ) t
    WHERE rn <= ${DIGEST_SAMPLE}
    ORDER BY worst, kind_count DESC, kind, rn`);
  const rows = result.rows as Array<{ kind: string; severity: string; message: string; rn: number; kind_count: number; worst: number; total: number }>;
  const total = rows[0]?.total ?? 0;
  const openAlerts = await countOpenAlerts();

  const kinds: Array<{ kind: string; count: number; worst: number; sample: string[] }> = [];
  for (const r of rows) {
    const last = kinds[kinds.length - 1];
    if (last && last.kind === r.kind) last.sample.push(r.message);
    else kinds.push({ kind: r.kind, count: Number(r.kind_count), worst: Number(r.worst), sample: [r.message] });
  }

  const lines: string[] = [];
  const textLines: string[] = [];
  if (openAlerts > 0) {
    lines.push(`<strong style="color:#b45309;">${openAlerts} alert${openAlerts === 1 ? "" : "s"} still open</strong> — acknowledge them on the events page once handled.`);
    textLines.push(`${openAlerts} alert(s) still open.`);
  }
  for (const { kind, count, worst, sample } of kinds) {
    const tag = worst === 0 ? "ALERT" : worst === 1 ? "warn" : "info";
    const more = count - sample.length;
    lines.push(`<p style="margin:12px 0 4px;"><strong>${escapeHtml(kind)}</strong> — ${count} <span style="color:#6b7280;">(${tag})</span></p><ul style="margin:0;padding-left:18px;">${sample.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}${more > 0 ? `<li>… and ${more} more</li>` : ""}</ul>`);
    textLines.push(`${kind} — ${count} (${tag})`, ...sample.map((m) => `  - ${m}`), ...(more > 0 ? [`  … and ${more} more`] : []));
  }
  if (total === 0) {
    lines.push("A quiet day: nothing recorded in the last 24 hours.");
    textLines.push("A quiet day: nothing recorded in the last 24 hours.");
  }
  lines.push(`<a href="${APP_URL}/admin/ops-events">Open the events page</a>`);
  textLines.push("", `${APP_URL}/admin/ops-events`);
  const day = now.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: PICKUP_POLICY.timezone });
  return { subject: `Site digest — ${day}: ${total} event${total === 1 ? "" : "s"}${openAlerts ? `, ${openAlerts} open alert${openAlerts === 1 ? "" : "s"}` : ""}`, lines, text: textLines.join("\n"), total };
}

export async function sendDailyDigest(): Promise<void> {
  const to = await superAdminEmails();
  if (to.length === 0) return;
  const digest = await buildDigest();
  const { sendOpsEmail } = await import("./email");
  await sendOpsEmail({ to, subject: digest.subject, heading: "Yesterday on the site", lines: digest.lines, text: digest.text });
  console.log(`[OPS] digest sent to ${to.length} super admin(s): ${digest.total} events`);
}

/** 7:00 AM Pacific, every day. Gated by DISABLE_CRON in index.ts like the rest. */
export function startOpsDigestCron(): void {
  cron.schedule("0 7 * * *", () => {
    sendDailyDigest().catch((e) => console.error("[OPS] digest failed:", e?.message));
  }, { timezone: PICKUP_POLICY.timezone });
  console.log("[OPS] daily digest scheduled for 7:00 AM Pacific");
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
