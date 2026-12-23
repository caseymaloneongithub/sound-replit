/**
 * The week's work on the floor (owner, 2026-11-22): "Brewing holds the fermenters, logs
 * readings, and has a weekly checklist for brewing and draining that I populate. Production
 * holds the brites and fridge and a weekly checklist for canning and kegging from them."
 * And: "coordinating checking off a brewing, canning, or kegging task with a production in
 * the inventory."
 *
 * A task is one thing to do on one day: brew a flavor into a fermenter, drain a fermenter
 * to a brite, can or keg from a tank, clean a tank, or anything else the owner lists.
 * Checking it off records what was done on the tank map and logs the production in the
 * inventory (server/floor-tasks.ts). The same list, read ahead, is the week's schedule:
 * planWeek walks the open tasks day by day and says where the plan can't work, which is
 * how the brites' availability is checked against the draining ("coordinating brite
 * availability with draining schedule").
 */
import { z } from "zod";
import { formatInTimeZone } from "date-fns-tz";
import { PICKUP_POLICY } from "./pickup-policy";
import { GALLONS_PER_CASE } from "./profitability";
import { CLEANED_GRACE_DAYS, KEG_GALLONS, LEAVES, REMAINDER_GALLONS, SIXTELS_PER_HALF_BARREL, kegCountWord, type Leaves, type TankMapVessel, type VesselKind } from "./tank-map";

export const TASK_KINDS = ["brew", "drain", "can", "keg", "clean", "other"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const TASK_KIND_LABELS: Record<TaskKind, string> = {
  brew: "Brew",
  drain: "Drain",
  can: "Can",
  keg: "Keg",
  clean: "Clean",
  other: "Other",
};

export const TASK_AREAS = ["brewing", "production"] as const;
export type TaskArea = (typeof TASK_AREAS)[number];
export const TASK_AREA_LABELS: Record<TaskArea, string> = { brewing: "Brewing", production: "Production" };
export const AREA_CHECKLIST_TITLES: Record<TaskArea, string> = { brewing: "Brewing and draining", production: "Canning and kegging" };
/** The kinds each checklist offers. Kegging is on both: usually from a brite, sometimes straight from a fermenter. */
export const AREA_KINDS: Record<TaskArea, TaskKind[]> = {
  brewing: ["brew", "drain", "keg", "clean", "other"],
  production: ["can", "keg", "clean", "other"],
};

// Request shapes. Blanks from a form are dropped.
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a day");
const optionalId = z.string().min(1).nullish().transform((v) => v ?? null);
const blankToNull = (v: unknown) => (v === "" || v === undefined ? null : v);
const optionalGallons = z.preprocess(blankToNull, z.coerce.number().finite().min(0).max(9999).nullable());
const optionalCount = z.preprocess(blankToNull, z.coerce.number().int().min(0).max(10_000).nullable());
const words = (max: number) => z.string().trim().max(max).nullish().transform((v) => (v ? v : null));

export const taskFieldsSchema = z.object({
  /** The brewery's calendar day, YYYY-MM-DD. */
  dueDate: day,
  kind: z.enum(TASK_KINDS),
  area: z.enum(TASK_AREAS),
  /** The tank it is about: brew fills it; drain, can and keg take from it; clean cleans it. */
  vesselId: optionalId,
  /**
   * Drain: the brite it goes to, when that is decided, or the fridge, for kegs filled
   * straight from the fermenter (owner, 2026-12-04: "We should have the option to drain to
   * kegs in the fridge"); then halfBarrels and sixtels say how many.
   */
  toVesselId: optionalId,
  flavorId: optionalId,
  /** Brew: gallons of fresh tea. Drain: gallons to move, all of it when left out. */
  gallons: optionalGallons,
  cases: optionalCount,
  halfBarrels: optionalCount,
  sixtels: optionalCount,
  /** Other: what needs doing. */
  title: words(120),
  notes: words(500),
});
export type TaskFields = z.infer<typeof taskFieldsSchema>;
export const TASK_FIELD_NAMES = ["dueDate", "kind", "area", "vesselId", "toVesselId", "flavorId", "gallons", "cases", "halfBarrels", "sixtels", "title", "notes"] as const;

/**
 * What each kind of task has to say before it can be listed; null when it is complete.
 * `toKind` is the kind of tank a drain goes to, when the caller knows it: into kegs in the
 * fridge, the kegs have to be counted.
 */
export function taskProblem(t: TaskFields, toKind?: VesselKind | null): string | null {
  switch (t.kind) {
    case "brew":
      if (!t.vesselId) return "Pick the fermenter";
      if (!t.flavorId) return "Pick a flavor";
      if (!(t.gallons !== null && t.gallons > 0)) return "How many gallons of fresh tea?";
      return null;
    case "drain":
      if (!t.vesselId) return "Pick the fermenter to drain";
      if (toKind === "fridge" && !((t.halfBarrels ?? 0) > 0 || (t.sixtels ?? 0) > 0)) return "How many kegs?";
      return null;
    case "can":
      if (!t.vesselId) return "Pick the brite, or the fridge";
      if (!(t.cases !== null && t.cases > 0)) return "How many cases?";
      return null;
    case "keg":
      if (!t.vesselId) return "Pick where the kegs are filled from";
      if (!((t.halfBarrels ?? 0) > 0 || (t.sixtels ?? 0) > 0)) return "How many kegs?";
      return null;
    case "clean":
      return t.vesselId ? null : "Pick the tank";
    case "other":
      return t.title ? null : "Say what needs doing";
  }
}

/** A batch nothing has been taken from. */
const untouched = (gallons: number, gallonsIn: number | null) => gallonsIn === null || gallons > gallonsIn - REMAINDER_GALLONS;
/**
 * What a drained batch left behind: something was taken, and no more than this share of
 * what went in is left. More than that is a batch still being drained.
 */
const LEFTOVER_SHARE = 1 / 3;
export const isLeftover = (gallons: number, gallonsIn: number | null) =>
  gallonsIn !== null && !untouched(gallons, gallonsIn) && gallons <= gallonsIn * LEFTOVER_SHARE;

/**
 * What a fermenter being cleaned holds that can go back in afterwards (owner, 2026-12-11: a
 * fermenter is cleaned "every 4th batch or so", which on a tank that stays on one flavor
 * means its starter is set aside and put back): the starter it is marked as holding, or
 * what a drained batch left behind. A batch nothing has been taken from, or still being
 * drained, is no starter, and its tank can't be cleaned yet. Nor is anything in a brite:
 * starter lives in the fermenters, and a brite holding kombucha is waiting to be canned.
 */
export type CleanHolds = { flavorId: string; as: "starter" | "batch" };
export function cleanHolds(tank: {
  kind: VesselKind;
  status: string | null;
  starterFlavorId: string | null;
  batch: { flavorId: string; gallons: number; gallonsIn: number | null } | null;
}): CleanHolds | null {
  if (tank.kind !== "fermenter") return null;
  if (tank.batch) return isLeftover(tank.batch.gallons, tank.batch.gallonsIn) ? { flavorId: tank.batch.flavorId, as: "batch" } : null;
  return tank.status === "starter" && tank.starterFlavorId ? { flavorId: tank.starterFlavorId, as: "starter" } : null;
}
/**
 * Whether a cleaning keeps that starter when the staff don't say. A cleaning listed for a
 * flavor, as the production plan lists them ahead of a brew, keeps the starter of that
 * flavor and no other: a change of flavor dumps it (owner, 2026-12-02). One listed for no
 * flavor leaves the tank clean and empty, as cleaning always has.
 */
export const cleanKeepsByDefault = (taskFlavorId: string | null, holds: CleanHolds | null) => !!holds && !!taskFlavorId && holds.flavorId === taskFlavorId;

/** The brewery's calendar day, YYYY-MM-DD, that a moment falls on. */
export const breweryDay = (at: Date | string) => formatInTimeZone(new Date(at), PICKUP_POLICY.timezone, "yyyy-MM-dd");
const dayNumber = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
};

/**
 * A cleaning checked off after the brew it came before: the floor checks a day's tasks off
 * in any order. The batch in the fermenter went in no more than CLEANED_GRACE_DAYS days
 * before the cleaning was due or checked off, whichever is earlier, and nothing has been
 * taken from it. The cleaning then goes on record as done just before that batch, and the
 * tank is left as it is. Only a fermenter: a batch is in one for a week or more, so one
 * that went in a day or two ago went in after the cleaning, while a brite is filled and
 * emptied within days and a full one simply hasn't been canned yet. Days are the brewery's
 * calendar days, YYYY-MM-DD.
 */
export const cleanedBeforeBatch = (
  kind: VesselKind,
  batch: { since: string; gallons: number; gallonsIn: number | null },
  cleanDue: string,
  checkedOff: string,
): boolean =>
  kind === "fermenter"
  && untouched(batch.gallons, batch.gallonsIn)
  && dayNumber(batch.since) >= Math.min(dayNumber(cleanDue), dayNumber(checkedOff)) - CLEANED_GRACE_DAYS;

/**
 * A brew into a tank that already holds that flavor. What is there is either the new
 * batch's starter, or it is the batch and this is more of it.
 */
export const BREW_ONTO = ["starter", "batch"] as const;
export type BrewOnto = (typeof BREW_ONTO)[number];
/** A brew within this many days of the batch in the tank, with nothing taken from that batch, is more of it. */
export const SAME_BATCH_DAYS = 2;

/**
 * Does a brew into a tank that already holds that flavor start a new batch? (Owner,
 * 2026-11-30: "Make brew check-off start a new batch on starter".) Nearly always: what is
 * in the tank is what the last batch left behind, the fresh tea goes onto it as starter,
 * and the batch is brewed that day. It is more of the same batch only when that batch went
 * in within SAME_BATCH_DAYS days of this brew and nothing has been taken out of it, which
 * is a tank being filled over more than one brew day.
 *
 * This is the answer until the staff give their own at check-off, and the one the week's
 * plan assumes. Days are the brewery's calendar days, YYYY-MM-DD.
 */
export function brewStartsNewBatch(inTank: { since: string; gallons: number; gallonsIn: number | null }, brewDay: string): boolean {
  const untouched = inTank.gallonsIn === null || inTank.gallons > inTank.gallonsIn - REMAINDER_GALLONS;
  const daysApart = Math.abs(dayNumber(brewDay) - dayNumber(inTank.since));
  return !(untouched && daysApart <= SAME_BATCH_DAYS);
}

const when = z.preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.date().optional());
const maybeNumber = z.preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.number().finite().min(0).max(9999).optional());
const maybeCount = z.preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.number().int().min(0).max(10_000).optional());

/** What the staff confirm when they check a task off: the amounts as they turned out. */
export const completeInputSchema = z.object({
  /** Check it off without recording anything: it was already entered another way. */
  markOnly: z.boolean().optional(),
  /** When the work was done; now when left out. */
  at: when,
  /** Brew: gallons of fresh tea, which is the production. Drain: gallons moved. */
  gallons: maybeNumber,
  /** Brew: what the tank holds afterwards, starter included. */
  tankGallons: maybeNumber,
  /** Brew into a tank that already holds the flavor: what is there is this batch's starter, or the batch. Left out, brewStartsNewBatch decides. */
  onto: z.enum(BREW_ONTO).optional(),
  cases: maybeCount,
  /** Can: gallons taken from the brite; left out, what the cases hold. */
  gallonsOut: maybeNumber,
  halfBarrels: maybeCount,
  sixtels: maybeCount,
  /** Drain: the brite it went to, when the task didn't say or it changed. */
  toVesselId: z.string().min(1).optional(),
  /** What the tank is left as (shared/tank-map.ts LEAVES). */
  leaves: z.enum(LEAVES).optional(),
  /** Clean: the starter in the tank was set aside and went back in. Left out, cleanKeepsByDefault decides. */
  keepStarter: z.boolean().optional(),
  notes: words(500),
});
export type CompleteInput = z.infer<typeof completeInputSchema>;

/** What checking a task off recorded, kept on the task. */
export type TaskResult = {
  markOnly?: boolean;
  gallons?: number;
  tankGallons?: number;
  /** Brew: the fresh tea went onto a batch already in the tank, as more of that batch. */
  toppedUp?: boolean;
  /** Brew: the gallons already in the tank that the fresh tea went onto as starter. */
  starterGallons?: number;
  cases?: number;
  gallonsOut?: number;
  halfBarrels?: number;
  sixtels?: number;
  toVesselName?: string;
  /** Drain: the gallons of the same flavor the brite already held, which these went in with (owner, 2026-12-23). */
  toHeldGallons?: number;
  /** Where the kegs went: the fridge to chill and carbonate, sale stock, or both. */
  kegsTo?: "fridge" | "sale" | "both";
  flavorName?: string;
  recipeTitle?: string | null;
  /** A production was due, but the flavor has no recipe for that stage: nothing was logged in the inventory. */
  noRecipe?: boolean;
  leaves?: Leaves;
  /** Clean: when the tank was cleaned, and the cleaning on record before it, which unchecking puts back. */
  cleanedAt?: string;
  cleanedBefore?: string | null;
  /**
   * Clean: what the tank was marked as before this cleaning marked it clean (needs cleaning,
   * a flavor's starter, clean already, or nothing). Unchecking puts that back as well: an
   * empty tank marked clean counts no batches since cleaning, whatever its dates say.
   */
  statusBefore?: { status: string | null; starterFlavorId: string | null; starterGal: number | null; statusAt: string | null };
  /** Clean: the tank's starter was set aside and went back in, so the map still shows it. */
  starterKept?: boolean;
  /** Clean: checked off after the brew that followed it; recorded as done just before that batch. */
  beforeBatch?: boolean;
  /** Clean: what the last batch left was gone, and came off the map with this check-off. */
  emptied?: boolean;
};

/**
 * Whether a checked-off task moved no kombucha, no kegs and no stock, which is what makes
 * it safe to uncheck: one that was only marked done, a plain to-do, or a cleaning, unless
 * the cleaning took what a batch had left off the map. Every other kind did the work it
 * names when it was checked off.
 */
export const taskRecordedNothing = (kind: TaskKind, result: TaskResult | null | undefined): boolean =>
  !!result?.markOnly || kind === "other" || (kind === "clean" && !result?.emptied);

export type FloorTask = {
  id: string;
  dueDate: string;
  kind: TaskKind;
  area: TaskArea;
  vesselId: string | null;
  vesselName: string | null;
  vesselKind: VesselKind | null;
  toVesselId: string | null;
  toVesselName: string | null;
  /** A drain's destination: a brite, or the fridge when it is drained into kegs. */
  toVesselKind: VesselKind | null;
  flavorId: string | null;
  flavorName: string | null;
  gallons: number | null;
  cases: number | null;
  halfBarrels: number | null;
  sixtels: number | null;
  title: string | null;
  notes: string | null;
  doneAt: string | null;
  doneByName: string | null;
  result: TaskResult | null;
  fillId: string | null;
  productionId: string | null;
  createdAt: string;
};

export type RecipeTitles = Partial<Record<"brew" | "can" | "keg", string>>;

export type FloorTasksData = {
  /** The brewery's Monday of the week shown, its seven days, and today, as calendar days. */
  mondayISO: string;
  days: string[];
  today: string;
  /** The week's tasks, and anything still open from before it. */
  tasks: FloorTask[];
  /** The recipe each flavor's brew, canning and kegging is logged against, by flavor id. */
  recipes: Record<string, RecipeTitles>;
};

const galWord = (n: number) => `${Number.isInteger(n) ? n : Number(n.toFixed(1))} gal`;

/**
 * Half-barrels it takes to can that many cases out of the fridge (owner, 2026-11-30: "We
 * can also can or keg from 1/2 barrel kegs in the fridge"). One holds 15.5 gal, which is
 * 13 cases and most of a 14th.
 */
export const halfBarrelsForCases = (cases: number) => Math.max(1, Math.ceil((cases * GALLONS_PER_CASE - REMAINDER_GALLONS) / KEG_GALLONS.half));

/** Gallons a canning or kegging task takes out of its tank. */
export const taskGallonsOut = (t: Pick<FloorTask, "cases" | "halfBarrels" | "sixtels">) =>
  (t.cases ?? 0) * GALLONS_PER_CASE + (t.halfBarrels ?? 0) * KEG_GALLONS.half + (t.sixtels ?? 0) * KEG_GALLONS.sixth;

/** The kegs a task fills, in words: "2 half-barrels and 4 sixtels". */
export function kegsWord(halves: number | null | undefined, sixths: number | null | undefined): string {
  const parts: string[] = [];
  if (halves) parts.push(kegCountWord(halves, "half"));
  if (sixths) parts.push(kegCountWord(sixths, "sixth"));
  return parts.join(" and ");
}

/** A task as the checklist says it. */
export function taskText(t: FloorTask): string {
  const flavor = t.flavorName ?? "";
  switch (t.kind) {
    case "brew":
      return `Brew ${flavor}${t.gallons ? `, ${galWord(t.gallons)}` : ""} into ${t.vesselName ?? "a fermenter"}`;
    case "drain":
      if (t.toVesselKind === "fridge") return `Drain ${t.vesselName ?? "a fermenter"}${flavor ? ` ${flavor}` : ""} to ${kegsWord(t.halfBarrels, t.sixtels) || "kegs"} in the fridge`;
      // With its gallons where the task gives them (owner, 2026-12-18, of a drain listed
      // for 190 gal that read "Drain FV3 Island Hop to BT1": "Can this say how many gallons
      // to drain?"). Left out, it is all of it, and the list says how much that comes to
      // as the tanks stand (WeekPlan.drains).
      return `Drain ${t.vesselName ?? "a fermenter"}${flavor ? ` ${flavor}` : ""}${t.gallons ? `, ${galWord(t.gallons)}` : ""} to ${t.toVesselName ?? "a brite"}`;
    case "can":
      // Out of the fridge it is canned from half-barrels.
      return `Can ${flavor ? `${flavor}, ` : ""}${t.cases ?? 0} ${t.cases === 1 ? "case" : "cases"} from ${t.vesselKind === "fridge" ? "half-barrels in the fridge" : t.vesselName ?? "a brite"}`;
    case "keg":
      if (t.vesselKind === "fridge") {
        // Out of the fridge kegs go to sale stock: sixtels as they are, or filled from half-barrels.
        return t.halfBarrels
          ? `${flavor}: ${kegCountWord(t.sixtels ?? t.halfBarrels * SIXTELS_PER_HALF_BARREL, "sixth")} for sale from ${kegCountWord(t.halfBarrels, "half")} in the fridge`
          : `${flavor}: ${kegCountWord(t.sixtels ?? 0, "sixth")} from the fridge to sale stock`;
      }
      return `Keg ${flavor ? `${flavor}, ` : ""}${kegsWord(t.halfBarrels, t.sixtels) || "kegs"} from ${t.vesselName ?? "a tank"}`;
    case "clean":
      // Listed for a flavor, it comes ahead of that flavor's brew (the production plan's cleanings).
      return `Clean ${t.vesselName ?? "a tank"}${flavor ? ` for ${flavor}` : ""}`;
    case "other":
      return t.title ?? "Task";
  }
}

// ─── The week read ahead ─────────────────────────────────────────────────────────

/** What a tank is on a day of the plan. */
export type LaneState = "past" | "holding" | "incoming" | "to_clean" | "clean" | "starter" | "free";
export type LaneDay = { date: string; state: LaneState; flavorName: string | null; gallons: number | null };
export type Lane = { vesselId: string; vesselName: string; kind: VesselKind; days: LaneDay[] };
export type WeekPlan = {
  /** Every tank, day by day, as the open tasks would leave it at the end of each day. */
  lanes: Lane[];
  /** Why a task can't go as planned, by task id. */
  warnings: Record<string, string[]>;
  /**
   * What each open drain into a brite comes to as the lists stand, by task id: the gallons
   * it moves and what that leaves in the fermenter. The task's own figure, or all the
   * fermenter holds when the drain's turn comes; never more than the fermenter has, or
   * than the brite holds. It is said of a drain that can't go yet too. A drain out of a
   * tank with nothing in it has none, nor has one into kegs, which is counted in kegs.
   *
   * `onto`: the gallons of the same flavor the brite will already hold when the drain's turn
   * comes, which these go in with (owner, 2026-12-23). Then the drain moves no more than
   * the room that leaves. Left out for a drain into an empty brite.
   */
  drains: Record<string, { gallons: number; stays: number; onto?: number }>;
};

type Sim = {
  state: "batch" | "clean" | "needs_cleaning" | "starter" | "empty";
  flavorName: string | null;
  gallons: number;
  planned: boolean;
  /** A batch a brew could go onto: the day it began, and its gallons before anything was taken from it. */
  since?: string;
  gallonsIn?: number | null;
};

/**
 * Within a day, the floor empties a tank before cleaning it and cleans it before filling
 * it, whatever order the tasks were listed in (owner, 2026-12-04, of a Monday listing
 * "Drain FV3 to BT1" before "Clean BT1": "BT1 never held Bonfire"). So a day's tasks are
 * walked canning and kegging first, then drains, cleaning and brews, and a task that
 * can't go yet waits for one that makes room for it.
 */
const DAY_ORDER: Record<TaskKind, number> = { can: 0, keg: 0, drain: 1, clean: 2, brew: 3, other: 4 };

/**
 * Walk the open tasks from today to the end of the week shown and say what each tank
 * would be at the end of each day, and where a task runs into a tank that isn't ready:
 * a drain into a brite that still holds another flavor or hasn't been cleaned, more gallons
 * than a tank holds or has room for, canning more than is there. Tasks overdue count as
 * today's. Nothing here is recorded; it is the plan as it stands.
 */
export function planWeek(vessels: TankMapVessel[], tasks: FloorTask[], days: string[], today: string): WeekPlan {
  const tanks = vessels.filter((v) => v.kind !== "fridge");
  const byId = new Map(vessels.map((v) => [v.id, v]));
  // `let`: a task is tried on a copy first to see whether it can go yet (runDay below).
  let sim = new Map<string, Sim>(tanks.map((v) => {
    const f = v.fills[0];
    const s: Sim = f
      ? { state: "batch", flavorName: f.flavorName, gallons: f.volumeGal ?? 0, planned: false, since: breweryDay(f.filledAt), gallonsIn: f.volumeGalIn }
      : v.status === "clean" ? { state: "clean", flavorName: null, gallons: 0, planned: false }
      : v.status === "needs_cleaning" ? { state: "needs_cleaning", flavorName: null, gallons: 0, planned: false }
      : v.status === "starter" ? { state: "starter", flavorName: v.starterFlavorName, gallons: v.starterGal ?? 0, planned: false }
      : { state: "empty", flavorName: null, gallons: 0, planned: false };
    return [v.id, s];
  }));
  const warnings: Record<string, string[]> = {};
  let sink = warnings;
  const warn = (t: FloorTask, w: string) => {
    sink[t.id] = [...(sink[t.id] ?? []), w];
  };
  const drains: WeekPlan["drains"] = {};
  let sized = drains;
  const last = days[days.length - 1] ?? today;
  const open = tasks
    .filter((t) => !t.doneAt)
    .map((t) => ({ t, on: t.dueDate < today ? today : t.dueDate }))
    .filter((x) => x.on <= last);

  const apply = (t: FloorTask, on: string) => {
    const v = t.vesselId ? byId.get(t.vesselId) : undefined;
    const s = v ? sim.get(v.id) : undefined;
    if (!v || !s) return; // the fridge, or a tank that is gone: nothing to walk
    switch (t.kind) {
      case "brew": {
        const fresh = t.gallons ?? 0;
        const otherFlavor = !!(s.flavorName && t.flavorName && s.flavorName !== t.flavorName);
        if (s.state === "batch" && otherFlavor) {
          // It can't go as planned: the tank is counted as holding both.
          warn(t, `${v.name} still holds ${s.flavorName}.`);
          s.gallons += fresh;
        } else if (s.state === "batch" && !brewStartsNewBatch({ since: s.since ?? on, gallons: s.gallons, gallonsIn: s.gallonsIn ?? null }, on)) {
          // Another brew day for the batch already in the tank.
          s.gallons += fresh;
          if (s.gallonsIn != null) s.gallonsIn += fresh;
        } else {
          // A new batch: into an empty tank, onto its starter, or onto what the last batch left, which becomes its starter.
          if (s.state === "needs_cleaning") warn(t, `${v.name} needs cleaning first.`);
          // Starter is carried only into its own flavor. On a change of flavor it is dumped
          // or removed first, so it is no part of the new batch and nothing to warn about
          // (owner, 2026-12-02: "When we change flavors, the starter will get dumped or
          // removed"). The check-off counts it the same way (server/floor-tasks.ts).
          const ownStarter = s.state === "starter" && !!t.flavorName && s.flavorName === t.flavorName;
          const total = fresh + (s.state === "batch" || ownStarter ? s.gallons : 0);
          sim.set(v.id, { state: "batch", flavorName: t.flavorName, gallons: total, planned: true, since: on, gallonsIn: total });
        }
        const now = sim.get(v.id)!;
        if (v.capacityGal && now.gallons > v.capacityGal + REMAINDER_GALLONS) warn(t, `${v.name} holds ${galWord(v.capacityGal)}; this makes ${galWord(now.gallons)}.`);
        return;
      }
      case "drain": {
        if (s.state !== "batch") {
          warn(t, `${v.name} has nothing to drain.`);
          return;
        }
        const dest = t.toVesselId ? byId.get(t.toVesselId) : undefined;
        if (dest?.kind === "fridge") {
          // Into kegs in the fridge: the kegs take their gallons out of the fermenter. The fridge itself isn't followed.
          const out = taskGallonsOut(t) || s.gallons;
          if (out > s.gallons + REMAINDER_GALLONS) warn(t, `${v.name} has only ${galWord(s.gallons)}; those kegs take ${galWord(Number(out.toFixed(1)))}.`);
          const rest = s.gallons - out;
          if (rest > REMAINDER_GALLONS) s.gallons = rest;
          else sim.set(v.id, { state: "empty", flavorName: null, gallons: 0, planned: true });
          return;
        }
        const wanted = Math.min(t.gallons ?? s.gallons, s.gallons);
        const ds = dest ? sim.get(dest.id) : undefined;
        // More of the flavor a brite already holds goes in with it (owner, 2026-12-23: "We
        // should be able to add the same flavor to a brite that contains kombucha already").
        // Then what counts is the room left in the brite, not its size.
        const joins = (b: TankMapVessel, bs: Sim) => b.kind === "brite" && bs.state === "batch" && !!bs.flavorName && bs.flavorName === s.flavorName;
        const onto = dest && ds && joins(dest, ds) ? ds.gallons : null;
        const room = dest && ds && dest.capacityGal ? Math.max(0, dest.capacityGal - (onto ?? 0)) : null;
        let moved = wanted;
        // For the list: what this drain comes to, said whether or not it can go yet.
        const fits = room !== null && wanted > room + REMAINDER_GALLONS ? room : wanted;
        if (fits > 0) sized[t.id] = { gallons: fits, stays: Math.max(0, s.gallons - fits), ...(onto !== null ? { onto } : {}) };
        if (dest && ds) {
          if (ds.state === "batch" && onto === null) {
            // It can't go there: the batch stays where it is in the plan.
            warn(t, `${dest.name} still holds ${galWord(ds.gallons)} of ${ds.flavorName ?? "a batch"}.`);
            return;
          }
          if (ds.state === "needs_cleaning") warn(t, `${dest.name} needs cleaning first.`);
          if (room !== null && dest.capacityGal && wanted > room + REMAINDER_GALLONS) {
            warn(t, onto !== null
              ? `${dest.name} has ${galWord(onto)} of ${ds.flavorName} in it and holds ${galWord(dest.capacityGal)}, so ${room > REMAINDER_GALLONS ? `${galWord(room)} more fits` : "no more fits"}; ${v.name} has ${galWord(wanted)}.`
              : `${dest.name} holds ${galWord(dest.capacityGal)}; ${v.name} has ${galWord(wanted)}.`);
            moved = room;
          }
          // In with what is there, the brite stays the batch it holds, with more in it.
          if (onto !== null) ds.gallons += moved;
          else sim.set(dest.id, { state: "batch", flavorName: s.flavorName, gallons: moved, planned: true });
        } else if (!tanks.some((b) => {
          const bs = sim.get(b.id)!;
          // Free, or already holding this flavor with room for all of this.
          return b.kind === "brite" && (["clean", "empty"].includes(bs.state) || (joins(b, bs) && (!b.capacityGal || bs.gallons + wanted <= b.capacityGal + REMAINDER_GALLONS)));
        })) {
          warn(t, "No brite is free that day.");
        }
        const left = s.gallons - moved;
        if (left > REMAINDER_GALLONS) s.gallons = left;
        else sim.set(v.id, { state: "empty", flavorName: null, gallons: 0, planned: true });
        return;
      }
      case "can":
      case "keg": {
        if (s.state !== "batch") {
          warn(t, `${v.name} has nothing in it to ${t.kind}.`);
          return;
        }
        const out = taskGallonsOut(t);
        if (out > s.gallons + REMAINDER_GALLONS) warn(t, `${v.name} has only ${galWord(s.gallons)}; this takes ${galWord(out)}.`);
        const left = s.gallons - out;
        if (left > REMAINDER_GALLONS) s.gallons = left;
        else sim.set(v.id, { state: "needs_cleaning", flavorName: null, gallons: 0, planned: true });
        return;
      }
      case "clean": {
        // Listed for the flavor the tank holds, the starter is set aside and goes back in:
        // the tank is as it was, cleaned. Any other cleaning leaves it clean and empty.
        const sameFlavor = !!t.flavorName && s.flavorName === t.flavorName;
        const leftover = s.state === "batch" && isLeftover(s.gallons, s.gallonsIn ?? null);
        if (v.kind === "fermenter" && sameFlavor && (s.state === "starter" || leftover)) return;
        // The brew that followed it is already checked off: the cleaning was before that batch.
        if (s.state === "batch" && !s.planned && !!s.since && cleanedBeforeBatch(v.kind, { since: s.since, gallons: s.gallons, gallonsIn: s.gallonsIn ?? null }, t.dueDate, on)) return;
        if (s.state === "batch") warn(t, `${v.name} still holds ${s.flavorName ?? "a batch"}.`);
        else sim.set(v.id, { state: "clean", flavorName: null, gallons: 0, planned: true });
        return;
      }
      default:
        return;
    }
  };

  const laneState = (s: Sim): LaneState =>
    s.state === "batch" ? (s.planned ? "incoming" : "holding")
      : s.state === "needs_cleaning" ? "to_clean"
      : s.state === "clean" ? "clean"
      : s.state === "starter" ? "starter"
      : "free";
  /** Whether a task goes through on the tanks as they stand, tried on a copy of them. */
  const goesCleanly = (t: FloorTask, on: string) => {
    const [kept, keptSink, keptSized] = [sim, sink, sized];
    sim = new Map(Array.from(kept.entries()).map(([id, s]) => [id, { ...s }]));
    sink = {};
    sized = {};
    apply(t, on);
    const clean = !sink[t.id]?.length;
    [sim, sink, sized] = [kept, keptSink, keptSized];
    return clean;
  };
  // A day's tasks in the order the floor does them (DAY_ORDER); one that can't go yet waits for one that can.
  const byDay = new Map<string, FloorTask[]>();
  for (const x of open) byDay.set(x.on, [...(byDay.get(x.on) ?? []), x.t]);
  const dayKeys = Array.from(byDay.keys()).sort();
  const runDay = (on: string) => {
    const pending = byDay.get(on)!.slice().sort((a, b) => DAY_ORDER[a.kind] - DAY_ORDER[b.kind] || a.createdAt.localeCompare(b.createdAt));
    while (pending.length) {
      const [t] = pending.splice(Math.max(0, pending.findIndex((x) => goesCleanly(x, on))), 1);
      apply(t, on);
    }
  };

  const lanes: Lane[] = tanks.map((v) => ({ vesselId: v.id, vesselName: v.name, kind: v.kind, days: [] }));
  let next = 0;
  // Days between today and the week shown are walked too, so next week starts from where this one ends.
  const walk = days.filter((d) => d >= today);
  while (next < dayKeys.length && walk.length > 0 && dayKeys[next] < walk[0]) runDay(dayKeys[next++]);
  for (const d of days) {
    if (d < today) {
      for (const lane of lanes) lane.days.push({ date: d, state: "past", flavorName: null, gallons: null });
      continue;
    }
    while (next < dayKeys.length && dayKeys[next] <= d) runDay(dayKeys[next++]);
    for (const lane of lanes) {
      const s = sim.get(lane.vesselId)!;
      lane.days.push({ date: d, state: laneState(s), flavorName: s.flavorName, gallons: s.state === "batch" || s.state === "starter" ? s.gallons : null });
    }
  }
  return { lanes, warnings, drains };
}
