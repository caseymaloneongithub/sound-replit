/**
 * The tank map (owner, 2026-11-16): "a visual map of my 4 fermenters (three 7 bbl, one
 * 10 bbl), brite tanks (three 10 bbl) and fridge (storage for 1/2 barrel kegs for smaller
 * batches), so I know what's in them at any time and can plan brewing and know what's
 * available to package."
 *
 * Vessels and what is in them live in vessels / vessel_fills (shared/schema.ts). A fill
 * is one thing in one vessel from the day it went in until the day it left: the open
 * fills are the map, the closed ones the history. This file holds what the page and
 * the server share: the vessel kinds, the arithmetic from gallons to packages, and the
 * shapes of the requests and of the map itself. Everything is counted in gallons (owner,
 * 2026-11-16: "Let's go with gallons"); the fridge in half-barrel kegs of 15.5.
 */
import { z } from "zod";
import { GALLONS_PER_CASE, GALLONS_PER_KEG } from "./profitability";

export const VESSEL_KINDS = ["fermenter", "brite", "fridge"] as const;
export type VesselKind = (typeof VESSEL_KINDS)[number];
export const VESSEL_KIND_LABELS: Record<VesselKind, string> = {
  fermenter: "Fermenter",
  brite: "Brite tank",
  fridge: "Keg fridge",
};

/**
 * The small pots (owner, 2026-12-10: "We also have 3 45 gallon pots used mostly for brewing
 * Hummingbrew for 1/6 barrels and used as starter for other flavors"). On the floor they are
 * fermenters like the others: brewed into, drained into kegs, kegged from, cleaned, marked as
 * holding starter, so a vessel's kind stays "fermenter" and everything that records a
 * fermenter's work records theirs. What sets them apart is their size, and that is what
 * marks them: a fermenter under SMALL_POT_GALLONS stands in its own row on the Brewing tab
 * and in the task form, and the production plan leaves it out, since a batch that size has
 * no brite or canning day of its own (server/production-plan.ts).
 */
export const SMALL_POT_GALLONS = 100;
export const isSmallPot = (v: { kind: string; capacityGal: number | null }): boolean =>
  v.kind === "fermenter" && v.capacityGal !== null && v.capacityGal > 0 && v.capacityGal < SMALL_POT_GALLONS;
/** What a vessel is, in words: "Fermenter", "Small pot", "Brite tank", "Keg fridge". */
export const vesselKindWord = (v: { kind: VesselKind; capacityGal: number | null }): string => (isSmallPot(v) ? "Small pot" : VESSEL_KIND_LABELS[v.kind]);

/** How a vessel is drawn. Owner, 2026-11-16: "Our brite tanks are conical. Our small fermenters are pots. The large fermenter is an IBC tote." */
export const VESSEL_SHAPES = ["conical", "pot", "tote"] as const;
export type VesselShape = (typeof VESSEL_SHAPES)[number];
export const VESSEL_SHAPE_LABELS: Record<VesselShape, string> = {
  conical: "Conical tank",
  pot: "Pot",
  tote: "IBC tote",
};
/** The shape a vessel takes when none is set: brites are conical, fermenters pots, a big fermenter (the 500 gal IBC tote) a tote. */
export function defaultVesselShape(kind: VesselKind, capacityGal: number | null): VesselShape {
  if (kind === "brite") return "conical";
  return (capacityGal ?? 0) >= 300 ? "tote" : "pot";
}

/** The fridge holds half-barrel kegs. */
export const HALF_BBL_KEG_GALLONS = 15.5;
/** Below this many gallons what is left after a move or a packaging run is rounding, not kombucha. */
export const REMAINDER_GALLONS = 1;

/** What a volume packages into before any waste: cases of twelve cans, half-barrel kegs, sixth-barrel kegs. */
export function packagesFromGallons(gallons: number) {
  return {
    cases: gallons / GALLONS_PER_CASE,
    halfBarrels: gallons / HALF_BBL_KEG_GALLONS,
    sixtels: gallons / GALLONS_PER_KEG,
  };
}

/**
 * The fridge holds half-barrels and sixtels (owner, 2026-11-22: "Sometimes we keg 1/2 and 1/6
 * from the fermenters, chill in fridge and carbonate separately ... Sometimes, we have to take
 * 1/6 from the 1/2 in the fridge for sale"). Sixtels are what is sold; a half-barrel fills three.
 */
export const KEG_SIZES = ["half", "sixth"] as const;
export type KegSize = (typeof KEG_SIZES)[number];
export const KEG_GALLONS: Record<KegSize, number> = { half: HALF_BBL_KEG_GALLONS, sixth: GALLONS_PER_KEG };
export const KEG_SIZE_WORDS: Record<KegSize, { one: string; many: string }> = {
  half: { one: "half-barrel", many: "half-barrels" },
  sixth: { one: "sixtel", many: "sixtels" },
};
export const SIXTELS_PER_HALF_BARREL = 3;
export const kegGallons = (size: KegSize | null | undefined) => KEG_GALLONS[size ?? "half"];
/** A count of kegs in words: "3 half-barrels", "1 sixtel". */
export const kegCountWord = (n: number, size: KegSize | null | undefined) => `${n} ${KEG_SIZE_WORDS[size ?? "half"][n === 1 ? "one" : "many"]}`;

/** Sugar is read in grams per litre; a label states grams per serving. */
export const ML_PER_FL_OZ = 29.5735;
export const sugarPerServing = (gramsPerLitre: number, flOz: number) => (gramsPerLitre * flOz * ML_PER_FL_OZ) / 1000;

/**
 * What an empty tank is good for (owner, 2026-11-22: "We are actually constrained by which
 * tanks are cleaned, which are holding starter. Maybe we need statuses. Clean, with
 * {{flavor}} starter, Needs cleaning"). A tank keeps its status while a batch is in it and
 * shows it again once it is empty; a tank nobody has said anything about has none.
 */
export const VESSEL_STATUSES = ["clean", "starter", "needs_cleaning"] as const;
export type VesselStatus = (typeof VESSEL_STATUSES)[number];
export const VESSEL_STATUS_LABELS: Record<VesselStatus, string> = {
  clean: "Clean",
  starter: "Holding starter",
  needs_cleaning: "Needs cleaning",
};

/**
 * Batches since a tank was last cleaned (owner, 2026-12-11: "cleaning a fermenter probably
 * takes an hour, maybe 90 minutes, so we want to minimize that. We should do it anyway every
 * 4th batch or so. We might want to display how many batches have gone in since cleaning").
 *
 * A cleaning is on record from the day a tank is marked clean (vessels.cleaned_at). A tank
 * changes flavor only by being cleaned ("When we change flavors, the starter will get dumped
 * or removed", 2026-12-02), so where the flavor has changed since the last cleaning on record,
 * or none is on record, the count runs from that change; and with neither, from the first
 * batch the map has.
 */
export type CleanCount = {
  /** Batches since the tank was last cleaned, counting one in it now. */
  batches: number;
  /** What they are counted from: a cleaning on record, a change of flavor, or the first batch on record. */
  from: "cleaned" | "flavor" | "record";
  /** When that was, as an ISO time; null with nothing on record. */
  since: string | null;
};

/**
 * One tank's count, from the batches it has held, oldest first, and its last cleaning on
 * record. A fill that starts while one of the same flavor is still in the tank is part of
 * that batch; one that starts as the last ends, as a brew on its starter does, is the next
 * (the rule tankRunsFromFills uses, shared/production-plan.ts). Times are milliseconds.
 *
 * A batch dated up to CLEANED_GRACE_DAYS before the cleaning, and still in the tank after
 * it, counts as brewed after it. A tank can't be brewed into, drained and cleaned that fast,
 * so the two were recorded out of order: the brew checked off for the day before, or the
 * cleaning's day typed. What a drained batch left in the tank through a cleaning began well
 * before that, and isn't counted; nor is a batch that had left the tank when it was cleaned.
 */
export const CLEANED_GRACE_DAYS = 2;
export function countSinceCleaning(fills: { flavorId: string; filledMs: number; emptiedMs: number | null }[], cleanedMs: number | null): CleanCount {
  const batches: { flavorId: string; startMs: number; endMs: number }[] = [];
  for (const f of fills) {
    const last = batches[batches.length - 1];
    const until = f.emptiedMs ?? Infinity;
    if (last && last.flavorId === f.flavorId && f.filledMs < last.endMs) {
      last.endMs = Math.max(last.endMs, until);
      continue;
    }
    batches.push({ flavorId: f.flavorId, startMs: f.filledMs, endMs: until });
  }
  const iso = (ms: number) => new Date(ms).toISOString();
  if (cleanedMs !== null) {
    const graceFrom = cleanedMs - CLEANED_GRACE_DAYS * 86_400_000;
    const after = batches.filter((b) => b.startMs >= cleanedMs || (b.startMs >= graceFrom && b.endMs > cleanedMs));
    if (after.every((b) => b.flavorId === after[0].flavorId)) return { batches: after.length, from: "cleaned", since: iso(cleanedMs) };
  }
  if (!batches.length) return { batches: 0, from: "record", since: null };
  let first = batches.length - 1;
  while (first > 0 && batches[first - 1].flavorId === batches[first].flavorId) first--;
  return { batches: batches.length - first, from: first > 0 ? "flavor" : "record", since: iso(batches[first].startMs) };
}

/**
 * A tank's count as the map and the production plan show it. An empty tank marked clean
 * has had no batch since, whatever its dates say.
 */
export function tankCleanCount(
  tank: { status: string | null; cleanedMs: number | null; statusMs: number | null; holding: boolean },
  fills: { flavorId: string; filledMs: number; emptiedMs: number | null }[],
): CleanCount {
  if (!tank.holding && tank.status === "clean") {
    const at = tank.cleanedMs ?? tank.statusMs;
    return { batches: 0, from: "cleaned", since: at === null ? null : new Date(at).toISOString() };
  }
  return countSinceCleaning(fills, tank.cleanedMs);
}

/**
 * "No batches since cleaning", "1 batch since cleaning", "3 batches since cleaning". With
 * no cleaning on record the count is of every batch on record, so it is at least that many:
 * "3+ batches since cleaning".
 */
export const cleanCountWord = (c: CleanCount) =>
  c.from === "record"
    ? c.batches === 0 ? "No batches yet" : `${c.batches}+ batches since cleaning`
    : `${c.batches === 0 ? "No batches" : c.batches === 1 ? "1 batch" : `${c.batches} batches`} since cleaning`;

/**
 * What a tank is left as when a batch moves on or comes out. "batch" keeps what remains as
 * the batch it was; the others end the batch and set the tank's status. Left out, what
 * remains stays a batch, and a tank left with nothing needs cleaning.
 */
export const LEAVES = ["batch", "starter", "needs_cleaning", "clean"] as const;
export type Leaves = (typeof LEAVES)[number];

/**
 * How a fill left its vessel. "moved" is set by a move; the rest are what the staff pick.
 * "starter": what was left of it became the tank's starter. "sale": kegs left the fridge
 * for sale stock, as sixtels.
 */
export const FILL_OUTCOMES = ["moved", "packaged", "delivered", "dumped", "other", "starter", "sale"] as const;
export type FillOutcome = (typeof FILL_OUTCOMES)[number];
export const FILL_OUTCOME_LABELS: Record<FillOutcome, string> = {
  moved: "Moved",
  packaged: "Packaged",
  delivered: "Kegs out",
  dumped: "Dumped",
  other: "Emptied",
  starter: "Kept as starter",
  sale: "To sale stock",
};

// Request shapes. Dates arrive as ISO strings (or nothing, meaning now); blanks are dropped.
const when = z.preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.date().optional());
const gallons = z.coerce.number().finite().min(0).max(9999);
const kegCount = z.coerce.number().int().min(0).max(10_000);
const note = z.string().trim().max(500).nullish().transform((v) => (v ? v : null));

export const fillInputSchema = z.object({
  flavorId: z.string().min(1, "Pick a flavor"),
  /** When it went in; now when left out. */
  filledAt: when,
  /** For a brite tank or the fridge: when the batch was brewed, if known. A fermenter's own filledAt is its brew date. */
  brewedAt: when,
  /** Tanks: gallons in. Left out, the vessel's size. */
  volumeGal: gallons.nullish(),
  /** The fridge: kegs in, and which size they are (half-barrels when not said). */
  kegs: kegCount.nullish(),
  kegSize: z.enum(KEG_SIZES).nullish(),
  notes: note,
});
export type FillInput = z.infer<typeof fillInputSchema>;

export const fillUpdateSchema = fillInputSchema.partial();
export type FillUpdate = z.infer<typeof fillUpdateSchema>;

export const moveInputSchema = z.object({
  toVesselId: z.string().min(1, "Pick where it went"),
  movedAt: when,
  /** Into a tank: gallons moved; less than the source holds leaves the rest where it was. */
  volumeGal: gallons.nullish(),
  /** Into the fridge: half-barrel kegs filled, and sixtels filled. */
  kegs: kegCount.nullish(),
  sixtels: kegCount.nullish(),
  /** What the tank it left is now. */
  leaves: z.enum(LEAVES).optional(),
  notes: note,
});
export type MoveInput = z.infer<typeof moveInputSchema>;

export const emptyInputSchema = z.object({
  /** "starter": nothing leaves; what is in the tank becomes its starter. */
  outcome: z.enum(["packaged", "delivered", "dumped", "other", "starter"]),
  emptiedAt: when,
  /** Tanks: gallons out; fewer than the fill holds leaves the rest in the tank. */
  volumeGal: gallons.nullish(),
  /** The fridge: kegs out; fewer than the fill holds leaves the rest. */
  kegs: kegCount.nullish(),
  /** What the tank is now. */
  leaves: z.enum(LEAVES).optional(),
  notes: note,
});
export type EmptyInput = z.infer<typeof emptyInputSchema>;

export const vesselStatusSchema = z
  .object({
    status: z.enum(VESSEL_STATUSES),
    /** The starter's flavor, when the tank holds starter. */
    flavorId: z.string().min(1).nullish(),
    /** How much starter, when known. */
    starterGal: gallons.nullish(),
  })
  .refine((v) => v.status !== "starter" || !!v.flavorId, { message: "Pick the starter's flavor" });
export type VesselStatusInput = z.infer<typeof vesselStatusSchema>;

/** Kegs leave the fridge for sale stock: sixtels as they are, half-barrels as the sixtels filled from them. */
export const toSaleInputSchema = z.object({
  /** Kegs taken out of this group. */
  kegs: kegCount,
  /** Sixtels that went to sale stock; left out, every sixtel, or three per half-barrel. */
  sixtels: kegCount.nullish(),
  at: when,
  notes: note,
});
export type ToSaleInput = z.infer<typeof toSaleInputSchema>;

/** A reading on a batch: pH, total sugar in grams per litre, or both. */
export const readingInputSchema = z
  .object({
    takenAt: when,
    ph: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.number().finite().min(0).max(14).optional()),
    sugarGl: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.number().finite().min(0).max(500).optional()),
    note,
  })
  .refine((v) => v.ph !== undefined || v.sugarGl !== undefined, { message: "Enter the pH, the sugar, or both" });
export type ReadingInput = z.infer<typeof readingInputSchema>;

export const vesselUpdateSchema = z.object({
  name: z.string().trim().min(1, "Give it a name").max(40).optional(),
  capacityGal: gallons.nullable().optional(),
  shape: z.enum(VESSEL_SHAPES).nullable().optional(),
  notes: note.optional(),
  isActive: z.boolean().optional(),
  /**
   * The brewery's calendar day, YYYY-MM-DD, the tank was last cleaned: a cleaning the map never
   * saw, put on record. It counts from the start of that day, so a batch brewed the same day
   * comes after it. Null takes the cleaning off the record.
   */
  cleanedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a day").nullable().optional(),
});
export type VesselUpdate = z.infer<typeof vesselUpdateSchema>;

// What GET /api/tank-map returns.
export type TankMapFill = {
  id: string;
  vesselId: string;
  vesselName: string;
  flavorId: string;
  flavorName: string;
  filledAt: string;
  brewedAt: string | null;
  /** What is in it now (or was, when it closed): gallons in a tank, half-barrel kegs in the fridge. */
  volumeGal: number | null;
  kegs: number | null;
  /** What went in; the same until a part moves on or leaves. */
  volumeGalIn: number | null;
  kegsIn: number | null;
  /** The fridge: which kegs these are; null in a tank. */
  kegSize: KegSize | null;
  notes: string | null;
  emptiedAt: string | null;
  outcome: FillOutcome | null;
  fromFillId: string | null;
  /** Where it came from, when it came from a move or was split off a larger fill. */
  fromVesselName: string | null;
  /** Readings on this batch, here and in the tanks it came through, oldest first. Sent for what is on the map; empty in the history. */
  readings: TankReading[];
};

/** One reading on a batch (owner, 2026-11-22): pH, and total sugar in grams per litre. */
export type TankReading = {
  id: string;
  fillId: string;
  /** The tank it was taken in. */
  vesselName: string;
  takenAt: string;
  ph: number | null;
  sugarGl: number | null;
  note: string | null;
  byName: string | null;
};

export type TankMapVessel = {
  id: string;
  name: string;
  kind: VesselKind;
  /** Gallons it holds; null for the fridge. */
  capacityGal: number | null;
  /** How it is drawn; null for the fridge. */
  shape: VesselShape | null;
  displayOrder: number;
  notes: string | null;
  /** What the tank is good for while it is empty; null when nobody has said, and for the fridge. */
  status: VesselStatus | null;
  /** The starter it holds, when status is "starter". */
  starterFlavorId: string | null;
  starterFlavorName: string | null;
  /** How much starter, when a batch left a known amount behind. */
  starterGal: number | null;
  /** When the status was set. */
  statusAt: string | null;
  /** The last cleaning on record, as an ISO time; null with none, and for the fridge. */
  cleanedAt: string | null;
  /** Batches since it was cleaned; null for the fridge. */
  sinceCleaning: CleanCount | null;
  /** What is in it now: at most one fill in a tank, any number in the fridge. */
  fills: TankMapFill[];
};

export type TankMapData = {
  vessels: TankMapVessel[];
  /** Batches a fermenter takes between cleanings, from the production plan's settings. */
  cleanEvery: number;
  flavors: { id: string; name: string; isActive: boolean }[];
  /** The latest fills, open and closed, newest activity first. */
  recent: TankMapFill[];
};
