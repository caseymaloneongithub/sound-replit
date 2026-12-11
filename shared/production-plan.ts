/**
 * The production plan (owner, 2026-12-03): what to brew, drain, can and keg each week so
 * every flavor is "already ready" when an order comes in, from the tanks the brewery has
 * now ("We need to be able to maximize what we can get from our current fermenters and
 * brites"). "I want the planning page to be a separate admin only page with the option to
 * tweak it and deploy to the tank map."
 *
 * One cycle a week, by default the one the owner proposed: brew everything Thursday,
 * drain everything Monday, can and keg Tuesday and Wednesday. Each fermenter keeps part of
 * its batch as the next batch's starter, so a tank stays on its flavor from week to week
 * and only the rest is drained.
 *
 * A fermenter changes flavor only by being cleaned, which takes an hour or more, and is
 * cleaned every few batches whatever it holds (owner, 2026-12-11). So a tank can be given a
 * usual flavor, another flavor goes into it when it is due for cleaning anyway, and each
 * cycle lists the cleaning its brews need.
 *
 * A flavor brewed in the small pots (owner, 2026-12-10: "3 45 gallon pots used mostly for
 * brewing Hummingbrew for 1/6 barrels") gets no brew in the fermenters. The plan leaves the
 * pots out, so its brews are added on the tank map; its forecast and its stock still show.
 *
 * The forecast is each flavor's average week of orders lately (or the week typed in its
 * place), scaled by the season and a growth ramp. The projection runs stock forward day by
 * day: what is on the shelf and in the tanks, plus what the plan cans and kegs, less the
 * forecast. A proposal fills the fermenters for the flavors furthest below their target,
 * as far as the tea, the brites and the most weeks of stock allow.
 *
 * Days are the brewery's calendar days, YYYY-MM-DD. Amounts are gallons unless named.
 */
import { z } from "zod";
import { GALLONS_PER_CASE, GALLONS_PER_KEG } from "./profitability";
import { KEG_GALLONS, REMAINDER_GALLONS, type CleanCount } from "./tank-map";

const CASE = GALLONS_PER_CASE; // 1.125
const SIXTEL = GALLONS_PER_KEG; // 5.16
const HALF = KEG_GALLONS.half; // 15.5
/** Below this, a batch isn't worth a tank. */
const SMALLEST_BREW = 30;

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

// ---- Settings ----------------------------------------------------------------------

const weekday = z.number().int().min(0).max(6);
export const planSettingsSchema = z.object({
  brewWeekday: weekday,
  drainWeekday: weekday,
  canWeekdays: z.array(weekday).min(1).max(5),
  /** How full a fermenter is filled, 0 to 1. */
  fillShare: z.number().min(0.3).max(1),
  /** How much of a batch stays in the fermenter as the next batch's starter, 0 to 0.7. */
  starterShare: z.number().min(0).max(0.7),
  /** Gallons of tea that can be brewed on the brew day. */
  teaPerBrewDay: z.number().min(0).max(5000),
  casesPerCanDay: z.number().min(1).max(5000),
  /** Half-barrel kegs the fridge can take. */
  halfBarrels: z.number().int().min(0).max(500),
  /** Stock to keep, in weeks of the forecast: no less than this... */
  minWeeks: z.number().min(0).max(12),
  /** ...and no more than this (shelf life is four months). */
  maxWeeks: z.number().min(1).max(16),
  /** Orders reach this multiple of today's by growthBy, rising evenly until then. */
  growthTarget: z.number().min(0.1).max(10),
  growthBy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Scale each week by the season, from the brewing history. */
  seasonality: z.boolean(),
  /** A typical week now, per flavor, in place of the order history where set. */
  baseline: z.record(z.string(), z.object({ cases: z.number().min(0).max(100_000), sixtels: z.number().min(0).max(10_000) })),
  /**
   * Tanks kept for one flavor, by tank (owner, 2026-12-09: "we've limited FV1 and BT3 to
   * just Sunbreak"): the plan brews and drains nothing else into them.
   */
  tankFlavors: z.record(z.string().min(1), z.string().min(1)),
  /**
   * Batches of one flavor a fermenter or brite has in a row before the plan changes its
   * flavor (owner, 2026-12-09: "We strongly prefer using a fermenter or brite at least 2x in
   * a row for a consistent flavor"). 1 lets a tank change after any batch.
   */
  batchesInARow: z.number().int().min(1).max(6),
  /**
   * A fermenter's usual flavor, by tank (owner, 2026-12-11: "have the one dedicated to
   * Sunbreak, the other 3 mostly dedicated to Mist, Island Hop, and Wildberry. Then maybe
   * every 3rd or 4th week on those 3, we mix in a Northzest or Bonfire"). Its usual flavor
   * is brewed in it whenever that is due. Another flavor goes in only in a cycle the usual
   * one isn't due, and into the tank nearest its cleaning. A tank in tankFlavors is kept for
   * its flavor outright and has no usual one.
   */
  tankUsual: z.record(z.string().min(1), z.string().min(1)),
  /**
   * Batches a fermenter takes between cleanings (owner, 2026-12-11: "cleaning a fermenter
   * probably takes an hour, maybe 90 minutes, so we want to minimize that. We should do it
   * anyway every 4th batch or so").
   */
  cleanEvery: z.number().int().min(1).max(12),
  /**
   * The flavors brewed in the small pots, by id (owner, 2026-12-10: "We also have 3 45 gallon
   * pots used mostly for brewing Hummingbrew for 1/6 barrels"). The plan leaves the pots out,
   * so it proposes no brew of these: in a fermenter a batch of one is months of stock and
   * costs a cleaning going in and another coming out (prod's forecast, 2026-12-11:
   * Hummingbrew twice into FV3 in 16 weeks). Their forecast and their stock still show, and a
   * cycle says when one is due. A brew of one can still be added to a cycle by hand.
   */
  potFlavors: z.array(z.string().min(1)).max(100),
});
export type PlanSettings = z.infer<typeof planSettingsSchema>;

export const DEFAULT_PLAN_SETTINGS: PlanSettings = {
  brewWeekday: 4,
  drainWeekday: 1,
  canWeekdays: [2, 3],
  fillShare: 0.95,
  starterShare: 0.35,
  teaPerBrewDay: 800,
  casesPerCanDay: 300,
  halfBarrels: 15,
  minWeeks: 2,
  maxWeeks: 8,
  growthTarget: 2,
  growthBy: "2027-04-01",
  seasonality: true,
  baseline: {},
  tankFlavors: {},
  batchesInARow: 2,
  tankUsual: {},
  cleanEvery: 4,
  potFlavors: [],
};

/** Saved settings over the defaults, so a setting added later still has a value. */
export function withDefaults(saved: unknown): PlanSettings {
  const merged = { ...DEFAULT_PLAN_SETTINGS, ...(saved && typeof saved === "object" ? saved : {}) };
  const parsed = planSettingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_PLAN_SETTINGS;
}

/** The flavors brewed in the small pots (settings.potFlavors), by id. */
const potFlavorIds = (s: PlanSettings) => new Set(s.potFlavors);
/** The flavors the fermenters brew: all that can be planned but those brewed in the small pots. */
const tankFlavorList = (inputs: PlanInputs, s: PlanSettings) => {
  const pots = potFlavorIds(s);
  return inputs.flavors.filter((f) => !pots.has(f.id));
};

// ---- A plan's lines ----------------------------------------------------------------

export const PLAN_LINE_KINDS = ["brew", "drain", "can", "keg", "clean"] as const;
export type PlanLineKind = (typeof PLAN_LINE_KINDS)[number];
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const count = z.number().int().min(0).max(10_000).nullable();
export const planLineSchema = z.object({
  id: z.string().min(1).max(64),
  day,
  kind: z.enum(PLAN_LINE_KINDS),
  /** Brew: the fermenter filled. Drain, can, keg: the tank it comes from. Clean: the tank cleaned. */
  vesselId: z.string().min(1),
  /** Drain: the brite it goes to. */
  toVesselId: z.string().min(1).nullable(),
  /** Clean: the flavor of the brew it comes before. A tank holding that flavor's starter keeps it through the cleaning. */
  flavorId: z.string().min(1),
  /** Brew: gallons of fresh tea. Drain: gallons moved. */
  gallons: z.number().min(0).max(9999).nullable(),
  cases: count,
  sixtels: count,
  /** Keg: half-barrels filled for the fridge. */
  halfBarrels: count,
});
export type PlanLine = z.infer<typeof planLineSchema>;
export const planLinesSchema = z.array(planLineSchema).max(200);

/**
 * The gallons a line packages: what reaches stock, or the fridge. A drain into a brite
 * packages nothing yet; a drain into kegs in the fridge (owner, 2026-12-04: "We should have
 * the option to drain to kegs in the fridge") is counted by its kegs.
 */
export const lineGallonsOut = (l: Pick<PlanLine, "kind" | "cases" | "sixtels" | "halfBarrels">) =>
  l.kind === "can" ? (l.cases ?? 0) * CASE : l.kind === "keg" || l.kind === "drain" ? (l.sixtels ?? 0) * SIXTEL + (l.halfBarrels ?? 0) * HALF : 0;

// ---- What the server sends ---------------------------------------------------------

export type PlanVessel = {
  id: string;
  name: string;
  kind: "fermenter" | "brite" | "fridge";
  capacityGal: number | null;
  /** The batch in it now. */
  holding: { flavorId: string; gallons: number; since: string } | null;
  /** An empty tank marked as holding a flavor's starter. */
  starter: { flavorId: string; gallons: number | null } | null;
  /** Fermenters and brites: the flavor of its last batch, and how many batches of it in a row. */
  run: TankRun | null;
  /** Fermenters and brites: batches since it was last cleaned, counting one in it now (shared/tank-map.ts). */
  cleaning: CleanCount | null;
  /** Empty, and marked as needing cleaning. */
  needsCleaning: boolean;
};

export type TankRun = { flavorId: string; count: number };

/**
 * Each tank's run from the batches it has held, oldest first. A fill that starts while one of
 * the same flavor is still in the tank is part of that batch (a part split off, or a second
 * fermenter drained into the same brite); one that starts as the last ends, as a brew on its
 * starter does, is the next batch. Times are milliseconds; an open fill has no end.
 */
export function tankRunsFromFills(fills: { vesselId: string; flavorId: string; filledMs: number; emptiedMs: number | null }[]) {
  const runs = new Map<string, TankRun>();
  const openUntil = new Map<string, number>();
  for (const f of fills) {
    const run = runs.get(f.vesselId);
    const until = f.emptiedMs ?? Infinity;
    if (run && run.flavorId === f.flavorId && f.filledMs < (openUntil.get(f.vesselId) ?? -Infinity)) {
      openUntil.set(f.vesselId, Math.max(openUntil.get(f.vesselId)!, until));
      continue;
    }
    runs.set(f.vesselId, { flavorId: f.flavorId, count: run?.flavorId === f.flavorId ? run.count + 1 : 1 });
    openUntil.set(f.vesselId, until);
  }
  return runs;
}

export type PlanInputs = {
  today: string;
  /** The flavors that can be planned: on sale, with a Brew recipe. */
  flavors: { id: string; name: string }[];
  /** The tanks the plan fills and follows. The small pots are not among them. */
  vessels: PlanVessel[];
  /**
   * The small pots, by name (shared/tank-map.ts isSmallPot). The plan leaves them out: their
   * batches are too small for a brite or a canning day, and what is in one may be kegged or
   * may become another tank's starter. Their brews are added on the tank map by hand.
   */
  smallPots: string[];
  /**
   * What the small pots hold now. Counted as stock on its way only for a flavor brewed in
   * the pots (settings.potFlavors), whose fermenters they are. A pot of any other flavor may
   * be kegged, or poured into a fermenter as starter, where that batch already counts it.
   */
  potBatches?: { pot: string; capacityGal: number | null; flavorId: string; gallons: number }[];
  /** Half-barrels in the fridge now, by flavor. */
  fridgeHalfBarrels: Record<string, number>;
  /** Sixtels in the fridge now, by flavor: kegged from a fermenter or a pot, not yet moved to sale stock. */
  fridgeSixtels?: Record<string, number>;
  /** Finished stock now, by flavor. */
  stock: Record<string, { cases: number; sixtels: number }>;
  /** An average week of orders over the history weeks, by flavor. */
  history: Record<string, { cases: number; sixtels: number }>;
  historyFrom: string;
  historyTo: string;
  historyWeeks: number;
  /** Each calendar month's brewing against the year's average, January first. */
  seasonIndex: number[];
  /** The same index over the history weeks, to take the season out of them. */
  historySeason: number;
  /** Open tasks on the checklists from today on that the plan didn't put there. */
  otherTasks: { dueDate: string; kind: string; vesselName: string | null; flavorName: string | null }[];
};

export type SavedCycle = { brewDay: string; lines: PlanLine[]; deployedAt: string | null; updatedAt: string };

// ---- Days --------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const dayNum = (d: string) => {
  const [y, m, dd] = d.split("-").map(Number);
  return Date.UTC(y, m - 1, dd) / DAY_MS;
};
const fromNum = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => fromNum(dayNum(d) + n);
export const weekdayOf = (d: string) => new Date(dayNum(d) * DAY_MS).getUTCDay();
export const daysBetween = (a: string, b: string) => dayNum(b) - dayNum(a);
export const mondayOf = (d: string) => addDays(d, -((weekdayOf(d) + 6) % 7));
const nextWeekday = (from: string, wd: number) => addDays(from, ((wd - weekdayOf(from) + 7) % 7) || 7);
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Mon Dec 14". */
const dayWords = (d: string) => `${WEEKDAY_NAMES[weekdayOf(d)].slice(0, 3)} ${MONTH_NAMES[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
/** The first day on or after `from` that falls on one of the weekdays. */
const onOrAfter = (from: string, wds: number[]) => {
  for (let i = 0; i < 7; i++) if (wds.includes(weekdayOf(addDays(from, i)))) return addDays(from, i);
  return from;
};

/** A cycle's days: the brew day, the drain day after it, and the canning days after that, within a week. */
export function cycleDays(brewDay: string, s: PlanSettings) {
  const drain = nextWeekday(brewDay, s.drainWeekday);
  const cans = Array.from(new Set(s.canWeekdays.map((wd) => nextWeekday(drain, wd))))
    .filter((d) => daysBetween(drain, d) <= 6)
    .sort();
  return { brew: brewDay, drain, cans: cans.length ? cans : [addDays(drain, 1)] };
}

/** The next brew days after today. */
export function upcomingBrewDays(today: string, s: PlanSettings, count: number) {
  const first = nextWeekday(today, s.brewWeekday);
  return Array.from({ length: count }, (_, i) => addDays(first, 7 * i));
}

// ---- Forecast ----------------------------------------------------------------------

/** Orders against today's: 1 now, rising evenly to the target on its date, level after. */
export function growthFactor(d: string, today: string, s: PlanSettings) {
  const span = daysBetween(today, s.growthBy);
  if (span <= 0) return s.growthTarget;
  const t = Math.min(1, Math.max(0, daysBetween(today, d) / span));
  return 1 + (s.growthTarget - 1) * t;
}

/** The week starting `monday`, by flavor: cases and sixtels expected to be ordered. */
export function weekDemand(flavorId: string, monday: string, inputs: PlanInputs, s: PlanSettings) {
  const base = s.baseline[flavorId] ?? inputs.history[flavorId] ?? { cases: 0, sixtels: 0 };
  const mid = addDays(monday, 3);
  const month = Number(mid.slice(5, 7)) - 1;
  const season = s.seasonality && inputs.historySeason > 0 && inputs.seasonIndex[month] > 0 ? inputs.seasonIndex[month] / inputs.historySeason : 1;
  const k = season * growthFactor(mid, inputs.today, s);
  return { cases: base.cases * k, sixtels: base.sixtels * k };
}
export const demandGallons = (d: { cases: number; sixtels: number }) => d.cases * CASE + d.sixtels * SIXTEL;

// ---- Projection --------------------------------------------------------------------

export type WeekCell = {
  monday: string;
  /** Gallons on hand when the week starts and ends, packaged and in the fridge. */
  start: number;
  end: number;
  made: number;
  sold: number;
  /** Weeks the end of the week lasts at the next week's forecast; null without a forecast. */
  cover: number | null;
  status: "out" | "low" | "ok" | "high";
};
export type FlavorProjection = { flavorId: string; name: string; weeks: WeekCell[] };

/** When what is in the tanks now reaches stock: brites at the next canning day, fermenters canned after the next drain. */
function pipelineSupply(inputs: PlanInputs, s: PlanSettings) {
  const nextCan = onOrAfter(inputs.today, s.canWeekdays);
  const nextDrain = onOrAfter(inputs.today, [s.drainWeekday]);
  const canAfterDrain = onOrAfter(addDays(nextDrain, 1), s.canWeekdays);
  const out: { day: string; flavorId: string; gallons: number }[] = [];
  for (const v of inputs.vessels) {
    if (!v.holding) continue;
    if (v.kind === "brite") out.push({ day: nextCan, flavorId: v.holding.flavorId, gallons: v.holding.gallons });
    if (v.kind === "fermenter") out.push({ day: canAfterDrain, flavorId: v.holding.flavorId, gallons: v.holding.gallons - starterToKeep(v, v.holding.gallons, s) });
  }
  // A pot's batch of a flavor brewed in the pots, as a fermenter's: kegged after the next drain, less its starter.
  const pots = potFlavorIds(s);
  for (const b of inputs.potBatches ?? []) {
    if (pots.has(b.flavorId)) out.push({ day: canAfterDrain, flavorId: b.flavorId, gallons: b.gallons - starterToKeep(b, b.gallons, s) });
  }
  return out;
}

/** A fermenter's full batch: its size, filled as far as the settings say. */
const fullBatch = (v: Pick<PlanVessel, "capacityGal"> | undefined, s: PlanSettings) => (v?.capacityGal ?? 0) * s.fillShare;
/**
 * What a drain leaves in a fermenter: starter enough for the next full batch, so a tank
 * that ran a small batch is back to full the next time (owner, 2026-12-03: "maximize what
 * we can get from our current fermenters and brites").
 */
const starterToKeep = (v: Pick<PlanVessel, "capacityGal"> | undefined, batch: number, s: PlanSettings) => Math.min(batch, fullBatch(v, s) * s.starterShare);
/** What a fermenter gives when drained: a full batch, less the starter kept back. */
const tankOutput = (v: PlanVessel, s: PlanSettings) => fullBatch(v, s) * (1 - s.starterShare);
/** Fresh tea a batch can take on the starter there, keeping the starter's share. */
const teaOnStarter = (starter: number, s: PlanSettings) => (s.starterShare > 0 ? (starter * (1 - s.starterShare)) / s.starterShare : Infinity);

/**
 * What a cycle's canning days can can and keg, in gallons: the most cases a day on each
 * canning day, with sixtels alongside at the share of the forecast sold in kegs. A flavor
 * brewed in the small pots is kegged from its pot, so its kegs aren't among them.
 */
function canningGallons(canDays: number, weekOf: string, inputs: PlanInputs, s: PlanSettings) {
  const all = tankFlavorList(inputs, s).reduce(
    (a, f) => {
      const d = weekDemand(f.id, weekOf, inputs, s);
      return { cases: a.cases + d.cases, sixtels: a.sixtels + d.sixtels };
    },
    { cases: 0, sixtels: 0 },
  );
  const kegShare = demandGallons(all) > 0 ? (all.sixtels * SIXTEL) / demandGallons(all) : 0;
  return (s.casesPerCanDay * canDays * CASE) / (1 - Math.min(0.9, kegShare));
}

/** Half-barrels used to can this many cases, the way the checklist counts them. */
const halvesForCases = (cases: number) => Math.ceil((cases * CASE) / HALF - 1e-9);
/**
 * Half-barrels the plan's lines before a day put in the fridge and haven't yet canned or
 * kegged, by flavor. The kegs in the fridge now are the staff's; the plan only packages
 * its own.
 */
function plannedHalvesOn(dayAt: string, inputs: PlanInputs, lines: PlanLine[]) {
  const fridges = new Set(inputs.vessels.filter((v) => v.kind === "fridge").map((v) => v.id));
  const halves = new Map<string, number>();
  for (const l of lines.filter((x) => x.day < dayAt).sort((a, b) => a.day.localeCompare(b.day))) {
    const had = halves.get(l.flavorId) ?? 0;
    const intoFridge = (l.kind === "keg" && !fridges.has(l.vesselId)) || (l.kind === "drain" && !!l.toVesselId && fridges.has(l.toVesselId));
    if (intoFridge) halves.set(l.flavorId, had + (l.halfBarrels ?? 0));
    else if (fridges.has(l.vesselId) && (l.kind === "can" || l.kind === "keg")) {
      const used = l.kind === "can" ? halvesForCases(l.cases ?? 0) : l.halfBarrels ?? 0;
      halves.set(l.flavorId, Math.max(0, had - used));
    }
  }
  return halves;
}
const total = (m: Map<string, number> | Record<string, number>) => (m instanceof Map ? Array.from(m.values()) : Object.values(m)).reduce((a, n) => a + n, 0);

/**
 * Gallons of each flavor on hand at the end of every day from today, `days` days on.
 * Half-barrels in the fridge count as stock, since they become cases or sixtels, so
 * canning or kegging out of the fridge adds nothing: it only changes the container. So do
 * the sixtels in it, kegged from a fermenter or a pot to chill before they go on sale: a
 * line that kegs into the fridge counts its sixtels the same way.
 */
function simulate(inputs: PlanInputs, s: PlanSettings, lines: PlanLine[], days: number) {
  const fridges = new Set(inputs.vessels.filter((v) => v.kind === "fridge").map((v) => v.id));
  const supply = [
    ...pipelineSupply(inputs, s),
    ...lines
      .filter((l) => (l.kind === "can" || l.kind === "keg" || l.kind === "drain") && !fridges.has(l.vesselId))
      .map((l) => ({ day: l.day, flavorId: l.flavorId, gallons: lineGallonsOut(l) })),
  ];
  const byFlavor = new Map<string, { day: string; end: number; made: number; sold: number }[]>();
  for (const f of inputs.flavors) {
    const st = inputs.stock[f.id] ?? { cases: 0, sixtels: 0 };
    let level = st.cases * CASE + (st.sixtels + (inputs.fridgeSixtels?.[f.id] ?? 0)) * SIXTEL + (inputs.fridgeHalfBarrels[f.id] ?? 0) * HALF;
    const series: { day: string; end: number; made: number; sold: number }[] = [];
    for (let i = 0; i < days; i++) {
      const d = addDays(inputs.today, i);
      const made = supply.filter((x) => x.flavorId === f.id && x.day === d).reduce((a, x) => a + x.gallons, 0);
      const sold = demandGallons(weekDemand(f.id, mondayOf(d), inputs, s)) / 7;
      level += made - sold;
      series.push({ day: d, end: level, made, sold });
    }
    byFlavor.set(f.id, series);
  }
  return byFlavor;
}

/** Stock week by week, by flavor, for `weeks` weeks from this week. */
export function projectStock(inputs: PlanInputs, s: PlanSettings, lines: PlanLine[], weeks = 8): FlavorProjection[] {
  const firstMonday = mondayOf(inputs.today);
  const days = daysBetween(inputs.today, addDays(firstMonday, 7 * weeks));
  const sim = simulate(inputs, s, lines, days);
  return inputs.flavors.map((f) => {
    const series = sim.get(f.id)!;
    const startLevel = series.length ? series[0].end - series[0].made + series[0].sold : 0;
    const cells: WeekCell[] = [];
    for (let w = 0; w < weeks; w++) {
      const monday = addDays(firstMonday, 7 * w);
      const inWeek = series.filter((x) => mondayOf(x.day) === monday);
      const before = series.filter((x) => x.day < monday);
      const start = before.length ? before[before.length - 1].end : startLevel;
      const end = inWeek.length ? inWeek[inWeek.length - 1].end : start;
      const next = demandGallons(weekDemand(f.id, addDays(monday, 7), inputs, s));
      const cover = next > 0 ? end / next : null;
      cells.push({
        monday,
        start,
        end,
        made: inWeek.reduce((a, x) => a + x.made, 0),
        sold: inWeek.reduce((a, x) => a + x.sold, 0),
        cover,
        status: end < 0 ? "out" : cover !== null && cover < s.minWeeks ? "low" : cover !== null && cover > s.maxWeeks ? "high" : "ok",
      });
    }
    return { flavorId: f.id, name: f.name, weeks: cells };
  });
}

// ---- Proposal ----------------------------------------------------------------------

type TankState = { flavorId: string | null; batch: number; starter: number };

/** Starter brought in for a batch of a flavor the tank doesn't hold: its share of the batch the fresh tea makes. */
const starterFor = (fresh: number, s: PlanSettings) => (fresh * s.starterShare) / (1 - s.starterShare);

/**
 * The batch a brew line makes: its fresh tea on what the tank holds of that flavor, or on
 * starter of that flavor brought from elsewhere when the tank holds another or nothing
 * (starter carries only into its own flavor).
 */
function brewBatch(line: Pick<PlanLine, "flavorId" | "gallons">, tank: TankState | undefined, s: PlanSettings) {
  const fresh = line.gallons ?? 0;
  const same = !!tank && tank.flavorId === line.flavorId && tank.starter + tank.batch > 0;
  return { batch: fresh + (same ? tank!.starter + tank!.batch : starterFor(fresh, s)), same };
}

/** Each fermenter on a day: the batch in it, or the starter it holds, after the lines before that day. */
function fermentersOn(dayAt: string, inputs: PlanInputs, s: PlanSettings, lines: PlanLine[]) {
  const state = new Map<string, TankState>();
  const nextDrain = onOrAfter(inputs.today, [s.drainWeekday]);
  for (const v of inputs.vessels.filter((x) => x.kind === "fermenter")) {
    if (v.holding) {
      // What is in a fermenter now is drained on the next drain day, leaving its starter.
      const drained = nextDrain < dayAt;
      state.set(v.id, drained
        ? { flavorId: v.holding.flavorId, batch: 0, starter: starterToKeep(v, v.holding.gallons, s) }
        : { flavorId: v.holding.flavorId, batch: v.holding.gallons, starter: 0 });
    } else if (v.starter) state.set(v.id, { flavorId: v.starter.flavorId, batch: 0, starter: v.starter.gallons ?? 0 });
    else state.set(v.id, { flavorId: null, batch: 0, starter: 0 });
  }
  for (const l of lines.filter((x) => x.day < dayAt).sort((a, b) => a.day.localeCompare(b.day))) {
    const t = state.get(l.vesselId);
    if (!t) continue;
    if (l.kind === "brew") {
      state.set(l.vesselId, { flavorId: l.flavorId, batch: brewBatch(l, t, s).batch, starter: 0 });
    } else if (l.kind === "drain" || l.kind === "keg") {
      // A drain says its gallons, or its kegs when it goes into the fridge; saying neither, it takes the batch.
      const out = l.kind === "drain" ? l.gallons ?? (lineGallonsOut(l) || t.batch) : lineGallonsOut(l);
      const left = Math.max(0, t.batch + t.starter - out);
      state.set(l.vesselId, { flavorId: t.flavorId, batch: 0, starter: left });
    }
  }
  return state;
}

export type Proposal = { lines: PlanLine[]; notes: string[] };

const flavorNames = (inputs: PlanInputs) => new Map(inputs.flavors.map((f) => [f.id, f.name]));
/** "BT1 and BT2", "FV1, FV3 and FV4". */
const listWords = (xs: string[]) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const NTH = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh"];
const COUNT_WORDS = ["no", "one", "two", "three", "four", "five", "six"];
/** Most first, with equal (or both endless) as equal. */
const mostFirst = (x: number, y: number) => (x === y ? 0 : x > y ? -1 : 1);

/** How a flavor stands at a cycle's first canning day, without that cycle's own batches. */
type Standing = { at: number; weekly: number; need: number; room: number; cover: number };

function standings(brewDay: string, inputs: PlanInputs, s: PlanSettings, earlier: PlanLine[]) {
  const firstCan = cycleDays(brewDay, s).cans[0];
  const sim = simulate(inputs, s, earlier, Math.max(1, daysBetween(inputs.today, firstCan) + 1));
  const out = new Map<string, Standing>();
  for (const f of inputs.flavors) {
    const series = sim.get(f.id)!;
    const at = series.find((x) => x.day === firstCan)?.end ?? series[series.length - 1]?.end ?? 0;
    const weekly = demandGallons(weekDemand(f.id, mondayOf(firstCan), inputs, s));
    // Enough to last to the next cycle's canning with the least stock still there, and no more than the most.
    out.set(f.id, { at, weekly, need: weekly * (s.minWeeks + 1) - at, room: weekly * s.maxWeeks - at, cover: weekly > 0 ? at / weekly : Infinity });
  }
  return out;
}

/**
 * Whether more of a flavor is due within two cycles: below its least stock by the next
 * cycle's canning, with room under the most for a batch by then. A tank short of its
 * batches in a row is saved for its flavor only while more of it is due that soon; held for
 * a flavor that sells slowly, it would stand empty for weeks (prod, 2026-12-09: FV3 and FV4
 * each had one batch of a flavor that sells under 20 gal a week). No more of a flavor brewed
 * in the small pots is coming to a tank at all.
 */
function comingFrom(standing: Map<string, Standing>, inputs: PlanInputs, s: PlanSettings) {
  const outputs = inputs.vessels.filter((v) => v.kind === "fermenter" && (v.capacityGal ?? 0) > 0).map((v) => tankOutput(v, s));
  const smallest = outputs.length ? Math.min(...outputs) : 0;
  const pots = potFlavorIds(s);
  return (flavorId: string) => {
    const w = standing.get(flavorId);
    return !pots.has(flavorId) && !!w && w.weekly > 0 && w.need + w.weekly > 0 && w.room + w.weekly >= smallest * 0.5;
  };
}

/**
 * A flavor's weeks of stock, for choosing which tank gives up its flavor: the one with the
 * most goes first. Endless for a flavor brewed in the small pots, so a fermenter or brite
 * that last held one is the first to move on. The brews and their drains choose by the same.
 */
function coverFrom(standing: Map<string, Standing>, s: PlanSettings) {
  const pots = potFlavorIds(s);
  return (flavorId: string) => (pots.has(flavorId) ? Infinity : standing.get(flavorId)?.cover ?? Infinity);
}

/**
 * Each tank's run as of a day: what it has held, then the plan's brews into fermenters and
 * drains into brites before that day, one batch a tank a day.
 */
function tankRuns(dayAt: string, inputs: PlanInputs, lines: PlanLine[]) {
  const runs = new Map<string, TankRun>();
  for (const v of inputs.vessels) if (v.run) runs.set(v.id, { ...v.run });
  const kind = new Map(inputs.vessels.map((v) => [v.id, v.kind]));
  const batches = new Map<string, { day: string; vesselId: string; flavorId: string }>();
  for (const l of lines) {
    if (l.day >= dayAt) continue;
    const into = l.kind === "brew" && kind.get(l.vesselId) === "fermenter" ? l.vesselId
      : l.kind === "drain" && l.toVesselId && kind.get(l.toVesselId) === "brite" ? l.toVesselId
        : null;
    if (into) batches.set(`${l.day}|${into}`, { day: l.day, vesselId: into, flavorId: l.flavorId });
  }
  for (const b of Array.from(batches.values()).sort((a, c) => a.day.localeCompare(c.day))) {
    const run = runs.get(b.vesselId);
    runs.set(b.vesselId, { flavorId: b.flavorId, count: run?.flavorId === b.flavorId ? run.count + 1 : 1 });
  }
  return runs;
}

/**
 * How a fermenter stands for cleaning: batches since it was last cleaned, the flavor in it
 * (none once it is clean and empty), and whether it is marked as needing cleaning.
 */
export type Cleaning = {
  since: number;
  flavorId: string | null;
  dirty: boolean;
  /** No cleaning is on record for the tank: `since` counts every batch on record, so it is at least that. */
  atLeast?: boolean;
};

/**
 * Each fermenter's cleaning as of a day (owner, 2026-12-11): what the map has on record, then
 * the plan's lines before that day. A cleaning line starts the count again. So does a brew
 * that changes the tank's flavor, listed or not, since the floor cleans a tank to change it
 * ("When we change flavors, the starter will get dumped or removed", 2026-12-02). A second
 * brew into a tank the same day is more of one batch.
 */
export function cleaningOn(dayAt: string, inputs: PlanInputs, lines: PlanLine[]) {
  const out = new Map<string, Cleaning>();
  for (const v of inputs.vessels) {
    if (v.kind !== "fermenter") continue;
    const since = v.cleaning?.batches ?? 0;
    const inTank = v.holding?.flavorId ?? v.starter?.flavorId ?? null;
    out.set(v.id, { since, flavorId: inTank ?? (since > 0 ? v.run?.flavorId ?? null : null), dirty: !!v.needsCleaning, atLeast: since > 0 && v.cleaning?.from === "record" });
  }
  const first = (l: PlanLine) => (l.kind === "clean" ? 0 : 1);
  const brewed = new Set<string>();
  for (const l of lines.filter((x) => x.day < dayAt && (x.kind === "clean" || x.kind === "brew")).sort((a, b) => a.day.localeCompare(b.day) || first(a) - first(b))) {
    const c = out.get(l.vesselId);
    if (!c) continue;
    if (l.kind === "clean") {
      out.set(l.vesselId, { since: 0, flavorId: null, dirty: false });
      continue;
    }
    if (brewed.has(`${l.day}|${l.vesselId}`)) continue;
    brewed.add(`${l.day}|${l.vesselId}`);
    const changed = c.flavorId !== null && c.flavorId !== l.flavorId;
    const fresh = changed || c.dirty;
    out.set(l.vesselId, { since: fresh ? 1 : c.since + 1, flavorId: l.flavorId, dirty: false, atLeast: !fresh && c.atLeast });
  }
  return out;
}

/** Due for cleaning whatever goes in next: its batches are up, or it is marked as needing it. */
export const cleaningDue = (c: Cleaning, s: PlanSettings) => c.dirty || c.since >= s.cleanEvery;
/** Whether a fermenter is cleaned before a brew of a flavor: when it is due, and when the brew changes its flavor. */
export const cleanBefore = (c: Cleaning, flavorId: string, s: PlanSettings) => cleaningDue(c, s) || (c.flavorId !== null && c.flavorId !== flavorId);

/** A fermenter's usual flavor (settings.tankUsual); none for a tank kept for one flavor outright. */
export const usualFlavor = (v: Pick<PlanVessel, "id" | "kind">, s: PlanSettings): string | null =>
  v.kind === "fermenter" && !s.tankFlavors[v.id] ? s.tankUsual[v.id] ?? null : null;

/** A tank kept for a flavor: set aside for it in the settings (own), or saved for more of it after a short run. */
export type Kept = { flavorId: string; own: boolean; count: number };

/**
 * The flavor a tank is kept for, if any: the one it is set aside for; or else the one it has
 * had fewer times in a row than the settings ask, while more of that flavor is coming. A
 * fermenter holding another flavor's starter has been moved on by hand and isn't held to its run.
 * Nor is one standing on a flavor other than its usual one: that one goes back to its own.
 */
function keptFor(v: PlanVessel, run: TankRun | undefined, s: PlanSettings, coming: (flavorId: string) => boolean, starterOf: string | null = null): Kept | null {
  const own = s.tankFlavors[v.id];
  if (own) return { flavorId: own, own: true, count: 0 };
  if (!run || run.count >= s.batchesInARow || !coming(run.flavorId)) return null;
  const usual = usualFlavor(v, s);
  if (usual && usual !== run.flavorId) return null;
  if (starterOf && starterOf !== run.flavorId) return null;
  return { flavorId: run.flavorId, own: false, count: run.count };
}

/** What a tank short of its run is saved for: "a second Mist in a row". */
export const nextInRow = (k: Kept, flavorName: string) => `a ${NTH[k.count] ?? "further"} ${flavorName} in a row`;
/** "FV1 for Sunbreak", "BT2 for a second Mist in a row". */
const keptWords = (v: PlanVessel, k: Kept, name: Map<string, string>) => {
  const flavor = name.get(k.flavorId) ?? "another flavor";
  return k.own ? `${v.name} for ${flavor}` : `${v.name} for ${nextInRow(k, flavor)}`;
};

/**
 * The brite a batch of a flavor drains into: one kept for the flavor (0); then one whose last
 * batch was the flavor (1); then one that may change flavor (2); and last one changing
 * before its batches in a row (3). Of those that change, the one whose last flavor has the
 * most weeks of stock first, so a flavor brewed in the same cycle keeps its brite. None when
 * each free brite is kept for another flavor.
 */
function briteFor(flavorId: string, free: PlanVessel[], kept: (b: PlanVessel) => Kept | null, runs: Map<string, TankRun>, s: PlanSettings, coverOf: (flavorId: string) => number) {
  const score = (b: PlanVessel) => {
    const k = kept(b);
    if (k) return k.flavorId === flavorId ? 0 : Infinity;
    const run = runs.get(b.id);
    return !run ? 2 : run.flavorId === flavorId ? 1 : run.count < s.batchesInARow ? 3 : 2;
  };
  const cover = (b: PlanVessel) => coverOf(runs.get(b.id)?.flavorId ?? "");
  return free
    .map((brite) => ({ brite, at: score(brite) }))
    .filter((x) => x.at < Infinity)
    .sort((a, c) => a.at - c.at || (a.at >= 2 ? mostFirst(cover(a.brite), cover(c.brite)) : 0))[0] ?? null;
}

/** The tanks kept for a flavor in a cycle: the fermenters on its brew day, the brites on its drain day. */
export function keptTanks(brewDay: string, inputs: PlanInputs, s: PlanSettings, earlier: PlanLine[]) {
  const days = cycleDays(brewDay, s);
  const coming = comingFrom(standings(brewDay, inputs, s, earlier), inputs, s);
  const tanks = fermentersOn(brewDay, inputs, s, earlier);
  const runs = { fermenter: tankRuns(days.brew, inputs, earlier), brite: tankRuns(days.drain, inputs, earlier) };
  const out = new Map<string, Kept>();
  for (const v of inputs.vessels) {
    if (v.kind === "fridge") continue;
    const t = v.kind === "fermenter" ? tanks.get(v.id) : undefined;
    const k = keptFor(v, runs[v.kind].get(v.id), s, coming, t && t.starter > 0 ? t.flavorId : null);
    if (k) out.set(v.id, k);
  }
  return out;
}

/**
 * A cycle's brews, given the lines of the cycles before it. Each flavor below its target
 * at the cycle's first canning day gets a fermenter, the neediest first: a tank kept for
 * it, then one holding its starter, then an empty one, and only then one whose starter would
 * be dumped, the starter of the flavor with the most weeks of stock first; of those, one that
 * isn't cut short of its batches in a row, then one whose last batch was the flavor, then
 * the smallest tank whose batch covers what the flavor needs, or else the biggest; all
 * within the tea a brew day allows and what the brites and the free half-barrels can take
 * on the drain day.
 *
 * A tank kept for a flavor (owner, 2026-12-09) takes no other: one set aside for it, and one
 * short of its batches of it in a row while more of it is coming. A batch keeps its
 * starter's share, so a tank short of starter brews a smaller batch. Notes say why a flavor
 * that is due got nothing, and why a batch is held.
 *
 * A fermenter with a usual flavor (owner, 2026-12-11) is that flavor's first tank, and waits
 * for it in a cycle it is due. Another flavor goes into it only in a cycle its own isn't
 * due. Changing a fermenter's flavor means cleaning it, an hour or more, so of such tanks
 * the other flavor takes one that is cleaned before its next brew anyway (its batches since
 * the last cleaning are up, or it is clean, or it stands on another flavor already), then
 * the one with the most batches since its cleaning, then the one whose usual flavor has the
 * most stock. Making the other flavor wait for a tank's cleaning saved no cleaning over
 * twenty weeks of prod's forecast (2026-12-11) and ran the small flavors short, and brewing
 * it early to meet one changed nothing, so neither is done.
 *
 * A flavor brewed in the small pots (settings.potFlavors) gets no fermenter and holds none
 * as a usual flavor or by its starter. The cycle's checks say when it falls due.
 */
function chooseBrews(brewDay: string, inputs: PlanInputs, s: PlanSettings, earlier: PlanLine[], newId: () => string): Proposal {
  const days = cycleDays(brewDay, s);
  const firstCan = days.cans[0];
  const notes: string[] = [];
  const name = flavorNames(inputs);
  const drainDay = WEEKDAY_NAMES[weekdayOf(days.drain)];

  // Where each flavor stands at the first canning day without this cycle, and what's left to
  // make as the cycle's batches are chosen. Which tanks are kept goes by where it stood.
  const standing = standings(brewDay, inputs, s, earlier);
  const want = new Map(Array.from(standing.entries()).map(([id, w]) => [id, { ...w }]));
  const coming = comingFrom(standing, inputs, s);
  const coverOf = coverFrom(standing, s);
  const pots = potFlavorIds(s);

  const tanks = fermentersOn(brewDay, inputs, s, earlier);
  const fermenters = inputs.vessels
    .filter((v) => v.kind === "fermenter" && (v.capacityGal ?? 0) > 0)
    .sort((a, b) => (b.capacityGal ?? 0) - (a.capacityGal ?? 0));
  // A tank still holding a batch on the brew day isn't free.
  const free = fermenters.filter((v) => (tanks.get(v.id)?.batch ?? 0) <= 1);
  const used = new Set<string>();
  const picks: PlanLine[] = [];
  let tea = 0;
  const teaLeft = () => s.teaPerBrewDay - tea;

  // The fermenters kept for a flavor, counting the plan's own batches before this cycle.
  const brewRuns = tankRuns(brewDay, inputs, earlier);
  const keptOf = (v: PlanVessel) => {
    const t = tanks.get(v.id);
    return keptFor(v, brewRuns.get(v.id), s, coming, t && t.starter > 0 ? t.flavorId : null);
  };
  // Cleaning, and each tank's usual flavor (owner, 2026-12-11). A usual flavor no longer
  // planned, retired or without a Brew recipe, holds no tank; nor does one brewed in the pots.
  const cleaning = cleaningOn(brewDay, inputs, earlier);
  const usualOf = (v: PlanVessel) => {
    const u = usualFlavor(v, s);
    return u && name.has(u) && !pots.has(u) ? u : null;
  };
  const sinceOf = (v: PlanVessel) => cleaning.get(v.id)?.since ?? 0;
  // Cleaned before its next brew whatever goes in, so another flavor costs no cleaning now:
  // due for it, or clean and empty, or standing on a flavor other than its usual one.
  const openTo = (v: PlanVessel) => {
    const c = cleaning.get(v.id);
    return !c || cleaningDue(c, s) || c.flavorId === null || c.flavorId !== usualOf(v);
  };
  const takes = (v: PlanVessel, flavorId: string) => {
    const k = keptOf(v);
    return !k || k.flavorId === flavorId;
  };

  // Where each batch goes on the drain day: into a brite that takes its flavor, as far as
  // the canning days can can this cycle after the half-barrels earlier cycles left waiting,
  // and into the fridge's free half-barrels. Brewing more would only sit in the tanks.
  const drainRuns = tankRuns(days.drain, inputs, earlier);
  const brites = inputs.vessels.filter((v) => v.kind === "brite" && (v.capacityGal ?? 0) > 0);
  const briteKept = (b: PlanVessel) => keptFor(b, drainRuns.get(b.id), s, coming);
  const britesBooked = new Set<string>();
  const britesLeft = () => brites.filter((b) => !britesBooked.has(b.id));
  const briteOpen = (flavorId: string) => briteFor(flavorId, britesLeft(), briteKept, drainRuns, s, coverOf)?.brite ?? null;
  const waitingHalves = total(plannedHalvesOn(days.drain, inputs, earlier));
  const halvesFree = Math.max(0, s.halfBarrels - total(inputs.fridgeHalfBarrels) - waitingHalves);
  let canLeft = Math.max(0, canningGallons(days.cans.length, mondayOf(firstCan), inputs, s) - waitingHalves * HALF);
  let halvesLeft = halvesFree * HALF;
  const roomFor = (flavorId: string) => {
    const b = briteOpen(flavorId);
    return (b ? Math.min(b.capacityGal ?? 0, canLeft) : 0) + halvesLeft;
  };
  /** Why no brite is left for a flavor: the ones left are kept for others, or every one is taken. */
  const noBriteWords = (flavorId: string) => {
    const kept = britesLeft().flatMap((b) => {
      const k = briteKept(b);
      return k && k.flavorId !== flavorId ? [keptWords(b, k, name)] : [];
    });
    if (!kept.length) return `every brite is taken on ${drainDay}`;
    return kept.length === 1 ? `the one brite left on ${drainDay} is kept, ${kept[0]}` : `the brites left on ${drainDay} are kept, ${listWords(kept)}`;
  };
  let heldByCanning = false;
  const heldNotes: string[] = [];

  const due = (flavorId: string, v: PlanVessel) => {
    const w = want.get(flavorId);
    return !pots.has(flavorId) && !!w && w.need > 0 && w.room >= tankOutput(v, s) * 0.5;
  };
  const take = (v: PlanVessel, flavorId: string) => {
    const tank = tanks.get(v.id)!;
    const full = fullBatch(v, s);
    const same = tank.flavorId === flavorId && tank.starter > 0;
    const madeBy = (fresh: number) => {
      const batch = brewBatch({ flavorId, gallons: fresh }, tank, s).batch;
      return batch - starterToKeep(v, batch, s);
    };
    let fresh = Math.round(Math.min(same ? Math.max(0, full - tank.starter) : full * (1 - s.starterShare), same ? teaOnStarter(tank.starter, s) : Infinity, teaLeft()));
    const brite = briteOpen(flavorId);
    const room = roomFor(flavorId);
    if (madeBy(fresh) > room) {
      fresh = Math.max(0, Math.floor(fresh - (madeBy(fresh) - room)));
      if (fresh >= SMALLEST_BREW) {
        // Held by the canning days when they're what's short; otherwise by its brite, or the want of one.
        const what = name.get(flavorId) ?? "batch";
        if ((brite && canLeft <= (brite.capacityGal ?? 0)) || (!brite && canLeft < SMALLEST_BREW)) heldByCanning = true;
        else if (brite) heldNotes.push(`${v.name}'s ${what} is held to what ${brite.name} and the free half-barrels take.`);
        else heldNotes.push(`${v.name}'s ${what} is held to what the free half-barrels take: ${noBriteWords(flavorId)}.`);
      }
    }
    if (fresh < SMALLEST_BREW) return false;
    const line: PlanLine = { id: newId(), day: days.brew, kind: "brew", vesselId: v.id, toVesselId: null, flavorId, gallons: fresh, cases: null, sixtels: null, halfBarrels: null };
    const made = madeBy(fresh);
    const w = want.get(flavorId)!;
    w.need -= made;
    w.room -= made;
    // Its brite, as far as the canning days go, and half-barrels for the rest.
    const intoBrite = brite ? Math.min(made, brite.capacityGal ?? 0, canLeft) : 0;
    if (brite && intoBrite >= 10) {
      britesBooked.add(brite.id);
      canLeft -= intoBrite;
      halvesLeft = Math.max(0, halvesLeft - (made - intoBrite));
    } else halvesLeft = Math.max(0, halvesLeft - made);
    tea += fresh;
    used.add(v.id);
    picks.push(line);
    return true;
  };

  // The flavors due, neediest first, each into the best tank left that takes it: one kept for
  // it, then one holding its starter, an empty one, and last one whose starter would be
  // dumped. Neediest first across all of them: tank by tank, the tanks holding starter took
  // the tea before a flavor with no tank of its own was looked at (prod, 2026-12-09: with FV1
  // kept for Sunbreak, Wildberry ran out for want of 200 gal of tea). A tank holding the
  // starter of another flavor that is due waits for that flavor, as it did, unless the tank
  // is kept for a different one: it can't take the starter's flavor, so waiting for it left
  // the tank to neither (review, 2026-12-10: FV1 set aside for Sunbreak and still holding
  // Bonfire starter brewed nothing with both due).
  const keptForIt = (v: PlanVessel, flavorId: string) => (keptOf(v)?.flavorId === flavorId ? 0 : 1);
  // A tank's usual flavor always comes home to it, and in a cycle that flavor is due the
  // tank waits for it, whatever starter it holds.
  const savedForAnother = (v: PlanVessel, flavorId: string) => {
    const u = usualOf(v);
    if (u === flavorId) return false;
    if (u && due(u, v) && takes(v, u)) return true;
    const t = tanks.get(v.id)!;
    return t.starter > 0 && !!t.flavorId && t.flavorId !== flavorId && due(t.flavorId, v) && takes(v, t.flavorId);
  };
  const rank = (v: PlanVessel, flavorId: string) => {
    const t = tanks.get(v.id)!;
    return t.starter <= 0 ? 1 : t.flavorId === flavorId ? 0 : 2;
  };
  // A flavor's own tank first; then one already holding its starter, which changes nothing;
  // then a tank with no usual flavor; and last another flavor's tank.
  const mine = (v: PlanVessel, flavorId: string) => (usualOf(v) === flavorId ? 0 : 1);
  const onIt = (v: PlanVessel, flavorId: string) => (rank(v, flavorId) === 0 ? 0 : 1);
  const anothers = (v: PlanVessel, flavorId: string) => {
    const u = usualOf(v);
    return u && u !== flavorId ? 1 : 0;
  };
  // Of other flavors' tanks: one cleaned anyway before one that isn't, then the one with the
  // most batches since its cleaning, then the one whose usual flavor has the most weeks of stock.
  const nearestCleaning = (a: PlanVessel, b: PlanVessel, flavorId: string) =>
    !anothers(a, flavorId) || !anothers(b, flavorId) ? 0
      : (openTo(a) ? 0 : 1) - (openTo(b) ? 0 : 1) || sinceOf(b) - sinceOf(a) || mostFirst(coverOf(usualOf(a) ?? ""), coverOf(usualOf(b) ?? ""));
  // A starter that would be dumped: the one whose flavor has the most weeks of stock goes first.
  const starterCover = (v: PlanVessel) => {
    const t = tanks.get(v.id)!;
    return t.starter > 0 && t.flavorId ? coverOf(t.flavorId) : Infinity;
  };
  // A tank changing flavor before its batches in a row goes after one that isn't.
  const early = (v: PlanVessel, flavorId: string) => {
    const run = brewRuns.get(v.id);
    return run && run.flavorId !== flavorId && run.count < s.batchesInARow ? 1 : 0;
  };
  // A tank whose last batch was the flavor keeps it the same.
  const lastWas = (v: PlanVessel, flavorId: string) => (brewRuns.get(v.id)?.flavorId === flavorId ? 0 : 1);
  // The smallest tank whose batch covers the need, or else the biggest.
  const fit = (v: PlanVessel, need: number) => (tankOutput(v, s) >= need ? tankOutput(v, s) : 1e6 - tankOutput(v, s));
  while (teaLeft() >= SMALLEST_BREW && canLeft + halvesLeft >= SMALLEST_BREW) {
    const left = free.filter((v) => !used.has(v.id));
    const short = inputs.flavors.map((f) => f.id).filter((id) => !pots.has(id) && want.get(id)!.need > 0).sort((a, b) => want.get(b)!.need - want.get(a)!.need);
    let placed = false;
    for (const id of short) {
      const need = want.get(id)!.need;
      const v = left
        .filter((t) => takes(t, id) && !savedForAnother(t, id) && due(id, t))
        .sort((a, b) =>
          keptForIt(a, id) - keptForIt(b, id)
          || mine(a, id) - mine(b, id)
          || onIt(a, id) - onIt(b, id)
          || anothers(a, id) - anothers(b, id)
          || nearestCleaning(a, b, id)
          || rank(a, id) - rank(b, id)
          || (rank(a, id) === 2 ? mostFirst(starterCover(a), starterCover(b)) : 0)
          || early(a, id) - early(b, id)
          || lastWas(a, id) - lastWas(b, id)
          || fit(a, need) - fit(b, need))[0];
      if (v && take(v, id)) {
        placed = true;
        break;
      }
    }
    if (!placed) break;
  }

  // A flavor that is due and got nothing, and why.
  const smallest = fermenters.length ? Math.min(...fermenters.map((v) => tankOutput(v, s))) : 0;
  for (const f of inputs.flavors) {
    const w = want.get(f.id)!;
    if (w.need <= 0 || w.weekly <= 0 || pots.has(f.id) || picks.some((p) => p.flavorId === f.id)) continue;
    const open = free.filter((v) => !used.has(v.id));
    if (w.room < smallest * 0.5) {
      notes.push(`${f.name} is due, but the smallest batch, about ${Math.round(smallest)} gal, would take about ${Math.round(smallest / w.weekly)} weeks to sell.`);
    } else if (teaLeft() < SMALLEST_BREW) {
      notes.push(`${f.name} is due, but the brew day's ${s.teaPerBrewDay} gal of tea is used up.`);
    } else if (roomFor(f.id) < SMALLEST_BREW) {
      notes.push(!briteOpen(f.id) && canLeft >= SMALLEST_BREW
        ? `${f.name} is due, but the fridge's half-barrels are full and ${noBriteWords(f.id)}.`
        : `${f.name} is due, but the canning days and the fridge's half-barrels are full this cycle.`);
    } else if (open.length > 0 && !open.some((v) => takes(v, f.id))) {
      notes.push(`${f.name} is due, but the free fermenters are kept, ${listWords(open.map((v) => keptWords(v, keptOf(v)!, name)))}.`);
    } else if (open.length > 0 && open.every((v) => !takes(v, f.id) || savedForAnother(v, f.id))) {
      // Each free tank is kept, or waits for its own flavor, which is due and got no batch itself.
      notes.push(`${f.name} is due, but each free fermenter waits for its own flavor.`);
    } else {
      notes.push(`${f.name} is due, but no fermenter is free on ${WEEKDAY_NAMES[weekdayOf(brewDay)]}.`);
    }
  }
  if (heldByCanning) notes.push(`Brewing is held to what ${s.casesPerCanDay} cases a canning day and the free half-barrels can take.`);
  notes.push(...heldNotes);
  if (!picks.length && !notes.length) {
    const potDue = inputs.flavors.some((f) => pots.has(f.id) && want.get(f.id)!.need > 0 && want.get(f.id)!.weekly > 0);
    notes.push(potDue ? "Nothing is due in the fermenters this cycle." : "Nothing is due this cycle: every flavor keeps its least stock without a batch.");
  }
  return { lines: picks, notes };
}

/**
 * A cycle's drains, canning and kegging, from its brews: each batch, less the starter it
 * keeps, into a brite that takes its flavor, and what doesn't fit into half-barrels for the
 * fridge; each brite canned, with the sixtels its flavor sells, on the canning day with
 * the most room, split over two days when one can't take it all; then the half-barrels the
 * plan has filled, canned or kegged where the canning days have room.
 */
export function followThrough(brewDay: string, brews: PlanLine[], inputs: PlanInputs, s: PlanSettings, earlier: PlanLine[], newId: () => string): PlanLine[] {
  const days = cycleDays(brewDay, s);
  const firstCan = days.cans[0];
  const lines: PlanLine[] = [];
  const tanks = fermentersOn(brewDay, inputs, s, earlier);
  const byId = new Map(inputs.vessels.map((v) => [v.id, v]));

  // Each fermenter's batch; a second brew into the same tank is more of it.
  const batches = new Map<string, { vessel: PlanVessel; flavorId: string; batch: number }>();
  for (const b of brews) {
    const v = byId.get(b.vesselId);
    if (b.kind !== "brew" || !v || v.kind !== "fermenter") continue;
    const had = batches.get(v.id);
    if (had) had.batch += b.gallons ?? 0;
    else batches.set(v.id, { vessel: v, flavorId: b.flavorId, batch: brewBatch(b, tanks.get(v.id), s).batch });
  }

  // Drain day. The fridge holds the kegs in it now and the half-barrels earlier cycles filled and haven't packaged.
  const brites = inputs.vessels.filter((v) => v.kind === "brite" && (v.capacityGal ?? 0) > 0);
  const fridge = inputs.vessels.find((v) => v.kind === "fridge") ?? null;
  const briteUse = new Map<string, { flavorId: string; gallons: number }>();
  const waiting = plannedHalvesOn(days.drain, inputs, earlier);
  let halvesFree = Math.max(0, s.halfBarrels - total(inputs.fridgeHalfBarrels) - total(waiting));
  // The brites take what the canning days can can this cycle, after the half-barrels left
  // waiting from before; the rest goes into half-barrels, so the brites are empty again by
  // the next drain.
  let briteBudget = Math.max(0, canningGallons(days.cans.length, mondayOf(firstCan), inputs, s) - total(waiting) * HALF);
  const drains = Array.from(batches.values()).map((b) => ({ ...b, out: Math.floor(b.batch - starterToKeep(b.vessel, b.batch, s)) }));
  // Each batch, in the order the brews are listed, into one empty brite, the best left for its
  // flavor: the floor drains into a brite once, when it's empty (review, 2026-12-07: two
  // fermenters of a flavor were sent into one brite), and a brite stays on a flavor (owner,
  // 2026-12-09). A brite kept for a flavor takes only its batches. What a batch's brite can't
  // take goes into half-barrels. The order is the one the plan chose the brews in, neediest
  // first, and it booked their brites the same way: when the drains were sent biggest first,
  // or kept brites were handed out before the rest, a batch the plan had sized for a brite
  // could land in half-barrels and part of it had nowhere to go (prod, 2026-12-10).
  const standing = standings(brewDay, inputs, s, earlier);
  const coming = comingFrom(standing, inputs, s);
  const coverOf = coverFrom(standing, s);
  const runs = tankRuns(days.drain, inputs, earlier);
  const kept = (b: PlanVessel) => keptFor(b, runs.get(b.id), s, coming);
  for (const d of drains) {
    let left = d.out;
    const t = briteFor(d.flavorId, brites.filter((b) => !briteUse.has(b.id)), kept, runs, s, coverOf)?.brite ?? null;
    const moved = t ? Math.min(left, Math.floor(t.capacityGal ?? 0), Math.floor(briteBudget)) : 0;
    if (t && moved >= 10) {
      briteUse.set(t.id, { flavorId: d.flavorId, gallons: moved });
      lines.push({ id: newId(), day: days.drain, kind: "drain", vesselId: d.vessel.id, toVesselId: t.id, flavorId: d.flavorId, gallons: moved, cases: null, sixtels: null, halfBarrels: null });
      left -= moved;
      briteBudget -= moved;
    }
    const halves = fridge ? Math.min(halvesFree, Math.floor(left / HALF)) : 0;
    if (fridge && halves > 0) {
      halvesFree -= halves;
      waiting.set(d.flavorId, (waiting.get(d.flavorId) ?? 0) + halves);
      // What the brites can't take is drained into half-barrels in the fridge.
      lines.push({ id: newId(), day: days.drain, kind: "drain", vesselId: d.vessel.id, toVesselId: fridge.id, flavorId: d.flavorId, gallons: null, cases: null, sixtels: null, halfBarrels: halves });
    }
  }

  // Canning days: the day with the most room first, Tuesday before Wednesday when even.
  const perDay = new Map(days.cans.map((d) => [d, 0]));
  const room = (d: string) => s.casesPerCanDay - perDay.get(d)!;
  const roomiest = () => days.cans.slice().sort((a, b) => room(b) - room(a) || a.localeCompare(b))[0];
  const kegShareOf = (flavorId: string) => {
    const dem = weekDemand(flavorId, mondayOf(firstCan), inputs, s);
    return demandGallons(dem) > 0 ? (dem.sixtels * SIXTEL) / demandGallons(dem) : 0;
  };
  for (const [briteId, use] of Array.from(briteUse.entries()).sort((a, b) => b[1].gallons - a[1].gallons)) {
    const sixtels = Math.round((use.gallons * kegShareOf(use.flavorId)) / SIXTEL);
    let cases = Math.max(0, Math.floor((use.gallons - sixtels * SIXTEL) / CASE));
    // A brite one day can't take is split over the next. With no room left anywhere the rest
    // goes on the roomiest day, and the checks say so. One line a day for each brite.
    const onDay = new Map<string, number>();
    const put = (d: string, n: number) => {
      perDay.set(d, perDay.get(d)! + n);
      onDay.set(d, (onDay.get(d) ?? 0) + n);
      cases -= n;
    };
    while (cases > 0 && room(roomiest()) > 0) put(roomiest(), Math.min(cases, room(roomiest())));
    if (cases > 0) put(roomiest(), cases);
    const used = days.cans.filter((d) => onDay.get(d));
    for (const d of used) lines.push({ id: newId(), day: d, kind: "can", vesselId: briteId, toVesselId: null, flavorId: use.flavorId, gallons: null, cases: onDay.get(d)!, sixtels: null, halfBarrels: null });
    if (sixtels > 0) lines.push({ id: newId(), day: used[0] ?? roomiest(), kind: "keg", vesselId: briteId, toVesselId: null, flavorId: use.flavorId, gallons: null, cases: null, sixtels, halfBarrels: null });
  }
  // The half-barrels the plan filled, oldest cycles' with this one's: sixtels for a flavor sold mostly in kegs,
  // otherwise cans where a canning day has room for whole half-barrels. The rest wait in the fridge.
  if (fridge) {
    for (const [flavorId, halves] of Array.from(waiting.entries()).sort((a, b) => b[1] - a[1])) {
      if (halves <= 0) continue;
      if (kegShareOf(flavorId) >= 0.5) {
        lines.push({ id: newId(), day: roomiest(), kind: "keg", vesselId: fridge.id, toVesselId: null, flavorId, gallons: null, cases: null, sixtels: halves * 3, halfBarrels: halves });
        continue;
      }
      let left = halves;
      for (let i = 0; i < days.cans.length && left > 0; i++) {
        const d = roomiest();
        const fits = Math.min(left, Math.floor((room(d) * CASE) / HALF));
        const cases = Math.floor((fits * HALF) / CASE);
        if (cases <= 0) break;
        perDay.set(d, perDay.get(d)! + cases);
        lines.push({ id: newId(), day: d, kind: "can", vesselId: fridge.id, toVesselId: null, flavorId, gallons: null, cases, sixtels: null, halfBarrels: null });
        left -= halvesForCases(cases);
      }
    }
  }
  return lines;
}

/**
 * A cycle's brews with the cleaning each needs listed just ahead of it (owner, 2026-12-11:
 * "We should do it anyway every 4th batch or so"): a fermenter is cleaned on the brew day
 * before a brew that changes its flavor, when its batches since the last cleaning are up,
 * and when it is marked as needing it. The floor drains a tank, cleans it and brews into it
 * in one day, so the cleaning goes on the brew's own day.
 */
export function withCleaning(brewDay: string, brews: PlanLine[], inputs: PlanInputs, s: PlanSettings, earlier: PlanLine[], newId: () => string): PlanLine[] {
  const cleaning = cleaningOn(brewDay, inputs, earlier);
  const seen = new Set<string>();
  const out: PlanLine[] = [];
  for (const b of brews) {
    if (b.kind !== "brew") continue;
    const c = cleaning.get(b.vesselId);
    if (c && !seen.has(b.vesselId) && cleanBefore(c, b.flavorId, s)) {
      out.push({ id: newId(), day: b.day, kind: "clean", vesselId: b.vesselId, toVesselId: null, flavorId: b.flavorId, gallons: null, cases: null, sixtels: null, halfBarrels: null });
    }
    seen.add(b.vesselId);
    out.push(b);
  }
  return out;
}

/** A cycle's proposal: its brews with their cleaning, and the drains, canning and kegging that follow from them. */
export function proposeCycle(brewDay: string, inputs: PlanInputs, s: PlanSettings, earlier: PlanLine[], newId: () => string): Proposal {
  const brews = chooseBrews(brewDay, inputs, s, earlier, newId);
  return {
    lines: [...withCleaning(brewDay, brews.lines, inputs, s, earlier, newId), ...followThrough(brewDay, brews.lines, inputs, s, earlier, newId)],
    notes: brews.notes,
  };
}

/** Proposals for the cycles in order, each seeing the lines before it; saved lines stand where there are any. */
export function planCycles(brewDays: string[], inputs: PlanInputs, s: PlanSettings, saved: Map<string, PlanLine[]>, newId: () => string) {
  const out: { brewDay: string; lines: PlanLine[]; notes: string[]; proposed: boolean }[] = [];
  let earlier: PlanLine[] = [];
  for (const b of brewDays) {
    const kept = saved.get(b);
    if (kept) out.push({ brewDay: b, lines: kept, notes: [], proposed: false });
    else {
      const p = proposeCycle(b, inputs, s, earlier, newId);
      out.push({ brewDay: b, lines: p.lines, notes: p.notes, proposed: true });
    }
    earlier = earlier.concat(out[out.length - 1].lines);
  }
  return out;
}

// ---- Checks ------------------------------------------------------------------------

/**
 * A cycle checked, in words: problems, where its lines don't add up, and notes the
 * brewers should know, such as starter to bring in. Nothing here stops a deploy.
 */
export function cycleChecks(brewDay: string, lines: PlanLine[], inputs: PlanInputs, s: PlanSettings, earlier: PlanLine[]) {
  const problems = cycleProblems(brewDay, lines, inputs, s);
  const notes: string[] = [];
  const v = new Map(inputs.vessels.map((x) => [x.id, x]));
  const flavor = flavorNames(inputs);
  const days = cycleDays(brewDay, s);
  const dayName = (d: string) => WEEKDAY_NAMES[weekdayOf(d)];
  const tanks = fermentersOn(brewDay, inputs, s, earlier);
  const gal = (n: number) => Math.round(n);
  const pots = potFlavorIds(s);

  // A saved line can name a flavor retired (or without a Brew recipe) since it was saved
  // (review, 2026-12-07). Putting the cycle on the tank map refuses a retired one.
  const stale = lines.filter((l) => l.flavorId && !flavor.has(l.flavorId)).length;
  if (stale > 0) {
    problems.push(`${stale === 1 ? "A line names" : `${stale} lines name`} a flavor that's retired or has no Brew recipe. Change ${stale === 1 ? "it" : "them"} or take ${stale === 1 ? "it" : "them"} out.`);
  }

  // Each brew: the tank it goes into, and the batch it makes there.
  const batches = new Map<string, { flavorId: string; batch: number }>();
  for (const l of lines.filter((x) => x.kind === "brew")) {
    const tank = v.get(l.vesselId);
    const t = tanks.get(l.vesselId);
    if (!tank || tank.kind !== "fermenter" || !t) continue;
    const had = batches.get(tank.id);
    if (had) {
      had.batch += l.gallons ?? 0;
      continue;
    }
    if (t.batch > 1) problems.push(`${tank.name} still holds a batch of ${flavor.get(t.flavorId ?? "") ?? "kombucha"} on ${dayName(days.brew)}, so it has to be drained before this brew.`);
    const made = brewBatch(l, t, s);
    batches.set(tank.id, { flavorId: l.flavorId, batch: made.batch });
    const name = flavor.get(l.flavorId) ?? "this flavor";
    // A brew added by hand of a flavor the plan leaves to the small pots.
    if (pots.has(l.flavorId)) notes.push(`This brews ${name} in ${tank.name}, though ${name} is set as brewed in the small pots.`);
    if (tank.capacityGal && made.batch > tank.capacityGal + 1) problems.push(`${tank.name} would hold ${gal(made.batch)} gal with its starter, more than its ${tank.capacityGal}.`);
    if (made.same) {
      const share = t.starter / Math.max(1, made.batch);
      const full = fullBatch(tank, s);
      if (t.batch > 1) {
        // Said above.
      } else if (share < s.starterShare - 0.05) {
        notes.push(`${tank.name} has about ${gal(t.starter)} gal of ${name} starter, ${Math.round(share * 100)}% of the batch, so it may take longer than ${daysBetween(days.brew, days.drain)} days.`);
      } else if (made.batch < full - 5 && t.starter < full * s.starterShare - 1) {
        notes.push(`${tank.name} has about ${gal(t.starter)} gal of ${name} starter, enough for a ${gal(made.batch)} gal batch. The drain keeps ${gal(starterToKeep(tank, made.batch, s))} gal back so the next batch is full.`);
      }
    } else {
      const dumped = t.flavorId && t.starter > 0 ? ` Its ${flavor.get(t.flavorId) ?? "other"} starter is dumped.` : "";
      notes.push(`${tank.name} needs about ${gal(starterFor(l.gallons ?? 0, s))} gal of ${name} starter from elsewhere.${dumped}`);
    }
  }

  // Cleaning (owner, 2026-12-11): each brew that needs its fermenter cleaned first, and why;
  // and one that needs it with no cleaning listed.
  const cleaning = cleaningOn(brewDay, inputs, earlier);
  const cleanedFirst = new Set(lines.filter((l) => l.kind === "clean" && l.day <= days.brew).map((l) => l.vesselId));
  for (const [id, b] of Array.from(batches.entries())) {
    const tank = v.get(id)!;
    const c = cleaning.get(id);
    if (!c || !cleanBefore(c, b.flavorId, s)) continue;
    const now = flavor.get(b.flavorId) ?? "this flavor";
    const changes = c.flavorId !== null && c.flavorId !== b.flavorId;
    const count = c.atLeast
      ? `at least ${COUNT_WORDS[c.since] ?? c.since} ${c.since === 1 ? "batch" : "batches"}, with no cleaning on record`
      : `${COUNT_WORDS[c.since] ?? c.since} ${c.since === 1 ? "batch" : "batches"} since its last cleaning`;
    const why = changes ? `it changes from ${flavor.get(c.flavorId ?? "") ?? "another flavor"} to ${now}${c.since > 0 ? `, ${count}` : ""}`
      : c.dirty ? "it is marked as needing cleaning"
        : `it has had ${count}`;
    if (!cleanedFirst.has(id)) {
      notes.push(`${tank.name} isn't cleaned before this brew, though ${why}.`);
      continue;
    }
    // On its own flavor the plan counts on the starter still being there for the batch.
    const t = tanks.get(id);
    const aside = !changes && t && t.starter > 1 ? ` Its ${now} starter, about ${gal(t.starter)} gal, is set aside for the cleaning and goes back in.` : "";
    notes.push(`${tank.name} is cleaned before this brew: ${why}.${aside}`);
  }

  // Tanks kept for a flavor (owner, 2026-12-09): one set aside for a flavor takes no other,
  // and one cut short of its batches in a row says so, and why when the plan does it.
  const standing = standings(brewDay, inputs, s, earlier);
  const coming = comingFrom(standing, inputs, s);
  const runsOn = { brew: tankRuns(days.brew, inputs, earlier), drain: tankRuns(days.drain, inputs, earlier) };
  const keptChecked = new Set<string>();
  for (const l of lines) {
    if (l.kind !== "brew" && l.kind !== "drain") continue;
    const into = v.get(l.kind === "brew" ? l.vesselId : l.toVesselId ?? "");
    if (!into || into.kind !== (l.kind === "brew" ? "fermenter" : "brite") || keptChecked.has(into.id)) continue;
    keptChecked.add(into.id);
    const now = flavor.get(l.flavorId) ?? "another flavor";
    const own = s.tankFlavors[into.id];
    if (own && own !== l.flavorId) {
      const kept = flavor.get(own) ?? "another flavor";
      problems.push(`${into.name} is kept for ${kept}, but ${l.kind === "brew" ? `this brews ${now} in it` : `${now} is drained into it`}.`);
      continue;
    }
    const run = runsOn[l.kind].get(into.id);
    if (own || !run || run.flavorId === l.flavorId || run.count >= s.batchesInARow) continue;
    // A fermenter going back to its usual flavor after another's batch is doing what it is set to.
    if (usualFlavor(into, s) === l.flavorId) continue;
    // A fermenter holding another flavor's starter was moved on by hand already.
    const t = l.kind === "brew" ? tanks.get(into.id) : undefined;
    if (t && t.starter > 0 && t.flavorId !== run.flavorId) continue;
    const was = flavor.get(run.flavorId) ?? "another flavor";
    const after = `${into.name} changes from ${was} to ${now} after ${COUNT_WORDS[run.count] ?? run.count} ${run.count === 1 ? "batch" : "batches"} of ${was}`;
    const cover = standing.get(run.flavorId)?.cover;
    if (pots.has(run.flavorId)) notes.push(`${after}: ${was} is brewed in the small pots.`);
    else if (coming(run.flavorId)) notes.push(`${after}, though more ${was} is due within two weeks.`);
    else if (cover !== undefined && Number.isFinite(cover)) notes.push(`${after}: ${was} has about ${Math.max(0, Math.round(cover))} weeks of stock, so its next batch is a while off.`);
    else notes.push(`${after}.`);
  }

  // A flavor brewed in the small pots (settings.potFlavors) that falls due. The plan adds no
  // brew of it, so every cycle after would say the same: it is said once, in the first cycle
  // it is due by. A brew of it already on the checklists is named in place of asking for one.
  const cycleBefore = addDays(brewDay, -7);
  const dueBefore = cycleBefore > inputs.today ? standings(cycleBefore, inputs, s, earlier) : null;
  for (const f of inputs.flavors) {
    const w = standing.get(f.id);
    if (!pots.has(f.id) || !w || w.need <= 0 || w.weekly <= 0) continue;
    if ((dueBefore?.get(f.id)?.need ?? 0) > 0 || lines.some((l) => l.kind === "brew" && l.flavorId === f.id)) continue;
    const listed = inputs.otherTasks.filter((t) => t.kind === "brew" && t.flavorName === f.name).sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
    notes.push(listed
      ? `${f.name} is due, and a brew of it${listed.vesselName ? ` in ${listed.vesselName}` : ""} is on the checklists for ${dayWords(listed.dueDate)}.`
      : `${f.name} is due, but it is brewed in the small pots: add its brew on the tank map.`);
  }

  // What each batch gives on the drain day, against what the drain and kegging lines take from it.
  for (const [id, b] of Array.from(batches.entries())) {
    const tank = v.get(id)!;
    const out = b.batch - starterToKeep(tank, b.batch, s);
    const taken = lines
      .filter((l) => l.vesselId === id && (l.kind === "drain" || l.kind === "keg"))
      .reduce((a, l) => a + (l.kind === "drain" ? l.gallons ?? lineGallonsOut(l) : lineGallonsOut(l)), 0);
    if (taken > b.batch + 1) problems.push(`The drains from ${tank.name} take ${gal(taken)} gal, more than its batch of ${gal(b.batch)}.`);
    else if (out - taken >= HALF) notes.push(`About ${gal(out - taken)} gal of ${flavor.get(b.flavorId) ?? "the batch"} in ${tank.name} has no brite or half-barrel to go to on ${dayName(days.drain)}, so it stays with the starter.`);
  }

  // What goes into each brite, against what is canned and kegged out of it.
  const into = new Map<string, number>();
  const fromTanks = new Map<string, Set<string>>();
  for (const l of lines.filter((x) => x.kind === "drain" && x.toVesselId && v.get(x.toVesselId)?.kind === "brite")) {
    into.set(l.toVesselId!, (into.get(l.toVesselId!) ?? 0) + (l.gallons ?? 0));
    fromTanks.set(l.toVesselId!, new Set([...Array.from(fromTanks.get(l.toVesselId!) ?? []), l.vesselId]));
  }
  // The floor drains into a brite only when it's empty (review, 2026-12-07), so a second
  // fermenter can't follow the first into it.
  for (const [id, tanksIn] of Array.from(fromTanks.entries())) {
    if (tanksIn.size > 1) {
      const names = Array.from(tanksIn).map((t) => v.get(t)?.name ?? "a tank");
      const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
      problems.push(`${v.get(id)?.name ?? "A brite"} is drained into from ${list}. A brite is drained into only when it's empty, so put the second batch in another brite or in half-barrels.`);
    }
  }
  for (const [id, gallons] of Array.from(into.entries())) {
    const brite = v.get(id);
    if (!brite) continue;
    const packed = lines.filter((l) => l.vesselId === id && (l.kind === "can" || l.kind === "keg")).reduce((a, l) => a + lineGallonsOut(l), 0);
    if (packed > gallons + REMAINDER_GALLONS) problems.push(`${brite.name} is canned and kegged for ${gal(packed)} gal, more than the ${gal(gallons)} drained into it.`);
    else if (gallons - packed >= 10) notes.push(`About ${gal(gallons - packed)} gal in ${brite.name} isn't canned or kegged this cycle.`);
  }
  // Canning or kegging from a brite this cycle drains nothing into: it has to be there already.
  const unfed = new Set(lines.filter((l) => (l.kind === "can" || l.kind === "keg") && v.get(l.vesselId)?.kind === "brite" && !into.has(l.vesselId)).map((l) => l.vesselId));
  for (const id of Array.from(unfed)) notes.push(`Nothing is drained into ${v.get(id)!.name} this cycle, so what it cans or kegs has to be in it already.`);

  // The fridge on the drain day: the kegs in it now, the plan's half-barrels not yet packaged, and this drain's.
  const before = total(plannedHalvesOn(days.drain, inputs, earlier));
  const filling = lines
    .filter((l) => l.day === days.drain && ((l.kind === "keg" && v.get(l.vesselId)?.kind !== "fridge") || (l.kind === "drain" && v.get(l.toVesselId ?? "")?.kind === "fridge")))
    .reduce((a, l) => a + (l.halfBarrels ?? 0), 0);
  const inFridge = total(inputs.fridgeHalfBarrels) + before + filling;
  if (filling > 0 && inFridge > s.halfBarrels) problems.push(`${inFridge} half-barrels in the fridge on ${dayName(days.drain)}, counting the ones there now, more than its ${s.halfBarrels}.`);
  // Half-barrels the plan has filled that are still in the fridge after this cycle.
  const lastCan = days.cans[days.cans.length - 1];
  for (const [id, h] of Array.from(plannedHalvesOn(addDays(lastCan, 1), inputs, [...earlier, ...lines]).entries())) {
    if (h > 0) notes.push(`${h} ${h === 1 ? "half-barrel" : "half-barrels"} of ${flavor.get(id) ?? "kombucha"} the plan filled ${h === 1 ? "waits" : "wait"} in the fridge for a canning day with room.`);
  }
  return { problems, notes };
}

/** What doesn't add up in a cycle's lines on their own, in words. */
function cycleProblems(brewDay: string, lines: PlanLine[], inputs: PlanInputs, s: PlanSettings): string[] {
  const out: string[] = [];
  const v = new Map(inputs.vessels.map((x) => [x.id, x]));
  const name = (id: string | null) => (id ? v.get(id)?.name ?? "a tank no longer on the map" : "no tank");
  const tea = lines.filter((l) => l.kind === "brew").reduce((a, l) => a + (l.gallons ?? 0), 0);
  if (tea > s.teaPerBrewDay) out.push(`${Math.round(tea)} gal of tea to brew, more than the ${s.teaPerBrewDay} a brew day allows.`);
  const intoBrite = new Map<string, { gallons: number; flavors: Set<string> }>();
  for (const l of lines) {
    const from = v.get(l.vesselId);
    if (l.kind === "brew" && from?.kind !== "fermenter") out.push(`A brew into ${name(l.vesselId)}, which isn't a fermenter.`);
    if (l.kind === "drain") {
      const to = l.toVesselId ? v.get(l.toVesselId) : null;
      if (to?.kind === "fridge") {
        if (!((l.halfBarrels ?? 0) > 0 || (l.sixtels ?? 0) > 0)) out.push(`The drain from ${name(l.vesselId)} into the fridge has no kegs counted.`);
      } else if (!to || to.kind !== "brite") out.push(`The drain from ${name(l.vesselId)} has no brite to go to.`);
      else {
        const u = intoBrite.get(to.id) ?? { gallons: 0, flavors: new Set<string>() };
        u.gallons += l.gallons ?? 0;
        u.flavors.add(l.flavorId);
        intoBrite.set(to.id, u);
      }
    }
    if (l.kind === "can" && from?.kind !== "brite" && from?.kind !== "fridge") out.push(`Canning from ${name(l.vesselId)}, which is neither a brite nor the fridge.`);
    if (l.kind === "clean" && from?.kind !== "fermenter" && from?.kind !== "brite") out.push(`A cleaning of ${name(l.vesselId)}, which is neither a fermenter nor a brite.`);
  }
  for (const [id, u] of Array.from(intoBrite.entries())) {
    const t = v.get(id)!;
    if (t.capacityGal && u.gallons > t.capacityGal + 1) out.push(`${Math.round(u.gallons)} gal into ${t.name}, which holds ${t.capacityGal}.`);
    if (u.flavors.size > 1) out.push(`${t.name} would get more than one flavor.`);
  }
  const days = cycleDays(brewDay, s);
  for (const d of days.cans) {
    const cases = lines.filter((l) => l.kind === "can" && l.day === d).reduce((a, l) => a + (l.cases ?? 0), 0);
    if (cases > s.casesPerCanDay) out.push(`${cases} cases on ${WEEKDAY_NAMES[weekdayOf(d)]}, more than the ${s.casesPerCanDay} a canning day does.`);
  }
  return out;
}

// ---- Capacity ----------------------------------------------------------------------

export type CapacityLimit = { by: "fermenters" | "tea" | "brites" | "canning"; gallons: number };

/**
 * The most one cycle can make, in gallons packaged, by each thing that limits it; the
 * least of them is what a week of this rhythm can make. With each tank on its own
 * flavor's starter, the fresh tea a cycle brews is what it drains, so the tea limits
 * gallons one for one.
 */
export function cycleCapacity(inputs: PlanInputs, s: PlanSettings) {
  const fermenters = inputs.vessels.filter((v) => v.kind === "fermenter").reduce((a, v) => a + tankOutput(v, s), 0);
  const brites = inputs.vessels.filter((v) => v.kind === "brite").reduce((a, v) => a + (v.capacityGal ?? 0), 0) + s.halfBarrels * HALF;
  // Kegs go alongside the cans, at the share of the forecast that is sixtels.
  const canDays = cycleDays(upcomingBrewDays(inputs.today, s, 1)[0], s).cans.length;
  const canning = canningGallons(canDays, mondayOf(inputs.today), inputs, s);
  const limits: CapacityLimit[] = [
    { by: "fermenters", gallons: fermenters },
    { by: "tea", gallons: s.teaPerBrewDay },
    { by: "brites", gallons: brites },
    { by: "canning", gallons: canning },
  ];
  return { limits, least: limits.reduce((a, b) => (b.gallons < a.gallons ? b : a)), canDays };
}

/**
 * The forecast for the flavors the fermenters brew, week by week from this one, in gallons:
 * what a week of the rhythm has to make. A flavor brewed in the small pots isn't among them.
 */
export function forecastWeeks(inputs: PlanInputs, s: PlanSettings, weeks: number) {
  const first = mondayOf(inputs.today);
  const flavors = tankFlavorList(inputs, s);
  return Array.from({ length: weeks }, (_, i) => {
    const monday = addDays(first, 7 * i);
    return { monday, gallons: flavors.reduce((a, f) => a + demandGallons(weekDemand(f.id, monday, inputs, s)), 0) };
  });
}
