/**
 * Deleted wholesale orders (owner, 2026-12-21: INV-2026-0131 could not be found after the
 * customer paid it by check. It had been deleted three weeks earlier, nothing on any
 * screen said so, and nothing anywhere said by whom).
 *
 * Deleting a wholesale order is a soft delete: its row and lines stay, deleted_at is set,
 * the stock it took goes back, and every list leaves it out. This file is everything
 * about such an order from then on, all of it for admins only:
 *
 * - deleting one, which now keeps the login that did it;
 * - the list behind the Deleted tab on Wholesale Orders, each order with its lines;
 * - putting one back.
 *
 * Putting an order back takes no stock. Stock leaves when an order is marked delivered
 * (WHOLESALE_STOCK_OUT_STATUSES; the status routes call storage.applyWholesaleOrderStock),
 * and deleting a delivered order put its stock back. So such an order comes back one step
 * earlier, as packaged: its status and the shelf then agree, and marking it delivered
 * again takes the stock out the usual way, warnings and all. Every other order comes back
 * with the status it had. comesBack() works that out, for the list (so the page can say it
 * before the click) and again under the row's lock when the order is put back.
 *
 * Putting one back also puts it back in front of the overdue reminders, which email the
 * customer (server/invoice-reminders.ts). comesBack() says when the next one would go, so
 * the page can warn first.
 */
import type { Express, RequestHandler } from "express";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import {
  flavors,
  inventoryAdjustments,
  products,
  users,
  wholesaleCustomers,
  wholesaleLocations,
  wholesaleOrderAdjustments,
  wholesaleOrderItems,
  wholesaleOrders,
  wholesaleUnitTypes,
  type WholesaleOrder,
} from "@shared/schema";
import { breweryToday } from "@shared/material-health";
import {
  WHOLESALE_STATUS_BEFORE_STOCK_LEAVES,
  WHOLESALE_STOCK_OUT_STATUSES,
  type ComesBack,
  type DeletedWholesaleOrder,
  type DeletedWholesaleOrders,
  type PutBackResult,
} from "@shared/wholesale-deleted-orders";
import { daysOverdueOn, nextReminder } from "./invoice-reminders";
import { recordEventInTransaction } from "./ops-events";

/** The ledger rows by which an order's stock is taken and put back (storage.applyWholesaleOrderStock). */
const STOCK_REASONS = ["fulfillment", "fulfillment-restore"];

let deleterColumnFound = false;
/**
 * Whether wholesale_orders has deleted_by_user_id yet
 * (scripts/migrate-wholesale-order-deleted-by.sql).
 *
 * The column is read and written only in this file, in plain SQL, and is deliberately not
 * declared on the table in shared/schema.ts: every select of that table names every
 * declared column, so declaring it would break every read of wholesale orders on a
 * database that hasn't had the migration, and the live one is migrated by hand, at the
 * owner's word, at some time of its own. Asked this way, the server runs either side of
 * the migration: without the column an order is deleted, listed and put back as before,
 * and only the deleter goes unrecorded. Once the column has been seen the answer is kept.
 */
async function deleterColumnExists(): Promise<boolean> {
  if (deleterColumnFound) return true;
  const { rows } = await db.execute(sql`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'wholesale_orders' AND column_name = 'deleted_by_user_id'`);
  deleterColumnFound = rows.length > 0;
  return deleterColumnFound;
}

/**
 * Delete an order: any finished-goods stock it took goes back, and the row is kept, marked
 * deleted, with the login that did it. The only way an order is deleted.
 *
 * updated_at is left alone, here and when the order is put back. Its one reader is the
 * Orders Board, which takes it for the time a delivered order with no delivery date was
 * delivered (storage.getWeeklyBoardOrders), and neither deleting an order nor putting it
 * back delivered anything: an order that comes back delivered stays on the week it had.
 *
 * Both halves are one transaction, under the order's row lock (review, 2026-12-21). They
 * used to be two: a failure after the first left a live order whose stock had already gone
 * back, and a "mark delivered" landing between them left a deleted order holding stock.
 * Now either the stock is back and the order is deleted, or nothing has changed.
 */
export async function deleteWholesaleOrder(orderId: string, deletedByUserId: string | null): Promise<void> {
  const withDeleter = await deleterColumnExists();
  const at = new Date().toISOString();
  await storage.applyWholesaleOrderStock(orderId, "restore", deletedByUserId ?? undefined, async (client) => {
    await client.query(
      withDeleter
        ? "UPDATE wholesale_orders SET deleted_at = $2::timestamp, deleted_by_user_id = $3 WHERE id = $1 AND deleted_at IS NULL"
        : "UPDATE wholesale_orders SET deleted_at = $2::timestamp WHERE id = $1 AND deleted_at IS NULL",
      withDeleter ? [orderId, at, deletedByUserId] : [orderId, at],
    );
  });
}

type StockLedger = { net: number; moves: number };

const paymentOf = (order: WholesaleOrder): DeletedWholesaleOrder["payment"] =>
  order.paidAt ? "paid" : order.paymentInitiatedAt && !order.paymentFailedAt ? "processing" : "unpaid";

const personName = (p: { firstName?: string | null; lastName?: string | null; username?: string | null } | null | undefined): string | null =>
  p ? [p.firstName, p.lastName].filter(Boolean).join(" ").trim() || p.username || null : null;

/**
 * How a deleted order comes back. `ledger` is the order's stock rows: moves with a net of
 * zero or more mean it took stock once and has it no longer.
 */
function comesBack(order: WholesaleOrder, ledger: StockLedger | undefined, accountReminders: boolean, now: Date): ComesBack {
  const stockWentBack = WHOLESALE_STOCK_OUT_STATUSES.includes(order.status) && !!ledger && ledger.moves > 0 && ledger.net >= 0;
  const next = accountReminders ? nextReminder(order, now) : null;
  return {
    status: stockWentBack ? WHOLESALE_STATUS_BEFORE_STOCK_LEAVES : order.status,
    stockWentBack,
    reminders: next && order.dueDate
      ? {
          dueDate: new Date(order.dueDate).toISOString(),
          daysOverdue: daysOverdueOn(new Date(order.dueDate), breweryToday(now)),
          nextDay: next.day,
          atNextRun: next.atNextRun,
        }
      : null,
  };
}

const stockMoved = {
  net: sql<number>`coalesce(sum(${inventoryAdjustments.quantity}), 0)::int`,
  moves: sql<number>`count(*)::int`,
};
const stockRowsOf = (orderIds: string[]) =>
  and(
    eq(inventoryAdjustments.orderType, "wholesale"),
    inArray(inventoryAdjustments.reason, STOCK_REASONS),
    inArray(inventoryAdjustments.orderId, orderIds),
  );

/** Every deleted order, the newest deletion first, each with its lines and how it would come back. */
export async function listDeletedWholesaleOrders(now: Date = new Date()): Promise<DeletedWholesaleOrders> {
  const deleterRecorded = await deleterColumnExists();
  const deleterId = deleterRecorded ? sql`"wholesale_orders"."deleted_by_user_id"` : sql`NULL::varchar`;
  const rows = await db
    .select({
      order: wholesaleOrders,
      customerName: wholesaleCustomers.businessName,
      accountReminders: wholesaleCustomers.paymentReminders,
      locationName: wholesaleLocations.locationName,
      deleterFirstName: users.firstName,
      deleterLastName: users.lastName,
      deleterUsername: users.username,
    })
    .from(wholesaleOrders)
    .innerJoin(wholesaleCustomers, eq(wholesaleOrders.customerId, wholesaleCustomers.id))
    .leftJoin(wholesaleLocations, eq(wholesaleOrders.locationId, wholesaleLocations.id))
    .leftJoin(users, sql`${users.id} = ${deleterId}`)
    .where(isNotNull(wholesaleOrders.deletedAt))
    .orderBy(desc(wholesaleOrders.deletedAt));
  if (rows.length === 0) return { orders: [], deleterRecorded };

  const ids = rows.map((r) => r.order.id);
  const [lines, adjustments, ledgers] = await Promise.all([
    db
      .select({
        id: wholesaleOrderItems.id,
        orderId: wholesaleOrderItems.orderId,
        quantity: wholesaleOrderItems.quantity,
        unitPrice: wholesaleOrderItems.unitPrice,
        unitTypeName: wholesaleUnitTypes.name,
        flavorName: flavors.name,
        productName: products.name,
      })
      .from(wholesaleOrderItems)
      // Orders are placed as unit type + flavor; product_id is the legacy column.
      .leftJoin(products, eq(wholesaleOrderItems.productId, products.id))
      .leftJoin(wholesaleUnitTypes, eq(wholesaleOrderItems.unitTypeId, wholesaleUnitTypes.id))
      .leftJoin(flavors, eq(wholesaleOrderItems.flavorId, flavors.id))
      .where(inArray(wholesaleOrderItems.orderId, ids)),
    db
      .select()
      .from(wholesaleOrderAdjustments)
      .where(inArray(wholesaleOrderAdjustments.orderId, ids))
      .orderBy(asc(wholesaleOrderAdjustments.createdAt)),
    db
      .select({ orderId: inventoryAdjustments.orderId, ...stockMoved })
      .from(inventoryAdjustments)
      .where(stockRowsOf(ids))
      .groupBy(inventoryAdjustments.orderId),
  ]);
  const ledgerOf = new Map(ledgers.map((l) => [l.orderId, l]));

  const orders = rows.map((r): DeletedWholesaleOrder => {
    const o = r.order;
    return {
      id: o.id,
      invoiceNumber: o.invoiceNumber,
      customerId: o.customerId,
      customerName: r.customerName,
      locationName: r.locationName,
      fulfillmentMethod: o.fulfillmentMethod,
      orderDate: new Date(o.orderDate).toISOString(),
      deliveryDate: o.deliveryDate ? new Date(o.deliveryDate).toISOString() : null,
      totalAmount: o.totalAmount,
      poNumber: o.poNumber,
      notes: o.notes,
      status: o.status,
      payment: paymentOf(o),
      paidAt: o.paidAt ? new Date(o.paidAt).toISOString() : null,
      deletedAt: new Date(o.deletedAt!).toISOString(),
      deletedBy: personName({ firstName: r.deleterFirstName, lastName: r.deleterLastName, username: r.deleterUsername }),
      lines: lines
        .filter((l) => l.orderId === o.id)
        .map((l) => ({
          id: l.id,
          name: l.flavorName && l.unitTypeName
            ? `${l.flavorName} - ${l.unitTypeName}`
            : l.productName || l.unitTypeName || l.flavorName || "Unknown item",
          quantity: l.quantity,
          unitPrice: l.unitPrice,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      adjustments: adjustments.filter((a) => a.orderId === o.id).map((a) => ({ id: a.id, label: a.label, amount: a.amount })),
      comesBack: comesBack(o, ledgerOf.get(o.id), r.accountReminders !== false, now),
    };
  });
  return { orders, deleterRecorded };
}

/** A put-back that can't be done, with the answer to give. */
export class PutBackRefused extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Put a deleted order back in the lists. Takes no stock (see the top of this file). The
 * deletion's own record is cleared with it, so an event keeps who had deleted the order,
 * when, and who put it back: written with the change, or not at all.
 */
export async function putBackWholesaleOrder(orderId: string, actorName: string, now: Date = new Date()): Promise<PutBackResult> {
  const deleterRecorded = await deleterColumnExists();
  return db.transaction(async (tx) => {
    // Locked first: a second click, or one from a page left open, finds the order already back.
    const [order] = await tx.select().from(wholesaleOrders).where(eq(wholesaleOrders.id, orderId)).for("update");
    if (!order) throw new PutBackRefused(404, "That order wasn't found.");
    if (!order.deletedAt) throw new PutBackRefused(409, `${order.invoiceNumber} isn't deleted: it has already been put back.`);

    const [customer] = await tx
      .select({ businessName: wholesaleCustomers.businessName, paymentReminders: wholesaleCustomers.paymentReminders })
      .from(wholesaleCustomers)
      .where(eq(wholesaleCustomers.id, order.customerId));
    const [ledger] = await tx.select(stockMoved).from(inventoryAdjustments).where(stockRowsOf([order.id]));
    const back = comesBack(order, ledger, customer?.paymentReminders !== false, now);

    let deletedBy: string | null = null;
    if (deleterRecorded) {
      const { rows } = await tx.execute(sql`
        SELECT u.first_name AS "firstName", u.last_name AS "lastName", u.username
        FROM wholesale_orders o JOIN users u ON u.id = o.deleted_by_user_id
        WHERE o.id = ${order.id}`);
      deletedBy = personName(rows[0] as { firstName: string | null; lastName: string | null; username: string | null } | undefined);
    }

    // updated_at stays as it is: see deleteWholesaleOrder.
    await tx.execute(sql`
      UPDATE wholesale_orders
      SET deleted_at = NULL, status = ${back.status}${deleterRecorded ? sql`, deleted_by_user_id = NULL` : sql``}
      WHERE id = ${order.id}`);

    const deletedDay = breweryToday(new Date(order.deletedAt));
    await recordEventInTransaction(tx, {
      severity: "info",
      kind: "wholesale.order_put_back",
      message:
        `${order.invoiceNumber} (${customer?.businessName ?? "unknown customer"}) was put back by ${actorName}. ` +
        `It had been deleted on ${deletedDay} by ${deletedBy ?? "a login that wasn't recorded"}. ` +
        (back.stockWentBack
          ? `It was ${order.status} then and is ${back.status} now: deleting it had put its stock back, and putting it back took none.`
          : `It is ${back.status}, as it was. No stock moved.`),
      detail: { deletedAt: new Date(order.deletedAt).toISOString(), deletedBy, statusWhenDeleted: order.status, statusNow: back.status },
      ref: { type: "wholesale_order", id: order.id },
    });

    return { id: order.id, invoiceNumber: order.invoiceNumber, statusWhenDeleted: order.status, payment: paymentOf(order), comesBack: back };
  });
}

export function registerDeletedWholesaleOrderRoutes(app: Express, deps: { isAuthenticated: RequestHandler; isAdmin: RequestHandler }) {
  const { isAuthenticated, isAdmin } = deps;

  // Both are an admin's: the list carries order totals, and putting an order back changes
  // orders. A staff login gets neither (owner, 2026-12-10: nothing with money for staff).
  app.get("/api/wholesale/deleted-orders", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      res.json(await listDeletedWholesaleOrders());
    } catch (e: any) {
      console.error("Deleted wholesale orders: couldn't list them:", e);
      res.status(500).json({ message: "Couldn't load the deleted orders." });
    }
  });

  app.post("/api/wholesale/deleted-orders/:id/put-back", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      // The login that is really signed in, not one it is viewing the site as.
      const actor = req.originalUser || req.user;
      res.json(await putBackWholesaleOrder(req.params.id, personName(actor) ?? "an admin"));
    } catch (e: any) {
      if (e instanceof PutBackRefused) return res.status(e.status).json({ message: e.message });
      console.error("Deleted wholesale orders: couldn't put one back:", e);
      res.status(500).json({ message: "Couldn't put the order back. Nothing was changed." });
    }
  });
}
