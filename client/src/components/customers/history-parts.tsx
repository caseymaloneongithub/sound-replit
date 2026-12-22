/**
 * What the two customer pages share: how a day and an amount are written, the summary
 * cards at the top, and an order's lines.
 *
 * Every day on these pages arrives as "YYYY-MM-DD", already the brewery's calendar day
 * (shared/customer-history.ts). It is only ever written out here, never passed through a
 * clock, so the page reads the same wherever it is opened.
 */
import type { ReactNode } from "react";
import { format } from "date-fns";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { HistoryLine } from "@shared/customer-history";

/** "2026-12-21" as "Dec 21, 2026". */
export function showDay(ymd: string | null | undefined): string {
  if (!ymd) return "";
  return format(new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10))), "MMM d, yyyy");
}

export const dollars = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** "1 order", "3 orders". */
export const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** How long ago a day was: "today", "yesterday", "12 days ago". */
export const ago = (days: number) => (days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`);

/** "6 × Mist (Case of 12), 2 × Sunbreak (Keg)". */
export const linesInWords = (lines: Array<{ name: string; quantity: number }>) =>
  lines.map((l) => `${l.quantity} × ${l.name}`).join(", ");

const TONES = {
  plain: "",
  good: "text-green-600 dark:text-green-500",
  bad: "text-destructive",
  quiet: "text-muted-foreground",
};

/** One figure at the top of the page, with what it counts written under it. */
export function SummaryCard({
  title,
  value,
  tone = "plain",
  children,
  testId,
}: {
  title: string;
  value: ReactNode;
  tone?: keyof typeof TONES;
  /** Lines of small print under the figure. */
  children?: ReactNode;
  testId: string;
}) {
  return (
    <Card data-testid={testId}>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className={cn("text-2xl font-bold tabular-nums", TONES[tone])} data-testid={`${testId}-value`}>{value}</div>
        {children && <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">{children}</div>}
      </CardContent>
    </Card>
  );
}

/** What an order was made of: its lines, then whatever was added or taken off, then the total. */
export function OrderLines({
  lines,
  extras = [],
  total,
  totalLabel = "Total",
}: {
  lines: HistoryLine[];
  /** Fees, credits, tax, a deposit: signed, shown only when not zero. */
  extras?: Array<{ label: string; amount: number }>;
  total: number;
  totalLabel?: string;
}) {
  const shownExtras = extras.filter((e) => Math.abs(e.amount) > 0.004);
  return (
    <table className="w-full max-w-2xl text-sm">
      <tbody>
        {lines.length === 0 && (
          <tr>
            <td colSpan={3} className="py-1 text-muted-foreground">No lines on file for this order.</td>
          </tr>
        )}
        {lines.map((line, i) => (
          <tr key={`${line.name}-${i}`}>
            <td className="py-0.5 pr-4">
              <span className="tabular-nums">{line.quantity}</span> × {line.name}
            </td>
            <td className="py-0.5 pr-4 text-right tabular-nums text-muted-foreground">{dollars(line.unitPrice)} each</td>
            <td className="py-0.5 text-right tabular-nums">{dollars(line.quantity * line.unitPrice)}</td>
          </tr>
        ))}
        {shownExtras.map((extra, i) => (
          <tr key={`${extra.label}-${i}`} className="text-muted-foreground">
            <td className="py-0.5 pr-4" colSpan={2}>{extra.label}</td>
            <td className="py-0.5 text-right tabular-nums">{dollars(extra.amount)}</td>
          </tr>
        ))}
        <tr className="border-t font-medium">
          <td className="pt-1 pr-4" colSpan={2}>{totalLabel}</td>
          <td className="pt-1 text-right tabular-nums">{dollars(total)}</td>
        </tr>
      </tbody>
    </table>
  );
}

/** A table with nothing in it says so in one line. */
export function NothingYet({ children }: { children: ReactNode }) {
  return (
    <Card>
      <CardContent className="py-10 text-center text-sm text-muted-foreground">{children}</CardContent>
    </Card>
  );
}
