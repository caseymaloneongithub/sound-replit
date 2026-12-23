/**
 * The floor checklists (owner, 2026-11-22; the words and the week's plan are in
 * shared/floor-tasks.ts). The owner lists the week's brewing, draining, canning, kegging
 * and cleaning; the staff check each one off.
 *
 * Checking a task off is where the tank map and the inventory meet ("coordinating
 * checking off a brewing, canning, or kegging task with a production in the inventory"):
 * in one transaction it records what happened on the map and logs the production the
 * recipe stands for, so materials are drawn and finished stock added by the same tap.
 *   brew   fills the fermenter and logs the Brew recipe for the fresh tea ("Brew prod is
 *          fresh tea"); the tank's total can be more, the starter being in it. Into a tank
 *          that still holds that flavor it starts a new batch, and what was there ends as
 *          its starter (owner, 2026-11-30); or, when the staff say so, it is more of the
 *          batch already there.
 *   drain  moves the batch to a brite.
 *   can    takes the gallons out of the brite and logs the Can recipe for the cases. Out
 *          of the fridge it takes the half-barrels that were opened instead (owner,
 *          2026-11-30: "We can also can or keg from 1/2 barrel kegs in the fridge").
 *   keg    from a brite: sixtels go to sale stock (the Keg recipe), half-barrels to the
 *          fridge. From a fermenter: everything goes to the fridge to chill and carbonate
 *          ("Sometimes we keg 1/2 and 1/6 from the fermenters, chill in fridge and
 *          carbonate separately"). From the fridge: sixtels to sale stock, as they are
 *          or filled from half-barrels ("take 1/6 from the 1/2 in the fridge for sale").
 *   clean  marks the tank clean and records when (owner, 2026-12-11: "display how many
 *          batches have gone in since cleaning"). A fermenter's starter can be set aside
 *          and go back in: then only the cleaning is recorded and the tank stays as it is.
 *          What a drained batch left comes off the map when the staff say it is gone.
 * A flavor without a recipe for that stage still records on the map; the task says that
 * nothing was logged in the inventory. "Just mark done" records nothing at all, for
 * work already entered another way.
 */
import type { Express } from "express";
import { and, asc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { db } from "./db";
import { checkMaterialStockAlerts } from "./material-alerts";
import { flavors, floorTasks, users, vesselFills, vessels, type FloorTaskRow } from "@shared/schema";
import { PICKUP_POLICY, getPacificWeekRange } from "@shared/pickup-policy";
import { GALLONS_PER_CASE } from "@shared/profitability";
import { KEG_GALLONS, REMAINDER_GALLONS, SIXTELS_PER_HALF_BARREL, briteRoom, kegCountWord, type FillOutcome, type KegSize, type VesselKind } from "@shared/tank-map";
import {
  TASK_FIELD_NAMES,
  breweryDay,
  brewStartsNewBatch,
  cleanHolds,
  cleanKeepsByDefault,
  cleanedBeforeBatch,
  completeInputSchema,
  halfBarrelsForCases,
  taskFieldsSchema,
  taskProblem,
  taskRecordedNothing,
  type CompleteInput,
  type FloorTask,
  type FloorTasksData,
  type RecipeTitles,
  type TaskArea,
  type TaskFields,
  type TaskKind,
  type TaskResult,
} from "@shared/floor-tasks";
import {
  HttpError,
  actingUserId,
  emptyFill,
  fillVessel,
  flavorRecipes,
  fmtGal,
  galText,
  lockTankMap,
  logProduction,
  moveFill,
  num,
  openFillsIn,
  recipeKind,
  sendError,
  sizeOf,
  takeKegs,
  type Tx,
} from "./tank-map";

type Middleware = (req: any, res: any, next: any) => unknown;

const TZ = PICKUP_POLICY.timezone;
const addDays = (isoDay: string, n: number) => {
  const [y, m, d] = isoDay.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n, 12)).toISOString().slice(0, 10);
};
const round1 = (n: number) => Math.round(n * 10) / 10;
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

type Done = { result: TaskResult; fillId: string | null; productionId: string | null };

/** Kegs of one flavor and size leave the fridge, oldest first. Refused when it doesn't hold that many. */
async function takeFromFridge(tx: Tx, fridgeId: string, flavorId: string, size: KegSize, need: number, at: Date, outcome: FillOutcome, notes: string | null, by: string | null) {
  const groups = (await openFillsIn(tx, fridgeId))
    .filter((f) => f.flavorId === flavorId && f.kegs !== null && sizeOf(f) === size)
    .sort((a, b) => +new Date(a.filledAt) - +new Date(b.filledAt));
  const have = groups.reduce((s, g) => s + (g.kegs ?? 0), 0);
  if (need > have) throw new HttpError(400, `The fridge has ${kegCountWord(have, size)} of that flavor.`);
  let left = need;
  for (const g of groups) {
    if (left <= 0) break;
    const take = Math.min(left, g.kegs ?? 0);
    await takeKegs(tx, g, take, at, outcome, notes, by);
    left -= take;
  }
}

/** Do what the task says, with the amounts as they turned out, and say what was recorded. */
async function completeTask(tx: Tx, task: FloorTaskRow, body: CompleteInput, by: string | null): Promise<Done> {
  const nothing = { fillId: null, productionId: null };
  if (body.markOnly) return { result: { markOnly: true }, ...nothing };
  const kind = task.kind as TaskKind;
  if (kind === "other") return { result: {}, ...nothing };

  // Everything from here reads the tanks and then changes them: one at a time, with every
  // other tank operation (server/tank-map.ts lockTankMap).
  await lockTankMap(tx);
  const at = body.at ?? new Date();
  const notes = body.notes ?? null;
  if (!task.vesselId) throw new HttpError(400, "This task has no tank.");
  const [vessel] = await tx.select().from(vessels).where(eq(vessels.id, task.vesselId));
  if (!vessel || !vessel.isActive) throw new HttpError(404, "That tank is gone.");
  const vesselKind = vessel.kind as VesselKind;
  const batch = vesselKind === "fridge" ? null : (await openFillsIn(tx, vessel.id))[0] ?? null;
  const flavorNameOf = async (id: string) => (await tx.select({ name: flavors.name }).from(flavors).where(eq(flavors.id, id)))[0]?.name;

  switch (kind) {
    case "clean": {
      if (vesselKind === "fridge") throw new HttpError(400, "The fridge has no status.");
      // The starter in the tank, or what a drained batch left, can be set aside and go back
      // in (owner, 2026-12-11: a fermenter is cleaned "every 4th batch or so" whatever it
      // holds). Then the tank stays as the map has it and only the cleaning is recorded.
      const inTank = batch ? { flavorId: batch.flavorId, gallons: num(batch.volumeGal) ?? 0, gallonsIn: num(batch.volumeGalIn) } : null;
      const holds = cleanHolds({ kind: vesselKind, status: vessel.status, starterFlavorId: vessel.starterFlavorId, batch: inTank });
      const keeps = !!holds && (body.keepStarter ?? cleanKeepsByDefault(task.flavorId, holds));
      // The cleaning this one replaces on the record, so unchecking the task puts it back.
      const cleanedBefore = vessel.cleanedAt ? new Date(vessel.cleanedAt).toISOString() : null;
      if (batch && inTank && !holds) {
        // A batch that is no leftover. Either the fermenter was cleaned and then brewed into,
        // and the two were checked off the other way round: the cleaning goes on record just
        // before that batch. Or the tank is simply holding its batch, and can't be cleaned.
        if (!cleanedBeforeBatch(vesselKind, { since: breweryDay(batch.filledAt), gallons: inTank.gallons, gallonsIn: inTank.gallonsIn }, task.dueDate, breweryDay(at))) {
          throw new HttpError(409, `${vessel.name} still holds a batch.`);
        }
        const cleanedAt = new Date(Math.min(+at, +new Date(batch.filledAt)));
        await tx.update(vessels).set({ cleanedAt }).where(eq(vessels.id, vessel.id));
        return { result: { cleanedAt: cleanedAt.toISOString(), cleanedBefore, beforeBatch: true }, ...nothing };
      }
      if (batch && !keeps) {
        // What the last batch left is gone, "dumped or removed" (owner, 2026-12-02): it comes
        // off the map and the tank is clean. Only when the staff said so; nothing is assumed.
        if (body.keepStarter !== false) throw new HttpError(409, `${vessel.name} still holds what its last batch left. Say whether that goes back in.`);
        await emptyFill(tx, batch.id, { outcome: "other", emptiedAt: at, leaves: "clean", notes: notes ?? "Gone when the tank was cleaned" }, by);
        return { result: { cleanedAt: at.toISOString(), cleanedBefore, emptied: true }, ...nothing };
      }
      if (keeps) {
        await tx.update(vessels).set({ cleanedAt: at }).where(eq(vessels.id, vessel.id));
        return { result: { cleanedAt: at.toISOString(), cleanedBefore, starterKept: true }, ...nothing };
      }
      // The tank is marked clean. What it was marked as goes on the record with the cleaning,
      // so unchecking the task puts that back too (review, 2026-12-15).
      const statusBefore = { status: vessel.status, starterFlavorId: vessel.starterFlavorId, starterGal: num(vessel.starterGal), statusAt: iso(vessel.statusAt) };
      await tx.update(vessels).set({ status: "clean", starterFlavorId: null, starterGal: null, statusAt: at, cleanedAt: at }).where(eq(vessels.id, vessel.id));
      return { result: { cleanedAt: at.toISOString(), cleanedBefore, statusBefore }, ...nothing };
    }

    case "brew": {
      if (vesselKind === "fridge") throw new HttpError(400, "Brew into a tank.");
      if (!task.flavorId) throw new HttpError(400, "This task has no flavor.");
      const fresh = body.gallons ?? num(task.gallons) ?? 0;
      if (!(fresh > 0)) throw new HttpError(400, "How many gallons of fresh tea?");
      const cap = num(vessel.capacityGal);
      const fits = (total: number) => {
        if (total < fresh - REMAINDER_GALLONS) throw new HttpError(400, "The tank can't hold less than what was brewed.");
        if (cap && total > cap + REMAINDER_GALLONS) throw new HttpError(400, `${vessel.name} holds ${fmtGal(cap)} gal.`);
      };
      if (batch && batch.flavorId !== task.flavorId) throw new HttpError(409, `${vessel.name} holds another flavor. Drain it first.`);
      const inTank = batch ? num(batch.volumeGal) ?? 0 : 0;
      // The tank already holds this flavor: the fresh tea starts a new batch with what is
      // there as its starter, or it is more of the batch that is there. The staff say which
      // when they check the brew off; when nothing is said, the rule the dialog and the
      // week's plan use decides (shared/floor-tasks.ts brewStartsNewBatch).
      const toppedUp = !!batch && (body.onto
        ? body.onto === "batch"
        : !brewStartsNewBatch({ since: breweryDay(batch.filledAt), gallons: inTank, gallonsIn: num(batch.volumeGalIn) }, breweryDay(at)));
      let fillId: string;
      let tankGallons: number;
      let starterGallons = 0;
      if (batch && toppedUp) {
        // Another brew onto the batch already in the tank: the same batch, more of it, with the brew date it had.
        tankGallons = body.tankGallons ?? inTank + fresh;
        fits(tankGallons);
        await tx.update(vesselFills).set({
          volumeGal: galText(tankGallons),
          volumeGalIn: galText((num(batch.volumeGalIn) ?? inTank) + (tankGallons - inTank)),
          updatedAt: new Date(),
        }).where(eq(vesselFills.id, batch.id));
        fillId = batch.id;
      } else {
        // A new batch, brewed now: onto what the last batch left in the tank, or onto the
        // starter the tank is marked as holding when it is this flavor's.
        starterGallons = batch ? inTank : vessel.status === "starter" && vessel.starterFlavorId === task.flavorId ? num(vessel.starterGal) ?? 0 : 0;
        tankGallons = body.tankGallons ?? fresh + starterGallons;
        fits(tankGallons);
        if (batch) {
          // The batch that was in the tank ends here, kept as starter. Never before it began.
          const began = new Date(batch.filledAt);
          await emptyFill(tx, batch.id, { outcome: "starter", emptiedAt: at < began ? began : at, notes: null }, by);
        }
        const fill = await fillVessel(tx, vessel.id, { flavorId: task.flavorId, filledAt: at, volumeGal: tankGallons, notes }, by);
        fillId = fill.id;
      }
      // The production is the fresh tea (owner, 2026-11-22: "Brew prod is fresh tea").
      const logged = await logProduction(tx, task.flavorId, "brew", fresh, at, `${vessel.name}, from the brewing checklist`);
      return {
        result: {
          gallons: fresh, tankGallons, toppedUp, ...(starterGallons > 0 ? { starterGallons } : {}),
          recipeTitle: logged.recipeTitle, noRecipe: !logged.productionId,
        },
        fillId,
        productionId: logged.productionId,
      };
    }

    case "drain": {
      if (!batch) throw new HttpError(409, `${vessel.name} has nothing in it.`);
      const toId = body.toVesselId ?? task.toVesselId;
      if (!toId) throw new HttpError(400, "Pick the brite it went to.");
      const [dest] = await tx.select().from(vessels).where(eq(vessels.id, toId));
      if (!dest || !dest.isActive) throw new HttpError(400, "That tank isn't on the map.");
      if (dest.kind === "fridge") {
        // Into kegs in the fridge, straight from the fermenter, to chill and carbonate there
        // (owner, 2026-12-04: "We should have the option to drain to kegs in the fridge").
        // The same as kegging from a fermenter: every keg goes to the fridge, nothing to stock.
        const halves = body.halfBarrels ?? task.halfBarrels ?? 0;
        const sixths = body.sixtels ?? task.sixtels ?? 0;
        if (!(halves > 0 || sixths > 0)) throw new HttpError(400, "How many kegs were filled?");
        const have = num(batch.volumeGal) ?? 0;
        const out = halves * KEG_GALLONS.half + sixths * KEG_GALLONS.sixth;
        if (out > have + REMAINDER_GALLONS) throw new HttpError(400, `${vessel.name} only has ${fmtGal(have)} gal in it; those kegs take ${fmtGal(round1(out))}.`);
        await moveFill(tx, batch.id, { toVesselId: dest.id, movedAt: at, kegs: halves, sixtels: sixths, leaves: body.leaves, notes }, by);
        return {
          result: { halfBarrels: halves, sixtels: sixths, gallonsOut: round1(out), kegsTo: "fridge", toVesselName: dest.name, flavorName: await flavorNameOf(batch.flavorId), leaves: body.leaves },
          fillId: batch.id,
          productionId: null,
        };
      }
      if (dest.kind !== "brite") throw new HttpError(400, "Drain into a brite, or into kegs in the fridge.");
      const have = num(batch.volumeGal) ?? 0;
      // A brite already holding this flavor takes more of it (owner, 2026-12-23), up to the
      // room it has left; moveFill refuses one holding another flavor.
      const [inDest] = await openFillsIn(tx, dest.id);
      const { room } = briteRoom({ capacityGal: num(dest.capacityGal) }, inDest ? { flavorId: inDest.flavorId, gallons: num(inDest.volumeGal) ?? 0 } : null, batch.flavorId);
      // Nothing said: all of it, or as much as the brite takes.
      const gallons = body.gallons ?? num(task.gallons) ?? (room !== null ? Math.min(have, room) : have);
      const moved = await moveFill(tx, batch.id, { toVesselId: toId, movedAt: at, volumeGal: gallons, leaves: body.leaves, notes }, by);
      return {
        result: { gallons: round1(moved.movedGal), toVesselName: moved.toName, leaves: body.leaves, ...(moved.joinedGal !== null ? { toHeldGallons: round1(moved.joinedGal) } : {}) },
        fillId: moved.created[0]?.id ?? null,
        productionId: null,
      };
    }

    case "can": {
      if (vesselKind === "fridge") {
        // Canned from half-barrels in the fridge. Each keg that was opened leaves it, the
        // oldest first: the fridge counts whole kegs, so what is left in one isn't kept.
        if (!task.flavorId) throw new HttpError(400, "This task has no flavor.");
        const cases = body.cases ?? task.cases ?? 0;
        if (!(cases > 0)) throw new HttpError(400, "How many cases?");
        const halves = body.halfBarrels ?? task.halfBarrels ?? halfBarrelsForCases(cases);
        if (!(halves > 0)) throw new HttpError(400, "How many half-barrels were used?");
        const took = cases * GALLONS_PER_CASE;
        if (took > halves * KEG_GALLONS.half + REMAINDER_GALLONS) {
          throw new HttpError(400, `${kegCountWord(halves, "half")} ${halves === 1 ? "holds" : "hold"} ${fmtGal(halves * KEG_GALLONS.half)} gal; ${cases} cases take ${fmtGal(round1(took))} gal.`);
        }
        await takeFromFridge(tx, vessel.id, task.flavorId, "half", halves, at, "packaged", notes, by);
        const logged = await logProduction(tx, task.flavorId, "can", cases, at, "Half-barrels from the fridge, from the production checklist");
        return {
          result: {
            cases, halfBarrels: halves, gallonsOut: round1(took), flavorName: await flavorNameOf(task.flavorId),
            recipeTitle: logged.recipeTitle, noRecipe: !logged.productionId,
          },
          fillId: null,
          productionId: logged.productionId,
        };
      }
      if (!batch) throw new HttpError(409, `${vessel.name} has nothing in it.`);
      const cases = body.cases ?? task.cases ?? 0;
      if (!(cases > 0)) throw new HttpError(400, "How many cases?");
      const have = num(batch.volumeGal) ?? 0;
      const out = body.gallonsOut ?? cases * GALLONS_PER_CASE;
      if (out > have + REMAINDER_GALLONS) throw new HttpError(400, `${vessel.name} only has ${fmtGal(have)} gal in it; ${cases} cases take ${fmtGal(round1(out))}.`);
      const taken = Math.min(out, have);
      await emptyFill(tx, batch.id, { outcome: "packaged", emptiedAt: at, volumeGal: taken, leaves: body.leaves, notes }, by);
      const logged = await logProduction(tx, batch.flavorId, "can", cases, at, `${vessel.name}, from the production checklist`);
      return {
        result: {
          cases, gallonsOut: round1(taken), flavorName: await flavorNameOf(batch.flavorId),
          recipeTitle: logged.recipeTitle, noRecipe: !logged.productionId, leaves: body.leaves,
        },
        fillId: batch.id,
        productionId: logged.productionId,
      };
    }

    case "keg": {
      if (vesselKind === "fridge") {
        // Out of the fridge to sale stock: sixtels as they are, or filled from half-barrels.
        if (!task.flavorId) throw new HttpError(400, "This task has no flavor.");
        const halves = body.halfBarrels ?? task.halfBarrels ?? 0;
        const size: KegSize = halves > 0 ? "half" : "sixth";
        const need = size === "half" ? halves : body.sixtels ?? task.sixtels ?? 0;
        if (!(need > 0)) throw new HttpError(400, "How many kegs?");
        const made = size === "sixth" ? need : body.sixtels ?? task.sixtels ?? need * SIXTELS_PER_HALF_BARREL;
        if (size === "half" && made > need * SIXTELS_PER_HALF_BARREL) throw new HttpError(400, "A half-barrel fills three sixtels.");
        if (!(made > 0)) throw new HttpError(400, "How many sixtels went to sale stock?");
        await takeFromFridge(tx, vessel.id, task.flavorId, size, need, at, "sale", notes, by);
        const logged = await logProduction(tx, task.flavorId, "keg", made, at, "Sixtels from the fridge, from the production checklist");
        return {
          result: { halfBarrels: size === "half" ? need : 0, sixtels: made, kegsTo: "sale", recipeTitle: logged.recipeTitle, noRecipe: !logged.productionId },
          fillId: null,
          productionId: logged.productionId,
        };
      }

      if (!batch) throw new HttpError(409, `${vessel.name} has nothing in it.`);
      const halves = body.halfBarrels ?? task.halfBarrels ?? 0;
      const sixths = body.sixtels ?? task.sixtels ?? 0;
      if (!(halves > 0 || sixths > 0)) throw new HttpError(400, "How many kegs were filled?");
      const have = num(batch.volumeGal) ?? 0;
      const out = halves * KEG_GALLONS.half + sixths * KEG_GALLONS.sixth;
      if (out > have + REMAINDER_GALLONS) throw new HttpError(400, `${vessel.name} only has ${fmtGal(have)} gal in it; those kegs take ${fmtGal(round1(out))}.`);
      const [fridge] = await tx.select().from(vessels).where(and(eq(vessels.kind, "fridge"), eq(vessels.isActive, true))).orderBy(asc(vessels.displayOrder));
      let logged: { productionId: string | null; recipeTitle: string | null } = { productionId: null, recipeTitle: null };
      let kegsTo: TaskResult["kegsTo"];
      if (vesselKind === "brite") {
        // Out of a brite the kombucha is carbonated: sixtels go to sale stock, half-barrels to the fridge.
        if (halves > 0 && !fridge) throw new HttpError(400, "There is no fridge set up for the half-barrels.");
        if (halves > 0 && sixths > 0) {
          await emptyFill(tx, batch.id, { outcome: "packaged", emptiedAt: at, volumeGal: sixths * KEG_GALLONS.sixth, leaves: "batch", notes }, by);
          await moveFill(tx, batch.id, { toVesselId: fridge.id, movedAt: at, kegs: halves, leaves: body.leaves, notes }, by);
        } else if (sixths > 0) {
          await emptyFill(tx, batch.id, { outcome: "packaged", emptiedAt: at, volumeGal: Math.min(sixths * KEG_GALLONS.sixth, have), leaves: body.leaves, notes }, by);
        } else {
          await moveFill(tx, batch.id, { toVesselId: fridge.id, movedAt: at, kegs: halves, leaves: body.leaves, notes }, by);
        }
        if (sixths > 0) logged = await logProduction(tx, batch.flavorId, "keg", sixths, at, `${vessel.name}, from the production checklist`);
        kegsTo = halves > 0 && sixths > 0 ? "both" : sixths > 0 ? "sale" : "fridge";
      } else {
        // Straight from a fermenter the kegs still have to chill and carbonate: all of them go to the fridge.
        if (!fridge) throw new HttpError(400, "There is no fridge set up for the kegs.");
        await moveFill(tx, batch.id, { toVesselId: fridge.id, movedAt: at, kegs: halves, sixtels: sixths, leaves: body.leaves, notes }, by);
        kegsTo = "fridge";
      }
      return {
        result: {
          halfBarrels: halves, sixtels: sixths, gallonsOut: round1(out), kegsTo, flavorName: await flavorNameOf(batch.flavorId),
          recipeTitle: logged.recipeTitle, noRecipe: kegsTo !== "fridge" && !logged.productionId, leaves: body.leaves,
        },
        fillId: batch.id,
        productionId: logged.productionId,
      };
    }
  }
  throw new HttpError(400, "That kind of task can't be checked off here.");
}

export function registerFloorTaskRoutes(
  app: Express,
  deps: { isAuthenticated: Middleware; isStaffOrAdmin: Middleware; isAdmin: Middleware },
) {
  const { isAuthenticated, isStaffOrAdmin, isAdmin } = deps;

  /** Tasks as the page reads them: names in place of ids. */
  async function shapeTasks(rows: FloorTaskRow[]): Promise<FloorTask[]> {
    const [vesselRows, flavorRows] = await Promise.all([
      db.select({ id: vessels.id, name: vessels.name, kind: vessels.kind }).from(vessels),
      db.select({ id: flavors.id, name: flavors.name }).from(flavors),
    ]);
    const doneBy = Array.from(new Set(rows.map((r) => r.doneByUserId).filter((x): x is string => !!x)));
    const people = doneBy.length
      ? await db.select({ id: users.id, firstName: users.firstName, username: users.username }).from(users).where(inArray(users.id, doneBy))
      : [];
    const vessel = new Map(vesselRows.map((v) => [v.id, v]));
    const flavor = new Map(flavorRows.map((f) => [f.id, f.name]));
    const person = new Map(people.map((p) => [p.id, p.firstName || p.username]));
    return rows.map((r) => ({
      id: r.id,
      dueDate: r.dueDate,
      kind: r.kind as TaskKind,
      area: r.area as TaskArea,
      vesselId: r.vesselId,
      vesselName: r.vesselId ? vessel.get(r.vesselId)?.name ?? null : null,
      vesselKind: r.vesselId ? (vessel.get(r.vesselId)?.kind as VesselKind | undefined) ?? null : null,
      toVesselId: r.toVesselId,
      toVesselName: r.toVesselId ? vessel.get(r.toVesselId)?.name ?? null : null,
      toVesselKind: r.toVesselId ? (vessel.get(r.toVesselId)?.kind as VesselKind | undefined) ?? null : null,
      flavorId: r.flavorId,
      flavorName: r.flavorId ? flavor.get(r.flavorId) ?? null : null,
      gallons: num(r.gallons),
      cases: r.cases,
      halfBarrels: r.halfBarrels,
      sixtels: r.sixtels,
      title: r.title,
      notes: r.notes,
      doneAt: iso(r.doneAt),
      doneByName: r.doneByUserId ? person.get(r.doneByUserId) ?? null : null,
      result: (r.result as TaskResult | null) ?? null,
      fillId: r.fillId,
      productionId: r.productionId,
      createdAt: iso(r.createdAt)!,
    }));
  }

  /** The tanks and the flavor a task names have to exist, and a drain goes to a brite or into kegs in the fridge. */
  async function checkReferences(t: TaskFields) {
    for (const id of [t.vesselId, t.toVesselId]) {
      if (!id) continue;
      const [v] = await db.select({ id: vessels.id, kind: vessels.kind }).from(vessels).where(and(eq(vessels.id, id), eq(vessels.isActive, true)));
      if (!v) throw new HttpError(400, "That tank isn't on the map.");
      // Out of the fridge, the flavor is what says which kegs.
      if (id === t.vesselId && v.kind === "fridge" && (t.kind === "can" || t.kind === "keg") && !t.flavorId) throw new HttpError(400, "Pick the flavor of the kegs");
      if (id === t.toVesselId && t.kind === "drain") {
        if (v.kind !== "brite" && v.kind !== "fridge") throw new HttpError(400, "Drain into a brite, or into kegs in the fridge.");
        const problem = taskProblem(t, v.kind as VesselKind);
        if (problem) throw new HttpError(400, problem);
      }
    }
    if (t.flavorId) {
      const [f] = await db.select({ id: flavors.id }).from(flavors).where(eq(flavors.id, t.flavorId));
      if (!f) throw new HttpError(400, "Pick a flavor");
    }
  }

  // The week's tasks, with anything still open from before it.
  app.get("/api/floor/tasks", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const offset = Math.max(-520, Math.min(520, Math.trunc(Number(req.query.weekOffset) || 0)));
      const { mondayISO } = getPacificWeekRange(offset);
      const days = Array.from({ length: 7 }, (_, i) => addDays(mondayISO, i));
      const nextMonday = addDays(mondayISO, 7);
      const [rows, recipeRows] = await Promise.all([
        db.select().from(floorTasks)
          .where(or(
            and(gte(floorTasks.dueDate, mondayISO), lt(floorTasks.dueDate, nextMonday)),
            and(isNull(floorTasks.doneAt), lt(floorTasks.dueDate, mondayISO)),
          ))
          .orderBy(asc(floorTasks.dueDate), asc(floorTasks.displayOrder), asc(floorTasks.createdAt)),
        flavorRecipes(db),
      ]);
      // The newest active recipe of each stage speaks for its flavor.
      const recipes: Record<string, RecipeTitles> = {};
      for (const r of recipeRows.slice().sort((a, b) => +new Date(a.createdAt ?? 0) - +new Date(b.createdAt ?? 0))) {
        const stage = recipeKind(r);
        if (!stage || !r.flavorId) continue;
        recipes[r.flavorId] = { ...(recipes[r.flavorId] ?? {}), [stage]: r.title };
      }
      const data: FloorTasksData = {
        mondayISO,
        days,
        today: formatInTimeZone(new Date(), TZ, "yyyy-MM-dd"),
        tasks: await shapeTasks(rows),
        recipes,
      };
      res.json(data);
    } catch (e) {
      sendError(res, e, "Couldn't load the checklist");
    }
  });

  // A task goes on a checklist: the owner's plan, so admin and up. (A staff login could add
  // one for work that wasn't planned until 2026-12-10. On 2026-12-14 the owner gave staff
  // back what is in the vessels, server/tank-map.ts, and not this.)
  app.post("/api/floor/tasks", isAuthenticated, isAdmin, async (req: any, res) => {
    const parsed = taskFieldsSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the task" });
    const body = parsed.data;
    try {
      const problem = taskProblem(body);
      if (problem) throw new HttpError(400, problem);
      await checkReferences(body);
      const [row] = await db.insert(floorTasks).values({
        dueDate: body.dueDate,
        kind: body.kind,
        area: body.area,
        vesselId: body.vesselId,
        toVesselId: body.kind === "drain" ? body.toVesselId : null,
        flavorId: body.flavorId,
        gallons: body.gallons === null ? null : body.gallons.toFixed(2),
        cases: body.cases,
        halfBarrels: body.halfBarrels,
        sixtels: body.sixtels,
        title: body.title,
        notes: body.notes,
        createdByUserId: actingUserId(req),
      }).returning({ id: floorTasks.id });
      res.status(201).json(row);
    } catch (e) {
      sendError(res, e, "Couldn't add the task");
    }
  });

  // Change a task that isn't done yet: the owner's plan, so admin and up.
  app.patch("/api/floor/tasks/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const [task] = await db.select().from(floorTasks).where(eq(floorTasks.id, req.params.id));
      if (!task) throw new HttpError(404, "No such task");
      if (task.doneAt) throw new HttpError(409, "That one is already checked off.");
      const current: Record<string, unknown> = {
        dueDate: task.dueDate, kind: task.kind, area: task.area, vesselId: task.vesselId, toVesselId: task.toVesselId, flavorId: task.flavorId,
        gallons: num(task.gallons), cases: task.cases, halfBarrels: task.halfBarrels, sixtels: task.sixtels, title: task.title, notes: task.notes,
      };
      const given = (req.body ?? {}) as Record<string, unknown>;
      for (const key of TASK_FIELD_NAMES) if (key in given) current[key] = given[key];
      const parsed = taskFieldsSchema.safeParse(current);
      if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Check the task");
      const body = parsed.data;
      const problem = taskProblem(body);
      if (problem) throw new HttpError(400, problem);
      await checkReferences(body);
      await db.update(floorTasks).set({
        dueDate: body.dueDate,
        kind: body.kind,
        area: body.area,
        vesselId: body.vesselId,
        toVesselId: body.kind === "drain" ? body.toVesselId : null,
        flavorId: body.flavorId,
        gallons: body.gallons === null ? null : body.gallons.toFixed(2),
        cases: body.cases,
        halfBarrels: body.halfBarrels,
        sixtels: body.sixtels,
        title: body.title,
        notes: body.notes,
      }).where(eq(floorTasks.id, task.id));
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't save the task");
    }
  });

  // Take a task off the checklist. What a done task recorded stays recorded.
  app.delete("/api/floor/tasks/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const gone = await db.delete(floorTasks).where(eq(floorTasks.id, req.params.id)).returning({ id: floorTasks.id });
      if (!gone.length) throw new HttpError(404, "No such task");
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't remove the task");
    }
  });

  // Check a task off: the tank map and the inventory are updated together.
  app.post("/api/floor/tasks/:id/complete", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    const parsed = completeInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the amounts" });
    try {
      const by = actingUserId(req);
      const done = await db.transaction(async (tx) => {
        // Two tablets tapping the same task: the second one waits here, then finds it done.
        await tx.execute(sql`SELECT id FROM floor_tasks WHERE id = ${req.params.id} FOR UPDATE`);
        const [task] = await tx.select().from(floorTasks).where(eq(floorTasks.id, req.params.id));
        if (!task) throw new HttpError(404, "No such task");
        if (task.doneAt) throw new HttpError(409, "That one is already checked off.");
        const out = await completeTask(tx, task, parsed.data, by);
        await tx.update(floorTasks)
          .set({ doneAt: new Date(), doneByUserId: by, result: out.result, fillId: out.fillId, productionId: out.productionId })
          .where(eq(floorTasks.id, task.id));
        return out;
      });
      res.json({ ok: true, result: done.result });
      if (done.productionId) void checkMaterialStockAlerts(); // a batch drew materials down
    } catch (e) {
      sendError(res, e, "Couldn't check that off");
    }
  });

  // Uncheck a task that recorded nothing. One that recorded work is corrected on the tank or in Productions.
  app.post("/api/floor/tasks/:id/reopen", isAuthenticated, isAdmin, async (req, res) => {
    try {
      await db.transaction(async (tx) => {
        // The same row lock as checking off, so the two can't cross.
        await tx.execute(sql`SELECT id FROM floor_tasks WHERE id = ${req.params.id} FOR UPDATE`);
        const [task] = await tx.select().from(floorTasks).where(eq(floorTasks.id, req.params.id));
        if (!task) throw new HttpError(404, "No such task");
        if (!task.doneAt) throw new HttpError(409, "That one isn't checked off.");
        // A brew, a drain, a canning or a kegging always moved something unless it was only
        // marked done. The ids it kept don't say so: kegs taken from the fridge for a flavor
        // with no Keg recipe leave neither a fill nor a production behind, and unchecking that
        // would not put the kegs back (review, 2026-11-30).
        if (!taskRecordedNothing(task.kind as TaskKind, task.result as TaskResult | null)) {
          throw new HttpError(409, "Checking this off recorded what was done. Correct it on the tank or in Productions.");
        }
        // A cleaning checked off by mistake comes off the record again, while it is still the
        // tank's latest: the count of batches since cleaning goes back to what it was.
        const was = task.result as TaskResult | null;
        if (task.kind === "clean" && task.vesselId && was?.cleanedAt) {
          await lockTankMap(tx);
          const [vessel] = await tx.select().from(vessels).where(eq(vessels.id, task.vesselId));
          if (vessel?.cleanedAt && +new Date(vessel.cleanedAt) === +new Date(was.cleanedAt)) {
            const patch: Partial<typeof vessels.$inferInsert> = { cleanedAt: was.cleanedBefore ? new Date(was.cleanedBefore) : null };
            // The check-off also marked the tank clean, unless its starter went back in or it
            // was recorded as before the batch in it. That mark goes too, while the tank is
            // still as the check-off left it: empty, and marked clean at that same moment.
            // Left on, the tank would go on counting no batches since a cleaning that never
            // was (review, 2026-12-15: a tank with four batches behind it read zero). A status
            // set on the tank since then is the staff's own, and stays.
            const markedClean = !was.starterKept && !was.beforeBatch;
            const asLeft = vessel.status === "clean" && !!vessel.statusAt && +new Date(vessel.statusAt) === +new Date(was.cleanedAt)
              && (await openFillsIn(tx, vessel.id)).length === 0;
            if (markedClean && asLeft) {
              const before = was.statusBefore;
              // The starter it was marked as holding, if that flavor is still on record.
              const starter = before?.status === "starter" && before.starterFlavorId
                ? (await tx.select({ id: flavors.id }).from(flavors).where(eq(flavors.id, before.starterFlavorId)))[0] ?? null
                : null;
              if (before && (before.status !== "starter" || starter)) {
                patch.status = before.status;
                patch.starterFlavorId = starter?.id ?? null;
                patch.starterGal = starter && before.starterGal != null ? before.starterGal.toFixed(2) : null;
                patch.statusAt = before.statusAt ? new Date(before.statusAt) : null;
              } else {
                // Checked off before the status was kept with the cleaning, so what the tank
                // was marked as isn't known. The cleaning is to do again, and the tank says so.
                patch.status = "needs_cleaning";
                patch.starterFlavorId = null;
                patch.starterGal = null;
                patch.statusAt = new Date();
              }
            }
            await tx.update(vessels).set(patch).where(eq(vessels.id, task.vesselId));
          }
        }
        await tx.update(floorTasks).set({ doneAt: null, doneByUserId: null, result: null, fillId: null, productionId: null }).where(eq(floorTasks.id, task.id));
      });
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't reopen the task");
    }
  });
}
