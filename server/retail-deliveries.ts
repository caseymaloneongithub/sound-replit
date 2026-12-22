/**
 * Retail orders on a delivery day (owner, 2026-12-22: "i want to have the option to add
 * retail orders to deliveries and add an address and notes if necessary").
 *
 * What a delivery is and where the order's row keeps it: shared/retail-delivery.ts. This
 * file reads and writes it, and gives the delivery pages their lists:
 *
 *   GET    /api/delivery/retail/:date         the day's retail deliveries
 *   GET    /api/delivery/retail-range         the same over several days (the weekly report)
 *   GET    /api/delivery/retail-candidates    open retail orders that can be put on a day
 *   PUT    /api/delivery/retail/:orderId      put an order on a day, or change its day, address or notes
 *   DELETE /api/delivery/retail/:orderId      take it off: a pickup order again
 *
 * Staff may do all of it, as they may build the rest of a delivery day: none of it moves
 * money. The order's total, what was paid and its items are untouched.
 *
 * The route itself (optimize, Driver Mode, the packet) is in server/routes.ts with the
 * other kinds of stop, and reads retail deliveries through the functions exported here.
 */
import type { Express, RequestHandler } from "express";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, like, lt, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db } from "./db";
import {
  deliveryRoutes,
  flavors,
  products,
  retailOrderItems,
  retailOrderItemsV2,
  retailOrders,
  retailProducts,
  users,
} from "@shared/schema";
import { formatInTimeZone } from "date-fns-tz";
import { PICKUP_POLICY, pickupDayFromYMD } from "@shared/pickup-policy";
import {
  RETAIL_DELIVERY,
  RETAIL_OPEN_STATUSES,
  deliveryAddressLine,
  isRetailOpen,
  readDeliveryRecord,
  retailScheduledDay,
  sameDeliveryPlace,
  type DeliveryAddress,
  type RetailDelivery,
  type RetailDeliveryCandidate,
  type RetailDeliveryLine,
  type RetailDeliveryRecord,
  type RetailDeliverySaved,
} from "@shared/retail-delivery";
import { amountOwed, effectiveAmountPaid } from "./retail-order-edits";
import { geocodeAddress } from "./mapbox-service";

type OrderRow = typeof retailOrders.$inferSelect;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const money = (n: number) => Number(n.toFixed(2));
const text = (s: string | null | undefined) => (s ?? "").trim();

/** The day after a YYYY-MM-DD day, as YYYY-MM-DD. */
function nextDay(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * The stretch of time a delivery day covers: midnight in Seattle to the next midnight
 * there. A delivery day is stored as that first midnight (pickupDayFromYMD), the way a
 * pickup day is. Null when the text is not a real day.
 */
export function retailDeliveryDayBounds(from: string, toExclusive: string = nextDay(from)): [Date, Date] | null {
  if (!YMD.test(from) || !YMD.test(toExclusive)) return null;
  const start = pickupDayFromYMD(from);
  const end = pickupDayFromYMD(toExclusive);
  return start && end && end > start ? [start, end] : null;
}

/** What each order holds, named the way a receipt names it. */
async function linesOf(orderIds: string[]): Promise<Map<string, RetailDeliveryLine[]>> {
  const out = new Map<string, RetailDeliveryLine[]>();
  if (orderIds.length === 0) return out;
  const add = (orderId: string, line: RetailDeliveryLine) => {
    const list = out.get(orderId);
    if (list) list.push(line);
    else out.set(orderId, [line]);
  };

  const [legacy, current] = await Promise.all([
    db
      .select({ orderId: retailOrderItems.orderId, name: products.name, quantity: retailOrderItems.quantity })
      .from(retailOrderItems)
      .innerJoin(products, eq(products.id, retailOrderItems.productId))
      .where(inArray(retailOrderItems.orderId, orderIds)),
    db
      .select({
        orderId: retailOrderItemsV2.orderId,
        quantity: retailOrderItemsV2.quantity,
        notes: retailOrderItemsV2.notes,
        productName: retailProducts.productName,
        unitDescription: retailProducts.unitDescription,
        flavorName: flavors.name,
      })
      .from(retailOrderItemsV2)
      .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
      // The flavor chosen, else the product's own: a mixed case has no fixed flavor.
      .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
      .where(inArray(retailOrderItemsV2.orderId, orderIds)),
  ]);

  for (const l of legacy) add(l.orderId, { label: l.name, quantity: l.quantity });
  for (const l of current) {
    // A split case says both halves in its packing note ("Split: 6 A / 6 B").
    const flavor = /^Split: /.test(l.notes ?? "") ? l.notes!.replace(/^Split: /, "") : (l.flavorName ?? l.productName);
    add(l.orderId, { label: flavor ? `${flavor} — ${l.unitDescription}` : l.unitDescription, quantity: l.quantity });
  }
  out.forEach((list) => list.sort((a, b) => a.label.localeCompare(b.label)));
  return out;
}

/**
 * What these orders take off the shelf, line by line: the flavor and the container of the
 * finished-goods row a line comes off when its order is fulfilled (storage's
 * updateRetailOrderStatus resolves it the same way). A line with no container, a keg for
 * one, is counted by nobody's stock.
 */
export async function retailShelfDemand(orderIds: string[]): Promise<Array<{ flavor: string | null; container: string | null; unit: string; quantity: number }>> {
  if (orderIds.length === 0) return [];
  const anchor = alias(products, "anchor");
  const [legacy, current] = await Promise.all([
    db
      .select({ flavor: flavors.name, container: products.container, unit: products.name, quantity: retailOrderItems.quantity })
      .from(retailOrderItems)
      .innerJoin(products, eq(products.id, retailOrderItems.productId))
      .leftJoin(flavors, eq(flavors.id, products.flavorId))
      .where(inArray(retailOrderItems.orderId, orderIds)),
    db
      .select({
        flavor: flavors.name,
        container: sql<string | null>`COALESCE(${retailProducts.container}, ${anchor.container})`,
        unit: retailProducts.unitDescription,
        quantity: retailOrderItemsV2.quantity,
      })
      .from(retailOrderItemsV2)
      .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
      .leftJoin(anchor, eq(anchor.id, retailProducts.finishedProductId))
      .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
      .where(inArray(retailOrderItemsV2.orderId, orderIds)),
  ]);
  return [...legacy, ...current];
}

const addressOf = (o: OrderRow): DeliveryAddress => ({
  address1: text(o.shipAddress1),
  address2: text(o.shipAddress2) || null,
  city: text(o.shipCity),
  state: text(o.shipState),
  zip: text(o.shipZip),
});

function toDelivery(o: OrderRow, lines: RetailDeliveryLine[]): RetailDelivery {
  const record = readDeliveryRecord(o.shippingQuote);
  const address = addressOf(o);
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    userId: o.userId,
    customerName: o.customerName,
    customerEmail: o.customerEmail,
    customerPhone: text(o.customerPhone) || null,
    day: retailScheduledDay(o.pickupDate) ?? "",
    status: o.status,
    delivered: o.status === "fulfilled",
    ...address,
    addressLine: deliveryAddressLine(address),
    notes: record?.notes ?? null,
    orderNotes: text(o.notes) || null,
    latitude: record?.latitude ?? null,
    longitude: record?.longitude ?? null,
    total: Number(o.totalAmount),
    due: money(Math.max(0, amountOwed(o) - effectiveAmountPaid(o))),
    isSubscriptionOrder: o.isSubscriptionOrder,
    lines,
  };
}

async function toDeliveries(rows: OrderRow[]): Promise<RetailDelivery[]> {
  const lines = await linesOf(rows.map((o) => o.id));
  return rows.map((o) => toDelivery(o, lines.get(o.id) ?? []));
}

/** A delivery that still stands: not cancelled, not deleted. */
const standing = and(
  eq(retailOrders.fulfillmentMethod, RETAIL_DELIVERY),
  isNull(retailOrders.deletedAt),
  ne(retailOrders.status, "cancelled"),
);

/**
 * The retail orders set for delivery from one day up to, not including, another: the
 * ones still to go and the ones delivered. One day when only `from` is given.
 */
export async function retailDeliveriesBetween(from: string, toExclusive?: string): Promise<RetailDelivery[]> {
  const bounds = retailDeliveryDayBounds(from, toExclusive);
  if (!bounds) return [];
  const rows = await db
    .select()
    .from(retailOrders)
    .where(and(standing, gte(retailOrders.pickupDate, bounds[0]), lt(retailOrders.pickupDate, bounds[1])))
    .orderBy(asc(retailOrders.pickupDate), asc(retailOrders.orderDate));
  return toDeliveries(rows);
}

/** One day's retail deliveries. */
export const retailDeliveriesForDay = (date: string) => retailDeliveriesBetween(date);

/** The deliveries among these orders, by order id: what a saved route's retail stops are now. */
export async function retailDeliveriesByIds(orderIds: string[]): Promise<Map<string, RetailDelivery>> {
  const wanted = Array.from(new Set(orderIds.filter(Boolean)));
  if (wanted.length === 0) return new Map();
  const rows = await db.select().from(retailOrders).where(and(standing, inArray(retailOrders.id, wanted)));
  return new Map((await toDeliveries(rows)).map((d) => [d.id, d]));
}

/**
 * Remove every saved route that drives to this order. A route is kept as a list of its
 * stops in drive order; a retail stop is in it by the order's id. Returns how many went.
 *
 * As with a wholesale order that changes store or day: the stored legs and the packet
 * both point at the old stop, so the route is cleared for the Routes page to build again.
 */
export async function clearRoutesWithRetailOrder(orderId: string): Promise<number> {
  const candidates = await db
    .select({ id: deliveryRoutes.id, optimizedStops: deliveryRoutes.optimizedStops })
    .from(deliveryRoutes)
    .where(like(deliveryRoutes.optimizedStops, `%${orderId}%`));
  const holding = candidates.filter((r) => {
    try {
      const stops = JSON.parse(r.optimizedStops ?? "[]");
      return Array.isArray(stops) && stops.some((s: any) => s?.type === "retail" && String(s.id) === orderId);
    } catch {
      return false;
    }
  });
  if (holding.length === 0) return 0;
  await db.delete(deliveryRoutes).where(inArray(deliveryRoutes.id, holding.map((r) => r.id)));
  return holding.length;
}

/**
 * A retail order as its own customer may see it: the delivery's address and day are
 * theirs, the driver's notes and the map pin are the brewery's.
 */
export function withoutDeliveryRecord<T extends { fulfillmentMethod?: string | null; shippingQuote?: unknown }>(order: T): T {
  return order.fulfillmentMethod === RETAIL_DELIVERY ? { ...order, shippingQuote: null } : order;
}

/**
 * What a receipt says about a delivery: the day and where it goes. Undefined on an order
 * that is not on a delivery day, so the receipt reads as it always did.
 */
export function receiptDeliveryFor(order: OrderRow): { day: string | null; addressLines: string[] } | undefined {
  if (order.fulfillmentMethod !== RETAIL_DELIVERY) return undefined;
  const a = addressOf(order);
  return {
    day: order.pickupDate ? formatInTimeZone(new Date(order.pickupDate), PICKUP_POLICY.timezone, "EEEE, MMM d") : null,
    addressLines: [[a.address1, a.address2].filter(Boolean).join(", "), `${a.city}, ${a.state} ${a.zip}`.trim()].filter(Boolean),
  };
}

/** Open retail orders that can be put on a delivery day, newest first, each with an address to start from. */
export async function retailDeliveryCandidates(): Promise<RetailDeliveryCandidate[]> {
  const rows = await db
    .select()
    .from(retailOrders)
    .where(and(
      isNull(retailOrders.deletedAt),
      inArray(retailOrders.status, [...RETAIL_OPEN_STATUSES]),
      // An order that ships goes by carrier, with its own labels.
      ne(retailOrders.fulfillmentMethod, "ship"),
    ))
    .orderBy(desc(retailOrders.orderDate))
    .limit(500);
  if (rows.length === 0) return [];

  const userIds = Array.from(new Set(rows.map((o) => o.userId).filter((id): id is string => !!id)));
  const emails = Array.from(new Set(rows.map((o) => text(o.customerEmail).toLowerCase()).filter(Boolean)));
  const [lines, accounts, earlier] = await Promise.all([
    linesOf(rows.map((o) => o.id)),
    userIds.length
      ? db
          .select({ id: users.id, address: users.address, city: users.city, state: users.state, zipCode: users.zipCode })
          .from(users)
          .where(inArray(users.id, userIds))
      : Promise.resolve([]),
    // Where these customers' deliveries went before, newest first.
    db
      .select({
        userId: retailOrders.userId,
        email: retailOrders.customerEmail,
        shipAddress1: retailOrders.shipAddress1,
        shipAddress2: retailOrders.shipAddress2,
        shipCity: retailOrders.shipCity,
        shipState: retailOrders.shipState,
        shipZip: retailOrders.shipZip,
      })
      .from(retailOrders)
      .where(and(
        eq(retailOrders.fulfillmentMethod, RETAIL_DELIVERY),
        isNull(retailOrders.deletedAt),
        isNotNull(retailOrders.shipAddress1),
        or(
          userIds.length ? inArray(retailOrders.userId, userIds) : sql`false`,
          emails.length ? inArray(sql`lower(${retailOrders.customerEmail})`, emails) : sql`false`,
        ),
      ))
      .orderBy(desc(retailOrders.orderDate)),
  ]);

  const accountById = new Map(accounts.map((u) => [u.id, u]));
  const lastByUser = new Map<string, (typeof earlier)[number]>();
  const lastByEmail = new Map<string, (typeof earlier)[number]>();
  for (const e of earlier) {
    if (e.userId && !lastByUser.has(e.userId)) lastByUser.set(e.userId, e);
    const email = text(e.email).toLowerCase();
    if (email && !lastByEmail.has(email)) lastByEmail.set(email, e);
  }

  return rows.map((o) => {
    const delivery = o.fulfillmentMethod === RETAIL_DELIVERY;
    const own = delivery && text(o.shipAddress1) ? addressOf(o) : null;
    const last = (o.userId ? lastByUser.get(o.userId) : undefined) ?? lastByEmail.get(text(o.customerEmail).toLowerCase());
    const account = o.userId ? accountById.get(o.userId) : undefined;
    const suggested: RetailDeliveryCandidate["suggested"] = own
      ? { ...own, from: "order" }
      : last && text(last.shipAddress1)
        ? {
            address1: text(last.shipAddress1),
            address2: text(last.shipAddress2) || null,
            city: text(last.shipCity),
            state: text(last.shipState),
            zip: text(last.shipZip),
            from: "last_delivery",
          }
        : account && text(account.address)
          ? { address1: text(account.address), address2: null, city: text(account.city), state: text(account.state), zip: text(account.zipCode), from: "account" }
          : null;
    return {
      id: o.id,
      orderNumber: o.orderNumber,
      userId: o.userId,
      customerName: o.customerName,
      status: o.status,
      scheduledDay: retailScheduledDay(o.pickupDate),
      delivery,
      notes: delivery ? readDeliveryRecord(o.shippingQuote)?.notes ?? null : null,
      lines: lines.get(o.id) ?? [],
      suggested,
    };
  });
}

/** A change that can't be made, with the status the route answers and words for the person. */
class DeliveryRefused extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const saveSchema = z.object({
  date: z.string().regex(YMD, "The delivery day has to be a date."),
  address1: z.string().trim().min(3, "Enter the street address.").max(200),
  address2: z.string().trim().max(100).nullish(),
  city: z.string().trim().min(2, "Enter the city.").max(100),
  state: z.string().trim().max(30).nullish(),
  zip: z.string().trim().max(15).nullish(),
  notes: z.string().trim().max(1000, "Notes can be up to 1,000 characters.").nullish(),
});

/**
 * Put a retail order on a delivery day, or change a delivery's day, address or notes.
 *
 * The address is looked up on the map before anything is written. One that can't be
 * placed is saved all the same, with no pin: the order shows on the day as needing its
 * address looked at, and no route goes there until it has one.
 */
export async function saveRetailDelivery(orderId: string, input: z.infer<typeof saveSchema>, userId: string | null): Promise<RetailDeliverySaved> {
  const day = pickupDayFromYMD(input.date);
  if (!day) throw new DeliveryRefused(400, "That delivery day isn't a real day. Nothing was changed.");

  const [before] = await db.select().from(retailOrders).where(and(eq(retailOrders.id, orderId), isNull(retailOrders.deletedAt)));
  if (!before) throw new DeliveryRefused(404, "That order wasn't found.");
  const wanted: DeliveryAddress = {
    address1: input.address1,
    address2: text(input.address2) || null,
    city: input.city,
    state: text(input.state) || "WA",
    zip: text(input.zip),
  };

  // The pin it has is kept while the address stays the same; otherwise the map is asked.
  const had = before.fulfillmentMethod === RETAIL_DELIVERY ? readDeliveryRecord(before.shippingQuote) : null;
  let pin: Pick<RetailDeliveryRecord, "latitude" | "longitude" | "geocodedAt"> | null =
    had && had.latitude != null && sameDeliveryPlace(addressOf(before), wanted)
      ? { latitude: had.latitude, longitude: had.longitude, geocodedAt: had.geocodedAt }
      : null;
  if (!pin) {
    const found = await geocodeAddress(wanted.address1, wanted.city, wanted.state, wanted.zip);
    if (found) {
      pin = { latitude: found.latitude, longitude: found.longitude, geocodedAt: new Date().toISOString() };
      // A ZIP left blank is filled from the place the map found, so a wrong match shows.
      if (!wanted.zip && found.zipCode) wanted.zip = found.zipCode;
    }
  }

  const moved = await db.transaction(async (tx) => {
    // The order as it stands, held until this commits: it may have been fulfilled or
    // cancelled since the page listed it.
    const [o] = await tx.select().from(retailOrders).where(and(eq(retailOrders.id, orderId), isNull(retailOrders.deletedAt))).for("update");
    if (!o) throw new DeliveryRefused(404, "That order wasn't found.");
    if (o.fulfillmentMethod === "ship") throw new DeliveryRefused(409, "This order ships by carrier, so it can't go on a delivery day.");
    if (!isRetailOpen(o.status)) {
      throw new DeliveryRefused(409, o.status === "cancelled"
        ? "This order has been cancelled. Nothing was changed."
        : "This order has already been fulfilled. Nothing was changed.");
    }
    const existing = o.fulfillmentMethod === RETAIL_DELIVERY ? readDeliveryRecord(o.shippingQuote) : null;
    const record: RetailDeliveryRecord = {
      kind: "local_delivery",
      notes: text(input.notes) || null,
      latitude: pin?.latitude ?? null,
      longitude: pin?.longitude ?? null,
      geocodedAt: pin?.geocodedAt ?? null,
      // The day it had as a pickup order, kept through later changes of delivery day.
      pickupDateBefore: existing ? existing.pickupDateBefore : (o.pickupDate ? new Date(o.pickupDate).toISOString() : null),
      addedByUserId: existing ? existing.addedByUserId : userId,
      addedAt: existing ? existing.addedAt : new Date().toISOString(),
    };
    await tx
      .update(retailOrders)
      .set({
        fulfillmentMethod: RETAIL_DELIVERY,
        shipAddress1: wanted.address1,
        shipAddress2: wanted.address2,
        shipCity: wanted.city,
        shipState: wanted.state,
        shipZip: wanted.zip || null,
        pickupDate: day,
        shippingQuote: record,
        updatedAt: new Date(),
      })
      .where(eq(retailOrders.id, orderId));
    // A route that drives to it is out of date once it goes somewhere else or on another day.
    const wasDelivery = o.fulfillmentMethod === RETAIL_DELIVERY;
    const dayChanged = wasDelivery && retailScheduledDay(o.pickupDate) !== input.date;
    const placeChanged = wasDelivery && (!sameDeliveryPlace(addressOf(o), wanted) || existing?.latitude !== record.latitude || existing?.longitude !== record.longitude);
    return dayChanged || placeChanged;
  });

  let routesCleared = 0;
  if (moved) {
    try {
      routesCleared = await clearRoutesWithRetailOrder(orderId);
    } catch (error: any) {
      // The delivery is saved; Driver Mode marks a stop whose pin has moved.
      console.error(`[DELIVERY] Retail order ${before.orderNumber} saved, but clearing its saved routes failed: ${error?.message}`);
    }
  }

  const delivery = (await retailDeliveriesByIds([orderId])).get(orderId);
  if (!delivery) throw new Error("the delivery was saved but couldn't be read back");
  return { delivery, placed: delivery.latitude != null, routesCleared };
}

/**
 * Take a retail order off deliveries: it is a pickup order again, on the day it had
 * before. A delivered order is left alone.
 */
export async function removeRetailDelivery(orderId: string): Promise<{ orderNumber: string; routesCleared: number }> {
  const orderNumber = await db.transaction(async (tx) => {
    const [o] = await tx.select().from(retailOrders).where(and(eq(retailOrders.id, orderId), isNull(retailOrders.deletedAt))).for("update");
    if (!o) throw new DeliveryRefused(404, "That order wasn't found.");
    if (o.fulfillmentMethod !== RETAIL_DELIVERY) throw new DeliveryRefused(409, "This order isn't on a delivery day any more.");
    if (o.status === "fulfilled") throw new DeliveryRefused(409, "This order has been delivered, so it stays on its day.");
    const record = readDeliveryRecord(o.shippingQuote);
    await tx
      .update(retailOrders)
      .set({
        fulfillmentMethod: "pickup",
        shipAddress1: null,
        shipAddress2: null,
        shipCity: null,
        shipState: null,
        shipZip: null,
        // With no record of the day before, the day it has is kept.
        pickupDate: record ? (record.pickupDateBefore ? new Date(record.pickupDateBefore) : null) : o.pickupDate,
        shippingQuote: null,
        updatedAt: new Date(),
      })
      .where(eq(retailOrders.id, orderId));
    return o.orderNumber;
  });

  let routesCleared = 0;
  try {
    routesCleared = await clearRoutesWithRetailOrder(orderId);
  } catch (error: any) {
    console.error(`[DELIVERY] Retail order ${orderNumber} taken off deliveries, but clearing its saved routes failed: ${error?.message}`);
  }
  return { orderNumber, routesCleared };
}

export function registerRetailDeliveryRoutes(app: Express, guards: { isAuthenticated: RequestHandler; isStaffOrAdmin: RequestHandler }) {
  const { isAuthenticated, isStaffOrAdmin } = guards;

  const refuse = (res: any, error: unknown, doing: string) => {
    if (error instanceof DeliveryRefused) return res.status(error.status).json({ message: error.message });
    console.error(`Error ${doing}:`, error);
    return res.status(500).json({ message: `Error ${doing}: ${(error as any)?.message ?? "unknown"}` });
  };

  app.get("/api/delivery/retail-candidates", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      res.json(await retailDeliveryCandidates());
    } catch (error) {
      refuse(res, error, "listing the retail orders");
    }
  });

  app.get("/api/delivery/retail-range", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const from = String(req.query.from ?? "");
      const to = String(req.query.to ?? "");
      if (!retailDeliveryDayBounds(from, to)) return res.status(400).json({ message: "from and to must be YYYY-MM-DD days, to after from" });
      res.json(await retailDeliveriesBetween(from, to));
    } catch (error) {
      refuse(res, error, "listing the retail deliveries");
    }
  });

  app.get("/api/delivery/retail/:date", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      if (!retailDeliveryDayBounds(req.params.date)) return res.status(400).json({ message: "Date must be YYYY-MM-DD" });
      res.json(await retailDeliveriesForDay(req.params.date));
    } catch (error) {
      refuse(res, error, "listing the day's retail deliveries");
    }
  });

  app.put("/api/delivery/retail/:orderId", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    try {
      const parsed = saveSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the delivery's details." });
      res.json(await saveRetailDelivery(req.params.orderId, parsed.data, req.user?.id ?? null));
    } catch (error) {
      refuse(res, error, "saving the delivery");
    }
  });

  app.delete("/api/delivery/retail/:orderId", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      res.json({ success: true, ...(await removeRetailDelivery(req.params.orderId)) });
    } catch (error) {
      refuse(res, error, "taking the order off deliveries");
    }
  });
}
