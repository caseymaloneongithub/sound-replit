/**
 * The tank map (owner, 2026-11-16; the words are in shared/tank-map.ts). Staff and
 * admins read it and record what is in a vessel: what went in, what moved on, what came
 * out, and what an empty tank is good for. Renaming a vessel or changing its size is
 * admin-and-up.
 *
 * A staff login had only the checklist from 2026-12-10 (owner: "Staff should really only
 * be able to check off tasks on the tank map") until the owner gave the vessels back on
 * 2026-12-14: "let's let staff modify what is in the tanks and fridge on tank map." So
 * the routes that change a fill or an empty tank's status are isStaffOrAdmin again. A
 * batch's readings are not what is in a tank, and with a vessel's settings they stay an
 * admin's, as does adding a task to a checklist (server/floor-tasks.ts).
 *
 * One rule keeps the map honest: a fermenter or brite tank holds one fill at a time,
 * while the fridge holds any number, each a count of kegs of one size. A move closes
 * the fill where it was (outcome "moved") and opens one where it went, in one
 * transaction, carrying the brew date along; moving or taking out less than a vessel
 * holds leaves the rest there, with the part that left recorded as its own closed fill
 * so the history stays complete. A brite that holds a flavor takes more of that flavor
 * (owner, 2026-12-23), and still holds one fill: joinBrite says how that is recorded.
 *
 * An empty tank has a status (owner, 2026-11-22): clean, holding a flavor's starter, or
 * needing cleaning. The staff say which when a batch leaves, or on the tank itself; a
 * tank whose batch went with nothing said needs cleaning.
 *
 * The operations (fillVessel, moveFill, emptyFill, kegsToSale) take the transaction they
 * run in, so the floor checklists (server/floor-tasks.ts) can record a tank event and
 * the inventory production it stands for together (owner, 2026-11-22).
 */
import type { Express } from "express";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import type { z } from "zod";
import { db } from "./db";
import { storage } from "./storage";
import { checkMaterialStockAlerts } from "./material-alerts";
import { flavors, processes, productionPlanSettings, products, users, vesselFillReadings, vesselFills, vessels, type VesselFill } from "@shared/schema";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { withDefaults } from "@shared/production-plan";
import {
  KEG_GALLONS,
  REMAINDER_GALLONS,
  SIXTELS_PER_HALF_BARREL,
  tankCleanCount,
  emptyInputSchema,
  fillInputSchema,
  fillUpdateSchema,
  gallonsBackInTank,
  kegCountWord,
  kegGallons,
  moveInputSchema,
  readingInputSchema,
  toSaleInputSchema,
  vesselStatusSchema,
  vesselUpdateSchema,
  defaultVesselShape,
  type EmptyInput,
  type FillInput,
  type FillOutcome,
  type KegSize,
  type Leaves,
  type MoveInput,
  type TankMapData,
  type TankMapFill,
  type TankReading,
  type ToSaleInput,
  type VesselKind,
  type VesselShape,
  type VesselStatus,
} from "@shared/tank-map";

type Middleware = (req: any, res: any, next: any) => unknown;
/** The transaction an operation runs in. */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Querier = Pick<typeof db, "select">;
type Updater = Pick<typeof db, "update">;

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
export const galText = (n: number | null | undefined) => (n === null || n === undefined ? null : n.toFixed(2));
export const fmtGal = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const firstIssue = (err: z.ZodError) => err.issues[0]?.message ?? "Check the form";
export const actingUserId = (req: any): string | null => (req.originalUser || req.user)?.id ?? null;

export function sendError(res: any, e: unknown, fallback: string) {
  if (e instanceof HttpError) return res.status(e.status).json({ message: e.message });
  console.error(`[tank-map] ${fallback}:`, e);
  return res.status(500).json({ message: fallback });
}

/**
 * One tank operation at a time (review, 2026-11-30). Every operation reads what a vessel
 * holds and then writes what is left, so two at once could both take the same kegs out of
 * the fridge, or both fill the same tank. Each takes this lock before it reads anything
 * and waits for the one ahead of it; the lock goes when its transaction ends. The tank map
 * sees a handful of taps a day, so one lock for all of it costs nothing and, being one,
 * cannot deadlock. The floor checklists take it too (server/floor-tasks.ts).
 */
export async function lockTankMap(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('tank_map'))`);
}

export async function openFillsIn(q: Querier, vesselId: string) {
  return q.select().from(vesselFills).where(and(eq(vesselFills.vesselId, vesselId), isNull(vesselFills.emptiedAt)));
}

/** The size of the kegs a fridge fill counts: half-barrels unless it says sixtels. */
export const sizeOf = (f: Pick<VesselFill, "kegSize">): KegSize => (f.kegSize === "sixth" ? "sixth" : "half");
/** A fill's size in gallons, whichever way it is counted. */
export const fillGallons = (f: Pick<VesselFill, "volumeGal" | "kegs" | "kegSize">) => num(f.volumeGal) ?? (f.kegs ?? 0) * kegGallons(sizeOf(f));
/** The same as it went in (and as corrected since): what it holds now, plus every part that has moved on or left. */
const gallonsIn = (f: Pick<VesselFill, "volumeGal" | "volumeGalIn" | "kegs" | "kegsIn" | "kegSize">) =>
  num(f.volumeGalIn) ?? num(f.volumeGal) ?? (f.kegsIn ?? f.kegs ?? 0) * kegGallons(sizeOf(f));

/**
 * What a tank is once its batch has gone: what the staff said it was left as, and
 * "needs cleaning" when they said nothing. Starter is the flavor that was in it, with
 * how much was left when that is known.
 */
async function leaveTank(q: Updater, vesselId: string, leaves: Leaves | undefined, flavorId: string, at: Date, leftGal?: number | null) {
  const status: VesselStatus = leaves === "starter" || leaves === "clean" ? leaves : "needs_cleaning";
  const starterGal = status === "starter" && leftGal != null && leftGal > REMAINDER_GALLONS ? galText(leftGal) : null;
  await q.update(vessels)
    .set({ status, starterFlavorId: status === "starter" ? flavorId : null, starterGal, statusAt: at, ...cleanedNow(status, at) })
    .where(eq(vessels.id, vesselId));
}

/**
 * A tank marked clean was cleaned then (owner, 2026-12-11: "display how many batches have
 * gone in since cleaning"): every way of marking one clean records it, here, in the tank's
 * dialog, and on the checklist (server/floor-tasks.ts).
 */
export const cleanedNow = (status: VesselStatus, at: Date) => (status === "clean" ? { cleanedAt: at } : {});

/** A tank's fills as tankCleanCount takes them, oldest first. */
export type FillSpan = { flavorId: string; filledMs: number; emptiedMs: number | null };
export function fillSpansByVessel(rows: { vesselId: string; flavorId: string; filledAt: Date | string; emptiedAt: Date | string | null }[]) {
  const out = new Map<string, FillSpan[]>();
  for (const r of rows) {
    const list = out.get(r.vesselId) ?? [];
    list.push({ flavorId: r.flavorId, filledMs: +new Date(r.filledAt), emptiedMs: r.emptiedAt ? +new Date(r.emptiedAt) : null });
    out.set(r.vesselId, list);
  }
  for (const list of Array.from(out.values())) list.sort((a, b) => a.filledMs - b.filledMs);
  return out;
}

/** Something goes into a vessel: a batch into an empty tank, or kegs into the fridge. */
export async function fillVessel(tx: Tx, vesselId: string, body: FillInput, by: string | null): Promise<VesselFill> {
  await lockTankMap(tx);
  const [vessel] = await tx.select().from(vessels).where(eq(vessels.id, vesselId));
  if (!vessel || !vessel.isActive) throw new HttpError(404, "No such vessel");
  const [flavor] = await tx.select({ id: flavors.id }).from(flavors).where(eq(flavors.id, body.flavorId));
  if (!flavor) throw new HttpError(400, "Pick a flavor");
  const kind = vessel.kind as VesselKind;
  if (kind !== "fridge" && (await openFillsIn(tx, vessel.id)).length) {
    throw new HttpError(409, `${vessel.name} isn't empty. Move or empty what's in it first.`);
  }
  const volume = kind === "fridge" ? null : body.volumeGal ?? num(vessel.capacityGal) ?? 0;
  if (kind !== "fridge" && !(volume! > 0)) throw new HttpError(400, "How many gallons went in?");
  const kegs = kind === "fridge" ? body.kegs ?? 0 : null;
  if (kind === "fridge" && !(kegs! > 0)) throw new HttpError(400, "How many kegs went in?");
  const [inserted] = await tx.insert(vesselFills).values({
    vesselId: vessel.id,
    flavorId: flavor.id,
    filledAt: body.filledAt ?? new Date(),
    brewedAt: kind === "fermenter" ? null : body.brewedAt ?? null,
    volumeGal: galText(volume),
    kegs,
    kegSize: kind === "fridge" ? body.kegSize ?? "half" : null,
    volumeGalIn: galText(volume),
    kegsIn: kegs,
    notes: body.notes ?? null,
    createdByUserId: by,
  }).returning();
  return inserted;
}

const breweryDayOf = (at: Date | string) => formatInTimeZone(new Date(at), PICKUP_POLICY.timezone, "yyyy-MM-dd");

/**
 * More of the flavor a brite already holds goes in with it (owner, 2026-12-23: "We should
 * be able to add the same flavor to a brite that contains kombucha already").
 *
 * A tank still holds one fill. Three rows say what happened:
 *  - the gallons that arrived, a fill of their own in the brite, opened and closed at that
 *    moment ("added"), out of the batch they were moved from. That batch's books then read
 *    as after any other move, and the history says where the brite's second lot came from
 *    and when it was brewed;
 *  - the fill that was there, which ends at that moment ("carried") keeping what it held;
 *  - the fill that takes its place with both amounts and the first one's dates, so the
 *    brite reads as in since the first of it went in and the tank's run of batches
 *    (tankRunsFromFills) is one. It comes out of the "added" row: a fill whose parent is an
 *    "added" row in its own tank carries on after an addition, and no other fill does. (A
 *    part canned or kegged out of the fill that was there has that fill as its parent, in
 *    the same tank, so the fill that carries on can't be told by that.)
 *
 * A fill names one fill it came out of, and the table has no column for a second. The fill
 * that was there is found from the "added" row instead: the two are the pair that share a
 * tank and the instant they closed, so that instant is made one no other pair in the tank
 * has: the time given, moved on a millisecond while it is taken. A closed fill can't be
 * edited, so the pair stays findable: by "Entered by mistake", which takes the gallons back
 * out (the DELETE route below), and by the map, which lists them under the brite
 * (GET /api/tank-map).
 */
async function joinBrite(tx: Tx, a: { brite: { id: string; name: string }; held: VesselFill; from: VesselFill; gallons: number; at: Date; notes: string | null; by: string | null }): Promise<VesselFill> {
  if (breweryDayOf(a.at) < breweryDayOf(a.held.filledAt)) {
    throw new HttpError(400, `What is in ${a.brite.name} went in on ${formatInTimeZone(new Date(a.held.filledAt), PICKUP_POLICY.timezone, "MMM d")}. More can't have gone in with it before then.`);
  }
  // After what was there went in, by the clock as well: a day typed is dated at its midday.
  let at = new Date(Math.max(+a.at, +new Date(a.held.filledAt) + 1));
  const taken = (t: Date) => tx.select({ id: vesselFills.id }).from(vesselFills)
    .where(and(eq(vesselFills.vesselId, a.brite.id), eq(vesselFills.emptiedAt, t), inArray(vesselFills.outcome, ["added", "carried"])))
    .limit(1);
  while ((await taken(at)).length) at = new Date(+at + 1);
  const heldGal = fillGallons(a.held);
  const now = new Date();
  const [part] = await tx.insert(vesselFills).values({
    vesselId: a.brite.id,
    flavorId: a.from.flavorId,
    filledAt: at,
    brewedAt: a.from.brewedAt ?? a.from.filledAt,
    volumeGal: galText(a.gallons),
    volumeGalIn: galText(a.gallons),
    notes: a.notes,
    emptiedAt: at,
    outcome: "added",
    fromFillId: a.from.id,
    createdByUserId: a.by,
  }).returning({ id: vesselFills.id });
  await tx.update(vesselFills).set({ emptiedAt: at, outcome: "carried", updatedAt: now }).where(eq(vesselFills.id, a.held.id));
  const [on] = await tx.insert(vesselFills).values({
    vesselId: a.brite.id,
    flavorId: a.held.flavorId,
    filledAt: a.held.filledAt,
    brewedAt: a.held.brewedAt,
    volumeGal: galText(heldGal + a.gallons),
    volumeGalIn: galText(heldGal + a.gallons),
    notes: [a.held.notes, a.notes].filter(Boolean).join("\n") || null,
    fromFillId: part.id,
    createdByUserId: a.by,
  }).returning();
  return on;
}

/** The gallons a fill took in as it carried on (joinBrite): its parent, when that is an "added" row in the same tank. */
async function addedInto(tx: Tx, fill: VesselFill): Promise<VesselFill | null> {
  if (!fill.fromFillId) return null;
  const [part] = await tx.select().from(vesselFills).where(eq(vesselFills.id, fill.fromFillId));
  return part && part.outcome === "added" && part.vesselId === fill.vesselId ? part : null;
}

/** The fill that was in the brite when those gallons were added: the two closed at the same instant, in the same tank. */
async function carriedWith(tx: Tx, added: VesselFill): Promise<VesselFill | null> {
  if (!added.emptiedAt) return null;
  const [held] = await tx.select().from(vesselFills)
    .where(and(eq(vesselFills.vesselId, added.vesselId), eq(vesselFills.outcome, "carried"), eq(vesselFills.emptiedAt, added.emptiedAt)));
  return held ?? null;
}

/**
 * A "carried" fill and the fills that carry on from it, through however many additions
 * since, oldest first and ending with the one still in the tank; null once that has left
 * the tank.
 */
async function carriedChain(tx: Tx, carried: VesselFill): Promise<VesselFill[] | null> {
  const [open] = await openFillsIn(tx, carried.vesselId);
  const chain: VesselFill[] = [];
  let cur: VesselFill | null = open ?? null;
  for (let i = 0; cur && i < 100; i++) {
    chain.push(cur);
    if (cur.id === carried.id) return chain.reverse();
    const part: VesselFill | null = await addedInto(tx, cur);
    cur = part ? await carriedWith(tx, part) : null;
  }
  return null;
}

/**
 * "Entered by mistake" on gallons that came out of a batch: they go back into it. `part`
 * is the fill being taken off the map, or the gallons added to a brite that are being taken
 * back out of it. `cantGoBack` words the refusal when the batch's own tank has another
 * batch in it by now. A batch that has since been packaged or dumped takes nothing back.
 *
 * `noRoom` words the other refusal: the tank the gallons would go back into has no room
 * for them (review, 2026-12-24). Kegs filled out of a brite and removed after more of the
 * flavor had gone into it, or after its gallons had been corrected upwards, went back on top
 * of a full tank: 340.7 gal on the map in a 310 gal brite. A tank takes back what fits, by
 * the rule a move into it goes by (moveFill), and no more.
 *
 * The same holds for a batch going back into the empty tank a move had closed it in, where
 * that is more than the tank held when it closed (second review, 2026-12-24; `emptyTank`).
 * `held` is then 0 and `back` is all the tank would hold.
 */
type NoRoom = (homeName: string, a: { capacity: number; held: number; back: number; emptyTank?: boolean }) => string;
/** Refuse gallons going back into a tank that can't hold them with what it has. The fridge has no size. */
async function mustFitBackIn(tx: Tx, vesselId: string, heldGal: number, backGal: number, noRoom: NoRoom, emptyTank = false): Promise<void> {
  const [home] = await tx.select().from(vessels).where(eq(vessels.id, vesselId));
  const capacity = home && home.kind !== "fridge" ? num(home.capacityGal) : null;
  if (home && capacity && heldGal + backGal > capacity + REMAINDER_GALLONS) {
    throw new HttpError(409, noRoom(home.name, { capacity, held: heldGal, back: backGal, ...(emptyTank ? { emptyTank } : {}) }));
  }
}

async function putBack(tx: Tx, part: VesselFill, cantGoBack: (homeName: string) => string, noRoom: NoRoom): Promise<void> {
  if (!part.fromFillId) return;
  const [source] = await tx.select().from(vesselFills).where(eq(vesselFills.id, part.fromFillId));
  if (!source) return;
  const now = new Date();
  const back = fillGallons(part);
  const asSource = (gallons: number) => (source.kegs !== null
    ? { kegs: Math.round(gallons / kegGallons(sizeOf(source))) }
    : { volumeGal: galText(gallons) });
  const asSourceIn = (gallons: number) => (source.kegs !== null
    ? { kegsIn: Math.round(gallons / kegGallons(sizeOf(source))) }
    : { volumeGalIn: galText(gallons) });
  if (source.emptiedAt && source.outcome === "moved") {
    // The batch goes back where it was, so that tank has to be free to take it: a
    // tank holds one batch at a time, and a second one put back beside what was
    // brewed into it since would be on the books and not on the map (review, 2026-11-30).
    const [home] = await tx.select().from(vessels).where(eq(vessels.id, source.vesselId));
    if (home && home.kind !== "fridge" && (await openFillsIn(tx, home.id)).length) throw new HttpError(409, cantGoBack(home.name));
    // How much is back in it is read off the batch's own books (shared/tank-map.ts
    // gallonsBackInTank): everything that came out of it, into another vessel or
    // where it stood, against what went in and what it held when it closed.
    const taken = await tx.select().from(vesselFills).where(eq(vesselFills.fromFillId, source.id));
    const held = fillGallons(source);
    const { gallons: reopened, overBooks } = gallonsBackInTank(
      {
        heldGal: held,
        wentInGal: gallonsIn(source),
        leftHereGal: taken.filter((c) => c.vesselId === source.vesselId).reduce((s, c) => s + gallonsIn(c), 0),
      },
      taken
        .filter((c) => c.vesselId !== source.vesselId)
        .map((c) => ({ id: c.id, vesselId: c.vesselId, kegSize: c.kegs !== null ? sizeOf(c) : null, gallons: gallonsIn(c) })),
      part.id,
      back,
    );
    // The tank is empty and takes its batch back. Up to what it held when the move closed
    // it, that is what the map showed before the move, and nothing is asked. More than
    // that comes from the fill being removed: its kegs or gallons were corrected upwards
    // after they left the tank, past what the batch's own books account for, and the tank
    // then gets the fill's figure. That has to fit, like any gallons going back into a
    // tank (review, 2026-12-24: a 310 gal tank, 1 half-barrel kegged and then the other
    // 19, the 19 corrected to 21 and removed, was back on the map holding 325.5 gal).
    if (reopened > held + 0.005) await mustFitBackIn(tx, source.vesselId, 0, reopened, noRoom, true);
    // Where that is what it held, the fill keeps its figure as it stands. Gallons
    // over its books go onto what went into it too, as a correction does.
    await tx.update(vesselFills)
      .set({
        emptiedAt: null,
        outcome: null,
        updatedAt: now,
        ...(Math.abs(reopened - held) >= 0.005 ? asSource(reopened) : {}),
        ...(overBooks >= 0.005 ? asSourceIn(gallonsIn(source) + overBooks) : {}),
      })
      .where(eq(vesselFills.id, source.id));
  } else if (!source.emptiedAt) {
    await mustFitBackIn(tx, source.vesselId, fillGallons(source), back, noRoom);
    await tx.update(vesselFills)
      .set({ ...asSource(fillGallons(source) + back), updatedAt: now })
      .where(eq(vesselFills.id, source.id));
  } else if (source.outcome === "carried") {
    // The brite it came out of has had more added since, so its fill carries on as another
    // one. The gallons go back into that, while it is still in the tank, and onto what each
    // fill on the way to it held, so taking an addition back out afterwards leaves them in
    // the brite. They were part of what went into the fill they came out of, and of none
    // after it: those take them onto that figure as well.
    const chain = (await carriedChain(tx, source)) ?? [];
    // What is in the tank now is the last of them, and it has to have the room.
    const inTank = chain[chain.length - 1];
    if (inTank) await mustFitBackIn(tx, inTank.vesselId, fillGallons(inTank), back, noRoom);
    for (const f of chain) {
      await tx.update(vesselFills)
        .set({ volumeGal: galText(fillGallons(f) + back), ...(f.id === source.id ? {} : { volumeGalIn: galText(gallonsIn(f) + back) }), updatedAt: now })
        .where(eq(vesselFills.id, f.id));
    }
  }
}

/**
 * Fermenter to brite, tank to fridge: the batch moves on. Into the fridge it arrives as
 * half-barrels, sixtels or both, each its own group of kegs. Into a brite that already
 * holds the same flavor it goes in with what is there (joinBrite).
 */
export async function moveFill(tx: Tx, fillId: string, body: MoveInput, by: string | null) {
  await lockTankMap(tx);
  const [source] = await tx.select().from(vesselFills).where(eq(vesselFills.id, fillId));
  if (!source) throw new HttpError(404, "No such fill");
  if (source.emptiedAt) throw new HttpError(409, "That batch has already left its vessel. Reload the map.");
  const [from] = await tx.select().from(vessels).where(eq(vessels.id, source.vesselId));
  const [to] = await tx.select().from(vessels).where(eq(vessels.id, body.toVesselId));
  if (!to || !to.isActive) throw new HttpError(404, "No such vessel");
  if (to.id === source.vesselId) throw new HttpError(400, "That's where it already is.");
  const toKind = to.kind as VesselKind;
  // A tank holds one fill at a time. A brite that already holds this flavor takes more of
  // it; a fermenter, or a brite holding another flavor, has to be empty first.
  const inTo = toKind === "fridge" ? null : (await openFillsIn(tx, to.id))[0] ?? null;
  if (inTo && toKind !== "brite") throw new HttpError(409, `${to.name} isn't empty. Move or empty what's in it first.`);
  if (inTo && inTo.flavorId !== source.flavorId) {
    const [holds] = await tx.select({ name: flavors.name }).from(flavors).where(eq(flavors.id, inTo.flavorId));
    throw new HttpError(409, `${to.name} holds ${holds?.name ?? "another flavor"}. Only more of that can go in with it.`);
  }
  const movedAt = body.movedAt ?? new Date();
  const have = fillGallons(source);
  let movedGal: number;
  const arriving: { volumeGal: string | null; kegs: number | null; kegSize: KegSize | null }[] = [];
  if (toKind === "fridge") {
    let halves = body.kegs ?? 0;
    const sixths = body.sixtels ?? 0;
    // Nothing said at all: as many half-barrels as it fills.
    if (body.kegs == null && body.sixtels == null) halves = Math.max(1, Math.floor(have / KEG_GALLONS.half + 1e-9));
    if (!(halves > 0 || sixths > 0)) throw new HttpError(400, "How many kegs were filled?");
    movedGal = halves * KEG_GALLONS.half + sixths * KEG_GALLONS.sixth;
    if (halves > 0) arriving.push({ volumeGal: null, kegs: halves, kegSize: "half" });
    if (sixths > 0) arriving.push({ volumeGal: null, kegs: sixths, kegSize: "sixth" });
  } else {
    const volume = body.volumeGal ?? have;
    if (!(volume > 0)) throw new HttpError(400, "How many gallons moved?");
    const cap = num(to.capacityGal);
    // What is already in the brite takes up its share of the room.
    const held = inTo ? fillGallons(inTo) : 0;
    if (cap && held + volume > cap + REMAINDER_GALLONS) {
      throw new HttpError(400, inTo
        ? `${to.name} holds ${fmtGal(cap)} gal and has ${fmtGal(held)} gal in it, so ${fmtGal(Math.max(0, cap - held))} gal more fits.`
        : `${to.name} holds ${fmtGal(cap)} gal.`);
    }
    movedGal = volume;
    arriving.push({ volumeGal: galText(volume), kegs: null, kegSize: null });
  }
  if (have > 0 && movedGal > have + REMAINDER_GALLONS) {
    throw new HttpError(400, `${from?.name ?? "That vessel"} only has ${fmtGal(have)} gal in it.`);
  }
  const remaining = have - movedGal;
  const now = new Date();
  // Into a brite holding this flavor it goes in with that, and the fill that carries on is the one made.
  const created = inTo ? [await joinBrite(tx, { brite: to, held: inTo, from: source, gallons: movedGal, at: movedAt, notes: body.notes ?? null, by })]
  : await tx.insert(vesselFills).values(arriving.map((a) => ({
    vesselId: to.id,
    flavorId: source.flavorId,
    filledAt: movedAt,
    brewedAt: source.brewedAt ?? source.filledAt,
    volumeGal: a.volumeGal,
    kegs: a.kegs,
    kegSize: a.kegSize,
    volumeGalIn: a.volumeGal,
    kegsIn: a.kegs,
    notes: body.notes ?? null,
    fromFillId: source.id,
    createdByUserId: by,
  }))).returning();
  // What is left stays the batch it was unless the staff said the tank is now
  // something else (holding starter, to be cleaned, clean): then the batch ends here.
  const keepsBatch = body.leaves === undefined || body.leaves === "batch";
  let closed = false;
  if (have > 0 && remaining > REMAINDER_GALLONS && keepsBatch) {
    // Part of it moved; the rest stays where it was.
    await tx.update(vesselFills)
      .set(source.kegs !== null
        ? { kegs: Math.round(remaining / kegGallons(sizeOf(source))), updatedAt: now }
        : { volumeGal: galText(remaining), updatedAt: now })
      .where(eq(vesselFills.id, source.id));
  } else {
    closed = true;
    await tx.update(vesselFills).set({ emptiedAt: movedAt, outcome: "moved", updatedAt: now }).where(eq(vesselFills.id, source.id));
    if (from && from.kind !== "fridge") await leaveTank(tx, from.id, body.leaves, source.flavorId, movedAt, remaining);
  }
  // `joinedGal`: the gallons the brite already held that these went in with; null into an empty vessel.
  return { created, closed, movedGal, remaining: Math.max(0, remaining), toName: to.name, fromName: from?.name ?? "", joinedGal: inTo ? fillGallons(inTo) : null };
}

/** Packaged, kegs out, dumped: the batch (or part of it) is gone. Or, with "starter", it stays as the tank's starter. */
export async function emptyFill(tx: Tx, fillId: string, body: EmptyInput, by: string | null) {
  await lockTankMap(tx);
  const [fill] = await tx.select().from(vesselFills).where(eq(vesselFills.id, fillId));
  if (!fill) throw new HttpError(404, "No such fill");
  if (fill.emptiedAt) throw new HttpError(409, "That batch has already left its vessel. Reload the map.");
  const emptiedAt = body.emptiedAt ?? new Date();
  const now = new Date();
  const [vessel] = await tx.select().from(vessels).where(eq(vessels.id, fill.vesselId));
  // The tank this is in; the fridge has no status.
  const tank = vessel && vessel.kind !== "fridge" ? vessel : null;
  const have = num(fill.volumeGal);
  if (body.outcome === "starter") {
    // Nothing leaves: what is in the tank is its starter from here on, and the batch ends.
    if (!tank) throw new HttpError(400, "Only a tank holds starter.");
    await tx.update(vesselFills).set({ emptiedAt, outcome: "starter", updatedAt: now }).where(eq(vesselFills.id, fill.id));
    await leaveTank(tx, tank.id, "starter", fill.flavorId, emptiedAt, have);
    return { closed: true };
  }
  // What is left stays the batch it was unless the staff said the tank is now something else.
  const leaves = tank ? body.leaves : undefined;
  const keepsBatch = leaves === undefined || leaves === "batch";
  const partialKegs = fill.kegs !== null && body.kegs !== undefined && body.kegs !== null && body.kegs < fill.kegs ? body.kegs : null;
  const partialGal = have !== null && body.volumeGal !== undefined && body.volumeGal !== null && body.volumeGal < have - REMAINDER_GALLONS ? body.volumeGal : null;
  if ((partialKegs !== null || partialGal !== null) && keepsBatch) {
    if (partialKegs !== null && !(partialKegs > 0)) throw new HttpError(400, "How many kegs went out?");
    if (partialGal !== null && !(partialGal > 0)) throw new HttpError(400, "How many gallons went out?");
    // The part that left becomes its own closed fill, so the history has it; the rest stays.
    await tx.insert(vesselFills).values({
      vesselId: fill.vesselId,
      flavorId: fill.flavorId,
      filledAt: fill.filledAt,
      brewedAt: fill.brewedAt,
      volumeGal: partialGal !== null ? galText(partialGal) : null,
      kegs: partialKegs,
      kegSize: fill.kegSize,
      volumeGalIn: partialGal !== null ? galText(partialGal) : null,
      kegsIn: partialKegs,
      notes: body.notes ?? null,
      emptiedAt,
      outcome: body.outcome,
      fromFillId: fill.id,
      createdByUserId: by,
    });
    await tx.update(vesselFills)
      .set(partialKegs !== null
        ? { kegs: (fill.kegs ?? 0) - partialKegs, updatedAt: now }
        : { volumeGal: galText((have ?? 0) - (partialGal ?? 0)), updatedAt: now })
      .where(eq(vesselFills.id, fill.id));
    return { closed: false };
  }
  if (partialGal !== null && !(partialGal > 0)) throw new HttpError(400, "How many gallons went out?");
  await tx.update(vesselFills).set({
    emptiedAt,
    outcome: body.outcome,
    // The batch ends at what came out; what stayed behind is the tank's status now.
    ...(partialGal !== null ? { volumeGal: galText(partialGal) } : {}),
    notes: body.notes ? (fill.notes ? `${fill.notes}\n${body.notes}` : body.notes) : fill.notes,
    updatedAt: now,
  }).where(eq(vesselFills.id, fill.id));
  if (tank) await leaveTank(tx, tank.id, leaves, fill.flavorId, emptiedAt, partialGal !== null && have !== null ? have - partialGal : null);
  return { closed: true };
}

/** Kegs leave one of the fridge's groups: some of them, recorded as their own closed fill, or all of them. */
export async function takeKegs(tx: Tx, fill: VesselFill, used: number, at: Date, outcome: FillOutcome, notes: string | null, by: string | null) {
  const now = new Date();
  const haveKegs = fill.kegs ?? 0;
  if (used < haveKegs) {
    await tx.insert(vesselFills).values({
      vesselId: fill.vesselId,
      flavorId: fill.flavorId,
      filledAt: fill.filledAt,
      brewedAt: fill.brewedAt,
      volumeGal: null,
      kegs: used,
      kegSize: fill.kegSize,
      volumeGalIn: null,
      kegsIn: used,
      notes,
      emptiedAt: at,
      outcome,
      fromFillId: fill.id,
      createdByUserId: by,
    });
    await tx.update(vesselFills).set({ kegs: haveKegs - used, updatedAt: now }).where(eq(vesselFills.id, fill.id));
  } else {
    await tx.update(vesselFills).set({
      emptiedAt: at,
      outcome,
      notes: notes ? (fill.notes ? `${fill.notes}\n${notes}` : notes) : fill.notes,
      updatedAt: now,
    }).where(eq(vesselFills.id, fill.id));
  }
}

export type RecipeKind = "brew" | "can" | "keg";
type RecipeRow = { id: string; title: string; unit: string; createdAt: Date | null; container: string | null; flavorId: string | null };
/** Which stage a recipe is, read the way the inventory reads it: its name's prefix, its unit, the product it stocks. */
export function recipeKind(r: Pick<RecipeRow, "title" | "unit" | "container">): RecipeKind | null {
  if (/^brew\b/i.test(r.title) || /^gal/i.test(r.unit)) return "brew";
  if (/^can\b/i.test(r.title) || r.container === "can-case") return "can";
  if (/^keg\b/i.test(r.title) || r.container === "keg-sixth") return "keg";
  return null;
}
/** Every active recipe that belongs to a flavor (or to one flavor), with the product it stocks. */
export async function flavorRecipes(q: Querier, flavorId?: string): Promise<RecipeRow[]> {
  return q
    .select({ id: processes.id, title: processes.title, unit: processes.unit, createdAt: processes.createdAt, container: products.container, flavorId: processes.flavorId })
    .from(processes)
    .leftJoin(products, eq(products.id, processes.finishedProductId))
    .where(and(isNull(processes.deletedAt), eq(processes.isActive, true), flavorId ? eq(processes.flavorId, flavorId) : sql`${processes.flavorId} IS NOT NULL`));
}
/** The recipe a flavor's brew, canning or kegging is logged against: the newest active one of that stage. */
export async function findRecipe(q: Querier, flavorId: string, kind: RecipeKind) {
  const rows = (await flavorRecipes(q, flavorId)).filter((r) => recipeKind(r) === kind);
  return rows.sort((a, b) => +new Date(b.createdAt ?? 0) - +new Date(a.createdAt ?? 0))[0] ?? null;
}

/** A production carries the brewery's calendar day as UTC midnight, the way the Productions page stores the day typed. */
const productionDay = (at: Date) => new Date(`${formatInTimeZone(at, PICKUP_POLICY.timezone, "yyyy-MM-dd")}T00:00:00.000Z`);

/**
 * Log a production in the inventory for what was just done on the floor: it draws the
 * recipe's materials and adds the finished stock, in the caller's transaction. A flavor
 * without a recipe for that stage logs nothing, and the caller is told so.
 */
export async function logProduction(tx: Tx, flavorId: string, kind: RecipeKind, units: number, at: Date, notes: string) {
  const recipe = await findRecipe(tx, flavorId, kind);
  if (!recipe || !(units > 0)) return { productionId: null as string | null, recipeTitle: null as string | null };
  const created = await storage.createProduction({ processId: recipe.id, units: String(units), date: productionDay(at), notes }, tx);
  return { productionId: created.id as string | null, recipeTitle: recipe.title as string | null };
}

/**
 * Kegs leave the fridge for sale stock (owner, 2026-11-22: sixtels are what is sold, and
 * "sometimes, we have to take 1/6 from the 1/2 in the fridge for sale"): sixtels as they
 * are, half-barrels as the sixtels filled from them. The Keg production adds the stock.
 */
export async function kegsToSale(tx: Tx, fillId: string, body: ToSaleInput, by: string | null) {
  await lockTankMap(tx);
  const [fill] = await tx.select().from(vesselFills).where(eq(vesselFills.id, fillId));
  if (!fill) throw new HttpError(404, "No such fill");
  if (fill.emptiedAt) throw new HttpError(409, "Those kegs have already left. Reload the map.");
  if (fill.kegs === null) throw new HttpError(400, "Only kegs in the fridge go to sale stock this way.");
  const size = sizeOf(fill);
  const used = body.kegs;
  if (!(used > 0)) throw new HttpError(400, "How many kegs?");
  if (used > fill.kegs) throw new HttpError(400, `Only ${kegCountWord(fill.kegs, size)} here.`);
  const made = size === "sixth" ? used : body.sixtels ?? used * SIXTELS_PER_HALF_BARREL;
  if (size === "half" && made > used * SIXTELS_PER_HALF_BARREL) throw new HttpError(400, "A half-barrel fills three sixtels.");
  if (!(made > 0)) throw new HttpError(400, "How many sixtels went to sale stock?");
  const at = body.at ?? new Date();
  await takeKegs(tx, fill, used, at, "sale", body.notes ?? null, by);
  const logged = await logProduction(tx, fill.flavorId, "keg", made, at, "Sixtels from the fridge to sale stock");
  return { sixtels: made, ...logged };
}

export function registerTankMapRoutes(
  app: Express,
  deps: { isAuthenticated: Middleware; isStaffOrAdmin: Middleware; isAdmin: Middleware },
) {
  const { isAuthenticated, isStaffOrAdmin, isAdmin } = deps;

  app.get("/api/tank-map", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      const [allVessels, flavorRows, openFills, recentFills, links, planSettings] = await Promise.all([
        db.select().from(vessels).orderBy(asc(vessels.displayOrder), asc(vessels.name)),
        db.select({ id: flavors.id, name: flavors.name, isActive: flavors.isActive }).from(flavors).orderBy(asc(flavors.displayOrder), asc(flavors.name)),
        db.select().from(vesselFills).where(isNull(vesselFills.emptiedAt)).orderBy(asc(vesselFills.filledAt)),
        // Enough history for the Recent list and for "what went in last time" in each vessel.
        db.select().from(vesselFills)
          .orderBy(desc(sql`greatest(${vesselFills.filledAt}, coalesce(${vesselFills.emptiedAt}, ${vesselFills.filledAt}))`))
          .limit(120),
        // Where every fill came from: a batch's readings follow it from tank to tank. And what
        // each tank has held, for its batches since it was cleaned.
        db.select({
          id: vesselFills.id, fromFillId: vesselFills.fromFillId, vesselId: vesselFills.vesselId,
          flavorId: vesselFills.flavorId, filledAt: vesselFills.filledAt, emptiedAt: vesselFills.emptiedAt,
          // For what was added to a brite that already held the flavor (joinBrite).
          outcome: vesselFills.outcome, volumeGalIn: vesselFills.volumeGalIn, brewedAt: vesselFills.brewedAt,
        }).from(vesselFills),
        // How often a fermenter is cleaned is one of the production plan's settings.
        db.select({ settings: productionPlanSettings.settings }).from(productionPlanSettings).limit(1),
      ]);
      // Gallons added to what a brite held are part of the batch that was there, not a batch
      // of their own, whatever day they are dated.
      const spans = fillSpansByVessel(links.filter((l) => l.outcome !== "added"));
      const vesselName = new Map(allVessels.map((v) => [v.id, v.name]));
      const flavorName = new Map(flavorRows.map((f) => [f.id, f.name]));
      const link = new Map(links.map((l) => [l.id, l]));
      const vesselOfFill = (fillId: string | null) => (fillId ? vesselName.get(link.get(fillId)?.vesselId ?? "") ?? null : null);
      // More added to a brite that already held the flavor (joinBrite). The fill that carries
      // on comes out of the "added" row; the fill that was there is the one that closed in
      // that tank at that instant, which nothing else did.
      const pairKey = (l: { vesselId: string; emptiedAt: Date | string | null }) => `${l.vesselId}|${l.emptiedAt ? +new Date(l.emptiedAt) : ""}`;
      const carriedAt = new Map(links.filter((l) => l.outcome === "carried").map((l) => [pairKey(l), l]));
      /** The gallons a fill took in as it carried on: its parent, when that is an "added" row in the same tank. */
      const addedInto = (f: { fromFillId: string | null; vesselId: string }) => {
        const part = f.fromFillId ? link.get(f.fromFillId) : undefined;
        return part && part.outcome === "added" && part.vesselId === f.vesselId ? part : undefined;
      };
      /**
       * What has been added to a brite's fill since the first of it went in, oldest first,
       * and that first fill: the fill itself where nothing has been added.
       */
      const additions = (f: { id: string; fromFillId: string | null; vesselId: string }) => {
        const added: TankMapFill["added"] = [];
        let first: { id: string; fromFillId: string | null; vesselId: string } = f;
        const seen = new Set<string>();
        while (!seen.has(first.id)) {
          seen.add(first.id);
          const part = addedInto(first);
          const held = part && carriedAt.get(pairKey(part));
          if (!part || !held) break;
          added.unshift({ id: part.id, gallons: num(part.volumeGalIn) ?? 0, at: iso(part.emptiedAt)!, fromVesselName: vesselOfFill(part.fromFillId), brewedAt: iso(part.brewedAt) });
          first = held;
        }
        return { added, first };
      };
      /**
       * The fill and every fill it came out of. Where more was added to a brite on the way,
       * the fill that was there is part of it too, with its own readings and those of the
       * fills it came out of.
       */
      const lineage = (id: string) => {
        const out: string[] = [];
        const seen = new Set<string>();
        const walk = (start: string | null) => {
          let cur = start;
          while (cur && !seen.has(cur)) {
            seen.add(cur);
            out.push(cur);
            const row = link.get(cur);
            const held = row?.outcome === "added" ? carriedAt.get(pairKey(row)) : undefined;
            if (held) walk(held.id);
            cur = row?.fromFillId ?? null;
          }
        };
        walk(id);
        return out;
      };
      const lineageOf = new Map(openFills.map((f) => [f.id, lineage(f.id)]));
      const readingFillIds = Array.from(new Set(Array.from(lineageOf.values()).flatMap((ids) => ids)));
      const readingRows = readingFillIds.length
        ? await db
          .select({
            id: vesselFillReadings.id, fillId: vesselFillReadings.fillId, takenAt: vesselFillReadings.takenAt,
            ph: vesselFillReadings.ph, sugarGl: vesselFillReadings.sugarGl, note: vesselFillReadings.note,
            firstName: users.firstName, username: users.username,
          })
          .from(vesselFillReadings)
          .leftJoin(users, eq(users.id, vesselFillReadings.createdByUserId))
          .where(inArray(vesselFillReadings.fillId, readingFillIds))
          .orderBy(asc(vesselFillReadings.takenAt))
        : [];
      const readingsByFill = new Map<string, TankReading[]>();
      for (const r of readingRows) {
        const list = readingsByFill.get(r.fillId) ?? [];
        list.push({
          id: r.id, fillId: r.fillId, vesselName: vesselOfFill(r.fillId) ?? "?", takenAt: iso(r.takenAt)!,
          ph: num(r.ph), sugarGl: num(r.sugarGl), note: r.note, byName: r.firstName || r.username || null,
        });
        readingsByFill.set(r.fillId, list);
      }
      const readingsFor = (fillId: string) =>
        (lineageOf.get(fillId) ?? []).flatMap((id) => readingsByFill.get(id) ?? []).sort((a, b) => a.takenAt.localeCompare(b.takenAt));
      const shape = (f: VesselFill, onMap: boolean, joined = additions(f)): TankMapFill => ({
        id: f.id,
        vesselId: f.vesselId,
        vesselName: vesselName.get(f.vesselId) ?? "?",
        flavorId: f.flavorId,
        flavorName: flavorName.get(f.flavorId) ?? "Unknown flavor",
        filledAt: iso(f.filledAt)!,
        brewedAt: iso(f.brewedAt),
        volumeGal: num(f.volumeGal),
        kegs: f.kegs,
        volumeGalIn: num(f.volumeGalIn) ?? num(f.volumeGal),
        kegsIn: f.kegsIn ?? f.kegs,
        kegSize: f.kegs !== null ? sizeOf(f) : null,
        notes: f.notes,
        emptiedAt: iso(f.emptiedAt),
        outcome: (f.outcome as FillOutcome | null) ?? null,
        fromFillId: f.fromFillId,
        // A brite that has had more added came, first, from where its first fill did.
        fromVesselName: vesselOfFill(joined.first.fromFillId),
        added: joined.added,
        readings: onMap ? readingsFor(f.id) : [],
      });
      const data: TankMapData = {
        vessels: allVessels
          .filter((v) => v.isActive)
          .map((v) => ({
            id: v.id,
            name: v.name,
            kind: v.kind as VesselKind,
            capacityGal: num(v.capacityGal),
            shape: v.kind === "fridge" ? null : (v.shape as VesselShape | null) ?? defaultVesselShape(v.kind as VesselKind, num(v.capacityGal)),
            displayOrder: v.displayOrder,
            notes: v.notes,
            status: v.kind === "fridge" ? null : (v.status as VesselStatus | null) ?? null,
            starterFlavorId: v.kind !== "fridge" && v.status === "starter" ? v.starterFlavorId : null,
            starterFlavorName: v.kind !== "fridge" && v.status === "starter" && v.starterFlavorId ? flavorName.get(v.starterFlavorId) ?? null : null,
            starterGal: v.kind !== "fridge" && v.status === "starter" ? num(v.starterGal) : null,
            statusAt: v.kind === "fridge" ? null : iso(v.statusAt),
            cleanedAt: v.kind === "fridge" ? null : iso(v.cleanedAt),
            sinceCleaning: v.kind === "fridge" ? null : tankCleanCount({
              status: v.status,
              cleanedMs: v.cleanedAt ? +new Date(v.cleanedAt) : null,
              statusMs: v.statusAt ? +new Date(v.statusAt) : null,
              holding: openFills.some((f) => f.vesselId === v.id),
            }, spans.get(v.id) ?? []),
            fills: openFills.filter((f) => f.vesselId === v.id).map((f) => shape(f, true)),
          })),
        cleanEvery: withDefaults(planSettings[0]?.settings).cleanEvery,
        flavors: flavorRows,
        recent: recentFills.map((f) => shape(f, false)),
      };
      res.json(data);
    } catch (e) {
      sendError(res, e, "Couldn't load the tank map");
    }
  });

  // Something went into a vessel.
  app.post("/api/tank-map/vessels/:id/fills", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    const parsed = fillInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    try {
      const row = await db.transaction((tx) => fillVessel(tx, req.params.id, parsed.data, actingUserId(req)));
      res.status(201).json({ id: row.id });
    } catch (e) {
      sendError(res, e, "Couldn't record the fill");
    }
  });

  // Correct what was typed about something still in its vessel.
  app.patch("/api/tank-map/fills/:id", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    const parsed = fillUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    const body = parsed.data;
    try {
      // Read and written under the lock: the amount typed is set against what the fill
      // holds, and kegs can be leaving it at the same moment.
      await db.transaction(async (tx) => {
        await lockTankMap(tx);
        const [fill] = await tx.select().from(vesselFills).where(eq(vesselFills.id, req.params.id));
        if (!fill) throw new HttpError(404, "No such fill");
        if (fill.emptiedAt) throw new HttpError(409, "That batch has already left its vessel.");
        const [vessel] = await tx.select().from(vessels).where(eq(vessels.id, fill.vesselId));
        const kind = (vessel?.kind ?? "fermenter") as VesselKind;
        if (body.flavorId) {
          const [flavor] = await tx.select({ id: flavors.id }).from(flavors).where(eq(flavors.id, body.flavorId));
          if (!flavor) throw new HttpError(400, "Pick a flavor");
        }
        const patch: Partial<typeof vesselFills.$inferInsert> = { updatedAt: new Date() };
        if (body.flavorId) patch.flavorId = body.flavorId;
        if (body.filledAt) patch.filledAt = body.filledAt;
        if ("brewedAt" in body) patch.brewedAt = kind === "fermenter" ? null : body.brewedAt ?? null;
        if ("notes" in body) patch.notes = body.notes ?? null;
        // A corrected amount moves the "as it went in" figure by the same difference, so a
        // batch that already lost a part keeps that part in its history.
        if (kind === "fridge") {
          if (body.kegs !== undefined && body.kegs !== null) {
            if (!(body.kegs > 0)) throw new HttpError(400, "How many kegs are in there?");
            patch.kegs = body.kegs;
            patch.kegsIn = (fill.kegsIn ?? fill.kegs ?? 0) + (body.kegs - (fill.kegs ?? 0));
          }
          if (body.kegSize) patch.kegSize = body.kegSize;
        } else if (body.volumeGal !== undefined && body.volumeGal !== null) {
          if (!(body.volumeGal > 0)) throw new HttpError(400, "How many gallons are in there?");
          patch.volumeGal = galText(body.volumeGal);
          patch.volumeGalIn = galText((num(fill.volumeGalIn) ?? num(fill.volumeGal) ?? 0) + (body.volumeGal - (num(fill.volumeGal) ?? 0)));
        }
        await tx.update(vesselFills).set(patch).where(eq(vesselFills.id, fill.id));
      });
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't save the change");
    }
  });

  // Fermenter to brite, tank to fridge: the batch moves on.
  app.post("/api/tank-map/fills/:id/move", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    const parsed = moveInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    try {
      await db.transaction((tx) => moveFill(tx, req.params.id, parsed.data, actingUserId(req)));
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't record the move");
    }
  });

  // Packaged, kegs out, dumped: the batch (or part of it) is gone.
  app.post("/api/tank-map/fills/:id/empty", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    const parsed = emptyInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    try {
      await db.transaction((tx) => emptyFill(tx, req.params.id, parsed.data, actingUserId(req)));
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't record it");
    }
  });

  // Kegs leave the fridge for sale stock, as sixtels; the inventory gains them.
  app.post("/api/tank-map/fills/:id/to-sale", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    const parsed = toSaleInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    try {
      const out = await db.transaction((tx) => kegsToSale(tx, req.params.id, parsed.data, actingUserId(req)));
      res.json({ ok: true, ...out });
      void checkMaterialStockAlerts();
    } catch (e) {
      sendError(res, e, "Couldn't move the kegs to sale stock");
    }
  });

  // Entered by mistake: take an open fill off the map. If it came from a move, the
  // batch goes back where it was.
  app.delete("/api/tank-map/fills/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      await db.transaction(async (tx) => {
        await lockTankMap(tx);
        const [fill] = await tx.select().from(vesselFills).where(eq(vesselFills.id, req.params.id));
        if (!fill) throw new HttpError(404, "No such fill");
        if (fill.emptiedAt) throw new HttpError(409, "Only what is still in a vessel can be removed.");
        const children = await tx.select({ id: vesselFills.id }).from(vesselFills).where(eq(vesselFills.fromFillId, fill.id));
        if (children.length) throw new HttpError(409, "Part of this batch has already moved on or been packaged. Remove that first.");
        const added = await addedInto(tx, fill);
        if (added) {
          // More of the flavor was added to what this brite held (joinBrite), and that is the
          // last thing recorded here, so that is what gets taken back: the gallons that came
          // in go back to the batch they came out of, and the brite holds again the fill it
          // held, as it was. A correction made to the two together since isn't either one's,
          // and goes with the fill it was made on.
          const held = await carriedWith(tx, added);
          if (!held) throw new HttpError(409, "The record of what this tank held before more was added is missing, so the addition can't be taken back out here. Correct the gallons with Edit instead.");
          const [tank] = await tx.select({ name: vessels.name }).from(vessels).where(eq(vessels.id, fill.vesselId));
          await putBack(tx, added, (home) =>
            `${home} has another batch in it now, so the ${fmtGal(fillGallons(added))} gal added to ${tank?.name ?? "this tank"} can't go back there. Move what is in ${home} first.`,
          (home, a) => (a.emptyTank
            ? `${home} holds ${fmtGal(a.capacity)} gal, so the ${fmtGal(a.back)} gal this would put back in it don't fit. Correct the gallons in ${tank?.name ?? "this tank"} with Edit instead.`
            : `${home} holds ${fmtGal(a.capacity)} gal and has ${fmtGal(a.held)} gal in it, so the ${fmtGal(a.back)} gal added to ${tank?.name ?? "this tank"} can't go back into it. Correct the gallons in ${home} first.`));
          // Readings taken since are of what the brite holds, and that is still in it: they
          // stay with it (a reading goes when its fill does, which this one does).
          await tx.update(vesselFillReadings).set({ fillId: held.id }).where(eq(vesselFillReadings.fillId, fill.id));
          // The fill that carried on first: it names the added gallons as what it came out of.
          await tx.delete(vesselFills).where(eq(vesselFills.id, fill.id));
          await tx.delete(vesselFills).where(eq(vesselFills.id, added.id));
          await tx.update(vesselFills).set({ emptiedAt: null, outcome: null, updatedAt: new Date() }).where(eq(vesselFills.id, held.id));
          return;
        }
        await putBack(tx, fill, (home) => `${home} has another batch in it now, so this one can't go back there. Empty it here instead, or move what is in ${home} first.`,
          (home, a) => (a.emptyTank
            ? `${home} holds ${fmtGal(a.capacity)} gal, so the ${fmtGal(a.back)} gal this would put back in it don't fit. Correct the amount here first, or empty this here instead.`
            : `${home} holds ${fmtGal(a.capacity)} gal and has ${fmtGal(a.held)} gal in it, so the ${fmtGal(a.back)} gal here can't go back into it. Empty this here instead, or correct the gallons in ${home} first.`));
        await tx.delete(vesselFills).where(eq(vesselFills.id, fill.id));
      });
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't remove it");
    }
  });

  // A reading on a batch: pH, sugar, or both. An admin takes and removes them: a reading
  // is not what is in a tank, which is what the owner gave back to staff on 2026-12-14.
  app.post("/api/tank-map/fills/:id/readings", isAuthenticated, isAdmin, async (req: any, res) => {
    const parsed = readingInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    const body = parsed.data;
    try {
      const [fill] = await db.select({ id: vesselFills.id }).from(vesselFills).where(eq(vesselFills.id, req.params.id));
      if (!fill) throw new HttpError(404, "No such fill");
      const [row] = await db.insert(vesselFillReadings).values({
        fillId: fill.id,
        takenAt: body.takenAt ?? new Date(),
        ph: body.ph === undefined ? null : body.ph.toFixed(2),
        sugarGl: body.sugarGl === undefined ? null : body.sugarGl.toFixed(2),
        note: body.note ?? null,
        createdByUserId: actingUserId(req),
      }).returning({ id: vesselFillReadings.id });
      res.status(201).json(row);
    } catch (e) {
      sendError(res, e, "Couldn't save the reading");
    }
  });

  // A reading typed by mistake.
  app.delete("/api/tank-map/readings/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const gone = await db.delete(vesselFillReadings).where(eq(vesselFillReadings.id, req.params.id)).returning({ id: vesselFillReadings.id });
      if (!gone.length) throw new HttpError(404, "No such reading");
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't remove the reading");
    }
  });

  // What an empty tank is good for: clean, holding a flavor's starter, or to be cleaned.
  app.patch("/api/tank-map/vessels/:id/status", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    const parsed = vesselStatusSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    const body = parsed.data;
    try {
      await db.transaction(async (tx) => {
        // Under the lock, so the tank can't be filled between the check and the status.
        await lockTankMap(tx);
        const [vessel] = await tx.select().from(vessels).where(eq(vessels.id, req.params.id));
        if (!vessel || !vessel.isActive) throw new HttpError(404, "No such vessel");
        if (vessel.kind === "fridge") throw new HttpError(400, "The fridge has no status.");
        if ((await openFillsIn(tx, vessel.id)).length) throw new HttpError(409, `${vessel.name} has a batch in it. Its status shows once it is empty.`);
        let starterFlavorId: string | null = null;
        if (body.status === "starter") {
          const [flavor] = await tx.select({ id: flavors.id }).from(flavors).where(eq(flavors.id, body.flavorId ?? ""));
          if (!flavor) throw new HttpError(400, "Pick the starter's flavor");
          starterFlavorId = flavor.id;
        }
        const now = new Date();
        await tx.update(vessels).set({
          status: body.status,
          starterFlavorId,
          starterGal: body.status === "starter" && body.starterGal ? galText(body.starterGal) : null,
          statusAt: now,
          ...cleanedNow(body.status, now),
        }).where(eq(vessels.id, vessel.id));
      });
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't save the status");
    }
  });

  // Rename a vessel or change its size: admin and up.
  app.patch("/api/tank-map/vessels/:id", isAuthenticated, isAdmin, async (req, res) => {
    const parsed = vesselUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: firstIssue(parsed.error) });
    const body = parsed.data;
    try {
      const [vessel] = await db.select().from(vessels).where(eq(vessels.id, req.params.id));
      if (!vessel) throw new HttpError(404, "No such vessel");
      const patch: Partial<typeof vessels.$inferInsert> = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.capacityGal !== undefined) patch.capacityGal = vessel.kind === "fridge" ? null : galText(body.capacityGal);
      if (body.shape !== undefined) patch.shape = vessel.kind === "fridge" ? null : body.shape;
      if (body.notes !== undefined) patch.notes = body.notes;
      if (body.isActive !== undefined) patch.isActive = body.isActive;
      if (body.cleanedOn !== undefined && vessel.kind !== "fridge") {
        // The start of that day at the brewery, so a batch brewed the same day comes after it.
        const at = body.cleanedOn === null ? null : fromZonedTime(`${body.cleanedOn}T00:00:00`, PICKUP_POLICY.timezone);
        if (at && Number.isNaN(+at)) throw new HttpError(400, "Pick a day");
        if (at && at > new Date()) throw new HttpError(400, "That day hasn't come yet.");
        patch.cleanedAt = at;
      }
      if (Object.keys(patch).length) await db.update(vessels).set(patch).where(eq(vessels.id, vessel.id));
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't save the vessel");
    }
  });
}
