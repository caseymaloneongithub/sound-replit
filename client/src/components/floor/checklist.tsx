/**
 * The week's checklist on a tab (owner, 2026-11-22): "a weekly checklist for brewing and
 * draining that I populate ... a weekly checklist for canning and kegging". Tasks are
 * listed by day; tapping one's circle checks it off, and for a brew, a drain, a canning
 * or a kegging that opens a short confirmation of the amounts, because checking it off
 * records the tank event and logs the production in the inventory (server/floor-tasks.ts).
 * A cleaning asks one thing, and only of a tank holding starter: whether it goes back in.
 * Where the week as planned can't work, the task says why (shared/floor-tasks.ts planWeek).
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { refreshStockViews } from "@/lib/stock-views";
import { GALLONS_PER_CASE } from "@shared/profitability";
import { KEG_GALLONS, REMAINDER_GALLONS, SIXTELS_PER_HALF_BARREL, briteRoom, isSmallPot, kegCountWord, type KegSize, type Leaves, type TankMapData, type TankMapVessel } from "@shared/tank-map";
import {
  AREA_CHECKLIST_TITLES,
  AREA_KINDS,
  TASK_KIND_LABELS,
  breweryDay,
  brewStartsNewBatch,
  cleanHolds,
  cleanKeepsByDefault,
  cleanedBeforeBatch,
  halfBarrelsForCases,
  kegsWord,
  taskGallonsOut,
  taskProblem,
  taskRecordedNothing,
  taskText,
  type BrewOnto,
  type FloorTask,
  type FloorTasksData,
  type TaskArea,
  type TaskFields,
  type TaskKind,
  type WeekPlan,
} from "@shared/floor-tasks";
import {
  FLOOR_TASKS_URL,
  FlavorDot,
  FlavorSelect,
  LeavesPicker,
  TANK_MAP_KEY,
  TOUCH,
  briteTakes,
  calendarDayWord,
  dateWord,
  fromInput,
  gal,
  heldWord,
  inputDate,
  leavesChoice,
  leavesOptions,
  timeWord,
  todayInput,
} from "./shared";

type Recipes = FloorTasksData["recipes"];
type Run = { method: string; url: string; body?: unknown; done: string };

const one = (n: number) => Number(n.toFixed(1));
const casesWord = (n: number) => `${n} ${n === 1 ? "case" : "cases"}`;
/** How the cases entered compare with the task's goal; null until there is a count to compare. */
const casesGoalLine = (cases: number, goal: number | null) =>
  !goal || !(Number.isInteger(cases) && cases > 0) ? null
    : cases === goal ? "That is the goal."
    : `${Math.abs(cases - goal)} ${cases < goal ? "under" : "over"} the goal of ${casesWord(goal)}.`;
/** Half-barrels of one flavor in the fridge. */
const halfBarrelsIn = (fridge: TankMapVessel | null | undefined, flavorId: string | null | undefined) =>
  (fridge?.fills ?? []).filter((f) => f.flavorId === flavorId && (f.kegSize ?? "half") === "half").reduce((sum, f) => sum + (f.kegs ?? 0), 0);

/**
 * What a tank to be cleaned holds that can go back in afterwards, as the map has it: its
 * starter, or what a drained batch left (shared/floor-tasks.ts cleanHolds), and its flavor.
 */
function heldThroughCleaning(v: TankMapVessel | null | undefined) {
  if (!v || v.kind === "fridge") return null;
  const f = v.fills[0] ?? null;
  const holds = cleanHolds({ kind: v.kind, status: v.status, starterFlavorId: v.starterFlavorId, batch: f ? { flavorId: f.flavorId, gallons: f.volumeGal ?? 0, gallonsIn: f.volumeGalIn } : null });
  if (!holds) return null;
  return { ...holds, flavorName: (holds.as === "starter" ? v.starterFlavorName : f?.flavorName) ?? "the", gallons: holds.as === "starter" ? v.starterGal : f?.volumeGal ?? null };
}

/**
 * What checking a task off will record, in a line. `vessel` is the task's tank on the map,
 * `plan` the week read ahead, which knows what a drain comes to when its turn comes.
 */
function recordsLine(t: FloorTask, recipes: Recipes, vessel?: TankMapVessel | null, plan?: WeekPlan | null): string | null {
  const r = t.flavorId ? recipes[t.flavorId] ?? {} : {};
  switch (t.kind) {
    case "brew":
      return r.brew ? `Fills ${t.vesselName} and logs ${r.brew}` : `Fills ${t.vesselName}; ${t.flavorName} has no Brew recipe, so nothing is logged`;
    case "drain": {
      if (t.toVesselKind === "fridge") {
        const out = taskGallonsOut(t);
        return out > 0 ? `Takes ${gal(one(out))}; the kegs go to the fridge to chill and carbonate` : "The kegs go to the fridge to chill and carbonate";
      }
      // How many gallons that is as the lists stand, and what it leaves in the fermenter
      // (owner, 2026-12-18: "Can this say how many gallons to drain?"). On this floor what
      // is left is the starter the next brew goes onto: 190 drained of 210. A drain listed
      // with no figure is all of it, and this is where its figure shows. The plan has none
      // for a tank with nothing in it.
      const d = plan?.drains[t.id];
      if (!d) return "Moves the batch on the map";
      // Into a brite that will already hold this flavor, it goes in with that (owner, 2026-12-23).
      const onto = d.onto ? `, in with the ${gal(one(d.onto))} in ${t.toVesselName ?? "the brite"}` : "";
      return d.stays > REMAINDER_GALLONS
        ? `Moves ${gal(one(d.gallons))} on the map${onto}, leaving ${gal(one(d.stays))} in ${t.vesselName ?? "the fermenter"}`
        : `Moves all ${gal(one(d.gallons))} on the map${onto}`;
    }
    case "can": {
      if (t.vesselKind === "fridge") {
        const kegs = kegCountWord(t.halfBarrels ?? halfBarrelsForCases(t.cases ?? 0), "half");
        return r.can ? `Takes ${kegs} from the fridge and logs ${r.can}` : `Takes ${kegs} from the fridge; ${t.flavorName} has no Can recipe, so nothing is logged`;
      }
      const g = gal(one(taskGallonsOut(t)));
      if (!t.flavorId) return `Takes ${g} and logs the Can recipe`;
      return r.can ? `Takes ${g} and logs ${r.can}` : `Takes ${g}; ${t.flavorName} has no Can recipe, so nothing is logged`;
    }
    case "keg": {
      if (t.vesselKind === "fridge") return "Adds the sixtels to sale stock";
      // Out of a tank the kegs take their gallons with them, as canning does. The line
      // says so (owner, 2026-12-02: "does the kegging take gallons out too?").
      const out = taskGallonsOut(t);
      const where = t.vesselKind !== "brite" ? "kegs go to the fridge to chill and carbonate"
        : t.sixtels && t.halfBarrels ? "sixtels go to sale stock, half-barrels to the fridge"
        : t.sixtels ? "sixtels go to sale stock" : "half-barrels go to the fridge";
      return out > 0 ? `Takes ${gal(one(out))}; ${where}` : where.charAt(0).toUpperCase() + where.slice(1);
    }
    case "clean": {
      // A tank holding starter is asked about it at check-off; a cleaning listed for that flavor expects it back in.
      const held = heldThroughCleaning(vessel);
      // The brew it came before is already checked off: it is recorded as done before that batch.
      const full = !held && vessel && vessel.kind !== "fridge" ? vessel.fills[0] : null;
      if (vessel && full && cleanedBeforeBatch(vessel.kind, { since: breweryDay(full.filledAt), gallons: full.volumeGal ?? 0, gallonsIn: full.volumeGalIn }, t.dueDate, breweryDay(new Date()))) {
        return `Records the cleaning, done before the batch now in ${t.vesselName}`;
      }
      if (!held) return `Marks ${t.vesselName} clean`;
      return cleanKeepsByDefault(t.flavorId, held)
        ? `Records the cleaning; the ${held.flavorName} starter goes back in`
        : `Records the cleaning, and asks about the ${held.flavorName} starter in it`;
    }
    case "other":
      return null;
  }
}

/** What a checked-off task recorded, in a line. */
function doneLine(t: FloorTask): string {
  const r = t.result ?? {};
  const who = `Done ${t.doneAt ? `${dateWord(t.doneAt)}, ${timeWord(t.doneAt)}` : ""}${t.doneByName ? ` by ${t.doneByName}` : ""}`;
  if (r.markOnly) return `${who} · marked done, nothing recorded`;
  let what = "";
  if (t.kind === "brew") {
    const onto = r.starterGallons ? ` onto ${gal(r.starterGallons)} of starter` : r.toppedUp ? ", added to the batch" : "";
    what = `${gal(r.gallons ?? 0)} brewed${onto}, ${gal(r.tankGallons ?? 0)} in the tank`;
  } else if (t.kind === "drain") {
    what = r.kegsTo === "fridge"
      ? `${kegsWord(r.halfBarrels, r.sixtels)} to the fridge, ${gal(r.gallonsOut ?? 0)}`
      : `${gal(r.gallons ?? 0)} to ${r.toVesselName ?? "the brite"}${r.toHeldGallons ? `, in with the ${gal(r.toHeldGallons)} it held` : ""}`;
  }
  else if (t.kind === "can") {
    what = t.vesselKind === "fridge"
      ? `${casesWord(r.cases ?? 0)} from ${kegCountWord(r.halfBarrels ?? 0, "half")} in the fridge`
      : `${casesWord(r.cases ?? 0)}, ${gal(r.gallonsOut ?? 0)}`;
  }
  else if (t.kind === "keg") {
    what = t.vesselKind === "fridge"
      ? `${kegCountWord(r.sixtels ?? 0, "sixth")} to sale stock${r.halfBarrels ? ` from ${kegCountWord(r.halfBarrels, "half")}` : ""}`
      : `${kegsWord(r.halfBarrels, r.sixtels)}${r.kegsTo === "fridge" ? " to the fridge" : r.kegsTo === "sale" ? " to sale stock" : r.kegsTo === "both" ? ": sixtels to sale stock, half-barrels to the fridge" : ""}`;
  }
  else if (t.kind === "clean") what = r.starterKept ? "the starter went back in" : r.beforeBatch ? "before the batch in it" : r.emptied ? "what was left came off the map" : "";
  const logged = r.recipeTitle ? ` · ${r.recipeTitle} logged` : r.noRecipe ? " · nothing logged in the inventory" : "";
  return [who, what].filter(Boolean).join(" · ") + logged;
}

/** The tanks a kind of task can be about, on its tab. */
function vesselChoices(kind: TaskKind, area: TaskArea, vessels: TankMapVessel[]): TankMapVessel[] {
  const fermenters = vessels.filter((v) => v.kind === "fermenter");
  const brites = vessels.filter((v) => v.kind === "brite");
  const fridges = vessels.filter((v) => v.kind === "fridge");
  switch (kind) {
    case "brew":
    case "drain":
      return fermenters;
    case "can":
      // Usually from a brite; also from half-barrels in the fridge (owner, 2026-11-30).
      return [...brites, ...fridges];
    case "keg":
      return area === "brewing" ? fermenters : [...brites, ...fridges];
    case "clean":
      return area === "brewing" ? fermenters : brites;
    default:
      return [];
  }
}

const numOrNull = (s: string) => (s.trim() === "" || !Number.isFinite(Number(s)) ? null : Number(s));
const intOrNull = (s: string) => (s.trim() === "" || !Number.isInteger(Number(s)) ? null : Number(s));

/** Add a task to the list, or change one that isn't done. */
function TaskDialog({ area, data, map, initial, pending, onSubmit, onClose }: {
  area: TaskArea;
  data: FloorTasksData;
  map: TankMapData;
  initial: FloorTask | null;
  pending: boolean;
  onSubmit: (fields: TaskFields) => void;
  onClose: () => void;
}) {
  const kinds = AREA_KINDS[area];
  const firstVessel = (k: TaskKind) => {
    const choices = vesselChoices(k, area, map.vessels);
    // A drain, a canning or a kegging is most likely about a tank with something in it;
    // a brew about an empty one that is ready, a cleaning about one that is waiting for it.
    const empty = choices.filter((v) => v.fills.length === 0);
    // Most brews are for the fermenters. A small pot is picked by hand, and offered first only
    // where there is no fermenter at all: with every fermenter full, the first of them is
    // still the likelier guess than a 45 gal pot that happens to be empty.
    const emptyBig = empty.filter((v) => !isSmallPot(v));
    const brewInto = emptyBig.length ? emptyBig : choices.some((v) => !isSmallPot(v)) ? [] : empty;
    // Kegging straight from a tank is mostly the small pots' work (their batches go into
    // sixtels), so a pot holding a batch is offered before a fermenter that is.
    const holding = choices.filter((v) => v.fills.length > 0);
    const likely = k === "keg" ? holding.find((v) => isSmallPot(v)) ?? holding[0]
      : k === "drain" || k === "can" ? holding[0]
      : k === "brew" ? brewInto.find((v) => v.status !== "needs_cleaning") ?? brewInto[0]
      : k === "clean" ? empty.find((v) => v.status === "needs_cleaning")
      : undefined;
    return likely ?? choices[0];
  };
  const batchFlavor = (vesselId: string) => {
    const v = map.vessels.find((x) => x.id === vesselId);
    return v && v.kind !== "fridge" ? v.fills[0]?.flavorId ?? "" : "";
  };
  const [kind, setKind] = useState<TaskKind>(initial?.kind ?? kinds[0]);
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? (data.days.includes(data.today) ? data.today : data.days[0]));
  const [vesselId, setVesselId] = useState(initial?.vesselId ?? firstVessel(initial?.kind ?? kinds[0])?.id ?? "");
  const [toVesselId, setToVesselId] = useState(initial?.toVesselId ?? "later");
  // A brew goes onto the starter its tank holds; anything else is about the batch in the tank.
  const flavorFor = (k: TaskKind, v: TankMapVessel | undefined) =>
    k === "brew" ? (v && !v.fills.length && v.status === "starter" ? v.starterFlavorId ?? "" : "") : batchFlavor(v?.id ?? "");
  const [flavorId, setFlavorId] = useState(initial?.flavorId ?? flavorFor(kinds[0], firstVessel(kinds[0])));
  const [gallons, setGallons] = useState(initial?.gallons != null ? String(initial.gallons) : "");
  const [cases, setCases] = useState(initial?.cases != null ? String(initial.cases) : "");
  const [halves, setHalves] = useState(initial?.halfBarrels != null ? String(initial.halfBarrels) : "");
  const [sixths, setSixths] = useState(initial?.sixtels != null ? String(initial.sixtels) : "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const choices = vesselChoices(kind, area, map.vessels);
  // The small pots are listed under their own heading, as they stand on the tab (owner,
  // 2026-12-10: a Hummingbrew brew "didn't have the option for the smaller pots").
  const smallChoices = choices.filter((v) => isSmallPot(v));
  const choiceGroups = smallChoices.length > 0 && smallChoices.length < choices.length
    ? [{ label: "Fermenters", vessels: choices.filter((v) => !isSmallPot(v)) }, { label: "Small pots", vessels: smallChoices }]
    : null;
  const choiceItem = (v: TankMapVessel) => (
    <SelectItem key={v.id} value={v.id}>
      {v.name}
      {v.kind !== "fridge" && v.fills[0]
        ? ` · ${v.fills[0].flavorName}, ${gal(v.fills[0].volumeGal ?? 0)}`
        // A brew has to fit its tank, so an empty one says its size.
        : kind === "brew" && v.capacityGal ? ` · holds ${gal(v.capacityGal)}` : ""}
    </SelectItem>
  );
  const vessel = map.vessels.find((v) => v.id === vesselId);
  const fromFridge = (kind === "keg" || kind === "can") && vessel?.kind === "fridge";
  // A drain into kegs in the fridge (owner, 2026-12-04): counted in kegs, not gallons.
  const fridges = map.vessels.filter((v) => v.kind === "fridge");
  const drainToFridge = kind === "drain" && fridges.some((f) => f.id === toVesselId);
  const pickKind = (k: TaskKind) => {
    setKind(k);
    const v = firstVessel(k);
    setVesselId(v?.id ?? "");
    setFlavorId(flavorFor(k, v));
  };
  const pickVessel = (id: string) => {
    setVesselId(id);
    const v = map.vessels.find((x) => x.id === id);
    if (kind === "brew") {
      if (v?.status === "starter" && v.starterFlavorId) setFlavorId(v.starterFlavorId);
    } else if (v?.kind === "fridge") {
      // When the fridge holds kegs of one flavor only, that is the flavor. Canning takes half-barrels.
      const kegs = v.fills.filter((f) => kind !== "can" || (f.kegSize ?? "half") === "half");
      const theirs = Array.from(new Set(kegs.map((f) => f.flavorId)));
      if (theirs.length === 1) setFlavorId(theirs[0]);
    } else if (batchFlavor(id)) setFlavorId(batchFlavor(id));
  };
  const fields: TaskFields = {
    dueDate,
    kind,
    area,
    vesselId: kind === "other" ? null : vesselId || null,
    toVesselId: kind === "drain" && toVesselId !== "later" ? toVesselId : null,
    // A cleaning has no flavor to pick, but one from the production plan is listed for the
    // flavor of the brew it comes before: that says whether the tank's starter goes back in,
    // and it is how the plan knows the task as its own. An edit keeps it (review, 2026-12-15:
    // changing the notes sent it empty, and the plan would list the cleaning a second time).
    flavorId: kind === "clean" ? (initial?.kind === "clean" ? initial.flavorId : null) : kind === "other" ? null : flavorId || null,
    gallons: kind === "brew" || (kind === "drain" && !drainToFridge) ? numOrNull(gallons) : null,
    cases: kind === "can" ? intOrNull(cases) : null,
    halfBarrels: kind === "keg" || drainToFridge ? intOrNull(halves) : null,
    sixtels: kind === "keg" || drainToFridge ? intOrNull(sixths) : null,
    title: kind === "other" ? title.trim() || null : null,
    notes: notes.trim() || null,
  };
  const problem = taskProblem(fields, drainToFridge ? "fridge" : null) ?? (fromFridge && !flavorId ? "Pick the flavor of the kegs" : null);
  const drainKegGallons = (intOrNull(halves) ?? 0) * KEG_GALLONS.half + (intOrNull(sixths) ?? 0) * KEG_GALLONS.sixth;
  return (
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="task-dialog">
      <DialogHeader>
        <DialogTitle>{initial ? "Change the task" : `Add to ${AREA_CHECKLIST_TITLES[area].toLowerCase()}`}</DialogTitle>
        <DialogDescription>
          {kind === "clean" || kind === "other"
            ? "It goes on the week's list. Checking it off records what was done."
            : "It goes on the week's list. The amounts are the goal. Checking it off asks what was actually done, and records that."}
        </DialogDescription>
      </DialogHeader>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) onSubmit(fields);
        }}
      >
        <div className="flex flex-wrap gap-2">
          {kinds.map((k) => (
            <Button key={k} type="button" variant={kind === k ? "default" : "outline"} onClick={() => pickKind(k)} data-testid={`task-kind-${k}`}>
              {TASK_KIND_LABELS[k]}
            </Button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <Label htmlFor="task-day">Day</Label>
            <Input id="task-day" className={TOUCH} type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} data-testid="input-task-day" />
          </div>
          {kind !== "other" && (
            <div className="space-y-1">
              <Label>{kind === "brew" ? "Into" : kind === "clean" ? "Tank" : "From"}</Label>
              <Select value={vesselId} onValueChange={pickVessel}>
                <SelectTrigger className={TOUCH} data-testid="select-task-vessel"><SelectValue placeholder="Tank" /></SelectTrigger>
                <SelectContent>
                  {choiceGroups
                    ? choiceGroups.map((g) => (
                      <SelectGroup key={g.label}>
                        <SelectLabel>{g.label}</SelectLabel>
                        {g.vessels.map(choiceItem)}
                      </SelectGroup>
                    ))
                    : choices.map(choiceItem)}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
        {kind === "other" && (
          <div className="space-y-1">
            <Label htmlFor="task-title">What needs doing</Label>
            <Input id="task-title" className={TOUCH} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} data-testid="input-task-title" />
          </div>
        )}
        {(kind === "brew" || kind === "drain" || kind === "can" || kind === "keg") && (
          <div className="space-y-1">
            <Label>Flavor{kind !== "brew" && !fromFridge && <span className="font-normal text-muted-foreground"> (what will be in the tank that day)</span>}</Label>
            <FlavorSelect value={flavorId} onChange={setFlavorId} flavors={map.flavors} className={TOUCH} testId="select-task-flavor" />
          </div>
        )}
        {kind === "brew" && (
          <div className="space-y-1">
            <Label htmlFor="task-gallons">Gallons of fresh tea</Label>
            <Input id="task-gallons" className={TOUCH} type="number" inputMode="decimal" step="any" min="0" value={gallons} onChange={(e) => setGallons(e.target.value)} data-testid="input-task-gallons" />
            {vessel?.capacityGal && (numOrNull(gallons) ?? 0) > vessel.capacityGal + REMAINDER_GALLONS ? (
              <p className="text-xs text-amber-700 dark:text-amber-400" data-testid="text-task-over">{vessel.name} holds {gal(vessel.capacityGal)}.</p>
            ) : null}
          </div>
        )}
        {kind === "drain" && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>To</Label>
                <Select value={toVesselId} onValueChange={setToVesselId}>
                  <SelectTrigger className={TOUCH} data-testid="select-task-to"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="later">Decide on the day</SelectItem>
                    {map.vessels.filter((v) => v.kind === "brite").map((v) => <SelectItem key={v.id} value={v.id}>{v.name}{v.capacityGal ? `, ${gal(v.capacityGal)}` : ""}</SelectItem>)}
                    {fridges.map((v) => <SelectItem key={v.id} value={v.id}>Kegs in the {v.name.toLowerCase()}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {!drainToFridge && (
                <div className="space-y-1">
                  <Label htmlFor="task-drain-gallons">Gallons</Label>
                  <Input id="task-drain-gallons" className={TOUCH} type="number" inputMode="decimal" step="any" min="0" value={gallons} onChange={(e) => setGallons(e.target.value)} placeholder="All of it" />
                </div>
              )}
            </div>
            {drainToFridge && (
              <div className="space-y-1">
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="task-drain-halves">Half-barrels</Label>
                    <Input id="task-drain-halves" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={halves} onChange={(e) => setHalves(e.target.value)} data-testid="input-task-drain-halves" />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="task-drain-sixths">Sixtels</Label>
                    <Input id="task-drain-sixths" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={sixths} onChange={(e) => setSixths(e.target.value)} data-testid="input-task-drain-sixths" />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground" data-testid="text-task-drain-fridge">
                  {drainKegGallons > 0 ? `That is ${gal(one(drainKegGallons))}. ` : ""}The kegs go to the fridge to chill and carbonate.
                </p>
              </div>
            )}
          </div>
        )}
        {kind === "can" && (
          <div className="space-y-1">
            <Label htmlFor="task-cases">Cases</Label>
            <Input id="task-cases" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={cases} onChange={(e) => setCases(e.target.value)} data-testid="input-task-cases" />
            {fromFridge ? (
              <p className="text-xs text-muted-foreground" data-testid="text-task-can-fridge">
                {intOrNull(cases) ? `That takes ${kegCountWord(halfBarrelsForCases(Number(cases)), "half")}. ` : "Canned from half-barrels: each one fills about 13 cases. "}
                {flavorId ? `The fridge has ${kegCountWord(halfBarrelsIn(vessel, flavorId), "half")} of ${map.flavors.find((f) => f.id === flavorId)?.name ?? "that flavor"}.` : ""}
              </p>
            ) : intOrNull(cases) ? <p className="text-xs text-muted-foreground">That takes {gal(one(Number(cases) * GALLONS_PER_CASE))}.</p> : null}
          </div>
        )}
        {kind === "keg" && (
          <div className="space-y-1">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="task-halves">{fromFridge ? "Half-barrels to use" : "Half-barrels"}</Label>
                <Input id="task-halves" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={halves} onChange={(e) => setHalves(e.target.value)} data-testid="input-task-halves" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="task-sixths">{fromFridge ? "Sixtels for sale" : "Sixtels"}</Label>
                <Input id="task-sixths" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={sixths} onChange={(e) => setSixths(e.target.value)}
                  placeholder={fromFridge && intOrNull(halves) ? String(Number(halves) * SIXTELS_PER_HALF_BARREL) : ""} data-testid="input-task-sixths" />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {fromFridge
                ? "Sixtels in the fridge go to sale stock as they are. With half-barrels, the sixtels are filled from them, three each."
                : vessel?.kind === "brite"
                  ? "From a brite, sixtels go to sale stock and half-barrels to the fridge."
                  : "From a fermenter, the kegs go to the fridge to chill and carbonate."}
            </p>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="task-notes">Notes</Label>
          <Textarea id="task-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {problem && <p className="text-sm text-muted-foreground" data-testid="text-task-problem">{problem}{/[.?!]$/.test(problem) ? "" : "."}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" className={TOUCH} onClick={onClose}>Cancel</Button>
          <Button type="submit" className={TOUCH} disabled={!!problem || pending} data-testid="button-save-task">
            {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{initial ? "Save" : "Add task"}
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}

/** Check a task off: confirm the amounts as they turned out, then record. */
function CompleteDialog({ task, data, map, pending, onRecord, onClose }: {
  task: FloorTask;
  data: FloorTasksData;
  map: TankMapData;
  pending: boolean;
  onRecord: (body: Record<string, unknown>) => void;
  onClose: () => void;
}) {
  const vessel = map.vessels.find((v) => v.id === task.vesselId) ?? null;
  const batch = vessel && vessel.kind !== "fridge" ? vessel.fills[0] ?? null : null;
  const have = batch?.volumeGal ?? 0;
  const [date, setDate] = useState(todayInput());
  const [notes, setNotes] = useState("");
  const [picked, setPicked] = useState<Leaves | null>(null);
  // Brew: the fresh tea, and what the tank holds afterwards.
  const [fresh, setFresh] = useState(task.gallons !== null ? String(task.gallons) : "");
  const [totalTyped, setTotalTyped] = useState<string | null>(null);
  // Brew into a tank that already holds the flavor: what is there is this batch's starter,
  // or it is the batch and this is more of it. The staff's pick, else the rule's.
  const [ontoPicked, setOntoPicked] = useState<BrewOnto | null>(null);
  const brewInto = task.kind === "brew" && batch && batch.flavorId === task.flavorId ? batch : null;
  const onto: BrewOnto | null = !brewInto ? null
    : ontoPicked ?? (brewStartsNewBatch({ since: inputDate(brewInto.filledAt), gallons: brewInto.volumeGal ?? 0, gallonsIn: brewInto.volumeGalIn }, date || todayInput()) ? "starter" : "batch");
  // Drain: where to, and how much. Into a brite that is empty or already holds this flavor
  // (owner, 2026-12-23: "We should be able to add the same flavor to a brite that contains
  // kombucha already"), or into kegs in the fridge.
  //
  // Where it went is the brite the task names, until the staff pick another. When that brite
  // can't take the batch, because it holds another flavor, nothing is picked in its place:
  // "To" is left for the staff and the line under it says why. The title above still names
  // the task's brite, and a record must never go to a tank nobody chose. Until 2026-12-24 an
  // empty brite was picked instead without a word (owner, that day, of a drain listed "to
  // BT1" that the screen as it was before 2026-12-23 recorded into the empty BT2: "it put
  // it in BT2"). Only a task that names no brite gets an empty one offered first; going in
  // with what a brite holds is then left for the staff to pick.
  const brites = map.vessels.filter((v) => v.kind === "brite" && briteTakes(v, batch?.flavorId));
  const emptyBrites = brites.filter((v) => v.fills.length === 0);
  const fridges = map.vessels.filter((v) => v.kind === "fridge");
  const named = task.toVesselId ? map.vessels.find((v) => v.id === task.toVesselId) ?? null : null;
  const namedTakes = !!named && (brites.some((v) => v.id === named.id) || fridges.some((v) => v.id === named.id));
  const [toPicked, setToPicked] = useState<string | null>(() =>
    task.toVesselId ? null : emptyBrites.find((v) => v.status === "clean")?.id ?? emptyBrites[0]?.id ?? null);
  const toId = toPicked ?? (named && namedTakes ? named.id : "");
  // What the task's brite holds, while it is the reason nothing is picked.
  const namedHolds = toPicked === null && named && !namedTakes ? named.fills[0] ?? null : null;
  // The gallons moved: the task's goal until another figure is typed. With no goal and
  // nothing typed (null) the box follows the brite picked: all of the batch, or as much as
  // the brite has room for. Picking where it went never changes a figure that is in the box
  // by goal or by hand; until 2026-12-23 it put all that fits in its place, and a goal of
  // 150 gal read 230 with no notice.
  const [movedTyped, setMovedTyped] = useState<string | null>(task.kind === "drain" && task.gallons !== null ? String(task.gallons) : null);
  // Can: the cases, and the gallons they took.
  const [cases, setCases] = useState(task.cases !== null ? String(task.cases) : "");
  const [outTyped, setOutTyped] = useState<string | null>(null);
  // Canned from half-barrels in the fridge: how many were opened. Follows the cases until it is typed.
  const canFromFridge = task.kind === "can" && vessel?.kind === "fridge";
  const [canHalvesTyped, setCanHalvesTyped] = useState<string | null>(task.halfBarrels ? String(task.halfBarrels) : null);
  // Keg: how many of each.
  const fromFridge = task.kind === "keg" && vessel?.kind === "fridge";
  const fridgeSize: KegSize = task.halfBarrels ? "half" : "sixth";
  const [halves, setHalves] = useState(String(task.halfBarrels ?? 0));
  const [sixths, setSixths] = useState(String(task.sixtels ?? (fromFridge && task.halfBarrels ? task.halfBarrels * SIXTELS_PER_HALF_BARREL : 0)));
  // Clean: whether the starter in the tank goes back in afterwards. A cleaning listed for
  // that flavor expects it to; any other is asked.
  const held = task.kind === "clean" ? heldThroughCleaning(vessel) : null;
  const [keepPicked, setKeepPicked] = useState<boolean | null>(null);
  const keep = keepPicked ?? (held && cleanKeepsByDefault(task.flavorId, held) ? true : null);

  const recipes = (flavorId: string | null | undefined) => (flavorId ? data.recipes[flavorId] ?? {} : {});
  let problem: string | null = null;
  let body: Record<string, unknown> = {};
  let remaining = 0;
  let needsLeaves = false;
  // Canning and kegging: how the count entered compares with the task's goal.
  let goalLine: string | null = null;
  const lines: string[] = [];

  if (!vessel && task.kind !== "other") problem = "That tank is no longer on the map.";
  else if (task.kind === "brew" && vessel) {
    const freshN = Number(fresh);
    const starter = !batch && vessel.status === "starter" && vessel.starterFlavorId === task.flavorId ? vessel.starterGal ?? 0 : 0;
    // Either way the tank ends up holding what was in it and the fresh tea.
    const defaultTotal = (brewInto?.volumeGal ?? 0) + starter + (Number.isFinite(freshN) ? freshN : 0);
    const totalN = totalTyped === null ? defaultTotal : Number(totalTyped);
    if (batch && !brewInto) problem = `${vessel.name} holds ${batch.flavorName}. Drain it first.`;
    else if (!(freshN > 0)) problem = "How many gallons of fresh tea?";
    else if (!(totalN >= freshN - REMAINDER_GALLONS)) problem = "The tank can't hold less than what was brewed.";
    else if (vessel.capacityGal && totalN > vessel.capacityGal + REMAINDER_GALLONS) problem = `${vessel.name} holds ${gal(vessel.capacityGal)}.`;
    body = { gallons: freshN, tankGallons: totalN, ...(onto ? { onto } : {}) };
    // With this flavor already in the tank, the choice under the amounts says what the tea goes onto.
    if (!brewInto) {
      if (starter > 0) lines.push(`Goes onto ${gal(starter)} of ${vessel.starterFlavorName} starter.`);
      else if (vessel.status === "starter" && vessel.starterFlavorId === task.flavorId) lines.push(`Goes onto the ${vessel.starterFlavorName} starter: add its gallons to what is in the tank.`);
      // A change of flavor: that starter is dumped or removed first (owner, 2026-12-02).
      else if (vessel.status === "starter" && !batch) lines.push(`The ${vessel.starterFlavorName ?? "other"} starter in ${vessel.name} isn't counted: it is dumped or removed before a different flavor goes in.`);
      else if (vessel.status === "needs_cleaning" && !batch) lines.push(`${vessel.name} is marked as needing cleaning.`);
    }
    const brewRecipe = recipes(task.flavorId).brew;
    lines.push(brewRecipe ? `Logs ${brewRecipe} for ${Number.isFinite(freshN) ? gal(freshN) : "the gallons"} of fresh tea, which draws the ingredients.` : `${task.flavorName} has no Brew recipe, so nothing is logged in the inventory.`);
  } else if (task.kind === "clean" && vessel && held) {
    if (keep === null) problem = `Say whether the ${held.flavorName} ${held.as === "starter" ? "starter" : "left in it"} goes back in.`;
    body = keep === null ? {} : { keepStarter: keep };
    if (keep) lines.push(`${vessel.name} stays as the map has it, holding its ${held.flavorName} starter. The cleaning is recorded, and its batches are counted from here.`);
    else if (keep === false) lines.push(`Marks ${vessel.name} clean and empty: the ${held.flavorName} ${held.as === "starter" ? "starter" : "left in it"} comes off the map, dumped or removed.`);
  } else if (task.kind === "drain" && vessel && fridges.some((f) => f.id === toId)) {
    // Into kegs in the fridge, to chill and carbonate there: counted in kegs.
    const h = Number(halves) || 0;
    const s = Number(sixths) || 0;
    const goal = kegsWord(task.halfBarrels, task.sixtels);
    if (goal && h + s > 0) goalLine = h === (task.halfBarrels ?? 0) && s === (task.sixtels ?? 0) ? "That is the goal." : `The goal was ${goal}.`;
    const out = h * KEG_GALLONS.half + s * KEG_GALLONS.sixth;
    remaining = have - out;
    needsLeaves = true;
    if (!batch) problem = `${vessel.name} has nothing in it.`;
    else if (!(Number.isInteger(h) && Number.isInteger(s) && h >= 0 && s >= 0 && h + s > 0)) problem = "How many kegs were filled?";
    else if (out > have + REMAINDER_GALLONS) problem = `${vessel.name} only has ${gal(have)}; those kegs take ${gal(one(out))}.`;
    body = { toVesselId: toId, halfBarrels: h, sixtels: s };
    if (h + s > 0) lines.push(`That is ${gal(one(out))}.`);
    lines.push("They go to the fridge to chill and carbonate. Move sixtels to sale stock from there.");
  } else if (task.kind === "drain" && vessel) {
    const dest = map.vessels.find((v) => v.id === toId);
    // What the brite already holds, which this goes in with, and the room that leaves.
    const inDest = dest?.fills[0] ?? null;
    const { takes, held: destHeld, room } = briteRoom(
      { capacityGal: dest?.capacityGal ?? null },
      inDest ? { flavorId: inDest.flavorId, gallons: inDest.volumeGal ?? 0 } : null,
      batch?.flavorId ?? inDest?.flavorId ?? "",
    );
    const defaultMoved = room !== null ? Math.min(have, room) : have;
    const movedN = movedTyped === null ? defaultMoved : Number(movedTyped);
    remaining = have - movedN;
    needsLeaves = true;
    if (!batch) problem = `${vessel.name} has nothing in it.`;
    else if (!dest) problem = !brites.length ? "Every brite is holding another flavor."
      : named && namedHolds ? `${named.name} still holds ${namedHolds.flavorName}, so this can't go in with it. Pick where it went, or record what left ${named.name} first.`
      : "Pick the brite it went to.";
    else if (inDest && !takes) problem = `${dest.name} holds ${inDest.flavorName}. Only more ${inDest.flavorName} can go in with it.`;
    else if (!(movedN > 0)) problem = inDest && room !== null && !(room > 0) ? `${dest.name} is full: it has ${gal(destHeld)} in it.` : "How many gallons moved?";
    else if (movedN > have + REMAINDER_GALLONS) problem = `${vessel.name} only has ${gal(have)}.`;
    else if (dest.capacityGal && room !== null && movedN > room + REMAINDER_GALLONS) {
      problem = inDest ? `${dest.name} holds ${gal(dest.capacityGal)} and has ${gal(destHeld)} in it, so ${gal(one(room))} more fits.` : `${dest.name} holds ${gal(dest.capacityGal)}.`;
    }
    body = { toVesselId: toId, gallons: movedN };
    if (dest && inDest && takes) {
      // What the brite comes to is said only for an amount that can go in.
      lines.push(`Goes in with the ${gal(destHeld)} of ${inDest.flavorName} already in ${dest.name}${movedN > 0 && !problem ? `: ${gal(one(destHeld + movedN))} in it after` : ""}.`);
    }
    if (dest?.status === "needs_cleaning" && !inDest) lines.push(`${dest.name} is marked as needing cleaning.`);
  } else if (task.kind === "can" && vessel && canFromFridge) {
    // Each half-barrel that was opened leaves the fridge, and the cases are logged.
    const casesN = Number(cases);
    const haveKegs = halfBarrelsIn(vessel, task.flavorId);
    const halvesN = canHalvesTyped === null ? (casesN > 0 ? halfBarrelsForCases(casesN) : 0) : Number(canHalvesTyped);
    const took = casesN * GALLONS_PER_CASE;
    if (!(Number.isInteger(casesN) && casesN > 0)) problem = casesN > 0 ? "Count whole cases." : "How many cases?";
    else if (!(Number.isInteger(halvesN) && halvesN > 0)) problem = "How many half-barrels were used?";
    else if (halvesN > haveKegs) problem = `The fridge has ${kegCountWord(haveKegs, "half")} of ${task.flavorName}.`;
    else if (took > halvesN * KEG_GALLONS.half + REMAINDER_GALLONS) problem = `${kegCountWord(halvesN, "half")} ${halvesN === 1 ? "holds" : "hold"} ${gal(halvesN * KEG_GALLONS.half)}; ${casesN} cases take ${gal(one(took))}.`;
    body = { cases: casesN, halfBarrels: halvesN };
    goalLine = casesGoalLine(casesN, task.cases);
    lines.push(`The fridge has ${kegCountWord(haveKegs, "half")} of ${task.flavorName}. A half-barrel that was opened counts as used.`);
    const canRecipe = recipes(task.flavorId).can;
    lines.push(canRecipe ? `Logs ${canRecipe} for the cases: cans, ends, boxes and stickers are drawn, and the cases go to stock.` : `${task.flavorName} has no Can recipe, so nothing is logged in the inventory.`);
  } else if (task.kind === "can" && vessel) {
    const casesN = Number(cases);
    const outN = outTyped === null ? one(casesN * GALLONS_PER_CASE) : Number(outTyped);
    remaining = have - outN;
    needsLeaves = true;
    if (!batch) problem = `${vessel.name} has nothing in it.`;
    else if (!(Number.isInteger(casesN) && casesN > 0)) problem = casesN > 0 ? "Count whole cases." : "How many cases?";
    else if (!(outN > 0)) problem = "How many gallons did they take?";
    else if (outN > have + REMAINDER_GALLONS) problem = `${vessel.name} only has ${gal(have)}; ${casesN} cases take ${gal(outN)}.`;
    body = { cases: casesN, gallonsOut: outN };
    goalLine = casesGoalLine(casesN, task.cases);
    if (batch && task.flavorId && batch.flavorId !== task.flavorId) lines.push(`${vessel.name} holds ${batch.flavorName}, not ${task.flavorName}: it is recorded as ${batch.flavorName}.`);
    const canRecipe = recipes(batch?.flavorId).can;
    if (batch) lines.push(canRecipe ? `Logs ${canRecipe} for the cases: cans, ends, boxes and stickers are drawn, and the cases go to stock.` : `${batch.flavorName} has no Can recipe, so nothing is logged in the inventory.`);
  } else if (task.kind === "keg" && vessel && !fromFridge) {
    const h = Number(halves) || 0;
    const s = Number(sixths) || 0;
    const goal = kegsWord(task.halfBarrels, task.sixtels);
    if (goal && h + s > 0) goalLine = h === (task.halfBarrels ?? 0) && s === (task.sixtels ?? 0) ? "That is the goal." : `The goal was ${goal}.`;
    const out = h * KEG_GALLONS.half + s * KEG_GALLONS.sixth;
    remaining = have - out;
    needsLeaves = true;
    if (!batch) problem = `${vessel.name} has nothing in it.`;
    else if (!(Number.isInteger(h) && Number.isInteger(s) && h >= 0 && s >= 0 && h + s > 0)) problem = "How many kegs were filled?";
    else if (out > have + REMAINDER_GALLONS) problem = `${vessel.name} only has ${gal(have)}; those kegs take ${gal(one(out))}.`;
    body = { halfBarrels: h, sixtels: s };
    if (h + s > 0) lines.push(`That is ${gal(one(out))}.`);
    if (vessel.kind === "brite") {
      const kegRecipe = recipes(batch?.flavorId).keg;
      if (s > 0) lines.push(kegRecipe ? `The sixtels go to sale stock (${kegRecipe}).` : "The sixtels go to sale stock, but this flavor has no Keg recipe, so the stock is not raised.");
      if (h > 0) lines.push("The half-barrels go to the fridge.");
    } else lines.push("From a fermenter they go to the fridge to chill and carbonate. Move sixtels to sale stock from there.");
  } else if (task.kind === "keg" && vessel && fromFridge) {
    const groups = vessel.fills.filter((f) => f.flavorId === task.flavorId && (f.kegSize ?? "half") === fridgeSize);
    const haveKegs = groups.reduce((sum, f) => sum + (f.kegs ?? 0), 0);
    const h = Number(halves) || 0;
    const s = Number(sixths) || 0;
    const goalH = task.halfBarrels ?? 0;
    const goalS = task.sixtels ?? goalH * SIXTELS_PER_HALF_BARREL;
    if (goalS > 0 && s > 0) {
      const same = s === goalS && (fridgeSize === "sixth" || h === goalH);
      goalLine = same ? "That is the goal." : `The goal was ${kegCountWord(goalS, "sixth")}${fridgeSize === "half" ? ` from ${kegCountWord(goalH, "half")}` : ""}.`;
    }
    if (fridgeSize === "half") {
      if (!(Number.isInteger(h) && h > 0)) problem = "How many half-barrels were used?";
      else if (h > haveKegs) problem = `The fridge has ${kegCountWord(haveKegs, "half")} of ${task.flavorName}.`;
      else if (!(Number.isInteger(s) && s > 0)) problem = "How many sixtels were filled?";
      else if (s > h * SIXTELS_PER_HALF_BARREL) problem = "A half-barrel fills three sixtels.";
      body = { halfBarrels: h, sixtels: s };
    } else {
      if (!(Number.isInteger(s) && s > 0)) problem = "How many sixtels?";
      else if (s > haveKegs) problem = `The fridge has ${kegCountWord(haveKegs, "sixth")} of ${task.flavorName}.`;
      body = { sixtels: s };
    }
    lines.push(`The fridge has ${kegCountWord(haveKegs, fridgeSize)} of ${task.flavorName}.`);
    lines.push(recipes(task.flavorId).keg ? `Adds the sixtels to sale stock (${recipes(task.flavorId).keg}).` : "This flavor has no Keg recipe, so sale stock is not raised.");
  }

  const leavesList = needsLeaves && vessel && batch ? leavesOptions(vessel, batch.flavorName, Number.isFinite(remaining) ? remaining : 0) : [];
  const leaves = needsLeaves && vessel && batch ? leavesChoice(picked, leavesList, vessel) : undefined;
  if (!problem && needsLeaves && leaves === null && vessel) problem = `Say what ${vessel.name} is afterwards.`;
  const record = () => onRecord({ ...body, ...(leaves ? { leaves } : {}), at: date === todayInput() ? undefined : fromInput(date), notes: notes.trim() || null });
  // The numbers in a canning or kegging task are the goal. What is entered here is what
  // was made, and that is what gets recorded (owner, 2026-11-30: "ask to confirm or edit
  // the total. Those won't always come in as nice round numbers like the goals").
  const made = task.kind === "can" ? "canned" : fromFridge ? "moved to sale stock" : "filled";
  const asks = task.kind === "clean"
    ? "A tank that stays on its flavor keeps its starter through a cleaning: it is set aside and put back. Say which this was."
    : task.kind === "can" || task.kind === "keg"
      ? `Enter what was actually ${made}. The task's numbers are the goal. The tank map and the inventory record what you enter here.`
      : "Check the amounts as they turned out. Recording updates the tank map and the inventory together.";

  return (
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="complete-dialog">
      <DialogHeader>
        <DialogTitle>{taskText(task)}</DialogTitle>
        <DialogDescription data-testid="text-done-asks">{asks}</DialogDescription>
      </DialogHeader>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) record();
        }}
      >
        {task.kind === "brew" && (
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="done-fresh">Fresh tea, gallons</Label>
              <Input id="done-fresh" className={TOUCH} type="number" inputMode="decimal" step="any" min="0" value={fresh} onChange={(e) => setFresh(e.target.value)} data-testid="input-done-fresh" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="done-total">In the tank after</Label>
              <Input id="done-total" className={TOUCH} type="number" inputMode="decimal" step="any" min="0"
                value={totalTyped ?? String(body.tankGallons ?? "")} onChange={(e) => setTotalTyped(e.target.value)} data-testid="input-done-total" />
            </div>
          </div>
        )}
        {brewInto && onto && vessel && (
          <div className="space-y-1" data-testid="brew-onto-picker">
            <Label>The {gal(brewInto.volumeGal ?? 0)} of {brewInto.flavorName} already in {vessel.name} is</Label>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant={onto === "starter" ? "default" : "outline"} onClick={() => setOntoPicked("starter")} data-testid="brew-onto-starter">
                Starter
              </Button>
              <Button type="button" variant={onto === "batch" ? "default" : "outline"} onClick={() => setOntoPicked("batch")} data-testid="brew-onto-batch">
                An earlier brew of this batch
              </Button>
            </div>
            <p className="text-xs text-muted-foreground" data-testid="text-brew-onto">
              {onto === "starter"
                ? `A new batch starts, brewed ${calendarDayWord(date || todayInput(), "MMM d")}. The batch from ${dateWord(brewInto.filledAt)} ends, kept as its starter.`
                : `The fresh tea joins the batch brewed ${dateWord(brewInto.filledAt)}, which keeps that date.`}
            </p>
          </div>
        )}
        {task.kind === "drain" && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>To</Label>
                {/* The gallons stay as they are: the lines below say when they don't fit the brite picked. */}
                <Select value={toId} onValueChange={setToPicked}>
                  <SelectTrigger className={TOUCH} data-testid="select-done-to"><SelectValue placeholder="Brite" /></SelectTrigger>
                  <SelectContent>
                    {brites.map((v) => (
                      <SelectItem key={v.id} value={v.id}>
                        {v.name}
                        {v.fills[0] ? ` · ${heldWord(v)}` : `${v.capacityGal ? `, ${gal(v.capacityGal)}` : ""}${v.status === "needs_cleaning" ? " · needs cleaning" : ""}`}
                      </SelectItem>
                    ))}
                    {fridges.map((v) => <SelectItem key={v.id} value={v.id}>Kegs in the {v.name.toLowerCase()}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {!fridges.some((f) => f.id === toId) && (
                <div className="space-y-1">
                  <Label htmlFor="done-moved">Gallons moved</Label>
                  <Input id="done-moved" className={TOUCH} type="number" inputMode="decimal" step="any" min="0"
                    value={movedTyped ?? String(body.gallons ?? "")} onChange={(e) => setMovedTyped(e.target.value)} data-testid="input-done-moved" />
                </div>
              )}
            </div>
            {fridges.some((f) => f.id === toId) && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="done-drain-halves">Half-barrels filled</Label>
                  <Input id="done-drain-halves" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={halves} onChange={(e) => setHalves(e.target.value)} data-testid="input-done-drain-halves" />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="done-drain-sixths">Sixtels filled</Label>
                  <Input id="done-drain-sixths" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={sixths} onChange={(e) => setSixths(e.target.value)} data-testid="input-done-drain-sixths" />
                </div>
              </div>
            )}
          </div>
        )}
        {task.kind === "can" && (
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="done-cases">Cases canned</Label>
              <Input id="done-cases" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={cases} onChange={(e) => setCases(e.target.value)} data-testid="input-done-cases" />
            </div>
            {canFromFridge ? (
              <div className="space-y-1">
                <Label htmlFor="done-can-halves">Half-barrels used</Label>
                <Input id="done-can-halves" className={TOUCH} type="number" inputMode="numeric" step="1" min="0"
                  value={canHalvesTyped ?? String(body.halfBarrels ?? "")} onChange={(e) => setCanHalvesTyped(e.target.value)} data-testid="input-done-can-halves" />
              </div>
            ) : (
              <div className="space-y-1">
                <Label htmlFor="done-out">Gallons taken</Label>
                <Input id="done-out" className={TOUCH} type="number" inputMode="decimal" step="any" min="0"
                  value={outTyped ?? String(body.gallonsOut ?? "")} onChange={(e) => setOutTyped(e.target.value)} data-testid="input-done-out" />
              </div>
            )}
          </div>
        )}
        {task.kind === "keg" && (
          <div className="grid grid-cols-2 gap-3">
            {(!fromFridge || fridgeSize === "half") && (
              <div className="space-y-1">
                <Label htmlFor="done-halves">{fromFridge ? "Half-barrels used" : "Half-barrels filled"}</Label>
                <Input id="done-halves" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={halves} onChange={(e) => setHalves(e.target.value)} data-testid="input-done-halves" />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="done-sixths">{fromFridge ? (fridgeSize === "half" ? "Sixtels filled" : "Sixtels to sale stock") : "Sixtels filled"}</Label>
              <Input id="done-sixths" className={TOUCH} type="number" inputMode="numeric" step="1" min="0" value={sixths} onChange={(e) => setSixths(e.target.value)} data-testid="input-done-sixths" />
            </div>
          </div>
        )}
        {task.kind === "clean" && vessel && held && (
          <div className="space-y-1" data-testid="clean-starter-picker">
            <Label>
              {held.as === "starter"
                ? `The ${held.flavorName} starter in ${vessel.name}${held.gallons ? `, ${gal(held.gallons)}` : ""}`
                : `The ${held.gallons ? `${gal(held.gallons)} of ` : ""}${held.flavorName} left in ${vessel.name}`}
            </Label>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant={keep === true ? "default" : "outline"} onClick={() => setKeepPicked(true)} data-testid="clean-keep-starter">
                Goes back in
              </Button>
              <Button type="button" variant={keep === false ? "default" : "outline"} onClick={() => setKeepPicked(false)} data-testid="clean-drop-starter">
                Is gone
              </Button>
            </div>
          </div>
        )}
        {goalLine && <p className="text-xs text-muted-foreground" data-testid="text-done-goal">{goalLine}</p>}
        {needsLeaves && vessel && batch && <LeavesPicker vessel={vessel} options={leavesList} value={leaves ?? null} onPick={setPicked} />}
        <ul className="space-y-0.5 text-sm text-muted-foreground" data-testid="text-done-lines">
          {lines.map((l) => <li key={l}>{l}</li>)}
        </ul>
        <div className="grid grid-cols-[9.5rem_minmax(0,1fr)] gap-3">
          <div className="space-y-1">
            <Label htmlFor="done-date">Done on</Label>
            <Input id="done-date" className={TOUCH} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="done-notes">Notes</Label>
            <Input id="done-notes" className={TOUCH} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
          </div>
        </div>
        {problem && <p className="text-sm text-amber-700 dark:text-amber-400" data-testid="text-done-problem">{problem}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" className={TOUCH} onClick={onClose}>Cancel</Button>
          {/* Not for a cleaning: marking it done without recording it would leave the tank's count of batches running. */}
          {task.kind !== "clean" && (
            <Button type="button" variant="outline" className={TOUCH} disabled={pending} title="It was already entered another way: check it off and record nothing"
              onClick={() => onRecord({ markOnly: true })} data-testid="button-mark-only">
              Just mark done
            </Button>
          )}
          <Button type="submit" className={TOUCH} disabled={!!problem || pending} data-testid="button-record">
            {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Record
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}

export function WeekChecklist({ area, data, map, plan, isAdmin, following }: {
  area: TaskArea;
  data: FloorTasksData;
  map: TankMapData;
  plan: WeekPlan | null;
  isAdmin: boolean;
  /**
   * Set on the second card, the week after the one shown (owner, 2026-12-02: "Add a
   * Next Week card below this"): what that week is called and its dates. `data` and
   * `plan` are that week's.
   */
  following?: { name: string; dates: string };
}) {
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<FloorTask | null>(null);
  const [completing, setCompleting] = useState<FloorTask | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const run = useMutation({
    mutationFn: async (a: Run) => {
      await apiRequest(a.method, a.url, a.body);
      return a;
    },
    onSuccess: (a) => {
      // A checked-off task moves tanks, materials and finished stock: every screen that shows them is refreshed.
      queryClient.invalidateQueries({ queryKey: [FLOOR_TASKS_URL] });
      queryClient.invalidateQueries({ queryKey: TANK_MAP_KEY });
      queryClient.invalidateQueries({ queryKey: ["/api/productions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/products"] });
      refreshStockViews();
      toast({ title: a.done });
      setAdding(false);
      setEditing(null);
      setCompleting(null);
      setConfirmDelete(null);
    },
    onError: (e) => toast({ title: "That didn't save", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });
  const pending = run.isPending;

  const mine = data.tasks.filter((t) => t.area === area);
  const groups = [
    // The week after lists its own days only: what is still open from before it is on the card above.
    ...(following ? [] : [{ key: "earlier", label: "Earlier, still open", tasks: mine.filter((t) => t.dueDate < data.mondayISO) }]),
    ...data.days.map((d) => ({ key: d, label: `${calendarDayWord(d)}${d === data.today ? " · today" : ""}`, tasks: mine.filter((t) => t.dueDate === d) })),
  ].filter((g) => g.tasks.length > 0);
  const testSuffix = following ? "-next" : "";

  const tap = (t: FloorTask) => {
    if (t.doneAt || pending) return;
    // Plain to-dos have nothing to confirm, nor has cleaning an empty tank; the rest record
    // amounts. A cleaning of a tank holding starter asks whether the starter goes back in.
    const tank = t.kind === "clean" ? map.vessels.find((v) => v.id === t.vesselId) : undefined;
    const asksAboutStarter = !!heldThroughCleaning(tank);
    if (t.kind === "other" || (t.kind === "clean" && !asksAboutStarter)) {
      // A tank holding a batch was cleaned before it went in: the cleaning is recorded, the tank left as it is.
      const done = t.kind !== "clean" ? "Checked off" : tank && tank.kind === "fermenter" && tank.fills.length ? `${t.vesselName}: cleaning recorded` : `${t.vesselName} is clean`;
      run.mutate({ method: "POST", url: `${FLOOR_TASKS_URL}/${t.id}/complete`, body: {}, done });
    } else setCompleting(t);
  };

  return (
    <Card data-testid={`checklist-${area}${testSuffix}`}>
      <CardContent className="p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="text-base font-semibold" data-testid={`text-checklist-title-${area}${testSuffix}`}>
            {following ? <>{following.name}<span className="ml-2 text-sm font-normal text-muted-foreground">{following.dates}</span></> : AREA_CHECKLIST_TITLES[area]}
          </div>
          {isAdmin && (
            <Button variant="outline" className={TOUCH} onClick={() => setAdding(true)} data-testid={`button-add-task-${area}${testSuffix}`}>
              <Plus className="mr-1.5 h-4 w-4" />Add task
            </Button>
          )}
        </div>
        {!groups.length && <p className="mt-3 text-sm text-muted-foreground">{following ? "Nothing on this list yet." : "Nothing on this week's list yet."}</p>}
        {groups.map((g) => (
          <div key={g.key} className="mt-3">
            <div className={`text-xs font-semibold uppercase tracking-wide ${g.key === data.today ? "text-foreground" : "text-muted-foreground"}`}>{g.label}</div>
            <ul className="divide-y">
              {g.tasks.map((t) => {
                const done = !!t.doneAt;
                const warnings = done ? [] : plan?.warnings[t.id] ?? [];
                const late = !done && t.dueDate < data.today;
                // Under its own day a late task only needs the word; in the earlier group it needs its day.
                const dueNote = t.dueDate < data.mondayISO
                  ? late ? `was due ${calendarDayWord(t.dueDate, "EEE, MMM d")}` : t.dueDate === data.today ? "due today" : `due ${calendarDayWord(t.dueDate, "EEE, MMM d")}`
                  : late ? "overdue" : null;
                const records = [recordsLine(t, data.recipes, map.vessels.find((v) => v.id === t.vesselId), plan), dueNote].filter(Boolean).join(" · ");
                const canReopen = isAdmin && done && taskRecordedNothing(t.kind, t.result);
                return (
                  <li key={t.id} className="flex items-start gap-3 py-2.5" data-testid={`task-${t.id}`}>
                    <button
                      type="button"
                      onClick={() => tap(t)}
                      disabled={done || pending}
                      aria-label={done ? "Done" : `Check off: ${taskText(t)}`}
                      className={`mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${done ? "border-emerald-600 bg-emerald-600 text-white" : "border-muted-foreground/40 hover:border-foreground"}`}
                      data-testid={`check-${t.id}`}
                    >
                      {done && <Check className="h-6 w-6" />}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div className={`text-base leading-snug ${done ? "text-muted-foreground" : ""}`}>
                        {t.flavorName && <FlavorDot name={t.flavorName} />}{taskText(t)}
                      </div>
                      {done ? (
                        <div className="text-xs text-muted-foreground" data-testid={`done-line-${t.id}`}>{doneLine(t)}</div>
                      ) : (
                        <>
                          {records && <div className="text-xs text-muted-foreground">{records}</div>}
                          {warnings.map((w) => (
                            <div key={w} className="mt-0.5 flex items-start gap-1 text-xs font-medium text-amber-700 dark:text-amber-400" data-testid={`warning-${t.id}`}>
                              <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />{w}
                            </div>
                          ))}
                        </>
                      )}
                      {t.notes && <div className="text-xs italic text-muted-foreground">{t.notes}</div>}
                    </div>
                    {isAdmin && (
                      <div className="flex shrink-0 items-center">
                        {canReopen && (
                          <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" aria-label="Uncheck" title="Uncheck" disabled={pending}
                            onClick={() => run.mutate({ method: "POST", url: `${FLOOR_TASKS_URL}/${t.id}/reopen`, body: {}, done: "Unchecked" })} data-testid={`button-reopen-${t.id}`}>
                            <RotateCcw className="h-4 w-4" />
                          </Button>
                        )}
                        {!done && (
                          <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" aria-label="Change" onClick={() => setEditing(t)} data-testid={`button-edit-task-${t.id}`}>
                            <Pencil className="h-4 w-4" />
                          </Button>
                        )}
                        {confirmDelete === t.id ? (
                          <Button variant="destructive" size="sm" disabled={pending}
                            onClick={() => run.mutate({ method: "DELETE", url: `${FLOOR_TASKS_URL}/${t.id}`, done: "Task removed" })} data-testid={`button-delete-task-confirm-${t.id}`}>
                            Remove
                          </Button>
                        ) : (
                          <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" aria-label="Remove from the list" onClick={() => setConfirmDelete(t.id)} data-testid={`button-delete-task-${t.id}`}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </CardContent>

      <Dialog open={adding || !!editing} onOpenChange={(o) => { if (!o) { setAdding(false); setEditing(null); } }}>
        {(adding || editing) && (
          <TaskDialog
            key={editing?.id ?? "new"}
            area={area}
            data={data}
            map={map}
            initial={editing}
            pending={pending}
            onClose={() => { setAdding(false); setEditing(null); }}
            onSubmit={(fields) => run.mutate(editing
              ? { method: "PATCH", url: `${FLOOR_TASKS_URL}/${editing.id}`, body: fields, done: "Task saved" }
              : { method: "POST", url: FLOOR_TASKS_URL, body: fields, done: "Added to the list" })}
          />
        )}
      </Dialog>
      <Dialog open={!!completing} onOpenChange={(o) => !o && setCompleting(null)}>
        {completing && (
          <CompleteDialog
            key={completing.id}
            task={completing}
            data={data}
            map={map}
            pending={pending}
            onClose={() => setCompleting(null)}
            onRecord={(body) => run.mutate({ method: "POST", url: `${FLOOR_TASKS_URL}/${completing.id}/complete`, body, done: body.markOnly ? "Checked off" : "Recorded" })}
          />
        )}
      </Dialog>
    </Card>
  );
}
