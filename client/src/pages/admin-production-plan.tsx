/**
 * The production plan, admins only (owner, 2026-12-03: "I want the planning page to be a
 * separate admin only page with the option to tweak it and deploy to the tank map").
 *
 * Top to bottom: the weekly rhythm and the limits it plans within; the forecast, flavor by
 * flavor, each typical week open to change; what a week can make against the forecast; the
 * stock it projects week by week; and the next few cycles, each a list of brew, clean, drain,
 * can and keg lines the page proposes and the admin can change, save, and deploy as tasks on
 * the tank map's checklists. Changing a brew redoes the lines that follow from it. Nothing
 * reaches the floor until a cycle is deployed. The arithmetic is shared/production-plan.ts.
 *
 * A flavor set as brewed in the small pots (under Tanks and flavors) gets no brew from the
 * plan; its forecast and stock rows stay, marked "Small pots".
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { formatInTimeZone } from "date-fns-tz";
import { Link } from "wouter";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { GALLONS_PER_CASE } from "@shared/profitability";
import { KEG_GALLONS, cleanCountWord } from "@shared/tank-map";
import {
  WEEKDAY_NAMES,
  cycleCapacity,
  cycleChecks,
  cycleDays,
  daysBetween,
  demandGallons,
  followThrough,
  forecastWeeks,
  keptTanks,
  lineGallonsOut,
  mondayOf,
  nextInRow,
  planCycles,
  projectStock,
  proposeCycle,
  upcomingBrewDays,
  weekDemand,
  weekdayOf,
  withCleaning,
  type CapacityLimit,
  type PlanInputs,
  type PlanLine,
  type PlanLineKind,
  type PlanSettings,
  type PlanVessel,
  type SavedCycle,
} from "@shared/production-plan";

const PLAN_URL = "/api/admin/production-plan";
const TASKS_URL = "/api/admin/production-plan/tasks";
const CYCLES = 4;
type PlanResponse = { settings: PlanSettings; settingsSaved: boolean; inputs: PlanInputs; cycles: SavedCycle[] };
type TaskCounts = Record<string, { total: number; done: number }>;

const dayWord = (d: string, pattern = "EEE MMM d") => formatInTimeZone(new Date(`${d}T12:00:00Z`), "UTC", pattern);
const galWord = (n: number) => `${Math.round(n).toLocaleString()} gal`;
const one = (n: number) => (Math.abs(n) >= 10 ? Math.round(n) : Number(n.toFixed(1)));
const KIND_WORDS: Record<PlanLineKind, string> = { brew: "Brew", drain: "Drain", can: "Can", keg: "Keg", clean: "Clean" };
/** "Tuesday and Wednesday", or "Monday, Tuesday and Wednesday". */
const listWords = (xs: string[]) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const newLineId = () => crypto.randomUUID();
/** The flavors set as brewed in the small pots (owner, 2026-12-10), by name: the plan proposes no brew of them. */
const potFlavorNames = (inputs: PlanInputs, s: PlanSettings) => inputs.flavors.filter((f) => s.potFlavors.includes(f.id)).map((f) => f.name);
/** Under a flavor's name in a table, when it is one brewed in the small pots. */
const PotTag = ({ on }: { on: boolean }) => (on ? <div className="text-xs font-normal text-muted-foreground">Small pots</div> : null);

export default function AdminProductionPlan() {
  const { toast } = useToast();
  const plan = useQuery<PlanResponse>({ queryKey: [PLAN_URL] });
  const taskCounts = useQuery<TaskCounts>({ queryKey: [TASKS_URL] });
  // The settings as being changed here, until saved.
  const [draft, setDraft] = useState<PlanSettings | null>(null);
  // Cycles being changed here, by brew day, until saved or deployed.
  const [edits, setEdits] = useState<Record<string, PlanLine[]>>({});

  const data = plan.data;
  const settings = draft ?? data?.settings ?? null;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: [PLAN_URL] });
    void queryClient.invalidateQueries({ queryKey: [TASKS_URL] });
  };
  const forget = (brewDay: string) => setEdits(({ [brewDay]: _gone, ...rest }) => rest);

  const computed = useMemo(() => {
    if (!data || !settings) return null;
    const brewDays = upcomingBrewDays(data.inputs.today, settings, CYCLES);
    const fixed = new Map<string, PlanLine[]>();
    for (const c of data.cycles) fixed.set(c.brewDay, c.lines);
    for (const [b, lines] of Object.entries(edits)) fixed.set(b, lines);
    let n = 0;
    const cycles = planCycles(brewDays, data.inputs, settings, fixed, () => `proposed-${n++}`);
    // The weeks the cycles below reach: through the week of the last one's canning.
    const lastCan = cycleDays(brewDays[brewDays.length - 1], settings).cans.slice(-1)[0];
    const weeks = daysBetween(mondayOf(data.inputs.today), mondayOf(lastCan)) / 7 + 1;
    return { cycles, projection: projectStock(data.inputs, settings, cycles.flatMap((c) => c.lines), weeks) };
  }, [data, settings, edits]);

  const saveSettings = useMutation({
    mutationFn: (s: PlanSettings) => apiRequest("PUT", `${PLAN_URL}/settings`, s),
    onSuccess: () => {
      setDraft(null);
      refresh();
      toast({ title: "Settings saved" });
    },
    onError: (e) => toast({ title: "The settings weren't saved", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });

  if (!data || !settings || !computed) {
    return (
      <StaffLayout>
        <div className="flex min-h-96 items-center justify-center">
          {plan.error ? <p className="text-sm text-destructive">The plan didn't load: {apiErrorMessage(plan.error, "the server didn't answer")}</p> : <Loader2 className="h-8 w-8 animate-spin text-primary" />}
        </div>
      </StaffLayout>
    );
  }
  const inputs = data.inputs;
  const savedByDay = new Map(data.cycles.map((c) => [c.brewDay, c]));
  const firstDays = cycleDays(computed.cycles[0].brewDay, settings);
  // Cycles already under way: brewed, with canning still to come.
  const underWay = data.cycles
    .filter((c) => c.deployedAt && c.brewDay <= inputs.today && cycleDays(c.brewDay, settings).cans.slice(-1)[0] >= inputs.today)
    .sort((a, b) => a.brewDay.localeCompare(b.brewDay));
  // Cycles on the tank map for a brew day the saved rhythm doesn't have, as after the brew day changed.
  const onRhythm = new Set(upcomingBrewDays(inputs.today, data.settings, CYCLES));
  const offRhythm = data.cycles.filter((c) => c.deployedAt && c.brewDay > inputs.today && !onRhythm.has(c.brewDay));
  const settingsButtons = { dirty: !!draft, saving: saveSettings.isPending, onSave: () => saveSettings.mutate(settings), onReset: () => setDraft(null) };

  return (
    <StaffLayout>
      <div className="mx-auto max-w-[min(80rem,100vw)] space-y-6 px-4 py-10 sm:px-6">
        <div>
          <h1 className="mb-1 text-2xl font-bold" data-testid="text-plan-title">Production plan</h1>
          <p className="max-w-3xl text-muted-foreground">
            What to brew, drain, can and keg each week so every flavor is ready before it's ordered. Change any line, save it,
            and deploy a cycle when it's right: deploying puts its tasks on the <Link href="/staff-portal/tanks" className="underline underline-offset-2">Tank Map</Link> checklists.
          </p>
          <p className="mt-2 text-sm" data-testid="text-plan-rhythm">
            Brew {WEEKDAY_NAMES[settings.brewWeekday]}, drain {WEEKDAY_NAMES[settings.drainWeekday]} after {daysBetween(firstDays.brew, firstDays.drain)} days,
            can and keg {listWords(firstDays.cans.map((d) => WEEKDAY_NAMES[weekdayOf(d)]))}.
          </p>
          {underWay.map((c) => {
            const d = cycleDays(c.brewDay, settings);
            const t = taskCounts.data?.[c.brewDay];
            return (
              <p key={c.brewDay} className="mt-1 text-sm text-muted-foreground" data-testid={`text-under-way-${c.brewDay}`}>
                Brewed {dayWord(c.brewDay)} and under way: {t ? `${t.done} of ${t.total} tasks done` : "on the tank map"}, canning {listWords(d.cans.map((x) => dayWord(x)))}.
              </p>
            );
          })}
          {offRhythm.map((c) => <OffRhythmCycle key={c.brewDay} cycle={c} onDone={refresh} />)}
        </div>

        <SettingsCard settings={settings} inputs={inputs} onChange={setDraft} {...settingsButtons} />
        <ForecastCard inputs={inputs} settings={settings} onChange={setDraft} {...settingsButtons} />
        <CapacityCard inputs={inputs} settings={settings} />
        <ProjectionCard inputs={inputs} settings={settings} projection={computed.projection} />

        {computed.cycles.map((c, i) => (
          <CycleCard
            key={c.brewDay}
            brewDay={c.brewDay}
            lines={c.lines}
            notes={c.notes}
            proposed={c.proposed}
            edited={!!edits[c.brewDay]}
            saved={savedByDay.get(c.brewDay) ?? null}
            tasks={taskCounts.data?.[c.brewDay] ?? null}
            inputs={inputs}
            settings={settings}
            settingsDirty={!!draft}
            earlier={computed.cycles.slice(0, i).flatMap((x) => x.lines)}
            onEdit={(lines) => setEdits((all) => ({ ...all, [c.brewDay]: lines }))}
            onDiscard={() => forget(c.brewDay)}
            onDone={() => {
              forget(c.brewDay);
              refresh();
            }}
          />
        ))}
      </div>
    </StaffLayout>
  );
}

// ---- Inputs ------------------------------------------------------------------------

/** A number box that keeps what is typed, such as "0.", until it is a number. */
function NumInput({ value, onValue, className, step = "any", placeholder, testId, id }: {
  value: number | null; onValue: (n: number | null) => void; className?: string; step?: string; placeholder?: string; testId?: string; id?: string;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <Input
      id={id}
      className={className}
      type="number"
      inputMode="decimal"
      min="0"
      step={step}
      placeholder={placeholder}
      value={typed ?? (value === null ? "" : String(value))}
      onChange={(e) => {
        const t = e.target.value;
        setTyped(t);
        if (t === "") onValue(null);
        else if (Number.isFinite(Number(t))) onValue(Number(t));
      }}
      onBlur={() => setTyped(null)}
      data-testid={testId}
    />
  );
}

function NumberField({ id, label, value, onChange, suffix, step = "any", width = "w-24" }: {
  id: string; label: string; value: number; onChange: (n: number) => void; suffix?: string; step?: string; width?: string;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-sm">{label}</Label>
      <div className="flex items-center gap-2">
        <NumInput id={id} className={`h-9 ${width}`} step={step} value={value} onValue={(n) => n !== null && onChange(n)} testId={`input-${id}`} />
        {suffix && <span className="text-sm text-muted-foreground">{suffix}</span>}
      </div>
    </div>
  );
}

type SettingsButtons = { dirty: boolean; saving: boolean; onSave: () => void; onReset: () => void };

function SaveSettingsButtons({ dirty, saving, onSave, onReset, testId }: SettingsButtons & { testId: string }) {
  return (
    <div className="flex gap-2">
      {dirty && <Button variant="ghost" onClick={onReset} data-testid={`button-reset-${testId}`}>Undo changes</Button>}
      <Button onClick={onSave} disabled={!dirty || saving} data-testid={`button-save-${testId}`}>
        {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save settings
      </Button>
    </div>
  );
}

// ---- Settings ----------------------------------------------------------------------

function SettingsCard({ settings: s, inputs, onChange, ...buttons }: SettingsButtons & { settings: PlanSettings; inputs: PlanInputs; onChange: (s: PlanSettings) => void }) {
  const set = (patch: Partial<PlanSettings>) => onChange({ ...s, ...patch });
  // Fermenters, then brites, each in name order.
  const byName = (a: PlanVessel, b: PlanVessel) => a.name.localeCompare(b.name, undefined, { numeric: true });
  const tanks = [...inputs.vessels.filter((v) => v.kind === "fermenter").sort(byName), ...inputs.vessels.filter((v) => v.kind === "brite").sort(byName)];
  const flavorName = (id: string) => inputs.flavors.find((f) => f.id === id)?.name ?? null;
  // What the next cycle keeps each tank for, on these settings.
  const keptNow = keptTanks(upcomingBrewDays(inputs.today, s, 1)[0], inputs, s, []);
  // The small pots the plan leaves out (owner, 2026-12-10), named so their absence above is explained.
  const pots = inputs.smallPots ?? [];
  const potList = pots.length <= 2 ? pots.join(" and ") : `${pots.slice(0, -1).join(", ")} and ${pots[pots.length - 1]}`;
  // A tank's flavor: any, one only, or (a fermenter) mostly one (owner, 2026-12-11).
  const keep = (vesselId: string, choice: string) => {
    const tankFlavors = { ...s.tankFlavors };
    const tankUsual = { ...s.tankUsual };
    delete tankFlavors[vesselId];
    delete tankUsual[vesselId];
    if (choice.startsWith("only:")) tankFlavors[vesselId] = choice.slice(5);
    if (choice.startsWith("usual:")) tankUsual[vesselId] = choice.slice(6);
    set({ tankFlavors, tankUsual });
  };
  // A flavor brewed in the small pots, or not (owner, 2026-12-10: the pots are "used mostly for brewing Hummingbrew").
  const togglePot = (flavorId: string) =>
    set({ potFlavors: s.potFlavors.includes(flavorId) ? s.potFlavors.filter((x) => x !== flavorId) : [...s.potFlavors, flavorId] });
  const weekdaySelect = (id: string, value: number, pick: (n: number) => void) => (
    <Select value={String(value)} onValueChange={(v) => pick(Number(v))}>
      <SelectTrigger id={id} className="h-9 w-40" data-testid={`select-${id}`}><SelectValue /></SelectTrigger>
      <SelectContent>{WEEKDAY_NAMES.map((n, i) => <SelectItem key={n} value={String(i)}>{n}</SelectItem>)}</SelectContent>
    </Select>
  );
  return (
    <Card data-testid="card-plan-settings">
      <CardContent className="space-y-5 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Rhythm and limits</h2>
            <p className="text-sm text-muted-foreground">What every cycle is planned within. Changes show below straight away; save them to keep them.</p>
          </div>
          <SaveSettingsButtons {...buttons} testId="settings" />
        </div>

        <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor="brew-day" className="text-sm">Brew day</Label>
            {weekdaySelect("brew-day", s.brewWeekday, (n) => set({ brewWeekday: n }))}
          </div>
          <div className="space-y-1">
            <Label htmlFor="drain-day" className="text-sm">Drain day</Label>
            {weekdaySelect("drain-day", s.drainWeekday, (n) => set({ drainWeekday: n }))}
          </div>
          <div className="space-y-1">
            <Label className="text-sm">Canning and kegging days</Label>
            <div className="flex flex-wrap gap-1.5" data-testid="can-days">
              {[1, 2, 3, 4, 5, 6].map((d) => {
                // Canning comes after the drain, so the drain day itself isn't one.
                const on = s.canWeekdays.includes(d) && d !== s.drainWeekday;
                return (
                  <Button key={d} type="button" size="sm" variant={on ? "default" : "outline"} className="h-9 px-2.5" aria-pressed={on}
                    disabled={d === s.drainWeekday} title={d === s.drainWeekday ? "The drain day" : undefined}
                    onClick={() => set({ canWeekdays: on ? (s.canWeekdays.length > 1 ? s.canWeekdays.filter((x) => x !== d) : s.canWeekdays) : [...s.canWeekdays, d].sort() })}
                    data-testid={`can-day-${d}`}>
                    {WEEKDAY_NAMES[d].slice(0, 3)}
                  </Button>
                );
              })}
            </div>
          </div>
          <NumberField id="fill" label="Fill each fermenter to" value={Math.round(s.fillShare * 100)} suffix="% of it" onChange={(n) => set({ fillShare: Math.min(1, Math.max(0.3, n / 100)) })} />
          <NumberField id="starter" label="Starter kept for the next batch" value={Math.round(s.starterShare * 100)} suffix="% of the batch" onChange={(n) => set({ starterShare: Math.min(0.7, Math.max(0, n / 100)) })} />
          <NumberField id="tea" label="Tea on a brew day, most" value={s.teaPerBrewDay} suffix="gal" onChange={(n) => set({ teaPerBrewDay: Math.min(5000, Math.max(0, n)) })} />
          <NumberField id="cases-per-day" label="Cases on a canning day, most" value={s.casesPerCanDay} step="1" suffix="cases" onChange={(n) => set({ casesPerCanDay: Math.min(5000, Math.max(1, Math.round(n))) })} />
          <NumberField id="half-barrels" label="Half-barrels the fridge takes" value={s.halfBarrels} step="1" onChange={(n) => set({ halfBarrels: Math.min(500, Math.max(0, Math.round(n))) })} />
          <div className="flex gap-4">
            <NumberField id="min-weeks" label="Stock, least" value={s.minWeeks} suffix="weeks" width="w-20" onChange={(n) => set({ minWeeks: Math.min(12, Math.max(0, n)) })} />
            <NumberField id="max-weeks" label="most" value={s.maxWeeks} suffix="weeks" width="w-20" onChange={(n) => set({ maxWeeks: Math.min(16, Math.max(1, n)) })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="growth" className="text-sm">Orders grow to</Label>
            <div className="flex flex-wrap items-center gap-2">
              <NumInput id="growth" className="h-9 w-20" step="0.1" value={s.growthTarget} onValue={(n) => n !== null && n >= 0.1 && n <= 10 && set({ growthTarget: n })} testId="input-growth" />
              <span className="text-sm text-muted-foreground">times today's by</span>
              <Input className="h-9 w-40" type="date" value={s.growthBy} onChange={(e) => e.target.value && set({ growthBy: e.target.value })} data-testid="input-growth-by" />
            </div>
          </div>
          <label className="flex items-center gap-3 self-end pb-1.5 text-sm">
            <Switch checked={s.seasonality} onCheckedChange={(v) => set({ seasonality: v })} data-testid="switch-season" />
            Follow the season, from the brewing history
          </label>
        </div>
        {s.maxWeeks < s.minWeeks && <p className="text-sm text-destructive">The most weeks of stock can't be below the least.</p>}

        {/* Owner, 2026-12-09: "we've limited FV1 and BT3 to just Sunbreak", and "We strongly prefer
            using a fermenter or brite at least 2x in a row for a consistent flavor." 2026-12-11:
            "the other 3 mostly dedicated to Mist, Island Hop, and Wildberry", and of cleaning a
            fermenter, "We should do it anyway every 4th batch or so." */}
        <div className="space-y-3 border-t pt-4" data-testid="plan-tanks">
          <div className="max-w-3xl">
            <h3 className="text-sm font-semibold">Tanks and flavors</h3>
            <p className="text-sm text-muted-foreground">
              A tank kept for one flavor only is planned for nothing else. A fermenter that is mostly one flavor brews that flavor whenever it is due. Another flavor goes into it
              only in a week its own flavor isn't due, and then into the tank that is cleaned anyway or is nearest its cleaning, since a change of flavor means a cleaning.
              Any other fermenter or brite is saved for its flavor until it has had it a set number of times in a row, while more of that flavor is due within two weeks.
              A fermenter is cleaned before a change of flavor and after the number of batches set here. The cycles list each cleaning and say why.
            </p>
          </div>
          <div className="flex flex-wrap gap-x-8 gap-y-4">
            <NumberField id="batches-in-a-row" label="Keep a tank on its flavor for" value={s.batchesInARow} step="1" width="w-20" suffix="batches in a row"
              onChange={(n) => set({ batchesInARow: Math.min(6, Math.max(1, Math.round(n))) })} />
            <NumberField id="clean-every" label="Clean a fermenter after" value={s.cleanEvery} step="1" width="w-20" suffix="batches"
              onChange={(n) => set({ cleanEvery: Math.min(12, Math.max(1, Math.round(n))) })} />
          </div>
          <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
            {tanks.map((v) => {
              const only = s.tankFlavors[v.id];
              const usual = v.kind === "fermenter" && !only ? s.tankUsual[v.id] : undefined;
              const choice = only ? `only:${only}` : usual ? `usual:${usual}` : "any";
              const lastName = v.run ? flavorName(v.run.flavorId) ?? "a flavor not planned now" : null;
              const saved = keptNow.get(v.id);
              const count = v.kind === "fermenter" ? v.cleaning : null;
              const cleanNext = !!count && (count.batches >= s.cleanEvery || v.needsCleaning);
              // Set to a flavor the plan leaves to the small pots: nothing is planned for a tank kept for it.
              const potSet = [only, usual].find((id) => !!id && s.potFlavors.includes(id));
              return (
                <div key={v.id} className="space-y-1" data-testid={`tank-${v.name}`}>
                  <Label htmlFor={`kept-${v.id}`} className="text-sm">{v.name}</Label>
                  <Select value={choice} onValueChange={(f) => keep(v.id, f)}>
                    <SelectTrigger id={`kept-${v.id}`} className="h-9 w-48" data-testid={`select-kept-${v.name}`}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="any">Any flavor</SelectItem>
                      {v.kind === "fermenter" && (
                        <SelectGroup>
                          <SelectLabel>Mostly, another mixed in now and then</SelectLabel>
                          {inputs.flavors.map((f) => <SelectItem key={f.id} value={`usual:${f.id}`}>Mostly {f.name}</SelectItem>)}
                        </SelectGroup>
                      )}
                      <SelectGroup>
                        {v.kind === "fermenter" && <SelectLabel>Only, nothing else</SelectLabel>}
                        {inputs.flavors.map((f) => <SelectItem key={f.id} value={`only:${f.id}`}>{f.name} only</SelectItem>)}
                      </SelectGroup>
                      {choice !== "any" && flavorName(only ?? usual ?? "") === null && <SelectItem value={choice}>A flavor not planned now</SelectItem>}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground" data-testid={`text-run-${v.name}`}>
                    {v.run ? `Last ${v.run.count === 1 ? "batch" : `${v.run.count} batches`}: ${lastName}` : "No batches yet"}
                    {saved && !saved.own && <><br />Saved for {nextInRow(saved, flavorName(saved.flavorId) ?? "it")}</>}
                  </p>
                  {count && (
                    <p className={`text-xs ${cleanNext ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`} data-testid={`text-cleaning-${v.name}`}>
                      {cleanCountWord(count)}{cleanNext ? ": cleaned before its next brew" : ""}
                    </p>
                  )}
                  {potSet && (
                    <p className="text-xs text-amber-700 dark:text-amber-400" data-testid={`text-pot-tank-${v.name}`}>
                      {flavorName(potSet) ?? "Its flavor"} is brewed in the small pots, so the plan {only ? "puts nothing in this tank" : "gives this tank to any flavor"}.
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          {pots.length > 0 && (
            <p className="max-w-3xl text-sm text-muted-foreground" data-testid="text-plan-small-pots">
              {potList} {pots.length === 1 ? "is a small pot and is" : "are small pots and are"} left out of the plan: a batch that size has no brite or canning day of its own.
              Add {pots.length === 1 ? "its" : "their"} brews on the tank map.
            </p>
          )}
          {(pots.length > 0 || s.potFlavors.length > 0) && (
            <div className="max-w-3xl space-y-1.5" data-testid="plan-pot-flavors">
              <Label className="text-sm">Flavors brewed in the small pots</Label>
              <div className="flex flex-wrap gap-1.5">
                {inputs.flavors.map((f) => {
                  const on = s.potFlavors.includes(f.id);
                  return (
                    <Button key={f.id} type="button" size="sm" variant={on ? "default" : "outline"} className="h-9 px-2.5" aria-pressed={on} onClick={() => togglePot(f.id)} data-testid={`pot-flavor-${f.name}`}>
                      {f.name}
                    </Button>
                  );
                })}
              </div>
              <p className="text-sm text-muted-foreground">
                A flavor picked here gets no brew in the fermenters from the plan. Its forecast and its stock still show, counting what the pots hold of it, and a cycle says when it is due.
              </p>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// ---- Forecast ----------------------------------------------------------------------

function ForecastCard({ inputs, settings: s, onChange, ...buttons }: SettingsButtons & { inputs: PlanInputs; settings: PlanSettings; onChange: (s: PlanSettings) => void }) {
  const thisWeek = mondayOf(inputs.today);
  const later = mondayOf(s.growthBy) > thisWeek ? mondayOf(s.growthBy) : null;
  const setBase = (flavorId: string, patch: Partial<{ cases: number; sixtels: number }> | null) => {
    const baseline = { ...s.baseline };
    if (patch === null) delete baseline[flavorId];
    else {
      const was = baseline[flavorId] ?? inputs.history[flavorId] ?? { cases: 0, sixtels: 0 };
      baseline[flavorId] = { cases: Math.max(0, patch.cases ?? was.cases), sixtels: Math.max(0, patch.sixtels ?? was.sixtels) };
    }
    onChange({ ...s, baseline });
  };
  return (
    <Card data-testid="card-plan-forecast">
      <CardContent className="space-y-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-3xl">
            <h2 className="text-lg font-semibold">Forecast</h2>
            <p className="text-sm text-muted-foreground">
              A typical week now is the average of the orders from {dayWord(inputs.historyFrom, "MMM d")} to {dayWord(inputs.historyTo, "MMM d")}. Type over it for a flavor
              whose orders are about to change, such as a new distributor's; clear it to go back to the orders. Growth and the season are added on top.
            </p>
          </div>
          {buttons.dirty && <SaveSettingsButtons {...buttons} testId="forecast" />}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm" data-testid="table-forecast">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Flavor</th>
                <th className="py-2 pr-3 font-medium">Ordered a week lately</th>
                <th className="py-2 pr-3 font-medium">Typical week now: cases, sixtels</th>
                <th className="py-2 pr-3 font-medium">This week</th>
                {later && <th className="py-2 font-medium">Week of {dayWord(later, "MMM d")}</th>}
              </tr>
            </thead>
            <tbody>
              {inputs.flavors.map((f) => {
                const hist = inputs.history[f.id] ?? { cases: 0, sixtels: 0 };
                const own = s.baseline[f.id];
                const now = weekDemand(f.id, thisWeek, inputs, s);
                const then = later ? weekDemand(f.id, later, inputs, s) : null;
                return (
                  <tr key={f.id} className="border-b last:border-0" data-testid={`forecast-row-${f.id}`}>
                    <td className="py-2 pr-3 font-medium">{f.name}<PotTag on={s.potFlavors.includes(f.id)} /></td>
                    <td className="py-2 pr-3 tabular-nums text-muted-foreground">{one(hist.cases)} cases, {one(hist.sixtels)} sixtels</td>
                    <td className="py-2 pr-3">
                      <div className="flex items-center gap-1.5">
                        <NumInput className="h-8 w-20 tabular-nums" value={own ? own.cases : null} placeholder={String(one(hist.cases))}
                          onValue={(n) => (n === null && !own?.sixtels ? setBase(f.id, null) : setBase(f.id, { cases: n ?? 0 }))}
                          testId={`input-base-cases-${f.id}`} />
                        <NumInput className="h-8 w-16 tabular-nums" value={own ? own.sixtels : null} placeholder={String(one(hist.sixtels))}
                          onValue={(n) => (n === null && !own?.cases ? setBase(f.id, null) : setBase(f.id, { sixtels: n ?? 0 }))}
                          testId={`input-base-sixtels-${f.id}`} />
                        {own && <Button size="sm" variant="ghost" className="h-8 px-2 text-xs" onClick={() => setBase(f.id, null)} data-testid={`button-base-clear-${f.id}`}>Use orders</Button>}
                      </div>
                    </td>
                    <td className="py-2 pr-3 tabular-nums">{one(now.cases)}, {one(now.sixtels)} <span className="text-xs text-muted-foreground">({galWord(demandGallons(now))})</span></td>
                    {then && <td className="py-2 tabular-nums">{one(then.cases)}, {one(then.sixtels)} <span className="text-xs text-muted-foreground">({galWord(demandGallons(then))})</span></td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

// ---- Capacity ----------------------------------------------------------------------

const LIMIT_WORDS: Record<CapacityLimit["by"], string> = { fermenters: "the fermenters", tea: "the tea", brites: "the brites", canning: "canning" };

function CapacityCard({ inputs, settings: s }: { inputs: PlanInputs; settings: PlanSettings }) {
  const cap = cycleCapacity(inputs, s);
  const weeks = forecastWeeks(inputs, s, 52);
  const growthWeek = weeks.find((w) => w.monday >= mondayOf(s.growthBy)) ?? null;
  const passes = weeks.find((w) => w.gallons > cap.least.gallons) ?? null;
  const fermenters = inputs.vessels.filter((v) => v.kind === "fermenter").length;
  const brites = inputs.vessels.filter((v) => v.kind === "brite").length;
  // Brewed in the small pots, so no part of what the fermenters' week has to make.
  const inPots = potFlavorNames(inputs, s);
  const from: Record<CapacityLimit["by"], string> = {
    fermenters: `${fermenters} fermenters filled to ${Math.round(s.fillShare * 100)}%, ${Math.round(s.starterShare * 100)}% kept back as starter`,
    tea: "the most tea a brew day brews",
    brites: `${brites} brites and ${s.halfBarrels} half-barrels`,
    canning: `${s.casesPerCanDay} cases a day on ${cap.canDays} ${cap.canDays === 1 ? "day" : "days"}, with the kegs alongside`,
  };
  return (
    <Card data-testid="card-plan-capacity">
      <CardContent className="space-y-3 p-5">
        <div className="max-w-3xl">
          <h2 className="text-lg font-semibold">What a week can make</h2>
          <p className="text-sm" data-testid="text-capacity">
            At this rhythm a week makes at most about {galWord(cap.least.gallons)}, limited by {LIMIT_WORDS[cap.least.by]}. The forecast is {galWord(weeks[0].gallons)} this week
            {growthWeek ? ` and ${galWord(growthWeek.gallons)} the week of ${dayWord(growthWeek.monday, "MMM d")}` : ""}.{" "}
            {passes
              ? `It passes what a week can make in the week of ${dayWord(passes.monday, "MMM d, yyyy")}.`
              : "It stays under what a week can make for the next year."}
            {inPots.length > 0 && ` ${listWords(inPots)} ${inPots.length === 1 ? "is" : "are"} brewed in the small pots and ${inPots.length === 1 ? "isn't" : "aren't"} counted here.`}
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-sm" data-testid="table-capacity">
            <tbody>
              {cap.limits.map((l) => (
                <tr key={l.by} className="border-b last:border-0">
                  <td className={`py-1.5 pr-3 ${l.by === cap.least.by ? "font-semibold" : ""}`}>{LIMIT_WORDS[l.by][0].toUpperCase() + LIMIT_WORDS[l.by].slice(1)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{galWord(l.gallons)}</td>
                  <td className="py-1.5 text-muted-foreground">{from[l.by]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

// ---- Projection --------------------------------------------------------------------

const STATUS_STYLE: Record<string, string> = {
  out: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
  low: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  ok: "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200",
  high: "bg-sky-50 text-sky-900 dark:bg-sky-950/60 dark:text-sky-200",
};

function ProjectionCard({ inputs, settings: s, projection }: { inputs: PlanInputs; settings: PlanSettings; projection: ReturnType<typeof projectStock> }) {
  const weeks = projection[0]?.weeks ?? [];
  const inPots = potFlavorNames(inputs, s);
  return (
    <Card data-testid="card-plan-projection">
      <CardContent className="space-y-3 p-5">
        <div className="max-w-3xl">
          <h2 className="text-lg font-semibold">Stock, week by week</h2>
          <p className="text-sm text-muted-foreground">
            Weeks of stock at the end of each week: what's packaged and in the fridge, plus what's in the tanks and the cycles below once canned or kegged, less the forecast.
            {inPots.length > 0 && ` ${listWords(inPots)} ${inPots.length === 1 ? "is" : "are"} brewed in the small pots: the plan adds no brews, so ${inPots.length === 1 ? "its" : "their"} stock runs down from what's on hand and what the pots hold now.`}
          </p>
          <div className="mt-2 flex flex-wrap gap-2 text-xs">
            <span className={`rounded px-2 py-0.5 ${STATUS_STYLE.out}`}>Out</span>
            <span className={`rounded px-2 py-0.5 ${STATUS_STYLE.low}`}>Under {s.minWeeks} weeks</span>
            <span className={`rounded px-2 py-0.5 ${STATUS_STYLE.ok}`}>{s.minWeeks} to {s.maxWeeks} weeks</span>
            <span className={`rounded px-2 py-0.5 ${STATUS_STYLE.high}`}>Over {s.maxWeeks} weeks</span>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm" data-testid="table-projection">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Flavor</th>
                <th className="py-2 pr-3 font-medium">Now</th>
                {weeks.map((w) => <th key={w.monday} className="py-2 pr-1 text-center font-medium">{dayWord(w.monday, "MMM d")}</th>)}
              </tr>
            </thead>
            <tbody>
              {projection.map((f) => (
                <tr key={f.flavorId} className="border-b last:border-0" data-testid={`projection-row-${f.flavorId}`}>
                  <td className="py-1.5 pr-3 font-medium">{f.name}<PotTag on={s.potFlavors.includes(f.flavorId)} /></td>
                  <td className="py-1.5 pr-3 tabular-nums text-muted-foreground">{galWord(Math.max(0, f.weeks[0]?.start ?? 0))}</td>
                  {f.weeks.map((w) => (
                    <td key={w.monday} className="px-0.5 py-1">
                      <div
                        className={`rounded px-1.5 py-1 text-center tabular-nums ${STATUS_STYLE[w.status]}`}
                        title={`Week of ${dayWord(w.monday, "MMM d")}: starts at ${galWord(w.start)}, ${galWord(w.made)} made, ${galWord(w.sold)} sold, ends at ${galWord(w.end)}, about ${Math.round(w.end / GALLONS_PER_CASE)} cases' worth`}
                        data-testid={`projection-${f.flavorId}-${w.monday}`}
                      >
                        {w.end < 0 ? "out" : w.cover === null ? "–" : `${one(w.cover)} wk`}
                      </div>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted-foreground">Today is {dayWord(inputs.today)}. Hover a week for its gallons.</p>
      </CardContent>
    </Card>
  );
}

// ---- A cycle -----------------------------------------------------------------------

/** A cycle on the tank map for a brew day the rhythm no longer has: it can only be taken off. */
function OffRhythmCycle({ cycle, onDone }: { cycle: SavedCycle; onDone: () => void }) {
  const { toast } = useToast();
  const undeploy = useMutation({
    mutationFn: (): Promise<{ removed: number; kept: number }> => apiRequest("DELETE", `${PLAN_URL}/cycles/${cycle.brewDay}/deploy`),
    onSuccess: (r) => {
      toast({ title: `Taken off the tank map: ${r.removed} ${r.removed === 1 ? "task" : "tasks"}`, description: r.kept ? `${r.kept} already checked off stay.` : undefined });
      onDone();
    },
    onError: (e) => toast({ title: "Still on the tank map", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  return (
    <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-amber-700 dark:text-amber-400" data-testid={`text-off-rhythm-${cycle.brewDay}`}>
      The cycle brewed {dayWord(cycle.brewDay)} is on the tank map from before the brew day changed.
      <Button size="sm" variant="outline" className="h-7" disabled={undeploy.isPending} onClick={() => undeploy.mutate()} data-testid={`button-undeploy-off-${cycle.brewDay}`}>
        Take it off the tank map
      </Button>
    </p>
  );
}

function CycleCard({ brewDay, lines, notes, proposed, edited, saved, tasks, inputs, settings, settingsDirty, earlier, onEdit, onDiscard, onDone }: {
  brewDay: string;
  lines: PlanLine[];
  notes: string[];
  proposed: boolean;
  edited: boolean;
  saved: SavedCycle | null;
  tasks: { total: number; done: number } | null;
  inputs: PlanInputs;
  settings: PlanSettings;
  /** Settings changed and not saved: a cycle is saved and deployed only on saved settings. */
  settingsDirty: boolean;
  earlier: PlanLine[];
  onEdit: (lines: PlanLine[]) => void;
  onDiscard: () => void;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const days = cycleDays(brewDay, settings);
  const allDays = [days.brew, days.drain, ...days.cans];
  const vessels = inputs.vessels;
  const checks = cycleChecks(brewDay, lines, inputs, settings, earlier);
  const deployed = !!saved?.deployedAt;
  // Saved after it went on the tank map: the tank map still has the lines as deployed
  // (review, 2026-12-07), so it stays possible to update it.
  const savedSinceDeploy = deployed && !!saved && saved.updatedAt > saved.deployedAt!;
  const onTheseDays = inputs.otherTasks.filter((t) => allDays.includes(t.dueDate));

  const save = useMutation({
    mutationFn: () => apiRequest("PUT", `${PLAN_URL}/cycles/${brewDay}`, { lines }),
    onSuccess: () => {
      toast({ title: `Cycle of ${dayWord(brewDay, "MMM d")} saved`, description: deployed ? "The tank map has it as it was deployed until it's deployed again." : undefined });
      onDone();
    },
    onError: (e) => toast({ title: "Not saved", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  const deploy = useMutation({
    mutationFn: (): Promise<{ added: number; replaced: number; kept: number }> => apiRequest("POST", `${PLAN_URL}/cycles/${brewDay}/deploy`, { lines }),
    onSuccess: (r) => {
      toast({
        title: `On the tank map: ${r.added} ${r.added === 1 ? "task" : "tasks"}`,
        description: [r.replaced ? `The ${r.replaced} it put there before were replaced.` : "", r.kept ? `${r.kept} already checked off stay as they are.` : ""].filter(Boolean).join(" ") || undefined,
      });
      onDone();
    },
    onError: (e) => toast({ title: "Not deployed", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  const undeploy = useMutation({
    mutationFn: (): Promise<{ removed: number; kept: number }> => apiRequest("DELETE", `${PLAN_URL}/cycles/${brewDay}/deploy`),
    onSuccess: (r) => {
      toast({ title: `Taken off the tank map: ${r.removed} ${r.removed === 1 ? "task" : "tasks"}`, description: r.kept ? `${r.kept} already checked off stay.` : undefined });
      onDone();
    },
    onError: (e) => toast({ title: "Still on the tank map", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  const reset = useMutation({
    mutationFn: () => apiRequest("DELETE", `${PLAN_URL}/cycles/${brewDay}`),
    onSuccess: () => onDone(),
    onError: (e) => toast({ title: "Not reset", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  const busy = save.isPending || deploy.isPending || undeploy.isPending || reset.isPending;

  const proposeAgain = () => {
    // On the tank map: a fresh proposal to look over and deploy again. Saved: forget the saved lines. Otherwise drop the changes.
    if (deployed) onEdit(proposeCycle(brewDay, inputs, settings, earlier, newLineId).lines);
    else if (saved) reset.mutate();
    else onDiscard();
  };
  // A change to the brews redoes the cleaning they need, and the drains, canning and kegging that follow from them.
  const rework = (next: PlanLine[]) => {
    const brews = next.filter((l) => l.kind === "brew");
    onEdit([...withCleaning(brewDay, brews, inputs, settings, earlier, newLineId), ...followThrough(brewDay, brews, inputs, settings, earlier, newLineId)]);
  };
  const change = (id: string, patch: Partial<PlanLine>) => {
    const was = lines.find((l) => l.id === id);
    // A cleaning moved to another tank is for that tank's brew.
    const forBrew = was?.kind === "clean" && patch.vesselId ? lines.find((l) => l.kind === "brew" && l.vesselId === patch.vesselId)?.flavorId : undefined;
    const next = lines.map((l) => (l.id === id ? { ...l, ...patch, ...(forBrew ? { flavorId: forBrew } : {}) } : l));
    if (was?.kind === "brew") rework(next);
    else onEdit(next);
  };
  const remove = (id: string) => {
    const next = lines.filter((l) => l.id !== id);
    if (lines.find((l) => l.id === id)?.kind === "brew") rework(next);
    else onEdit(next);
  };
  const add = (kind: PlanLineKind) => {
    const brewedInto = new Set(lines.filter((l) => l.kind === "brew").map((l) => l.vesselId));
    const fermenter = vessels.find((v) => v.kind === "fermenter" && !brewedInto.has(v.id)) ?? vessels.find((v) => v.kind === "fermenter");
    const brite = vessels.find((v) => v.kind === "brite");
    // A cleaning added by hand: a fermenter this cycle brews into and doesn't clean yet, on the brew day.
    const cleaned = new Set(lines.filter((l) => l.kind === "clean").map((l) => l.vesselId));
    const toClean = lines.find((l) => l.kind === "brew" && !cleaned.has(l.vesselId)) ?? lines.find((l) => l.kind === "brew");
    const line: PlanLine = {
      id: newLineId(),
      day: kind === "brew" || kind === "clean" ? days.brew : kind === "drain" ? days.drain : days.cans[0],
      kind,
      vesselId: (kind === "clean" ? vessels.find((v) => v.id === toClean?.vesselId) ?? fermenter : kind === "brew" || kind === "drain" ? fermenter : brite)?.id ?? "",
      toVesselId: kind === "drain" ? brite?.id ?? null : null,
      flavorId: (kind === "clean" ? toClean?.flavorId : undefined) ?? inputs.flavors[0]?.id ?? "",
      gallons: kind === "brew" ? Math.round((fermenter?.capacityGal ?? 0) * settings.fillShare * (1 - settings.starterShare)) : kind === "drain" ? 0 : null,
      cases: kind === "can" ? 0 : null,
      sixtels: kind === "keg" ? 0 : null,
      halfBarrels: kind === "keg" ? 0 : null,
    };
    if (kind === "brew") rework([...lines, line]);
    // A cleaning goes ahead of the brews, as the floor does it.
    else if (kind === "clean") onEdit([line, ...lines]);
    else onEdit([...lines, line]);
  };

  const fridgeIds = new Set(vessels.filter((v) => v.kind === "fridge").map((v) => v.id));
  const tea = lines.filter((l) => l.kind === "brew").reduce((a, l) => a + (l.gallons ?? 0), 0);
  const fermentersUsed = new Set(lines.filter((l) => l.kind === "brew").map((l) => l.vesselId)).size;
  const britesUsed = new Set(lines.filter((l) => l.kind === "drain" && vessels.find((v) => v.id === l.toVesselId)?.kind === "brite").map((l) => l.toVesselId)).size;
  const packaged = lines.filter((l) => !fridgeIds.has(l.vesselId)).reduce((a, l) => a + lineGallonsOut(l), 0);
  const status = deployed && edited ? "Changed since it went on the tank map"
    : savedSinceDeploy ? "Saved since it went on the tank map, not updated there yet"
    : deployed ? `On the tank map${tasks ? `, ${tasks.done} of ${tasks.total} done` : ""}`
      : edited ? "Changed, not saved" : proposed ? "Proposed" : "Saved";

  return (
    <Card data-testid={`cycle-${brewDay}`}>
      <CardContent className="space-y-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Brewed {dayWord(brewDay, "EEEE, MMM d")}</h2>
            <p className="text-sm text-muted-foreground">
              Drain {dayWord(days.drain)}, can and keg {listWords(days.cans.map((d) => dayWord(d)))}.
            </p>
            {lines.length > 0 && (
              <p className="mt-1 text-sm tabular-nums" data-testid={`cycle-summary-${brewDay}`}>
                {Math.round(tea)} of {settings.teaPerBrewDay} gal of tea · {fermentersUsed} of {vessels.filter((v) => v.kind === "fermenter").length} fermenters · {britesUsed} of {vessels.filter((v) => v.kind === "brite").length} brites · {galWord(packaged)} packaged or kegged
              </p>
            )}
          </div>
          <Badge variant={deployed && !edited && !savedSinceDeploy ? "default" : "secondary"} data-testid={`cycle-status-${brewDay}`}>{status}</Badge>
        </div>

        {lines.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid={`cycle-empty-${brewDay}`}>Nothing planned for this cycle.</p>
        ) : (
          allDays.map((d) => {
            const here = lines.filter((l) => l.day === d);
            if (here.length === 0) return null;
            const role = d === days.brew ? "Brew" : d === days.drain ? "Drain" : "Can and keg";
            return (
              <div key={d} className="space-y-1.5">
                <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{role} · {dayWord(d)}</div>
                {here.map((l) => (
                  <LineRow key={l.id} line={l} canDays={days.cans} cycleDays={allDays} inputs={inputs} onChange={(p) => change(l.id, p)} onRemove={() => remove(l.id)} />
                ))}
              </div>
            );
          })
        )}

        <div className="flex flex-wrap items-center gap-2">
          {(["brew", "clean", "drain", "can", "keg"] as const).map((k) => (
            <Button key={k} size="sm" variant="outline" onClick={() => add(k)} data-testid={`button-add-${k}-${brewDay}`}>
              <Plus className="mr-1 h-3.5 w-3.5" />{KIND_WORDS[k]}
            </Button>
          ))}
          <span className="text-xs text-muted-foreground">Changing a brew redoes its cleaning and the drains, canning and kegging after it.</span>
        </div>

        {(checks.problems.length > 0 || checks.notes.length > 0 || notes.length > 0 || onTheseDays.length > 0) && (
          <ul className="space-y-1 text-sm" data-testid={`cycle-notes-${brewDay}`}>
            {checks.problems.map((w) => <li key={w} className="text-amber-700 dark:text-amber-400">{w}</li>)}
            {[...notes, ...checks.notes].map((n) => <li key={n} className="text-muted-foreground">{n}</li>)}
            {onTheseDays.length > 0 && (
              <li className="text-muted-foreground">
                Already on the checklists for these days, added by hand: {onTheseDays.map((t) => `${dayWord(t.dueDate, "EEE")} ${t.kind}${t.vesselName ? ` ${t.vesselName}` : ""}${t.flavorName ? ` ${t.flavorName}` : ""}`).join("; ")}.
              </li>
            )}
          </ul>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
          {settingsDirty && <span className="mr-auto text-xs text-muted-foreground" data-testid={`text-settings-first-${brewDay}`}>Save the settings first to save or deploy a cycle.</span>}
          {deployed && (
            <Button variant="ghost" disabled={busy} onClick={() => undeploy.mutate()} data-testid={`button-undeploy-${brewDay}`}>Take off the tank map</Button>
          )}
          <Button variant="outline" disabled={busy || (proposed && !edited)} onClick={proposeAgain} data-testid={`button-repropose-${brewDay}`}>Propose again</Button>
          <Button variant="outline" disabled={busy || settingsDirty || (!edited && !proposed)} onClick={() => save.mutate()} data-testid={`button-save-${brewDay}`}>
            {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save
          </Button>
          <Button disabled={busy || settingsDirty || lines.length === 0 || (deployed && !edited && !savedSinceDeploy)} onClick={() => deploy.mutate()} data-testid={`button-deploy-${brewDay}`}>
            {deploy.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{deployed ? "Update the tank map" : "Deploy to the tank map"}
          </Button>
        </div>
        {inputs.flavors.length === 0 && <p className="text-sm text-destructive">No flavor has a Brew recipe, so there's nothing to plan.</p>}
      </CardContent>
    </Card>
  );
}

function LineRow({ line: l, canDays, cycleDays: allDays, inputs, onChange, onRemove }: {
  line: PlanLine; canDays: string[]; cycleDays: string[]; inputs: PlanInputs; onChange: (p: Partial<PlanLine>) => void; onRemove: () => void;
}) {
  const fromKinds = l.kind === "brew" || l.kind === "drain" ? ["fermenter"] : l.kind === "can" ? ["brite", "fridge"] : l.kind === "clean" ? ["fermenter", "brite"] : ["brite", "fermenter", "fridge"];
  const from = inputs.vessels.filter((v) => fromKinds.includes(v.kind));
  // A drain goes into a brite, or into kegs in the fridge (owner, 2026-12-04), counted in kegs.
  const drainTo = [...inputs.vessels.filter((v) => v.kind === "brite"), ...inputs.vessels.filter((v) => v.kind === "fridge")];
  const intoKegs = l.kind === "drain" && inputs.vessels.find((v) => v.id === l.toVesselId)?.kind === "fridge";
  const pickDrainTo = (id: string) => {
    const fridge = inputs.vessels.find((v) => v.id === id)?.kind === "fridge";
    if (fridge === intoKegs) onChange({ toVesselId: id });
    else if (fridge) onChange({ toVesselId: id, gallons: null, halfBarrels: Math.max(1, Math.floor((l.gallons ?? 0) / KEG_GALLONS.half)), sixtels: 0 });
    else onChange({ toVesselId: id, gallons: Math.round(lineGallonsOut(l)), halfBarrels: null, sixtels: null });
  };
  const amount = (key: "gallons" | "cases" | "sixtels" | "halfBarrels", label: string) => (
    <label className="flex items-center gap-1.5 text-sm">
      <NumInput className="h-8 w-20 tabular-nums" step={key === "gallons" ? "any" : "1"} value={l[key]}
        onValue={(n) => onChange({ [key]: n === null ? null : key === "gallons" ? n : Math.max(0, Math.round(n)) })}
        testId={`input-line-${key}-${l.id}`} />
      <span className="text-muted-foreground">{label}</span>
    </label>
  );
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border px-2 py-1.5" data-testid={`line-${l.id}`}>
      <span className="w-12 text-sm font-medium">{KIND_WORDS[l.kind]}</span>
      <Select value={l.vesselId} onValueChange={(v) => onChange({ vesselId: v })}>
        <SelectTrigger className="h-8 w-28" aria-label="Tank" data-testid={`select-line-vessel-${l.id}`}><SelectValue placeholder="Tank" /></SelectTrigger>
        <SelectContent>{from.map((v) => <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>)}</SelectContent>
      </Select>
      {l.kind === "drain" && (
        <>
          <span className="text-sm text-muted-foreground">to</span>
          <Select value={l.toVesselId ?? ""} onValueChange={pickDrainTo}>
            <SelectTrigger className="h-8 w-36" aria-label="To" data-testid={`select-line-to-${l.id}`}><SelectValue placeholder="Brite" /></SelectTrigger>
            <SelectContent>{drainTo.map((v) => <SelectItem key={v.id} value={v.id}>{v.kind === "fridge" ? `Kegs in the ${v.name.toLowerCase()}` : v.name}</SelectItem>)}</SelectContent>
          </Select>
        </>
      )}
      {/* A cleaning is for the brew it comes before: a tank holding that flavor's starter keeps
          it through the cleaning. It can go on any day of the cycle its tank is free. */}
      {l.kind === "clean" && <span className="text-sm text-muted-foreground">for</span>}
      <Select value={l.flavorId} onValueChange={(v) => onChange({ flavorId: v })}>
        <SelectTrigger className="h-8 w-36" aria-label="Flavor" data-testid={`select-line-flavor-${l.id}`}><SelectValue placeholder="Flavor" /></SelectTrigger>
        <SelectContent>{inputs.flavors.map((f) => <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>)}</SelectContent>
      </Select>
      {l.kind === "clean" && (
        <Select value={l.day} onValueChange={(v) => onChange({ day: v })}>
          <SelectTrigger className="h-8 w-32" aria-label="Day" data-testid={`select-line-day-${l.id}`}><SelectValue /></SelectTrigger>
          <SelectContent>
            {Array.from(new Set([...allDays, l.day])).sort().map((d) => <SelectItem key={d} value={d}>{dayWord(d)}</SelectItem>)}
          </SelectContent>
        </Select>
      )}
      {l.kind === "brew" && amount("gallons", "gal of fresh tea")}
      {l.kind === "drain" && !intoKegs && amount("gallons", "gal")}
      {intoKegs && <>{amount("halfBarrels", "half-barrels")}{amount("sixtels", "sixtels")}</>}
      {l.kind === "can" && amount("cases", "cases")}
      {l.kind === "keg" && <>{amount("sixtels", "sixtels")}{amount("halfBarrels", "half-barrels")}</>}
      {(l.kind === "can" || l.kind === "keg") && canDays.length > 1 && (
        <Select value={l.day} onValueChange={(v) => onChange({ day: v })}>
          <SelectTrigger className="h-8 w-32" aria-label="Day" data-testid={`select-line-day-${l.id}`}><SelectValue /></SelectTrigger>
          <SelectContent>
            {Array.from(new Set([...canDays, l.day])).sort().map((d) => <SelectItem key={d} value={d}>{dayWord(d)}</SelectItem>)}
          </SelectContent>
        </Select>
      )}
      <Button size="icon" variant="ghost" className="ml-auto h-8 w-8 text-muted-foreground" aria-label="Remove this line" onClick={onRemove} data-testid={`button-remove-line-${l.id}`}>
        <Trash2 className="h-4 w-4" />
      </Button>
    </div>
  );
}
