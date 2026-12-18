/**
 * The days ahead, tank by tank (owner, 2026-11-22: "To think about: coordinating brite
 * availability with draining schedule"). A row is a tank and a column a day; a block says
 * what the tank would hold at the end of that day if the open tasks go as listed
 * (shared/floor-tasks.ts planWeek). Solid is what is in the tank now, dashed is where the
 * plan puts something. Where the plan can't work, the conflicts are listed first, from
 * both checklists, so a drain on one tab and the canning it waits on are read together.
 *
 * It lays out the days it is given. The page gives it two weeks, the week shown and the
 * week after (owner, 2026-12-18: "Can you show 14 days on here?"; on a Friday the one week
 * had three days left in it, and Monday's drains were off the end).
 */
import { useEffect, useRef } from "react";
import { AlertTriangle } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { taskText, type FloorTask, type Lane, type LaneDay, type WeekPlan } from "@shared/floor-tasks";
import { accentFor, calendarDayWord, gal } from "./shared";

type Segment = { start: number; span: number; day: LaneDay };

/** Days in a row that say the same thing read as one block. */
function segments(days: LaneDay[]): Segment[] {
  const out: Segment[] = [];
  days.forEach((d, i) => {
    const prev = out[out.length - 1];
    const same = prev && prev.day.state === d.state && prev.day.flavorName === d.flavorName && Math.round(prev.day.gallons ?? 0) === Math.round(d.gallons ?? 0);
    if (same) prev.span += 1;
    else out.push({ start: i, span: 1, day: d });
  });
  return out;
}

const BLOCK = "m-0.5 flex h-11 min-w-0 flex-col justify-center overflow-hidden rounded-md px-2 text-xs leading-tight";
/** The tanks' names, in rem, and the narrowest a day gets before the days scroll sideways instead. */
const NAMES_REM = 3.25;
const DAY_MIN_REM = 4.4;

function Block({ seg, row }: { seg: Segment; row: number }) {
  const { state, flavorName, gallons } = seg.day;
  const place = { gridColumn: `${seg.start + 2} / span ${seg.span}`, gridRow: row };
  if (state === "past") return <div className={`${BLOCK} bg-muted/40`} style={place} aria-hidden="true" />;
  if (state === "holding" || state === "incoming" || state === "starter") {
    const accent = accentFor(flavorName ?? "");
    const planned = state !== "holding";
    return (
      <div
        className={`${BLOCK} border-2 ${planned ? "border-dashed" : ""}`}
        style={{ ...place, borderColor: accent, background: state === "starter" ? undefined : `color-mix(in srgb, ${accent} ${planned ? 10 : 26}%, transparent)` }}
        title={`${flavorName ?? ""}${state === "starter" ? " starter" : ""}${gallons ? `, ${gal(Math.round(gallons))}` : ""}`}
      >
        <span className="truncate font-semibold">{flavorName ?? "A batch"}{state === "starter" ? " starter" : ""}</span>
        {gallons ? <span className="truncate text-[11px] text-muted-foreground">{gal(Math.round(gallons))}</span> : null}
      </div>
    );
  }
  if (state === "to_clean") {
    return <div className={`${BLOCK} border border-amber-400/70 bg-amber-100/60 font-medium text-amber-900 dark:bg-amber-500/15 dark:text-amber-300`} style={place} title="Needs cleaning"><span className="truncate">To clean</span></div>;
  }
  if (state === "clean") {
    return <div className={`${BLOCK} border border-emerald-500/50 bg-emerald-100/50 font-medium text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300`} style={place}><span className="truncate">Clean</span></div>;
  }
  return <div className={`${BLOCK} border border-dashed border-muted-foreground/40 text-muted-foreground`} style={place}><span className="truncate">Empty</span></div>;
}

export function WeekAhead({ title, groups, days, today, tasks, plan }: {
  title: string;
  /** The tanks to show, in groups: fermenters, brites. */
  groups: { label: string; lanes: Lane[] }[];
  days: string[];
  today: string;
  tasks: FloorTask[];
  plan: WeekPlan;
}) {
  const shown = groups.filter((g) => g.lanes.length > 0);
  const conflicts = tasks.filter((t) => !t.doneAt && plan.warnings[t.id]?.length);
  const open = tasks.filter((t) => !t.doneAt && t.kind !== "other");
  const over = days.every((d) => d < today);
  const todayIndex = days.indexOf(today);
  // Two weeks are wider than a tablet. Where the days don't all fit, they start at today,
  // not at days already past; the tanks' names stay put while the days scroll under them.
  const scroller = useRef<HTMLDivElement>(null);
  const firstDay = days[0];
  useEffect(() => {
    const el = scroller.current;
    const cell = el?.querySelector<HTMLElement>("[data-today]");
    if (!el || !cell || el.scrollWidth <= el.clientWidth) return;
    const names = el.querySelector<HTMLElement>("[data-names]")?.offsetWidth ?? 0;
    el.scrollLeft = Math.max(0, cell.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft - names);
  }, [firstDay, days.length, today]);
  // Rows of the grid: the days, then each group's label (when there is more than one) and its tanks.
  let row = 1;
  const placed = shown.map((g) => {
    const labelRow = shown.length > 1 ? ++row : null;
    return { ...g, labelRow, lanes: g.lanes.map((lane) => ({ lane, row: ++row })) };
  });
  return (
    <Card data-testid="week-ahead">
      <CardContent className="p-4">
        <div className="text-base font-semibold">{title}</div>
        {conflicts.length > 0 && (
          <ul className="mt-2 space-y-1 rounded-md border border-amber-400/60 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-500/10 dark:text-amber-300" data-testid="week-conflicts">
            {conflicts.map((t) => (
              <li key={t.id} className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  <span className="font-semibold">{calendarDayWord(t.dueDate < today ? today : t.dueDate, "EEE d")} · {taskText(t)}.</span>{" "}
                  {plan.warnings[t.id].join(" ")}
                </span>
              </li>
            ))}
          </ul>
        )}
        {over ? (
          <p className="mt-2 text-sm text-muted-foreground">{days.length > 7 ? "Those weeks have passed." : "That week has passed."} The plan reads from today on.</p>
        ) : (
          <>
            {!conflicts.length && (
              <p className="mt-1 text-sm text-muted-foreground" data-testid="text-week-ok">
                {open.length ? "The tasks on the lists fit the tanks as they stand." : "Nothing is planned yet, so the tanks stay as they are."}
              </p>
            )}
            <div ref={scroller} className="mt-3 w-0 min-w-full overflow-x-auto" data-testid="week-ahead-days">
              <div
                className="grid"
                style={{ gridTemplateColumns: `${NAMES_REM}rem repeat(${days.length}, minmax(0, 1fr))`, minWidth: `${Number((NAMES_REM + days.length * DAY_MIN_REM).toFixed(2))}rem` }}
              >
                {todayIndex >= 0 && <div className="rounded-md bg-muted/60" style={{ gridColumn: todayIndex + 2, gridRow: `1 / span ${row}` }} aria-hidden="true" />}
                {/* Where a second week begins. */}
                {days.length > 7 && <div className="pointer-events-none border-l border-border" style={{ gridColumn: 9, gridRow: `1 / span ${row}` }} aria-hidden="true" data-testid="week-divider" />}
                {days.map((d, i) => (
                  <div key={d} className={`px-1 pb-1 text-center text-xs ${d === today ? "font-semibold text-foreground" : "text-muted-foreground"}`} style={{ gridColumn: i + 2, gridRow: 1 }}
                    data-testid={`day-${d}`} {...(d === today ? { "data-today": "" } : {})}>
                    {calendarDayWord(d, "EEE d")}
                  </div>
                ))}
                {placed.map((g) => (
                  <div key={g.label} className="contents">
                    {g.labelRow && (
                      <div className="pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground" style={{ gridColumn: "1 / -1", gridRow: g.labelRow }}>
                        <span className="sticky left-0 inline-block">{g.label}</span>
                      </div>
                    )}
                    {g.lanes.map(({ lane, row: r }) => (
                      <div key={lane.vesselId} className="contents" data-testid={`lane-${lane.vesselId}`}>
                        {segments(lane.days).map((seg) => <Block key={seg.start} seg={seg} row={r} />)}
                        <div className="sticky left-0 z-10 flex items-center bg-card text-sm font-semibold" style={{ gridColumn: 1, gridRow: r }} data-names="">{lane.vesselName}</div>
                      </div>
                    ))}
                  </div>
                ))}
                {/* The corner over the names: the days pass under it. */}
                <div className="sticky left-0 z-10 bg-card" style={{ gridColumn: 1, gridRow: 1 }} aria-hidden="true" />
              </div>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Each block is the tank at the end of that day. Solid is in the tank now; dashed is where the lists put it. Nothing is recorded until a task is checked off.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
