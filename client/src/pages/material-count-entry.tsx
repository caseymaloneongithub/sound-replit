/**
 * Typing a whole count in on one screen (owner, 2026-12-03: "Add one-screen entry for a
 * materials count"). The materials are listed the way the printed count sheet lists
 * them, so the numbers written there are typed down one column here, and one Save
 * records them together. A box left empty isn't a count: that material keeps its stock.
 *
 * The count carries the time the shelves were counted (shared/material-count.ts).
 * Whatever was logged since then is listed, and each of those is kept on top of the
 * count or left to it, so a batch brewed between the counting and the typing isn't
 * wiped out by the number on the sheet.
 */
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { Loader2, Printer } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { groupMaterials, splitTitle } from "@/lib/material-title";
import { refreshStockViews } from "@/lib/stock-views";
import type { Material } from "@shared/schema";
import {
  COUNT_CLOCK_SLACK_MS,
  COUNT_MAX_AGE_DAYS,
  breweryDay,
  breweryInstant,
  breweryTime,
  breweryWhen,
  isKept,
  keptByMaterial,
  type MovementsSince,
  type RecordedCount,
} from "@shared/material-count";

type Entry = { counted: string; note: string };

const num = (v: string | number | null | undefined) => {
  const x = typeof v === "number" ? v : parseFloat(v ?? "0");
  return Number.isFinite(x) ? x : 0;
};
const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 3 });
const signed = (n: number) => `${n > 0 ? "+" : ""}${fmt(n)}`;

/**
 * A typed count: null for an empty box, NaN for anything that isn't a plain number.
 * "41,033" as written on the sheet is 41033; a comma anywhere else is refused, so
 * "12,5" can't quietly become 125.
 */
function parseCount(typed: string): number | null {
  const t = typed.trim();
  if (t === "") return null;
  const plain = /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(t) ? t.replace(/,/g, "") : t;
  return /^(\d+\.?\d*|\.\d+)$/.test(plain) ? Number(plain) : NaN;
}

// What is being typed is kept on this device until it is recorded, so a reload or a
// closed tab doesn't cost someone forty numbers.
const DRAFT_KEY = "material-count-draft";
const DRAFT_DAYS = 3;
type Draft = { day: string; time: string; openedAt: string | null; entries: Record<string, Entry>; choices: Record<string, boolean>; typedAt: string };
function readDraft(): Draft | null {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "null") as Draft | null;
    if (!draft || typeof draft.day !== "string" || typeof draft.time !== "string" || !draft.entries) return null;
    if (Date.now() - new Date(draft.typedAt).getTime() > DRAFT_DAYS * 24 * 60 * 60 * 1000) return null;
    return draft;
  } catch {
    return null;
  }
}
function writeDraft(draft: Draft | null) {
  try {
    if (draft) localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // No storage on this device: the page works the same, without the safety net.
  }
}

/** Enter and the arrows walk the Counted column, the way the sheet is read. */
function walkCounts(e: KeyboardEvent<HTMLInputElement>) {
  if (e.key !== "Enter" && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const boxes = Array.from(document.querySelectorAll<HTMLInputElement>("input[data-count-input]:not(:disabled)"));
  const next = boxes[boxes.indexOf(e.currentTarget) + (e.key === "ArrowUp" ? -1 : 1)];
  if (next) {
    next.focus();
    next.select();
  }
}

export default function MaterialCountEntry() {
  // A staff login takes the count too (owner, 2026-12-10); the Materials page is an admin's.
  const { user } = useAuth();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const { toast } = useToast();
  const { data: materials = [], isLoading, isError } = useQuery<Material[]>({
    queryKey: ["/api/materials"],
    staleTime: 0, // the system's figures as they are now
  });

  const [draft] = useState(readDraft);
  // Until someone sets the day or the time, the count stands for the moment this page was
  // opened, to the second. The boxes only show minutes, and the start of that minute
  // would put a batch logged seconds before the page opened after the count.
  const [openedAt, setOpenedAt] = useState<Date | null>(() => (draft ? (draft.openedAt ? new Date(draft.openedAt) : null) : new Date()));
  const [day, setDayValue] = useState(() => draft?.day ?? breweryDay(new Date()));
  const [time, setTimeValue] = useState(() => draft?.time ?? breweryTime(new Date()));
  const setDay = (value: string) => { setOpenedAt(null); setDayValue(value); };
  const setTime = (value: string) => { setOpenedAt(null); setTimeValue(value); };
  const [entries, setEntries] = useState<Record<string, Entry>>(() => draft?.entries ?? {});
  const [choices, setChoices] = useState<Record<string, boolean>>(() => draft?.choices ?? {});
  const [resumed, setResumed] = useState<string | null>(() => draft?.typedAt ?? null);
  const [withInactive, setWithInactive] = useState(false);
  const [recorded, setRecorded] = useState<{ rows: RecordedCount[]; when: string } | null>(null);

  const countedAt = useMemo(() => openedAt ?? breweryInstant(day, time), [openedAt, day, time]);
  const timeProblem = !countedAt
    ? "Give the day and the time of the count."
    : countedAt.getTime() > Date.now() + COUNT_CLOCK_SLACK_MS
      ? "That time hasn't come yet."
      : countedAt.getTime() < Date.now() - COUNT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000
        ? `A count from more than ${COUNT_MAX_AGE_DAYS} days ago can't be entered here.`
        : null;
  const sinceISO = countedAt && !timeProblem ? countedAt.toISOString() : null;

  // What was logged after the count. Asked again every minute, so a batch checked off
  // while the count is being typed turns up here before Save.
  const { data: since, refetch: refetchSince } = useQuery<MovementsSince>({
    queryKey: ["/api/materials/count-entry/movements", sinceISO],
    queryFn: () => apiRequest("GET", `/api/materials/count-entry/movements?since=${encodeURIComponent(sinceISO!)}`),
    enabled: !!sinceISO,
    staleTime: 0,
    refetchInterval: 60_000,
    placeholderData: (previous) => previous,
  });
  const movements = sinceISO ? since?.movements ?? [] : [];
  const kept = useMemo(() => keptByMaterial(movements, choices), [movements, choices]);
  const recounts = useMemo(() => new Map((sinceISO ? since?.recounts ?? [] : []).map((r) => [r.materialId, r])), [since, sinceISO]);

  const groups = useMemo(() => groupMaterials(materials, withInactive), [materials, withInactive]);
  const byId = useMemo(() => new Map(materials.map((m) => [m.id, m])), [materials]);
  const inactiveCount = useMemo(() => materials.filter((m) => !m.isActive).length, [materials]);
  const nameOf = (id: string) => {
    const m = byId.get(id);
    return m ? splitTitle(m.title).name : "A material";
  };

  /** One material's line: what is typed, what the system had at the count, and what saving would do. */
  const lineOf = (m: Material) => {
    const typed = entries[m.id]?.counted ?? "";
    const value = parseCount(typed);
    const bad = value !== null && Number.isNaN(value);
    const keptHere = kept.get(m.id) ?? 0;
    const stockNow = num(m.stock);
    const system = stockNow - keptHere;
    const recount = recounts.get(m.id) ?? null;
    const counted = value !== null && !bad && !recount ? value : null;
    return {
      typed, bad, keptHere, stockNow, system, recount, counted,
      diff: counted === null ? null : counted - system,
      after: counted === null ? null : counted + keptHere,
    };
  };
  const shown = groups.flatMap((g) => g.rows.map((r) => ({ material: r.material, line: lineOf(r.material) })));
  const toRecord = shown.filter((s) => s.line.counted !== null);
  const badCount = shown.filter((s) => s.line.bad).length;
  // Typed, then found to have a later count on record: left out of this one, and said so.
  const leftOutCount = shown.filter((s) => s.line.recount && s.line.typed.trim() !== "").length;
  const differCount = toRecord.filter((s) => Math.abs(s.line.diff!) >= 0.0005).length;
  const hasTyping = Object.values(entries).some((e) => e.counted.trim() !== "" || e.note.trim() !== "");

  useEffect(() => {
    writeDraft(hasTyping ? { day, time, openedAt: openedAt?.toISOString() ?? null, entries, choices, typedAt: new Date().toISOString() } : null);
  }, [day, time, openedAt, entries, choices, hasTyping]);

  const setEntry = (id: string, patch: Partial<Entry>) =>
    setEntries((all) => {
      const before: Entry | undefined = all[id];
      return { ...all, [id]: { counted: before?.counted ?? "", note: before?.note ?? "", ...patch } };
    });
  const startOver = () => {
    setEntries({});
    setChoices({});
    setResumed(null);
    const now = new Date();
    setOpenedAt(now);
    setDayValue(breweryDay(now));
    setTimeValue(breweryTime(now));
  };

  const save = useMutation({
    mutationFn: async (): Promise<{ recorded: RecordedCount[] }> =>
      apiRequest("POST", "/api/materials/counts", {
        countedAt: countedAt!.toISOString(),
        // Every movement on screen goes with the choice shown for it. One logged in the
        // seconds since takes its default on the server.
        choices: Object.fromEntries(movements.map((m) => [m.key, isKept(m, choices)])),
        counts: toRecord.map((s) => ({
          materialId: s.material.id,
          counted: s.line.counted,
          note: entries[s.material.id]?.note.trim() || null,
        })),
      }),
    onSuccess: (data) => {
      refreshStockViews();
      setRecorded({ rows: data.recorded, when: breweryWhen(countedAt!) });
      startOver();
      window.scrollTo(0, 0);
    },
    onError: (e) => {
      void refetchSince(); // a refusal is usually something logged or counted meanwhile
      toast({ title: "The count wasn't recorded", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" });
    },
  });

  if (isLoading) {
    return (
      <StaffLayout>
        <div className="flex min-h-96 items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </StaffLayout>
    );
  }

  if (recorded) {
    const differed = recorded.rows.filter((r) => Math.abs(r.delta) >= 0.0005);
    return (
      <StaffLayout>
        <div className="mx-auto max-w-[min(56rem,100vw)] px-6 py-10">
          <h1 className="mb-1 text-2xl font-bold" data-testid="text-count-recorded">Count recorded</h1>
          <p className="text-muted-foreground" data-testid="text-count-recorded-summary">
            {recorded.rows.length} {recorded.rows.length === 1 ? "material" : "materials"} counted {recorded.when}.{" "}
            {differed.length === 0
              ? "Every one matched the system."
              : `${differed.length} differed from the system; ${recorded.rows.length - differed.length} matched.`}
          </p>
          {differed.length > 0 && (
            <Card className="mt-6">
              <CardContent className="overflow-x-auto p-0">
                <Table data-testid="table-count-differences">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Material</TableHead>
                      <TableHead className="text-right">System had</TableHead>
                      <TableHead className="text-right">Counted</TableHead>
                      <TableHead className="text-right">Difference</TableHead>
                      <TableHead className="text-right">Stock now</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {differed.map((r) => {
                      const unit = byId.get(r.materialId)?.unit ?? "";
                      return (
                        <TableRow key={r.materialId} data-testid={`row-difference-${r.materialId}`}>
                          <TableCell className="font-medium">{nameOf(r.materialId)}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmt(r.stockBefore - r.kept)} {unit}</TableCell>
                          <TableCell className="text-right tabular-nums">{fmt(r.counted)} {unit}</TableCell>
                          <TableCell className={`text-right tabular-nums ${r.delta > 0 ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400"}`}>
                            {signed(r.delta)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {fmt(r.stockAfter)} {unit}
                            {r.kept !== 0 && <div className="text-xs text-muted-foreground">{signed(r.kept)} logged since</div>}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
          <div className="mt-6 flex flex-wrap gap-2">
            {isAdmin && (
              <Button asChild data-testid="link-count-done">
                <Link href="/inventory/materials">Back to Materials</Link>
              </Button>
            )}
            <Button variant="outline" onClick={() => { startOver(); setRecorded(null); }} data-testid="button-count-another">Enter another count</Button>
          </div>
        </div>
      </StaffLayout>
    );
  }

  const canSave = !timeProblem && toRecord.length > 0 && badCount === 0 && !save.isPending;
  return (
    <StaffLayout>
      {/* Never wider than the screen: the staff layout grows to fit its widest content, and
          on a phone the table then carried the whole page, and the Record button with it,
          off to the right. Capped, the table scrolls sideways inside its own card. */}
      <div className="mx-auto max-w-[min(64rem,100vw)] px-6 pb-28 pt-10">
        <div className="mb-6 flex items-start justify-between gap-4">
          <div>
            <h1 className="mb-1 text-2xl font-bold" data-testid="text-count-entry-title">Enter a count</h1>
            <p className="text-muted-foreground">
              Type what was counted, in the order of the count sheet. A box left empty isn't counted, and that material keeps its stock.
            </p>
          </div>
          <Button variant="outline" asChild className="shrink-0" data-testid="link-entry-count-sheet">
            <Link href="/inventory/materials/count-sheet">
              <Printer className="mr-2 h-4 w-4" /> Count sheet
            </Link>
          </Button>
        </div>

        {/* Locked while a save is under way. What was sent is what is recorded, and the
            page clears itself afterwards: a box changed in that moment was saved as it had
            been and then wiped, 10 recorded and the 25 typed over it gone (review,
            2026-12-03). A disabled fieldset disables every box, tick and switch in it. */}
        <fieldset disabled={save.isPending} className="min-w-0" data-testid="fieldset-count-entry">
          {resumed && (
            <p className="mb-4 text-sm text-muted-foreground" data-testid="text-count-resumed">
              Picked up the count that was being typed {breweryWhen(resumed)}.{" "}
              <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={startOver} data-testid="button-count-start-over">
                Start over
              </button>
            </p>
          )}

          <Card className="mb-4">
            <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4">
              <label htmlFor="count-day" className="text-sm font-medium">Counted on</label>
              <Input id="count-day" type="date" className="w-auto" value={day} onChange={(e) => setDay(e.target.value)} data-testid="input-count-day" />
              <label htmlFor="count-time" className="text-sm font-medium">at</label>
              <Input id="count-time" type="time" className="w-auto" value={time} onChange={(e) => setTime(e.target.value)} data-testid="input-count-time" />
              <span className="text-sm text-muted-foreground">brewery time</span>
              {inactiveCount > 0 && (
                <label className="ml-auto flex items-center gap-2 text-sm text-muted-foreground">
                  <Switch checked={withInactive} onCheckedChange={setWithInactive} data-testid="switch-entry-inactive" />
                  Include inactive ({inactiveCount})
                </label>
              )}
              <p className={`basis-full text-sm ${timeProblem ? "text-destructive" : "text-muted-foreground"}`} data-testid="text-count-since">
                {timeProblem ?? (movements.length === 0
                  ? "Nothing has been logged since then."
                  : `${movements.length} ${movements.length === 1 ? "thing was" : "things were"} logged since then, listed below.`)}
              </p>
            </CardContent>
          </Card>

          {movements.length > 0 && (
            <Card className="mb-4" data-testid="card-logged-since">
              <CardContent className="p-4">
                <div className="text-sm font-medium">Logged since the count</div>
                <p className="mt-1 text-sm text-muted-foreground">
                  Tick what happened after the shelves were counted: it is kept on top of the count.
                  Leave unticked what the count already takes in.
                </p>
                <ul className="mt-3 divide-y">
                  {movements.map((m) => (
                    <li key={m.key} className="flex items-start gap-3 py-2.5" data-testid={`movement-${m.key}`}>
                      <Checkbox
                        id={`keep-${m.key}`}
                        className="mt-0.5"
                        checked={isKept(m, choices)}
                        onCheckedChange={(v) => setChoices((all) => ({ ...all, [m.key]: v === true }))}
                        data-testid={`checkbox-keep-${m.key}`}
                      />
                      <label htmlFor={`keep-${m.key}`} className="min-w-0 flex-1 cursor-pointer text-sm">
                        <span className="font-medium">
                          {m.kind === "batch" ? `${m.title}${m.detail ? `, ${m.detail}` : ""}` : `Delivery from ${m.title}`}
                        </span>
                        <span className="text-muted-foreground">
                          {" "}· {m.kind === "batch" ? "logged" : "marked received"} {breweryWhen(m.at)}
                          {m.lateLog && " · a batch dated before the count"}
                        </span>
                        <span className="block tabular-nums text-muted-foreground">
                          {m.lines.map((l) => `${nameOf(l.materialId)} ${signed(l.delta)} ${byId.get(l.materialId)?.unit ?? ""}`.trim()).join(" · ")}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardContent className="overflow-x-auto p-0">
              {isError ? (
                <p className="py-16 text-center text-sm text-muted-foreground">The materials didn't load. Reload this page.</p>
              ) : (
                <Table data-testid="table-count-entry">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Material</TableHead>
                      <TableHead className="text-right">System has</TableHead>
                      <TableHead className="w-48">Counted</TableHead>
                      <TableHead className="w-40">Difference</TableHead>
                      <TableHead>Note</TableHead>
                    </TableRow>
                  </TableHeader>
                  {groups.map((group) => (
                    <TableBody key={group.category}>
                      <TableRow className="bg-muted/50 hover:bg-muted/50">
                        <TableCell colSpan={5} className="py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{group.category}</TableCell>
                      </TableRow>
                      {group.rows.map(({ material: m, name }) => {
                        const line = lineOf(m);
                        return (
                          <TableRow key={m.id} className={m.isActive ? undefined : "opacity-60"} data-testid={`row-count-${m.id}`}>
                            <TableCell className="font-medium">
                              {name}
                              {!m.isActive && <span className="ml-2 text-xs font-normal text-muted-foreground">inactive</span>}
                            </TableCell>
                            <TableCell className="text-right tabular-nums" data-testid={`text-system-${m.id}`}>
                              {fmt(line.system)} <span className="text-xs text-muted-foreground">{m.unit}</span>
                              {line.keptHere !== 0 && (
                                <div className="text-xs text-muted-foreground">at the count; {fmt(line.stockNow)} now</div>
                              )}
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                <Input
                                  data-count-input
                                  inputMode="decimal"
                                  autoComplete="off"
                                  aria-label={`${name}, counted`}
                                  aria-invalid={line.bad}
                                  className={`h-9 w-28 text-right tabular-nums ${line.bad ? "border-destructive focus-visible:ring-destructive" : ""}`}
                                  value={line.typed}
                                  disabled={!!line.recount}
                                  onChange={(e) => setEntry(m.id, { counted: e.target.value })}
                                  onKeyDown={walkCounts}
                                  data-testid={`input-count-${m.id}`}
                                />
                                <span className="text-xs text-muted-foreground">{m.unit}</span>
                              </div>
                              {line.bad && <div className="mt-1 text-xs text-destructive">Not a number</div>}
                              {line.recount && (
                                <div className="mt-1 text-xs text-muted-foreground" data-testid={`text-recount-${m.id}`}>
                                  Counted again {breweryWhen(line.recount.at)}: {fmt(line.recount.stockAfter)} {m.unit}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="tabular-nums" data-testid={`text-difference-${m.id}`}>
                              {line.diff !== null && (
                                <>
                                  <span className={Math.abs(line.diff) < 0.0005 ? "text-muted-foreground" : line.diff > 0 ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400"}>
                                    {Math.abs(line.diff) < 0.0005 ? "Matches" : signed(line.diff)}
                                  </span>
                                  {line.keptHere !== 0 && (
                                    <div className={`text-xs ${line.after! < 0 ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}>
                                      stock becomes {fmt(line.after!)}
                                    </div>
                                  )}
                                </>
                              )}
                            </TableCell>
                            <TableCell>
                              <Input
                                aria-label={`${name}, note`}
                                className="h-9 min-w-40"
                                maxLength={300}
                                value={entries[m.id]?.note ?? ""}
                                disabled={!!line.recount}
                                onChange={(e) => setEntry(m.id, { note: e.target.value })}
                                data-testid={`input-count-note-${m.id}`}
                              />
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  ))}
                </Table>
              )}
            </CardContent>
          </Card>
        </fieldset>
      </div>

      <div className="sticky bottom-0 z-30 border-t bg-background/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-6 py-3">
          <p className="text-sm text-muted-foreground" data-testid="text-count-progress">
            {toRecord.length} of {shown.length} entered
            {toRecord.length > 0 && `, ${differCount} ${differCount === 1 ? "differs" : "differ"} from the system`}
            {badCount > 0 && <span className="text-destructive"> · {badCount} {badCount === 1 ? "isn't a number" : "aren't numbers"}</span>}
            {leftOutCount > 0 && <span> · {leftOutCount} left out, counted again since</span>}
          </p>
          <div className="flex gap-2">
            {hasTyping && (
              <Button variant="ghost" onClick={() => { if (confirm("Clear everything typed here?")) startOver(); }} disabled={save.isPending} data-testid="button-count-clear">
                Clear
              </Button>
            )}
            <Button onClick={() => save.mutate()} disabled={!canSave} data-testid="button-record-count">
              {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {toRecord.length > 0 ? `Record ${toRecord.length} ${toRecord.length === 1 ? "count" : "counts"}` : "Record count"}
            </Button>
          </div>
        </div>
      </div>
    </StaffLayout>
  );
}
