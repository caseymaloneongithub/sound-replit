/**
 * Keg deposits on retail orders (owner, 2026-12-09: "Can you add a tab for keg
 * deposits here?" on Retail Orders). A deposit is held from the order until the keg
 * comes back, and then goes back one of two ways:
 *
 * - to the card that paid the order, through runRetailRefund (kind 'deposit',
 *   server/retail-order-edits.ts), which also emails the customer;
 * - handed back some other way (cash at the counter, or a refund already made in
 *   the Stripe dashboard). That is only recorded here: no money moves, nobody is
 *   emailed. An order that wasn't paid by card through the site (a staff order paid
 *   at pickup) can only go this way.
 *
 * Either way the order's depositRefundedAt is stamped, so the deposit comes off what
 * the order owes (returnedDeposit). Which way it went is read back from the refund
 * operations: a settled 'deposit' operation means the card.
 */
import type { Express, RequestHandler } from "express";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { flavors, retailOrderItemsV2, retailOrderRefunds, retailOrders, retailProducts, users } from "@shared/schema";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { effectiveAmountPaid, isPaidOrder, OrderEditError } from "./retail-order-edits";
import { recordEvent } from "./ops-events";

const money = (n: number) => Number(n.toFixed(2));

const hasDeposit = and(isNull(retailOrders.deletedAt), gt(retailOrders.depositAmount, "0"));
/** Still with the brewery: not returned, and not on a cancelled order (cancel-with-refund
 *  hands back the whole payment, deposit included). */
const HELD = and(hasDeposit, isNull(retailOrders.depositRefundedAt), ne(retailOrders.status, "cancelled"));
const RETURNED = and(hasDeposit, isNotNull(retailOrders.depositRefundedAt));

export async function countHeldDeposits(): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(retailOrders).where(HELD);
  return row?.n ?? 0;
}

export type KegDeposit = {
  orderId: string;
  orderNumber: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  status: string;
  orderDate: Date;
  pickupDate: Date | null;
  fulfilledAt: Date | null;
  depositAmount: string;
  /** Paid by card through the site, so the deposit can go back to that card. */
  paidByCard: boolean;
  kegs: Array<{ quantity: number; flavorName: string | null; unitDescription: string }>;
  kegCount: number;
  returnedAt: Date | null;
  returnedBy: string | null;
  /** How a returned deposit went back: 'card' through the app, 'other' recorded by hand. */
  returnedHow: "card" | "other" | null;
  /** One of the app's refunds on this order reached Stripe but isn't settled yet. */
  refundInProgress: boolean;
  /** Refunds made in the Stripe dashboard on this order. They change no totals, so a
   *  deposit refunded that way still reads as held until someone records it. */
  outsideRefunds: Array<{ amount: string; at: Date; status: string }>;
};

/** Held deposits come all at once, the longest out first; returned ones a page at a time, newest first. */
export async function listKegDeposits(which: "held" | "returned", page: { limit: number; offset: number }): Promise<{ deposits: KegDeposit[]; total: number }> {
  const where = which === "held" ? HELD : RETURNED;
  const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(retailOrders).where(where);
  const rows = await db
    .select({
      orderId: retailOrders.id,
      orderNumber: retailOrders.orderNumber,
      customerName: retailOrders.customerName,
      customerEmail: retailOrders.customerEmail,
      customerPhone: retailOrders.customerPhone,
      status: retailOrders.status,
      orderDate: retailOrders.orderDate,
      pickupDate: retailOrders.pickupDate,
      fulfilledAt: retailOrders.fulfilledAt,
      depositAmount: retailOrders.depositAmount,
      stripePaymentIntentId: retailOrders.stripePaymentIntentId,
      returnedAt: retailOrders.depositRefundedAt,
      returnedBy: sql<string | null>`coalesce(nullif(trim(concat_ws(' ', ${users.firstName}, ${users.lastName})), ''), ${users.username})`,
    })
    .from(retailOrders)
    .leftJoin(users, eq(users.id, retailOrders.depositRefundedByUserId))
    .where(where)
    .orderBy(
      ...(which === "held"
        ? [desc(sql`${retailOrders.status} = 'fulfilled'`), asc(sql`coalesce(${retailOrders.fulfilledAt}, ${retailOrders.orderDate})`), asc(retailOrders.orderNumber)]
        : [desc(retailOrders.depositRefundedAt), desc(retailOrders.orderNumber)]),
    )
    .limit(page.limit)
    .offset(page.offset);

  const ids = rows.map((r) => r.orderId);
  const kegLines = ids.length === 0 ? [] : await db
    .select({
      orderId: retailOrderItemsV2.orderId,
      quantity: retailOrderItemsV2.quantity,
      flavorName: flavors.name,
      unitDescription: retailProducts.unitDescription,
    })
    .from(retailOrderItemsV2)
    .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
    .leftJoin(flavors, eq(flavors.id, sql`coalesce(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
    .where(and(inArray(retailOrderItemsV2.orderId, ids), sql`coalesce(${retailOrderItemsV2.depositEach}, ${retailProducts.deposit}) > 0`))
    .orderBy(asc(flavors.name), asc(retailOrderItemsV2.id));
  const refunds = ids.length === 0 ? [] : await db
    .select({
      orderId: retailOrderRefunds.orderId,
      kind: retailOrderRefunds.kind,
      status: retailOrderRefunds.status,
      amount: retailOrderRefunds.amount,
      createdAt: retailOrderRefunds.createdAt,
      completedAt: retailOrderRefunds.completedAt,
    })
    .from(retailOrderRefunds)
    .where(inArray(retailOrderRefunds.orderId, ids))
    .orderBy(asc(retailOrderRefunds.createdAt));

  const deposits = rows.map(({ stripePaymentIntentId, ...r }): KegDeposit => {
    const kegs = kegLines.filter((l) => l.orderId === r.orderId).map(({ orderId: _o, ...l }) => l);
    const ops = refunds.filter((op) => op.orderId === r.orderId);
    return {
      ...r,
      paidByCard: !!stripePaymentIntentId,
      kegs,
      kegCount: kegs.reduce((n, k) => n + k.quantity, 0),
      returnedHow: r.returnedAt ? (ops.some((op) => op.kind === "deposit" && op.status === "done") ? "card" : "other") : null,
      refundInProgress: ops.some((op) => op.status === "pending" && op.kind !== "stripe"),
      outsideRefunds: ops
        .filter((op) => op.kind === "stripe" && op.status !== "failed")
        .map((op) => ({ amount: op.amount, at: op.completedAt ?? op.createdAt, status: op.status })),
    };
  });
  return { deposits, total };
}

/**
 * Record a deposit as handed back without the app refunding a card: cash at the
 * counter, or a refund already made in the Stripe dashboard. Under the order lock,
 * like runRetailRefund, so the two can't both return one deposit. On a paid order the
 * paid amount comes down by the deposit, as a card refund would bring it down;
 * otherwise the order would read as overpaid and offer the deposit again as a refund.
 */
export async function recordDepositHandedBack(orderId: string, byUserId: string | null): Promise<{ amount: number; orderNumber: string }> {
  const done = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(retailOrders)
      .where(and(eq(retailOrders.id, orderId), isNull(retailOrders.deletedAt)))
      .for("update");
    if (!order) throw new OrderEditError(404, "Order not found");
    if (order.status === "cancelled") throw new OrderEditError(400, "That order is cancelled.");
    if (order.depositRefundedAt) throw new OrderEditError(409, "That deposit was already returned.");
    const amount = money(Number(order.depositAmount ?? 0));
    if (amount <= 0) throw new OrderEditError(400, "That order has no deposit.");
    // A refund of the app's own still going through was sized from the order as it
    // is; it settles first (refund-deposit or refund-difference finishes it).
    const [inFlight] = await tx
      .select({ id: retailOrderRefunds.id })
      .from(retailOrderRefunds)
      .where(and(eq(retailOrderRefunds.orderId, orderId), eq(retailOrderRefunds.status, "pending"), ne(retailOrderRefunds.kind, "stripe")));
    if (inFlight) throw new OrderEditError(409, "A refund is still going through on this order. Try again in a minute.");

    const now = new Date();
    const patch: Partial<typeof retailOrders.$inferInsert> = {
      depositRefundedAt: now,
      depositRefundedByUserId: byUserId,
      notes: `${order.notes ? order.notes + " — " : ""}Keg deposit of $${amount.toFixed(2)} handed back without a card refund (${now.toLocaleDateString("en-US", { timeZone: PICKUP_POLICY.timezone })})`,
      updatedAt: now,
    };
    // Read before the stamp: an unpinned paid amount is worked out from the deposit
    // still being owed.
    if (order.amountPaid != null || isPaidOrder(order)) {
      patch.amountPaid = Math.max(0, money(effectiveAmountPaid(order) - amount)).toFixed(2);
    }
    await tx.update(retailOrders).set(patch).where(eq(retailOrders.id, orderId));
    return { amount, orderNumber: order.orderNumber };
  });
  void recordEvent({
    severity: "info",
    kind: "deposit.handed_back",
    message: `Keg deposit of $${done.amount.toFixed(2)} on ${done.orderNumber} recorded as handed back without a card refund`,
    detail: { byUserId },
    ref: { type: "retail_order", id: orderId },
  });
  return done;
}

export function registerKegDepositRoutes(app: Express, deps: { isAuthenticated: RequestHandler; isStaffOrAdmin: RequestHandler }) {
  const { isAuthenticated, isStaffOrAdmin } = deps;
  const listQuery = z.object({
    which: z.enum(["held", "returned"]).default("held"),
    limit: z.coerce.number().int().min(1).max(500).default(500),
    offset: z.coerce.number().int().min(0).default(0),
  });

  app.get("/api/retail/orders/deposits", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const q = listQuery.parse(req.query);
      res.json(await listKegDeposits(q.which, { limit: q.limit, offset: q.offset }));
    } catch (e: any) {
      if (e instanceof z.ZodError) return res.status(400).json({ message: "Couldn't read that request." });
      console.error("Keg deposits: couldn't list them:", e);
      res.status(500).json({ message: "Couldn't load the keg deposits." });
    }
  });

  app.post("/api/retail/orders/:id/deposit-handed-back", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    try {
      const actor = (req.originalUser || req.user)?.id ?? null;
      res.json({ success: true, ...(await recordDepositHandedBack(req.params.id, actor)) });
    } catch (e: any) {
      if (e instanceof OrderEditError) return res.status(e.status).json({ message: e.message });
      console.error("Keg deposits: couldn't record one as handed back:", e);
      res.status(500).json({ message: "Couldn't record the deposit as returned." });
    }
  });
}
