/**
 * Keg deposits on retail orders (owner, 2026-12-09: "Can you add a tab for keg
 * deposits here?" on Retail Orders). A deposit is held from the order until the keg
 * comes back, and then goes back one of two ways:
 *
 * - to the card that paid the order, through runRetailRefund (kind 'deposit',
 *   server/retail-order-edits.ts), which also emails the customer;
 * - handed back some other way: cash at the counter, or a refund already made in
 *   the Stripe dashboard. That is only recorded here: no money moves, nobody is
 *   emailed. An order that wasn't paid by card through the site (a staff order paid
 *   at pickup) can only go back in cash.
 *
 * Either way the order's depositRefundedAt is stamped, so the deposit comes off what
 * the order owes (returnedDeposit). Which way it went is read back from the refund
 * operations: a settled 'deposit' operation means the card, and a 'cash' operation means
 * money handed back outside Stripe. That one matters to a later cancellation: Stripe
 * still holds the whole charge, so the cancellation's refund leaves the cash out
 * (handedBackOutsideStripe; review, 2026-12-10). A deposit recorded as the refund made
 * in Stripe needs that refund to have gone through and to cover the deposit.
 *
 * A refund to the card that Stripe fails after accepting it (a closed card) takes the
 * stamp off again: the deposit is held once more, with its 'deposit' operation marked
 * failed (server/refund-failures.ts), and the list says so (cardRefundFailed).
 */
import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { flavors, retailOrderItemsV2, retailOrderRefunds, retailOrders, retailProducts, users } from "@shared/schema";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { effectiveAmountPaid, isPaidOrder, OrderEditError } from "./retail-order-edits";
import { recordEvent } from "./ops-events";

const money = (n: number) => Number(n.toFixed(2));

/** How a deposit recorded as handed back went: cash (or any way outside Stripe), or a refund already made in the Stripe dashboard. */
export const HAND_BACK_WAYS = ["cash", "stripe"] as const;
export type HandBackWay = (typeof HAND_BACK_WAYS)[number];
/** The refund operation that records money handed back outside Stripe. Never pending, never Stripe's. */
const CASH_KIND = "cash";
/**
 * A cancelled order's money recorded as paid back to the customer outside Stripe: cash, a
 * check (server/cancelled-order-money.ts, 2026-12-22). Like 'cash' it is no refund of
 * Stripe's and is always 'done'. It has nothing to do with a keg deposit, so the deposit's
 * own readers here pass it by; handedBackOutsideStripe counts it.
 */
export const PAID_BACK_KIND = "paid_back";
/**
 * The same record for an order that isn't cancelled: what it shows as overpaid (the
 * difference after an edit) recorded as paid back to the customer outside Stripe, where the
 * card couldn't take the refund (owner, 2026-12-22). Always 'done', never Stripe's. A kind
 * of its own so the customer's page can say what the money was. Stripe still holds the whole
 * charge afterwards, as with cash, so handedBackOutsideStripe counts it too.
 */
export const OVERPAYMENT_PAID_BACK_KIND = "overpayment_paid_back";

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
  /** The shop account the order was placed from: the page links the name to it. */
  userId: string | null;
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
  /** How a returned deposit went back: 'card' through the app, 'stripe' by a refund made
   *  in the Stripe dashboard, 'other' handed back in cash or another way. */
  returnedHow: "card" | "stripe" | "other" | null;
  /** One of the app's refunds on this order reached Stripe but isn't settled yet. */
  refundInProgress: boolean;
  /** The latest refund of this deposit to the card that Stripe accepted and then failed
   *  (server/refund-failures.ts). On a held deposit: the customer was told it went back,
   *  and Stripe may refuse another refund to the same card. */
  cardRefundFailed: { amount: string; at: Date } | null;
  /** Refunds made in the Stripe dashboard on this order. They change no totals, so a
   *  deposit refunded that way still reads as held until someone records it. */
  outsideRefunds: Array<{ amount: string; at: Date; status: string }>;
  /** Those that have gone through cover the deposit. Held: it can be recorded as returned
   *  by them. Returned that way and no longer covered: the refund failed afterwards. */
  coveredInStripe: boolean;
};

export type Op = { kind: string; status: string; amount: string };
const settled = (ops: Op[], kind: string) => ops.some((op) => op.kind === kind && op.status === "done");
/** What refunds made in Stripe outside the app have actually returned: the ones gone through. */
const throughInStripe = (ops: Op[]) =>
  money(ops.filter((op) => op.kind === "stripe" && op.status === "done").reduce((sum, op) => sum + Number(op.amount), 0));
/**
 * How a returned deposit went back, from the order's refund operations: the app's own
 * refund to the card; cash, which leaves a 'cash' operation; or else a refund made in
 * Stripe, when the order has one. That last holds whatever became of the refund since, so
 * one that failed afterwards still reads as recorded against Stripe. A deposit recorded
 * before the way was kept, on an order with no Stripe refund, went back in cash.
 */
function wayReturned(ops: Op[]): "card" | "stripe" | "other" {
  if (settled(ops, "deposit")) return "card";
  if (settled(ops, CASH_KIND)) return "other";
  return ops.some((op) => op.kind === "stripe") ? "stripe" : "other";
}

/**
 * Of the refunds made in Stripe outside the app that have gone through on an order, the
 * part the order's paid amount has NOT taken in (review, 2026-12-22: the customer's page
 * counted money as kept that had gone back this way).
 *
 * Such a refund leaves the order's books alone: it may be a goodwill credit as easily as a
 * cancellation, so staff decide (server/refund-notices.ts). Whoever reads "what this
 * customer has paid and we have kept" takes it off themselves. The one part already taken
 * off is a keg deposit recorded as returned by such a refund, which came off the paid
 * amount when it was recorded (recordDepositHandedBack).
 */
export function refundedOutsideBooks(
  order: { depositAmount: string | null; depositRefundedAt: Date | null },
  ops: Op[],
): number {
  const recordedAgainst = order.depositRefundedAt && wayReturned(ops) === "stripe" ? money(Number(order.depositAmount ?? 0)) : 0;
  return Math.max(0, money(throughInStripe(ops) - recordedAgainst));
}

/** Held deposits come all at once, the longest out first; returned ones a page at a time, newest first. */
export async function listKegDeposits(which: "held" | "returned", page: { limit: number; offset: number }): Promise<{ deposits: KegDeposit[]; total: number }> {
  const where = which === "held" ? HELD : RETURNED;
  const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(retailOrders).where(where);
  const rows = await db
    .select({
      orderId: retailOrders.id,
      orderNumber: retailOrders.orderNumber,
      userId: retailOrders.userId,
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
      stripeRefundId: retailOrderRefunds.stripeRefundId,
      createdAt: retailOrderRefunds.createdAt,
      completedAt: retailOrderRefunds.completedAt,
    })
    .from(retailOrderRefunds)
    .where(inArray(retailOrderRefunds.orderId, ids))
    .orderBy(asc(retailOrderRefunds.createdAt));

  const deposits = rows.map(({ stripePaymentIntentId, ...r }): KegDeposit => {
    const kegs = kegLines.filter((l) => l.orderId === r.orderId).map(({ orderId: _o, ...l }) => l);
    const ops = refunds.filter((op) => op.orderId === r.orderId);
    // A failed 'deposit' operation with a Stripe refund is one Stripe accepted and failed
    // afterwards. One Stripe turned down outright never became a refund and has no id:
    // staff saw that fail when they clicked.
    const failedOnCard = ops.filter((op) => op.kind === "deposit" && op.status === "failed" && op.stripeRefundId).at(-1);
    return {
      ...r,
      paidByCard: !!stripePaymentIntentId,
      kegs,
      kegCount: kegs.reduce((n, k) => n + k.quantity, 0),
      returnedHow: r.returnedAt ? wayReturned(ops) : null,
      refundInProgress: ops.some((op) => op.status === "pending" && op.kind !== "stripe"),
      cardRefundFailed: failedOnCard ? { amount: failedOnCard.amount, at: failedOnCard.completedAt ?? failedOnCard.createdAt } : null,
      outsideRefunds: ops
        .filter((op) => op.kind === "stripe" && op.status !== "failed")
        .map((op) => ({ amount: op.amount, at: op.completedAt ?? op.createdAt, status: op.status })),
      coveredInStripe: throughInStripe(ops) >= money(Number(r.depositAmount ?? 0)),
    };
  });
  return { deposits, total };
}

/**
 * Record a deposit as handed back without the app refunding a card: cash at the
 * counter ('cash'), or a refund already made in the Stripe dashboard ('stripe'). Under
 * the order lock, like runRetailRefund, so the two can't both return one deposit. On a
 * paid order the paid amount comes down by the deposit, as a card refund would bring it
 * down; otherwise the order would read as overpaid and offer the deposit again as a refund.
 *
 * Cash is kept as a 'cash' operation, so a later cancellation knows not to refund it
 * again. A Stripe refund counts only once it has gone through and covers the deposit: one
 * still on its way can fail, and the deposit would stay marked returned with the customer
 * holding nothing (review, 2026-12-10).
 */
export async function recordDepositHandedBack(orderId: string, how: HandBackWay, byUserId: string | null): Promise<{ amount: number; orderNumber: string; how: HandBackWay }> {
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
    const ops = await tx
      .select({ kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount })
      .from(retailOrderRefunds)
      .where(eq(retailOrderRefunds.orderId, orderId));
    // A refund of the app's own still going through was sized from the order as it
    // is; it settles first (refund-deposit or refund-difference finishes it).
    if (ops.some((op) => op.status === "pending" && op.kind !== "stripe")) {
      throw new OrderEditError(409, "A refund is still going through on this order. Try again in a minute.");
    }

    const now = new Date();
    if (how === "stripe") {
      const through = throughInStripe(ops);
      if (through < amount) {
        if (ops.some((op) => op.kind === "stripe" && op.status === "pending")) {
          throw new OrderEditError(409, "The refund made in Stripe hasn't gone through yet, and it can still fail. Record it once it has gone through.");
        }
        throw new OrderEditError(400, through > 0
          ? `Stripe shows $${through.toFixed(2)} refunded outside the app on this order, less than the $${amount.toFixed(2)} deposit.`
          : "No refund made in Stripe has gone through on this order.");
      }
    } else {
      await tx.insert(retailOrderRefunds).values({
        orderId,
        kind: CASH_KIND,
        amount: amount.toFixed(2),
        idempotencyKey: `deposit-cash:${orderId}:${randomUUID()}`,
        status: "done",
        createdByUserId: byUserId,
        completedAt: now,
      });
    }

    const day = now.toLocaleDateString("en-US", { timeZone: PICKUP_POLICY.timezone });
    const note = how === "stripe"
      ? `Keg deposit of $${amount.toFixed(2)} recorded as returned by the refund made in Stripe (${day})`
      : `Keg deposit of $${amount.toFixed(2)} handed back without a card refund (${day})`;
    const patch: Partial<typeof retailOrders.$inferInsert> = {
      depositRefundedAt: now,
      depositRefundedByUserId: byUserId,
      notes: `${order.notes ? order.notes + " — " : ""}${note}`,
      updatedAt: now,
    };
    // Read before the stamp: an unpinned paid amount is worked out from the deposit
    // still being owed.
    if (order.amountPaid != null || isPaidOrder(order)) {
      patch.amountPaid = Math.max(0, money(effectiveAmountPaid(order) - amount)).toFixed(2);
    }
    await tx.update(retailOrders).set(patch).where(eq(retailOrders.id, orderId));
    return { amount, orderNumber: order.orderNumber, how };
  });
  void recordEvent({
    severity: "info",
    kind: "deposit.handed_back",
    message: how === "stripe"
      ? `Keg deposit of $${done.amount.toFixed(2)} on ${done.orderNumber} recorded as returned by the refund made in Stripe`
      : `Keg deposit of $${done.amount.toFixed(2)} on ${done.orderNumber} recorded as handed back without a card refund`,
    detail: { byUserId, how },
    ref: { type: "retail_order", id: orderId },
  });
  return done;
}

/**
 * Money already handed back to the customer outside Stripe on an order: a keg deposit
 * recorded as handed back in cash. Stripe knows nothing of it, so refunding "what's left of
 * the charge" would pay it a second time: an open $130 order with its $30 deposit handed
 * back in cash, then cancelled, sent $130 to the card (review, 2026-12-10).
 *
 * A deposit recorded before the way was kept has no 'cash' operation: it counts as cash
 * unless the order shows a card refund of it or a refund made in Stripe (wayReturned).
 * One recorded against a Stripe refund is never counted, even if that refund failed
 * afterwards: Stripe then holds the money again, and the cancellation returns it.
 *
 * Also counted (2026-12-22): a cancelled order's money recorded as paid back outside Stripe
 * (server/cancelled-order-money.ts). An admin can open a cancelled order again and cancel it
 * with a refund, and Stripe would be asked for money the customer already has. `paidBack`
 * is that part, so the answers can say what the money was.
 *
 * And an overpayment recorded as paid back outside Stripe on an order that was open
 * (OVERPAYMENT_PAID_BACK_KIND): cancelled with a refund later, the order's charge is still
 * whole at Stripe, and the customer already has that part of it. It is in `paidBack` too.
 */
export type HandedBackOutsideStripe = {
  /** All of it: what a refund of "what is left of the charge" leaves out. */
  total: number;
  /** The part that isn't a keg deposit: a cancelled order's money, or an overpayment, recorded as paid back. */
  paidBack: number;
};
export async function handedBackOutsideStripe(orderId: string): Promise<HandedBackOutsideStripe> {
  const [order] = await db
    .select({ depositAmount: retailOrders.depositAmount, depositRefundedAt: retailOrders.depositRefundedAt })
    .from(retailOrders)
    .where(eq(retailOrders.id, orderId));
  if (!order) return { total: 0, paidBack: 0 };
  const ops = await db
    .select({ kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount })
    .from(retailOrderRefunds)
    .where(eq(retailOrderRefunds.orderId, orderId));
  const doneOf = (kind: string) => money(ops.filter((op) => op.kind === kind && op.status === "done").reduce((sum, op) => sum + Number(op.amount), 0));
  const cash = doneOf(CASH_KIND);
  const deposit = cash > 0 ? cash : order.depositRefundedAt && wayReturned(ops) === "other" ? money(Number(order.depositAmount ?? 0)) : 0;
  const paidBack = money(doneOf(PAID_BACK_KIND) + doneOf(OVERPAYMENT_PAID_BACK_KIND));
  return { total: money(deposit + paidBack), paidBack };
}

export function registerKegDepositRoutes(
  app: Express,
  deps: { isAuthenticated: RequestHandler; isStaffOrAdmin: RequestHandler; isAdmin: RequestHandler },
) {
  const { isAuthenticated, isStaffOrAdmin, isAdmin } = deps;
  const listQuery = z.object({
    which: z.enum(["held", "returned"]).default("held"),
    limit: z.coerce.number().int().min(1).max(500).default(500),
    offset: z.coerce.number().int().min(0).default(0),
  });

  // The list is read by a staff login too, with the rest of Retail Orders (owner,
  // 2026-12-14): whose keg is out, and which order one that comes back belongs to.
  // Returning a deposit, to the card or recorded as handed back, is money: an admin's.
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

  app.post("/api/retail/orders/:id/deposit-handed-back", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      // A page left open from before this asked how gets told to reload.
      const body = z.object({ how: z.enum(HAND_BACK_WAYS) }).safeParse(req.body ?? {});
      if (!body.success) return res.status(400).json({ message: "Reload the page: recording a deposit now asks how it went back." });
      const actor = (req.originalUser || req.user)?.id ?? null;
      res.json({ success: true, ...(await recordDepositHandedBack(req.params.id, body.data.how, actor)) });
    } catch (e: any) {
      if (e instanceof OrderEditError) return res.status(e.status).json({ message: e.message });
      console.error("Keg deposits: couldn't record one as handed back:", e);
      res.status(500).json({ message: "Couldn't record the deposit as returned." });
    }
  });
}
