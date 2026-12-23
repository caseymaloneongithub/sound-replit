/**
 * The production plan's routes (owner, 2026-12-03: "I want the planning page to be a
 * separate admin only page with the option to tweak it and deploy to the tank map"). Admins
 * only. The page reads what the plan stands on (stock, the tanks, recent orders, the season),
 * keeps the settings and each cycle's lines as they are tweaked, and deploys a cycle as
 * tasks on the Brewing and Production checklists. The planning arithmetic runs in the page,
 * from shared/production-plan.ts.
 *
 * Deploying a cycle again replaces the tasks it put there that aren't done yet; tasks staff
 * have checked off stay, and lines matching them aren't added twice. Tasks added by hand are
 * never touched.
 */
import type { Express } from "express";
import { asc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { db } from "./db";
import { flavors, floorTasks, productionPlanCycles, productionPlanSettings, vesselFills, vessels } from "@shared/schema";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { taskFieldsSchema, taskProblem, type TaskArea } from "@shared/floor-tasks";
import { isSmallPot, tankCleanCount, type VesselKind } from "@shared/tank-map";
import {
  addDays,
  cycleDays,
  daysBetween,
  mondayOf,
  planLinesSchema,
  planSettingsSchema,
  tankRunsFromFills,
  withDefaults,
  type PlanInputs,
  type PlanLine,
  type PlanVessel,
  type SavedCycle,
} from "@shared/production-plan";
import { HttpError, actingUserId, num, sendError } from "./tank-map";

type Middleware = (req: any, res: any, next: any) => unknown;
const TZ = PICKUP_POLICY.timezone;
const breweryToday = () => formatInTimeZone(new Date(), TZ, "yyyy-MM-dd");
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const dayText = (d: Date | string) => (typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const SETTINGS_ID = "default";
/** Weeks of orders the forecast averages. */
const HISTORY_WEEKS = 8;
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);

/**
 * Hold a cycle's tasks for the rest of the transaction: deploying a cycle, or taking it
 * off, waits for any other doing either to commit (review, 2026-12-07).
 */
async function lockCycle(tx: { execute: (q: ReturnType<typeof sql>) => Promise<unknown> }, brewDate: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`production-plan:${brewDate}`}))`);
}

/** Everything the plan stands on, as of now. */
async function loadInputs(): Promise<PlanInputs> {
  const today = breweryToday();
  const historyTo = mondayOf(today);
  const historyFrom = addDays(historyTo, -7 * HISTORY_WEEKS);

  const [flavorRows, vesselRows, openFills, stockRows, historyRows, brewMonths, otherRows, fillRows] = await Promise.all([
    db.execute(sql`
      select f.id, f.name from flavors f
      where f.is_active and exists (
        select 1 from processes p
        where p.flavor_id = f.id and p.title like 'Brew:%' and p.is_active and p.deleted_at is null)
      order by f.display_order, f.name`),
    db.select().from(vessels).where(eq(vessels.isActive, true)).orderBy(asc(vessels.displayOrder), asc(vessels.name)),
    db.select().from(vesselFills).where(isNull(vesselFills.emptiedAt)),
    db.execute(sql`
      select flavor_id, container, stock_quantity from products
      where flavor_id is not null and is_active and container in ('can-case', 'keg-sixth')`),
    // What was ordered by flavor over the history weeks, both channels, by the brewery's calendar day.
    db.execute(sql`
      with lines as (
        select i.flavor_id, u.container, i.quantity, (o.order_date at time zone 'UTC' at time zone ${TZ})::date as d
        from wholesale_order_items i
          join wholesale_orders o on o.id = i.order_id
          left join wholesale_unit_types u on u.id = i.unit_type_id
        where o.deleted_at is null and o.status <> 'cancelled'
        union all
        select coalesce(i.selected_flavor_id, r.flavor_id), r.container, i.quantity, (o.order_date at time zone 'UTC' at time zone ${TZ})::date
        from retail_order_items_v2 i
          join retail_orders o on o.id = i.order_id
          join retail_products r on r.id = i.retail_product_id
        where o.deleted_at is null and o.status <> 'cancelled'
      )
      select flavor_id,
        coalesce(sum(quantity) filter (where container = 'can-case'), 0)::float as cases,
        coalesce(sum(quantity) filter (where container = 'keg-sixth'), 0)::float as sixtels
      from lines
      where flavor_id is not null and d >= ${historyFrom}::date and d < ${historyTo}::date
      group by flavor_id`),
    // Brewing by calendar month, for the season: complete months only.
    db.execute(sql`
      select extract(month from p.date)::int as m, extract(year from p.date)::int as y, sum(p.units)::float as gal
      from productions p join processes pr on pr.id = p.process_id
      where pr.title like 'Brew:%' and p.date < date_trunc('month', now())
      group by 1, 2`),
    db.execute(sql`
      select t.due_date::text as due_date, t.kind, v.name as vessel_name, f.name as flavor_name
      from floor_tasks t
        left join vessels v on v.id = t.vessel_id
        left join flavors f on f.id = t.flavor_id
      where t.done_at is null and t.plan_brew_date is null and t.due_date >= ${today}::date
      order by t.due_date, t.display_order`),
    // Every batch the fermenters and brites have held, oldest first, for each one's run of a
    // flavor (owner, 2026-12-09: "at least 2x in a row for a consistent flavor"). Gallons
    // added to what a brite already held ('added', server/tank-map.ts joinBrite) are part of
    // the batch that was there, not one of their own.
    db.execute(sql`
      select f.vessel_id, f.flavor_id,
        (extract(epoch from f.filled_at) * 1000)::float8 as filled_ms,
        (extract(epoch from f.emptied_at) * 1000)::float8 as emptied_ms
      from vessel_fills f join vessels v on v.id = f.vessel_id
      where v.is_active and v.kind in ('fermenter', 'brite') and f.outcome is distinct from 'added'
      order by f.vessel_id, f.filled_at, f.id`),
  ]);
  const fills = (fillRows.rows as any[]).map((r) => ({
    vesselId: r.vessel_id as string,
    flavorId: r.flavor_id as string,
    filledMs: Number(r.filled_ms),
    emptiedMs: r.emptied_ms === null ? null : Number(r.emptied_ms),
  }));
  const runs = tankRunsFromFills(fills);
  // Batches since each tank was last cleaned (owner, 2026-12-11), from the same fills.
  const fillsOf = new Map<string, typeof fills>();
  for (const f of fills) fillsOf.set(f.vesselId, [...(fillsOf.get(f.vesselId) ?? []), f]);

  // The small pots are left out (owner, 2026-12-10: "3 45 gallon pots used mostly for brewing
  // Hummingbrew for 1/6 barrels and used as starter for other flavors"). Counted as three more
  // fermenters, the plan would brew 45 gal batches of whatever is due and book a brite for
  // each. What is in one isn't counted as stock on its way either: it may be kegged, or it
  // may be poured into another tank as starter, where that batch already counts it. The one
  // exception is a flavor set as brewed in the pots (settings.potFlavors), whose fermenters
  // they are: what the pots hold goes along as potBatches, and the page counts those.
  const isPot = (v: (typeof vesselRows)[number]) => isSmallPot({ kind: v.kind, capacityGal: num(v.capacityGal) });
  const potBatches = vesselRows.filter(isPot).flatMap((v) => {
    const fill = openFills.find((f) => f.vesselId === v.id);
    return fill ? [{ pot: v.name, capacityGal: num(v.capacityGal), flavorId: fill.flavorId, gallons: num(fill.volumeGal) ?? 0 }] : [];
  });
  const planVessels: PlanVessel[] = vesselRows.filter((v) => !isPot(v)).map((v) => {
    const open = openFills.filter((f) => f.vesselId === v.id);
    const kind = v.kind as PlanVessel["kind"];
    const fill = kind === "fridge" ? null : open[0] ?? null;
    return {
      id: v.id,
      name: v.name,
      kind,
      capacityGal: num(v.capacityGal),
      holding: fill ? { flavorId: fill.flavorId, gallons: num(fill.volumeGal) ?? 0, since: iso(fill.filledAt)! } : null,
      starter: !fill && kind !== "fridge" && v.status === "starter" && v.starterFlavorId ? { flavorId: v.starterFlavorId, gallons: num(v.starterGal) } : null,
      run: runs.get(v.id) ?? null,
      cleaning: kind === "fridge" ? null : tankCleanCount({
        status: v.status,
        cleanedMs: v.cleanedAt ? +new Date(v.cleanedAt) : null,
        statusMs: v.statusAt ? +new Date(v.statusAt) : null,
        holding: !!fill,
      }, fillsOf.get(v.id) ?? []),
      needsCleaning: kind !== "fridge" && !fill && v.status === "needs_cleaning",
    };
  });

  // The kegs in the fridge, by size. Half-barrels take its room and become cases or sixtels;
  // sixtels, kegged from a fermenter or a pot, wait there to go on sale. Both count as stock.
  const fridgeIds = new Set(vesselRows.filter((v) => v.kind === "fridge").map((v) => v.id));
  const fridgeHalfBarrels: Record<string, number> = {};
  const fridgeSixtels: Record<string, number> = {};
  for (const f of openFills) {
    if (!fridgeIds.has(f.vesselId)) continue;
    const kegs = f.kegSize === "sixth" ? fridgeSixtels : fridgeHalfBarrels;
    kegs[f.flavorId] = (kegs[f.flavorId] ?? 0) + (f.kegs ?? 0);
  }

  const stock: PlanInputs["stock"] = {};
  for (const r of stockRows.rows as any[]) {
    const s = (stock[r.flavor_id] ??= { cases: 0, sixtels: 0 });
    if (r.container === "can-case") s.cases += Number(r.stock_quantity) || 0;
    else s.sixtels += Number(r.stock_quantity) || 0;
  }
  const history: PlanInputs["history"] = {};
  for (const r of historyRows.rows as any[]) history[r.flavor_id] = { cases: r.cases / HISTORY_WEEKS, sixtels: r.sixtels / HISTORY_WEEKS };

  // Each calendar month's brewing, averaged over the years it was brewed, against the average month.
  const byMonth = Array.from({ length: 12 }, () => [] as number[]);
  for (const r of brewMonths.rows as any[]) byMonth[r.m - 1].push(Number(r.gal) || 0);
  const monthAvg = byMonth.map((xs) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : NaN));
  const known = monthAvg.filter((x) => Number.isFinite(x));
  const mean = known.length ? known.reduce((a, x) => a + x, 0) / known.length : 0;
  const seasonIndex = monthAvg.map((x) => (Number.isFinite(x) && mean > 0 && known.length === 12 ? x / mean : 1));
  let seasonSum = 0;
  for (let i = 0; i < 7 * HISTORY_WEEKS; i++) seasonSum += seasonIndex[Number(addDays(historyFrom, i).slice(5, 7)) - 1];

  return {
    today,
    flavors: (flavorRows.rows as any[]).map((r) => ({ id: r.id, name: r.name })),
    vessels: planVessels,
    smallPots: vesselRows.filter(isPot).map((v) => v.name),
    potBatches,
    fridgeHalfBarrels,
    fridgeSixtels,
    stock,
    history,
    historyFrom,
    historyTo: addDays(historyTo, -1),
    historyWeeks: HISTORY_WEEKS,
    seasonIndex,
    historySeason: seasonSum / (7 * HISTORY_WEEKS),
    otherTasks: (otherRows.rows as any[]).map((r) => ({ dueDate: r.due_date, kind: r.kind, vesselName: r.vessel_name, flavorName: r.flavor_name })),
  };
}

/** The checklist a line goes on. Kegging is on Brewing when it comes straight out of a fermenter, and so is cleaning one. */
function areaFor(line: PlanLine, kind: string | undefined): TaskArea {
  if (line.kind === "brew" || line.kind === "drain") return "brewing";
  if ((line.kind === "keg" || line.kind === "clean") && kind === "fermenter") return "brewing";
  return "production";
}

export function registerProductionPlanRoutes(app: Express, deps: { isAuthenticated: Middleware; isAdmin: Middleware }) {
  const { isAuthenticated, isAdmin } = deps;

  app.get("/api/admin/production-plan", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      const inputs = await loadInputs();
      const [settingsRow] = await db.select().from(productionPlanSettings).where(eq(productionPlanSettings.id, SETTINGS_ID));
      const rows = await db.select().from(productionPlanCycles).where(gte(productionPlanCycles.brewDate, addDays(inputs.today, -14)));
      const cycles: SavedCycle[] = rows.map((r) => ({
        brewDay: dayText(r.brewDate as any),
        lines: (r.lines as PlanLine[]) ?? [],
        deployedAt: iso(r.deployedAt),
        updatedAt: iso(r.updatedAt)!,
      }));
      res.json({ settings: withDefaults(settingsRow?.settings), settingsSaved: !!settingsRow, inputs, cycles });
    } catch (e) {
      sendError(res, e, "Couldn't load the plan");
    }
  });

  app.put("/api/admin/production-plan/settings", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      // Over the saved settings: a page loaded before a setting was added sends the rest
      // without it, and it stays as saved.
      const [saved] = await db.select().from(productionPlanSettings).where(eq(productionPlanSettings.id, SETTINGS_ID));
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const parsed = planSettingsSchema.safeParse({ ...withDefaults(saved?.settings), ...body });
      if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the settings" });
      if (parsed.data.maxWeeks < parsed.data.minWeeks) return res.status(400).json({ message: "The most weeks of stock can't be below the least." });
      const now = new Date();
      await db.insert(productionPlanSettings)
        .values({ id: SETTINGS_ID, settings: parsed.data, updatedAt: now, updatedByUserId: actingUserId(req) })
        .onConflictDoUpdate({ target: productionPlanSettings.id, set: { settings: parsed.data, updatedAt: now, updatedByUserId: actingUserId(req) } });
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't save the settings");
    }
  });

  // A cycle's lines as tweaked. Nothing reaches the tank map until it is deployed.
  app.put("/api/admin/production-plan/cycles/:brewDate", isAuthenticated, isAdmin, async (req: any, res) => {
    const brewDate = String(req.params.brewDate);
    const parsed = planLinesSchema.safeParse(req.body?.lines);
    if (!isDay(brewDate)) return res.status(400).json({ message: "That isn't a day." });
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the lines" });
    try {
      const now = new Date();
      await db.insert(productionPlanCycles)
        .values({ brewDate, lines: parsed.data, updatedAt: now, updatedByUserId: actingUserId(req) })
        .onConflictDoUpdate({ target: productionPlanCycles.brewDate, set: { lines: parsed.data, updatedAt: now, updatedByUserId: actingUserId(req) } });
      res.json({ ok: true, updatedAt: now.toISOString() });
    } catch (e) {
      sendError(res, e, "Couldn't save the cycle");
    }
  });

  // Forget a cycle's saved lines, so the page proposes it afresh. Its tasks on the tank map stay.
  app.delete("/api/admin/production-plan/cycles/:brewDate", isAuthenticated, isAdmin, async (req, res) => {
    const brewDate = String(req.params.brewDate);
    if (!isDay(brewDate)) return res.status(400).json({ message: "That isn't a day." });
    try {
      const [row] = await db.select().from(productionPlanCycles).where(eq(productionPlanCycles.brewDate, brewDate));
      if (row?.deployedAt) return res.status(409).json({ message: "This cycle is on the tank map. Take it off first, or change it and deploy again." });
      await db.delete(productionPlanCycles).where(eq(productionPlanCycles.brewDate, brewDate));
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, "Couldn't reset the cycle");
    }
  });

  // Put a cycle on the checklists.
  app.post("/api/admin/production-plan/cycles/:brewDate/deploy", isAuthenticated, isAdmin, async (req: any, res) => {
    const brewDate = String(req.params.brewDate);
    const parsed = planLinesSchema.safeParse(req.body?.lines);
    if (!isDay(brewDate)) return res.status(400).json({ message: "That isn't a day." });
    if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the lines" });
    const lines = parsed.data;
    try {
      const today = breweryToday();
      const settings = withDefaults((await db.select().from(productionPlanSettings).where(eq(productionPlanSettings.id, SETTINGS_ID)))[0]?.settings);
      const days = cycleDays(brewDate, settings);
      const lastDay = days.cans[days.cans.length - 1];
      const vesselRows = await db.select().from(vessels).where(eq(vessels.isActive, true));
      const vesselById = new Map(vesselRows.map((v) => [v.id, v]));
      // A saved line can name a flavor retired since it was saved (review, 2026-12-07): that
      // would put a retired flavor back on the floor, so it's refused.
      const flavorById = new Map((await db.select({ id: flavors.id, name: flavors.name, isActive: flavors.isActive }).from(flavors)).map((f) => [f.id, f]));

      // Every line has to make a task the checklists can take.
      const tasks = lines.map((l, i) => {
        if (l.day < brewDate || daysBetween(brewDate, l.day) > daysBetween(brewDate, lastDay)) throw new HttpError(400, `A line falls on ${l.day}, outside this cycle.`);
        if (l.day < today) throw new HttpError(400, `A line falls on ${l.day}, which has passed.`);
        const from = vesselById.get(l.vesselId);
        if (!from) throw new HttpError(400, "A line names a tank that isn't on the map.");
        const flavor = flavorById.get(l.flavorId);
        if (!flavor) throw new HttpError(400, "A line names a flavor that doesn't exist.");
        if (!flavor.isActive) throw new HttpError(400, `${flavor.name} is retired. Change or take out its lines before putting the cycle on the tank map.`);
        if (l.kind === "brew" && from.kind !== "fermenter") throw new HttpError(400, `${from.name} isn't a fermenter.`);
        // A cleaning (owner, 2026-12-11) is a Clean task listed for the flavor of the brew it
        // comes before: checked off on a tank holding that flavor's starter, the starter stays.
        if (l.kind === "clean" && from.kind !== "fermenter" && from.kind !== "brite") throw new HttpError(400, `${from.name} isn't a tank that is cleaned.`);
        // A drain goes into a brite, or into kegs in the fridge (owner, 2026-12-04).
        const to = l.kind === "drain" && l.toVesselId ? vesselById.get(l.toVesselId) ?? null : null;
        const intoKegs = to?.kind === "fridge";
        if (l.kind === "drain") {
          if (from.kind !== "fermenter") throw new HttpError(400, `Drains come from a fermenter, not ${from.name}.`);
          if (!to || (to.kind !== "brite" && to.kind !== "fridge")) throw new HttpError(400, `The drain from ${from.name} needs a brite, or kegs in the fridge, to go to.`);
        }
        if (l.kind === "can" && from.kind !== "brite" && from.kind !== "fridge") throw new HttpError(400, `Canning comes from a brite or the fridge, not ${from.name}.`);
        const fields = taskFieldsSchema.parse({
          dueDate: l.day,
          kind: l.kind,
          area: areaFor(l, from.kind),
          vesselId: l.vesselId,
          toVesselId: l.kind === "drain" ? l.toVesselId : null,
          flavorId: l.flavorId,
          gallons: l.kind === "brew" || (l.kind === "drain" && !intoKegs) ? l.gallons : null,
          cases: l.kind === "can" ? l.cases : null,
          halfBarrels: l.kind === "keg" || intoKegs ? l.halfBarrels : null,
          sixtels: l.kind === "keg" || intoKegs ? l.sixtels : null,
          title: null,
          notes: "From the production plan",
        });
        const problem = taskProblem(fields, to?.kind as VesselKind | undefined);
        if (problem) throw new HttpError(400, `${from.name}, ${l.day}: ${problem}`);
        return { ...fields, order: i };
      });

      const result = await db.transaction(async (tx) => {
        // One deploy of a cycle at a time (review, 2026-12-07): two at once each read and
        // replaced the same tasks, and both inserted a full set. Held until this commits.
        await lockCycle(tx, brewDate);
        // A line already done is one with the same day, kind, tanks and flavor: a fermenter drained
        // into a brite and into the fridge the same day is two tasks.
        const key = (t: { dueDate: string; kind: string; vesselId: string | null; toVesselId: string | null; flavorId: string | null }) =>
          `${t.dueDate}|${t.kind}|${t.vesselId}|${t.toVesselId ?? ""}|${t.flavorId}`;
        // The cycle's tasks are held before they're sorted into done and not (review, 2026-12-07):
        // one checked off between the two was read as not done, survived the delete as done, and
        // went back on as an open copy. Checking a task off and reopening one take the same row
        // lock, so one in progress finishes first and counts as done, and one that starts now
        // waits, then finds its task replaced ("No such task") having recorded nothing.
        const current = await tx.select().from(floorTasks).where(eq(floorTasks.planBrewDate, brewDate)).for("update");
        const done = current.filter((t) => t.doneAt);
        const doneKeys = new Set(done.map(key));
        const openIds = current.filter((t) => !t.doneAt).map((t) => t.id);
        const removed = openIds.length
          ? await tx.delete(floorTasks).where(inArray(floorTasks.id, openIds)).returning({ id: floorTasks.id })
          : [];
        const fresh = tasks.filter((t) => !doneKeys.has(key(t)));
        if (fresh.length) {
          await tx.insert(floorTasks).values(fresh.map((t) => ({
            dueDate: t.dueDate,
            kind: t.kind,
            area: t.area,
            vesselId: t.vesselId,
            toVesselId: t.toVesselId,
            flavorId: t.flavorId,
            gallons: t.gallons === null ? null : t.gallons.toFixed(2),
            cases: t.cases,
            halfBarrels: t.halfBarrels,
            sixtels: t.sixtels,
            notes: t.notes,
            displayOrder: 100 + t.order,
            planBrewDate: brewDate,
            createdByUserId: actingUserId(req),
          })));
        }
        const now = new Date();
        await tx.insert(productionPlanCycles)
          .values({ brewDate, lines, deployedAt: now, deployedByUserId: actingUserId(req), updatedAt: now, updatedByUserId: actingUserId(req) })
          .onConflictDoUpdate({ target: productionPlanCycles.brewDate, set: { lines, deployedAt: now, deployedByUserId: actingUserId(req), updatedAt: now, updatedByUserId: actingUserId(req) } });
        return { added: fresh.length, replaced: removed.length, kept: done.length, deployedAt: now.toISOString() };
      });
      res.json(result);
    } catch (e) {
      sendError(res, e, "Couldn't put the cycle on the tank map");
    }
  });

  // Take a cycle off the checklists: its tasks that aren't done go; its lines stay saved.
  app.delete("/api/admin/production-plan/cycles/:brewDate/deploy", isAuthenticated, isAdmin, async (req: any, res) => {
    const brewDate = String(req.params.brewDate);
    if (!isDay(brewDate)) return res.status(400).json({ message: "That isn't a day." });
    try {
      const result = await db.transaction(async (tx) => {
        await lockCycle(tx, brewDate);
        // Held as on deploy, so a task being checked off now is either done first or finds itself gone.
        const current = await tx.select({ id: floorTasks.id, doneAt: floorTasks.doneAt }).from(floorTasks).where(eq(floorTasks.planBrewDate, brewDate)).for("update");
        const done = current.filter((t) => t.doneAt);
        const openIds = current.filter((t) => !t.doneAt).map((t) => t.id);
        const removed = openIds.length
          ? await tx.delete(floorTasks).where(inArray(floorTasks.id, openIds)).returning({ id: floorTasks.id })
          : [];
        await tx.update(productionPlanCycles).set({ deployedAt: null, deployedByUserId: null, updatedAt: new Date(), updatedByUserId: actingUserId(req) })
          .where(eq(productionPlanCycles.brewDate, brewDate));
        return { removed: removed.length, kept: done.length };
      });
      res.json(result);
    } catch (e) {
      sendError(res, e, "Couldn't take the cycle off the tank map");
    }
  });

  // How the deployed cycles' tasks stand, for the page: done or not, by cycle.
  app.get("/api/admin/production-plan/tasks", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      const rows = await db.select({ planBrewDate: floorTasks.planBrewDate, doneAt: floorTasks.doneAt })
        .from(floorTasks).where(isNotNull(floorTasks.planBrewDate));
      const byCycle: Record<string, { total: number; done: number }> = {};
      for (const r of rows) {
        const k = dayText(r.planBrewDate as any);
        const c = (byCycle[k] ??= { total: 0, done: 0 });
        c.total += 1;
        if (r.doneAt) c.done += 1;
      }
      res.json(byCycle);
    } catch (e) {
      sendError(res, e, "Couldn't read the plan's tasks");
    }
  });
}
