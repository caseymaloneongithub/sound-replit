/**
 * Editing an existing retail order (owner, 2026-09-14: "delete a product, add a
 * product, etc."). Lines can be added, removed and re-quantified on any OPEN
 * order, paid or not. Money is never moved by an edit: the order remembers what
 * the customer has actually paid, the totals are recomputed from the lines, and
 * the difference is surfaced — a balance due at pickup, or an overpayment that
 * staff refund with an explicit click.
 *
 * Every edit runs inside ONE transaction that holds the order row locked
 * (withOpenOrderLocked): validation, the line change and the recalculation
 * can't interleave with another edit's (reviewer, 2026-09-14: overlapping
 * edits left $300 of lines under a $200 total, and two deletes slipped past
 * the last-line guard).
 *
 * Refunds are persisted operations (runRetailRefund): recorded with their
 * Stripe idempotency key BEFORE the Stripe call, settled after it, and a
 * pending one is always reconciled before a new refund is allowed — so a
 * refund that reached Stripe but whose bookkeeping failed can never be issued
 * a second time, however the order is edited in between. A refund Stripe has
 * failed is never reported as made: the call that issued it says so, whether
 * Stripe's word arrived first by webhook or in its own answer.
 */
import { randomUUID } from "node:crypto";
import { shippingBoxes } from "@shared/schema";
import { packCans, type ShippingQuote } from "@shared/shipping-policy";
import { getShippingSettings, isLabelPurchaseInFlight } from "./shipping";
import type Stripe from "stripe";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "./db";
import { retailOrders, retailOrderItems, retailOrderItemsV2, retailOrderRefunds, retailProducts } from "@shared/schema";
import { recordEvent, recordEventInTransaction } from "./ops-events";
import { emailRetailRefund } from "./refund-notices";
import { heldForBalance, refundHeldPending } from "./refund-pending";
import { couponDiscountCents, couponEligibleCents } from "@shared/retail-coupons";
import { CHECK_REFUND, RECORD_PAID_BACK, REFUND_NOT_CONFIRMED } from "@shared/refund-wording";
import { PICKUP_POLICY } from "@shared/pickup-policy";

/** Washington sales tax applied at checkout (10.35%). Mirrors the rate in the
 *  checkout and billing paths; an edited order is re-taxed at the same rate. */
export const RETAIL_TAX_RATE = 0.1035;

type OrderRow = typeof retailOrders.$inferSelect;
export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const money = (n: number) => Number(n.toFixed(2));

/** An edit that can't proceed, with the HTTP status the route should answer. */
export class OrderEditError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** True when a Stripe charge or invoice settled this order. */
export function isPaidOrder(order: Pick<OrderRow, "stripePaymentIntentId" | "stripeInvoiceId">): boolean {
  return !!order.stripePaymentIntentId || !!order.stripeInvoiceId;
}

/** A deposit that has been returned to the customer no longer counts against
 *  them: it comes off BOTH sides of the balance (paid, and owed). */
export function returnedDeposit(order: Pick<OrderRow, "depositAmount" | "depositRefundedAt">): number {
  return order.depositRefundedAt ? Number(order.depositAmount ?? 0) : 0;
}

/** What the customer owes for the order as it stands: the stored total less
 *  any deposit already handed back. */
export function amountOwed(order: Pick<OrderRow, "totalAmount" | "depositAmount" | "depositRefundedAt">): number {
  return money(Math.max(0, Number(order.totalAmount) - returnedDeposit(order)));
}

/** What the customer has paid so far, net of refunds. Orders from before this
 *  column existed (and new ones until their first edit) carry null, meaning
 *  "paid in full for what's owed" — the same rule the migration backfilled.
 *  Unpaid orders: 0.
 *
 *  Cancelling writes the figure down (2026-12-22: PAID_AS_CANCELLED in
 *  server/storage.ts), so a cancelled order reads what it was paid until a refund
 *  takes it off. A cancelled order with no figure was cancelled before that and
 *  reads 0: nothing says whether its payment went back
 *  (server/cancelled-order-money.ts). */
export function effectiveAmountPaid(order: Pick<OrderRow, "amountPaid" | "totalAmount" | "depositAmount" | "depositRefundedAt" | "stripePaymentIntentId" | "stripeInvoiceId" | "status">): number {
  if (order.amountPaid != null) return Number(order.amountPaid);
  if (!isPaidOrder(order) || order.status === "cancelled") return 0;
  return amountOwed(order);
}

/** Positive = the customer paid more than the order now owes. */
export function overpaidAmount(order: Parameters<typeof effectiveAmountPaid>[0]): number {
  return money(effectiveAmountPaid(order) - amountOwed(order));
}

export type OrderTotals = {
  subtotal: number;
  /** A coupon code's money off the products (0 without one). */
  discount: number;
  tax: number;
  deposit: number;
  total: number;
  /** total − deposits already returned. */
  owed: number;
  amountPaid: number;
  /** owed − paid: positive = due at pickup, negative = overpaid. */
  balance: number;
};

/** Lines on both item tables: the current cart system (retail_order_items_v2)
 *  and the legacy one, which older open orders may still carry. */
export async function countOrderLines(tx: DbTx, orderId: string): Promise<number> {
  const [{ v2 }] = await tx.select({ v2: sql<number>`count(*)::int` }).from(retailOrderItemsV2).where(eq(retailOrderItemsV2.orderId, orderId));
  const [{ legacy }] = await tx.select({ legacy: sql<number>`count(*)::int` }).from(retailOrderItems).where(eq(retailOrderItems.orderId, orderId));
  return v2 + legacy;
}

/**
 * Run `fn` with the order row locked, then recompute the order's totals in the
 * same transaction. Refuses closed orders. Throws OrderEditError for anything
 * the route should turn into a 4xx.
 */
export async function withOpenOrderLocked<T>(
  orderId: string,
  fn: (tx: DbTx, order: OrderRow) => Promise<T>,
): Promise<{ result: T; totals: OrderTotals }> {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(retailOrders)
      .where(and(eq(retailOrders.id, orderId), isNull(retailOrders.deletedAt)))
      .for("update");
    if (!order) throw new OrderEditError(404, "Order not found");
    if (!["pending", "ready_for_pickup", "packed"].includes(order.status)) throw new OrderEditError(400, "Only open orders can be edited");
    // A refund recorded but not yet settled was sized from the order as it
    // was; an edit now (say, a deposit going from $30 to $60) would make the
    // settlement credit the wrong figure. Edits wait until it lands. A refund
    // made in Stripe outside the app (kind 'stripe') never changes the totals,
    // so its pending state doesn't hold edits up.
    const [inFlight] = await tx
      .select({ id: retailOrderRefunds.id })
      .from(retailOrderRefunds)
      .where(and(eq(retailOrderRefunds.orderId, orderId), eq(retailOrderRefunds.status, "pending"), ne(retailOrderRefunds.kind, "stripe")));
    if (inFlight) throw new OrderEditError(409, "A refund is in progress on this order — try again in a moment");
    const result = await fn(tx, order);
    const totals = await recomputeRetailOrderTotals(tx, order);
    return { result, totals };
  });
}

/** Recompute an order's stored totals from its lines (both item tables). Tax
 *  follows the order's own history (an order that was taxed stays taxed; a
 *  staff pay-at-pickup order with no tax stays tax-free). Deposits come from
 *  each line's deposit AS CHARGED (deposit_each; the catalogue figure stands in
 *  for rows that predate the column), so a flavor swap or quantity edit never
 *  re-prices a keg deposit — except on subscription orders, which never carry
 *  deposits, and once a deposit has been refunded, where the stored figure
 *  stands. The paid amount is pinned BEFORE totals move so the balance stays
 *  honest. `order` is the row as read under the caller's lock. */
export async function recomputeRetailOrderTotals(tx: DbTx, order: OrderRow): Promise<OrderTotals> {
  const amountPaid = effectiveAmountPaid(order);

  const v2 = await tx
    .select({
      retailProductId: retailOrderItemsV2.retailProductId,
      quantity: retailOrderItemsV2.quantity,
      unitPrice: retailOrderItemsV2.unitPrice,
      depositEach: retailOrderItemsV2.depositEach,
      catalogueDeposit: retailProducts.deposit,
      cansPerUnit: retailProducts.cansPerUnit,
      canWeightOz: retailProducts.canWeightOz,
    })
    .from(retailOrderItemsV2)
    .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
    .where(eq(retailOrderItemsV2.orderId, order.id));
  const legacy = await tx
    .select({ quantity: retailOrderItems.quantity, unitPrice: retailOrderItems.unitPrice })
    .from(retailOrderItems)
    .where(eq(retailOrderItems.orderId, order.id));

  const lines = [...v2, ...legacy];
  const subtotal = lines.reduce((s, l) => s + Number(l.unitPrice) * l.quantity, 0);
  const noCharge = lines.length > 0 && lines.every((l) => Number(l.unitPrice) === 0);
  // A coupon code (owner, 2026-12-07; shared/retail-coupons.ts) is worked out again on
  // the new subtotal from the kind and value the order was charged under: a percent
  // follows the lines, a dollar amount never comes to more than the products. It comes
  // off before tax; deposits and shipping are never discounted.
  // A code that names products comes off those lines only.
  const subtotalCents = Math.round(subtotal * 100);
  const couponLines = [
    ...v2.map((l) => ({ productId: l.retailProductId, cents: Math.round(Number(l.unitPrice) * l.quantity * 100) })),
    ...legacy.map((l) => ({ productId: null, cents: Math.round(Number(l.unitPrice) * l.quantity * 100) })),
  ];
  const discountCents = order.couponKind && order.couponValue != null
    ? couponDiscountCents(order.couponKind, Number(order.couponValue), couponEligibleCents(couponLines, order.couponProductIds))
    : 0;
  const discount = discountCents / 100;
  const goodsCents = subtotalCents - discountCents;
  // A web pickup order is always taxed, even one a code took down to nothing.
  const taxed = Number(order.taxAmount ?? 0) > 0 || (!!order.couponKind && order.fulfillmentMethod !== 'ship');
  // Shipping & handling (owner, 2026-10-05) was quoted for the boxes at checkout
  // and stays as charged; an item edit never re-rates it. Its tax (Stripe Tax,
  // by destination) is folded into the stored tax rate implied by the order.
  const shipping = Number(order.shippingAmount ?? 0);
  // A shipped order was taxed at its destination's rate (Stripe Tax) on goods +
  // shipping; reuse that effective rate so an edit doesn't re-tax it as Seattle.
  // Tax is rounded to the cent the way checkout rounds it.
  const priorBase = Number(order.subtotal ?? 0) - Number(order.discountAmount ?? 0) + shipping;
  const effectiveRate = order.fulfillmentMethod === 'ship' && priorBase > 0 ? Number(order.taxAmount ?? 0) / priorBase : RETAIL_TAX_RATE;
  const taxBaseCents = order.fulfillmentMethod === 'ship' ? goodsCents + Math.round(shipping * 100) : goodsCents;
  const tax = taxed ? Math.round(taxBaseCents * effectiveRate) / 100 : 0;
  const deposit = order.isSubscriptionOrder || order.depositRefundedAt
    ? Number(order.depositAmount ?? 0)
    : noCharge ? 0 : v2.reduce((s, l) => s + Number(l.depositEach ?? l.catalogueDeposit ?? 0) * l.quantity, 0);
  const total = subtotal - discount + tax + deposit + shipping;

  // A shipped order's box plan follows its lines (reviewer, 2026-10-06): an
  // edit that adds a case repacks the quote so the Monday labels are bought for
  // the right boxes, and a pickup-only item (keg, legacy catalogue) is refused.
  // The shipping CHARGE stays what was paid; the repacked plan is for labels.
  let repackedQuote: ShippingQuote | null = null;
  if (order.fulfillmentMethod === 'ship' && lines.length > 0) {
    // Once labels exist or are being bought, the boxes are spoken for (reviewer,
    // 2026-10-06): an edit now would leave bought labels describing other boxes.
    const existingLabels = (order.shippingLabels as unknown[] | null) ?? [];
    if (existingLabels.length > 0 || isLabelPurchaseInFlight(order.id)) {
      throw new OrderEditError(409, "Labels have been (or are being) bought for this order — it can't be edited any more");
    }
    if (legacy.length > 0 || v2.some((l) => !l.cansPerUnit)) {
      throw new OrderEditError(400, "That item is pickup only — it can't be added to a shipped order");
    }
    const boxes = await tx.select().from(shippingBoxes).where(eq(shippingBoxes.isActive, true));
    if (boxes.length === 0) throw new OrderEditError(503, "No shipping boxes are set up");
    const settings = await getShippingSettings();
    const cans = v2.reduce((s, l) => s + l.cansPerUnit! * l.quantity, 0);
    const weight = v2.reduce((s, l) => s + l.cansPerUnit! * l.quantity * (Number(l.canWeightOz ?? 0) || settings.defaultCanWeightOz), 0);
    const perCan = cans > 0 ? weight / cans : settings.defaultCanWeightOz;
    const prior = order.shippingQuote as ShippingQuote | null;
    const template = prior?.boxes?.[0];
    const packed = packCans(cans, boxes.map((b) => ({ id: b.id, name: b.name, canCapacity: b.canCapacity })));
    const newBoxes = packed.map((p) => {
      const b = boxes.find((x) => x.id === p.box.id)!;
      const weightOz = Math.round((Number(b.tareWeightOz) + p.cans * perCan + b.icePackCount * Number(b.icePackWeightOz)) * 10) / 10;
      return {
        boxId: b.id, boxName: b.name, cans: p.cans, weightOz,
        rateId: null, // labels re-rate from the order's address and this service
        carrier: template?.carrier ?? 'USPS', service: template?.service ?? 'Ground', serviceToken: template?.serviceToken ?? null,
        estimatedDays: template?.estimatedDays ?? null,
        carrierCents: 0, packagingCents: b.packagingFeeCents + settings.flatFeeCents,
      };
    });
    repackedQuote = {
      boxes: newBoxes,
      carrierCents: prior?.carrierCents ?? 0,
      packagingCents: newBoxes.reduce((s, b) => s + b.packagingCents, 0),
      totalCents: prior?.totalCents ?? Math.round(shipping * 100),
      shipDate: prior?.shipDate ?? (order.pickupDate ? new Date(order.pickupDate).toISOString() : new Date().toISOString()),
      estimatedDays: prior?.estimatedDays ?? null,
      settingsVersion: settings.version,
      ...(prior?.stub ? { stub: true } : {}),
      repackedAt: new Date().toISOString(),
      planVersion: (prior?.planVersion ?? 1) + 1,
    };
  }

  await tx
    .update(retailOrders)
    .set({
      subtotal: subtotal.toFixed(2),
      discountAmount: discount.toFixed(2),
      taxAmount: tax.toFixed(2),
      depositAmount: deposit.toFixed(2),
      totalAmount: total.toFixed(2),
      amountPaid: amountPaid.toFixed(2),
      ...(repackedQuote ? { shippingQuote: repackedQuote } : {}),
      updatedAt: new Date(),
    })
    .where(eq(retailOrders.id, order.id));

  const owed = money(Math.max(0, total - (order.depositRefundedAt ? deposit : 0)));
  return {
    subtotal: money(subtotal),
    discount: money(discount),
    tax: money(tax),
    deposit: money(deposit),
    total: money(total),
    owed,
    amountPaid: money(amountPaid),
    balance: money(owed - amountPaid),
  };
}

export type RefundKind = "overpayment" | "deposit";
/** The slice of Stripe a refund needs — a test can hand in a stand-in. */
export type RefundGateway = { refunds: { create: Stripe["refunds"]["create"]; list: Stripe["refunds"]["list"] } };

/** Stripe metadata key that ties a refund back to the operation that made it. */
const OP_METADATA_KEY = "retail_refund_op";

type StripeRefundSummary = { id: string; amount: number; created: number; status: string | null; failure_reason: string | null; pending_reason: string | null; metadata?: Record<string, string> | null };

/**
 * A refund as settling needs it. `status` is Stripe's own, when Stripe was asked: null for
 * one read back from this database, which another call has already settled.
 * `pending_reason` is why Stripe is holding one that is pending (server/refund-pending.ts).
 */
type OpRefund = { id: string; status: string | null; failure_reason: string | null; pending_reason: string | null };
const asOpRefund = (r: { id: string; status?: string | null; failure_reason?: string | null; pending_reason?: string | null }): OpRefund =>
  ({ id: r.id, status: r.status ?? null, failure_reason: r.failure_reason ?? null, pending_reason: r.pending_reason ?? null });

/** Every refund Stripe has against the charge. The list is the authoritative
 *  record — idempotency keys are only kept ~24 hours, so a key alone can't
 *  answer "did this already go through?" for an operation that stalled. */
export async function listRefunds(stripe: RefundGateway, paymentIntentId: string): Promise<StripeRefundSummary[]> {
  const out: StripeRefundSummary[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < 10; page++) {
    const batch = await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    out.push(...batch.data.map((r) => ({ id: r.id, amount: r.amount, created: r.created, status: r.status ?? null, failure_reason: r.failure_reason ?? null, pending_reason: r.pending_reason ?? null, metadata: r.metadata })));
    if (!batch.has_more || batch.data.length === 0) break;
    startingAfter = batch.data[batch.data.length - 1].id;
  }
  return out;
}

type OpRow = typeof retailOrderRefunds.$inferSelect;

/**
 * The refund a pending operation already produced, if any. Tagged operations
 * are matched by the operation id in the refund's metadata. Older operations
 * (recorded before refunds carried that tag) get a separate path: the earliest
 * refund of the same amount, created no earlier than the operation, that no
 * other operation on this order has claimed.
 */
async function findRefundForOp(stripe: RefundGateway, paymentIntentId: string, op: OpRow): Promise<OpRefund | null> {
  const refunds = await listRefunds(stripe, paymentIntentId);
  const tagged = refunds.find((r) => r.metadata?.[OP_METADATA_KEY] === op.id);
  if (tagged) return asOpRefund(tagged);

  // Refunds claimed by OTHER operations on this order. The operation being
  // recovered is excluded on purpose: a concurrent recovery may already have
  // settled it with the very refund we are looking for, and treating that as
  // "taken" would make this caller issue a second one (reviewer, 2026-09-14).
  const claimed = new Set(
    (await db.select({ id: retailOrderRefunds.id, refundId: retailOrderRefunds.stripeRefundId }).from(retailOrderRefunds).where(eq(retailOrderRefunds.orderId, op.orderId)))
      .filter((r) => r.id !== op.id && !!r.refundId)
      .map((r) => r.refundId as string),
  );
  const cents = Math.round(Number(op.amount) * 100);
  const notBefore = Math.floor(op.createdAt.getTime() / 1000) - 60;
  const untagged = refunds
    .filter((r) => !r.metadata?.[OP_METADATA_KEY] && r.amount === cents && r.created >= notBefore && !claimed.has(r.id))
    .sort((a, b) => a.created - b.created)[0];
  return untagged ? asOpRefund(untagged) : null;
}

/**
 * Get the refund for an operation: the one Stripe already has, or a new one.
 * A retry under the operation's key carries the same parameters (tag
 * included), so a modern operation retries cleanly. An older operation's key
 * was used WITHOUT the tag: Stripe answers a parameter mismatch, which proves
 * the original request reached it — so Stripe's record decides, and only if
 * that shows no refund is one issued under a fresh key.
 */
/** A refund another caller already recorded against this very operation —
 *  two staff retrying the same stalled refund must end up sharing one. */
async function refundAlreadyRecorded(op: OpRow): Promise<OpRefund | null> {
  const [row] = await db.select({ status: retailOrderRefunds.status, refundId: retailOrderRefunds.stripeRefundId }).from(retailOrderRefunds).where(eq(retailOrderRefunds.id, op.id));
  return row?.status === "done" && row.refundId ? { id: row.refundId, status: null, failure_reason: null, pending_reason: null } : null;
}

/** The Node SDK reports an idempotency-key parameter mismatch as
 *  type "StripeIdempotencyError" (the wire name lives in rawType). */
const isIdempotencyMismatch = (error: any) =>
  error?.type === "StripeIdempotencyError" || error?.rawType === "idempotency_error" || error?.type === "idempotency_error";

/**
 * Stripe couldn't be read for the refund an operation may already have made. Whatever kind
 * of error that was, it says nothing about the refund: what was turned away is the lookup.
 * So it travels in a type of its own, which stripeRefusedIt doesn't take for a refusal, and
 * the operation stays pending (review, 2026-12-16: an invalid-request error from the list
 * closed a pending operation as failed and told the admin nothing was refunded, when the
 * refund being looked for may have gone through; refunded again by hand, that pays the
 * customer twice).
 */
export class RefundLookupError extends Error {
  constructor(readonly stripeError: any) {
    super(`Stripe's record of this payment's refunds couldn't be read: ${stripeError?.message ?? "no answer"}`);
    this.name = "RefundLookupError";
  }
}

/**
 * Stripe said no outright, so nothing was refunded: a request it won't carry out (the card
 * can't take the refund, the charge is already refunded, the amount is too large). Anything
 * else that goes wrong while Stripe is asked leaves it unknown whether the refund was made.
 *
 * One answer of the same type is no refusal. A request under a key whose first request is
 * still in flight is turned away with 409 idempotency_key_in_use (Stripe test mode,
 * 2026-12-16). That says another request has this refund in hand, and nothing about how it
 * ends. The SDK tries a 409 again twice by itself (its default), so it gets this far only
 * when the first request is still going after that. Taken for a refusal, it closed the
 * operation under the request that was making the refund: that one then couldn't update the
 * order, and the next try refunded a second time.
 *
 * Nor is a failure to look a refund up (RefundLookupError): only the request for the refund
 * itself can be refused.
 */
const stripeRefusedIt = (error: any) =>
  !(error instanceof RefundLookupError) &&
  error?.type === "StripeInvalidRequestError" && error?.statusCode !== 409 && error?.code !== "idempotency_key_in_use";

async function issueOrFindRefund(stripe: RefundGateway, paymentIntentId: string, op: OpRow, reconciling: boolean): Promise<OpRefund> {
  // The refund this operation already has, if any. Stripe failing to answer the lookup is
  // kept apart from Stripe refusing a refund (RefundLookupError). An error that isn't
  // Stripe's passes as it is: nothing takes that for a refusal.
  const alreadyMade = async (): Promise<OpRefund | null> => {
    const recorded = await refundAlreadyRecorded(op);
    if (recorded) return recorded;
    try {
      return await findRefundForOp(stripe, paymentIntentId, op);
    } catch (error: any) {
      throw String(error?.type ?? "").startsWith("Stripe") ? new RefundLookupError(error) : error;
    }
  };
  if (reconciling) {
    const existing = await alreadyMade();
    if (existing) return existing;
  }
  const params = { payment_intent: paymentIntentId, amount: Math.round(Number(op.amount) * 100), metadata: { [OP_METADATA_KEY]: op.id } };
  try {
    return asOpRefund(await stripe.refunds.create(params, { idempotencyKey: op.idempotencyKey }));
  } catch (error: any) {
    if (!isIdempotencyMismatch(error)) throw error;
    const existing = await alreadyMade();
    if (existing) return existing;
    return asOpRefund(await stripe.refunds.create(params, { idempotencyKey: `${op.idempotencyKey}:retagged` }));
  }
}

export type RefundResult = {
  refundId: string;
  amount: number;
  kind: RefundKind;
  /** True when this call completed an EARLIER refund whose bookkeeping had
   *  failed, rather than issuing the one that was asked for. */
  reconciled: boolean;
};

/**
 * Issue (or finish) a refund on a retail order, in three steps:
 *
 *  1. Under the order lock: if a refund is still pending — it reached (or may
 *     have reached) Stripe but was never settled here — take THAT one, whatever
 *     kind was asked for. Otherwise validate the request against the row as it
 *     is right now (the overpayment, or the deposit amount) and record a new
 *     operation with a fresh idempotency key. The partial unique index allows
 *     one pending operation per order.
 *  2. Call Stripe with the operation's key: the same key always yields the
 *     same refund, so a retry can't pay twice. A definite rejection (bad
 *     request — no such charge, amount too large) marks the operation failed
 *     so it doesn't block the order; anything ambiguous leaves it pending.
 *  3. Under the order lock again: settle the operation exactly once and move
 *     the paid amount down by its amount (a deposit refund also stamps
 *     depositRefundedAt).
 *
 * It answers with a result only for a refund that stands. Stripe can fail one it
 * accepted, and its word can get here before step 3 does: by webhook, which closes the
 * operation as failed (server/refund-failures.ts), or in the refund Stripe hands back,
 * which is then closed the same way from here. Either way step 3 finds the operation
 * failed, changes nothing, and the call is refused with what happened (review,
 * 2026-12-15: it answered as if another call had settled it, and the page said refunded).
 */
export async function runRetailRefund(stripe: RefundGateway, orderId: string, kind: RefundKind, byUserId: string | null): Promise<RefundResult> {
  const op = await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(retailOrders)
      .where(and(eq(retailOrders.id, orderId), isNull(retailOrders.deletedAt)))
      .for("update");
    if (!order) throw new OrderEditError(404, "Order not found");
    if (order.status === "cancelled") throw new OrderEditError(400, "Order is cancelled");
    if (!order.stripePaymentIntentId) {
      throw new OrderEditError(400, "This order wasn't paid by card through the site — refund it where it was paid");
    }

    // The app's own refund still being settled. One made in Stripe outside the app
    // (kind 'stripe') isn't the app's to settle, so it's never picked up here.
    const [pending] = await tx
      .select()
      .from(retailOrderRefunds)
      .where(and(eq(retailOrderRefunds.orderId, orderId), eq(retailOrderRefunds.status, "pending"), ne(retailOrderRefunds.kind, "stripe")));
    if (pending) return { row: pending, paymentIntentId: order.stripePaymentIntentId, reconciled: true };

    let amount: number;
    if (kind === "overpayment") {
      amount = overpaidAmount(order);
      if (amount <= 0) throw new OrderEditError(400, "Nothing to refund — the customer hasn't overpaid");
    } else {
      if (order.depositRefundedAt) throw new OrderEditError(400, "Deposit has already been refunded");
      amount = money(Number(order.depositAmount ?? 0));
      if (amount <= 0) throw new OrderEditError(400, "No deposit to refund for this order");
    }
    const [row] = await tx
      .insert(retailOrderRefunds)
      .values({ orderId, kind, amount: amount.toFixed(2), idempotencyKey: `retail-refund:${orderId}:${randomUUID()}`, createdByUserId: byUserId })
      .returning();
    return { row, paymentIntentId: order.stripePaymentIntentId, reconciled: false };
  });

  const amount = Number(op.row.amount);
  let refund: OpRefund | null = null;
  try {
    refund = await issueOrFindRefund(stripe, op.paymentIntentId, op.row, op.reconciled);
  } catch (error: any) {
    const definite = stripeRefusedIt(error);
    if (definite) {
      await db.update(retailOrderRefunds).set({ status: "failed", completedAt: new Date() }).where(eq(retailOrderRefunds.id, op.row.id));
    }
    void recordEvent({
      severity: "alert",
      kind: "refund.failed",
      message: `${op.row.kind} refund of $${amount.toFixed(2)} on a retail order ${definite ? "was rejected by Stripe" : "did not complete — left pending for reconciliation"}: ${error?.message ?? "unknown error"}`,
      detail: { operationId: op.row.id, definite, ...(error instanceof RefundLookupError ? { lookupFailed: true } : {}) },
      ref: { type: "retail_order", id: orderId },
    });
    throw error;
  }

  const refundId = refund!.id;
  // The refund Stripe handed back is one it has already failed, or one canceled in the
  // dashboard: an earlier attempt's, found again here before Stripe's event about it was
  // taken in. The money never arrived, so it is followed up as that event would be, once
  // (the operation closed as failed, the order noted, staff alerted), and step 3 below
  // finds the operation failed.
  const stripeFailedIt = refund!.status === "failed" || refund!.status === "canceled";
  if (stripeFailedIt) {
    const { failOperationRefund } = await import("./refund-failures");
    await failOperationRefund(op.row.id, { id: refundId, status: refund!.status, failure_reason: refund!.failure_reason });
  }

  // The success event is recorded only after the bookkeeping COMMITS: Stripe has
  // the money moved either way, but "settled" in Site Events must mean the order
  // says so too. A failed commit is its own alert and leaves the operation
  // pending, where the next attempt reconciles it against Stripe.
  let orderNumber: string | null = null;
  // When this call settled nothing: how the operation stands, read under the same lock.
  let stands: { status: string; stripeRefundId: string | null } | null = null;
  try {
    orderNumber = await db.transaction(async (tx) => {
      const [order] = await tx.select().from(retailOrders).where(eq(retailOrders.id, orderId)).for("update");
      const [settled] = await tx
        .update(retailOrderRefunds)
        .set({ status: "done", stripeRefundId: refundId, completedAt: new Date() })
        .where(and(eq(retailOrderRefunds.id, op.row.id), eq(retailOrderRefunds.status, "pending")))
        .returning();
      if (!settled || !order) {
        // Not this call's to settle. A concurrent call settled it first, or it was closed
        // as failed while Stripe was being asked: which one decides what this call reports.
        const [now] = await tx
          .select({ status: retailOrderRefunds.status, stripeRefundId: retailOrderRefunds.stripeRefundId })
          .from(retailOrderRefunds)
          .where(eq(retailOrderRefunds.id, op.row.id));
        stands = now ?? null;
        return null;
      }
      const patch: Partial<typeof retailOrders.$inferInsert> = {
        amountPaid: Math.max(0, money(effectiveAmountPaid(order) - amount)).toFixed(2),
        updatedAt: new Date(),
      };
      if (op.row.kind === "deposit") {
        patch.depositRefundedAt = new Date();
        patch.depositRefundedByUserId = byUserId;
      } else {
        patch.notes = `${order.notes ? order.notes + " — " : ""}Refunded $${amount.toFixed(2)} difference after edit (${new Date().toLocaleDateString("en-US")})`;
      }
      await tx.update(retailOrders).set(patch).where(eq(retailOrders.id, orderId));
      return order.orderNumber;
    });
  } catch (error: any) {
    console.error(`[RETAIL REFUND] ${op.row.kind} $${amount.toFixed(2)} refunded in Stripe (${refundId}) but bookkeeping failed: ${error?.message}`);
    void recordEvent({
      severity: "alert",
      kind: "refund.bookkeeping_failed",
      message: `${op.row.kind} refund of $${amount.toFixed(2)} went through in Stripe but the order wasn't updated — left pending for reconciliation: ${error?.message ?? "unknown error"}`,
      detail: { operationId: op.row.id, stripeRefundId: refundId },
      ref: { type: "retail_order", id: orderId },
    });
    throw error;
  }

  // Settled by nobody: the operation is closed as failed (or is gone), so no refund is
  // reported. The order was left as it stood.
  const ended = stands as { status: string; stripeRefundId: string | null } | null;
  if (!orderNumber && ended?.status !== "done") {
    if (stripeFailedIt || (ended?.status === "failed" && ended.stripeRefundId === refundId)) {
      // Stripe failed this very refund. Its follow-up noted the order and raised the alert
      // that says what to do (refund.app_failed), so nothing more is recorded here.
      console.warn(`[RETAIL REFUND] ${op.row.kind} $${amount.toFixed(2)} refund ${refundId} was failed by Stripe before it was settled: reported as not refunded`);
      throw new OrderEditError(409, `Stripe didn't complete this $${amount.toFixed(2)} refund: the customer has not been refunded. The alert in Site Events says what to do next.`);
    }
    // Closed some other way, while Stripe holds a refund for it. A second request for the
    // same refund used to do that, taken for a refusal (stripeRefusedIt). Nothing known does
    // now. Should something, the order doesn't show the refund and a person has to look.
    console.error(`[RETAIL REFUND] ${op.row.kind} $${amount.toFixed(2)} refunded in Stripe (${refundId}) but its operation was already closed (${ended?.status ?? "missing"}): the order wasn't updated`);
    void recordEvent({
      severity: "alert",
      kind: "refund.bookkeeping_failed",
      message: `${op.row.kind} refund of $${amount.toFixed(2)} went through in Stripe (${refundId}), but its operation here had already been closed as failed by another attempt, so the order wasn't updated. Check the payment in Stripe before refunding again.`,
      detail: { operationId: op.row.id, stripeRefundId: refundId, operationStatus: ended?.status ?? null },
      ref: { type: "retail_order", id: orderId },
    });
    throw new OrderEditError(409, `Stripe took this $${amount.toFixed(2)} refund, but the order couldn't be updated to show it. Check the payment in Stripe before refunding again.`);
  }

  if (orderNumber) {
    console.log(`[RETAIL REFUND] ${op.row.kind} $${amount.toFixed(2)} on ${orderNumber}: ${refundId}${op.reconciled ? " (reconciled)" : ""}`);
    void recordEvent({
      severity: op.reconciled ? "warn" : "info",
      kind: op.reconciled ? "refund.reconciled" : "refund.settled",
      message: `${op.row.kind} refund of $${amount.toFixed(2)} on ${orderNumber}${op.reconciled ? " — completed an earlier operation whose bookkeeping had failed" : ""}`,
      detail: { operationId: op.row.id, stripeRefundId: refundId },
      ref: { type: "retail_order", id: orderId },
    });
    // The customer hears about it (owner, 2026-12-04). Only the call that settled the
    // operation sends, so a refund is emailed once.
    void emailRetailRefund({ orderId, amount, reason: op.row.kind === "deposit" ? "deposit" : "overpayment", refundId });
    // Stripe accepted the refund and is holding it until the account's balance covers it.
    // It is recorded and emailed as made all the same (above); staff hear that the money
    // hasn't gone yet (server/refund-pending.ts). Never fails the refund's answer.
    if (heldForBalance(refund!)) {
      await refundHeldPending({ orderId, refundId, kind: op.row.kind as RefundKind, amount, customerEmailed: true });
    }
  }

  return { refundId, amount, kind: op.row.kind as RefundKind, reconciled: op.reconciled };
}

/**
 * Stripe's refusal of a refund once an earlier refund of the same payment has failed on that
 * card: "A previous attempt to refund charge ch_... to card card_... failed". It comes with
 * no error code (Stripe test mode, 2026-12-16: invalid_request_error, code null, asked for a
 * part of the payment and for all that was left alike), so its sentence is all there is to
 * go on. Reworded by Stripe one day, it reads as any other refusal, their sentence passed on.
 */
const cardFailedARefundBefore = (error: any) => /previous attempt to refund/i.test(String(error?.message ?? ""));

/**
 * What the admin is told when runRetailRefund throws: what happened to the money, and what
 * to do next. `asked` is the refund they asked for, which is what the advice is about.
 *
 * Whatever had gone wrong, the deposit's answer used to be "Stripe refund failed. Please
 * manually issue refund in Stripe Dashboard" (owner's task, 2026-12-16). Two cases made
 * that wrong. After a refund to a card has failed, Stripe refuses any later refund of that
 * payment, and its own advice for a failed refund is to pay the customer another way. And a
 * refund that simply wasn't confirmed may have been made, so one made by hand could pay the
 * customer twice, where trying again finishes the same one.
 */
export function refundFailureAnswer(error: any, asked: RefundKind): { status: number; message: string } {
  // Refused by a rule of the app's, or reported by runRetailRefund itself: its own sentence.
  if (typeof error?.status === "number") return { status: error.status, message: error.message || "The refund couldn't be made." };

  if (stripeRefusedIt(error)) {
    if (cardFailedARefundBefore(error)) {
      return {
        status: 409,
        message: "Stripe won't send another refund to the card that paid this order, because an earlier refund to it failed. Nothing was refunded. " +
          (asked === "deposit"
            ? "Hand the deposit back another way, then record it under Keg Deposits with Record as handed back."
            // The page that asked is the order's own summary, where that button sits.
            : "Pay the customer the difference another way. Then record it with Record as paid back, under the refund button: until then the order goes on showing as overpaid."),
      };
    }
    const said = String(error?.message ?? "").trim().replace(/\.+$/, "");
    return { status: 409, message: `Stripe turned this refund down, so nothing was refunded.${said ? ` Stripe said: ${said}.` : ""}` };
  }

  // Not confirmed either way: Stripe couldn't be reached, another request has the same
  // refund in hand, or the order couldn't be updated after Stripe took the refund. The
  // operation stays open and the next try finishes it.
  return { status: 500, message: REFUND_NOT_CONFIRMED };
}

/**
 * How the refund stands when "Cancel order with refund" has cancelled the order and then
 * couldn't make the refund:
 * - nothing_left: Stripe shows the payment as refunded in full already. The customer has
 *   the money, so this is no failure and is answered as a success.
 * - refused: Stripe said no, so nothing was refunded.
 * - not_asked: what failed came before Stripe was asked, so nothing was refunded.
 * - unconfirmed: it may or may not have gone through.
 */
export type CancelRefundAnswer =
  | { outcome: "nothing_left"; message: string }
  | {
      outcome: "refused" | "not_asked" | "unconfirmed";
      status: number;
      /** For the admin, on the page. */
      message: string;
      /** For Site Events, where it stays after the page's pop-up has gone. */
      alert: string;
      /** For the order's notes. */
      note: string;
    };

/**
 * What the admin is told when the cancel-with-refund route has cancelled an order and its
 * refund then can't be made, or isn't known to have been. The order is cancelled whatever
 * happened to the money, so every answer says that first.
 *
 * The answer used to be "Order was cancelled and inventory restored, but Stripe refund
 * failed. Please manually issue refund in Stripe Dashboard", with "or retry this endpoint",
 * whatever had gone wrong (owner's task, 2026-12-16). Retrying can't work: the route turns
 * away an order that is already cancelled. And it told three different things apart badly:
 *
 * - After a refund to the card has failed, Stripe refuses any later refund of the payment
 *   (asked through its API in test mode, 2026-12-16), so the money has to go back another
 *   way. The answer says how much where Stripe will say what is left.
 * - A payment already refunded in full (a refund made in Stripe before the order was
 *   cancelled here) leaves nothing to do, and was reported as a failed refund.
 * - A refund that wasn't confirmed may have been made. The order is then held as it is,
 *   with nothing recorded as paid back on it, until that is known (2026-12-24;
 *   server/cancel-money-lock.ts): Stripe's own notice of the refund settles it, and so does
 *   "Check refund" on the order, which asks Stripe. So that is where the answer sends the
 *   admin. It used to send them to look at the payment in Stripe, and held nothing.
 *
 * Nothing in the app can finish a cancelled order's refund, so where one is still to make
 * the answer sends the admin to Stripe. A refund made there comes back by webhook as one
 * made outside the app: noted on the order, and emailed to the customer
 * (server/refund-notices.ts).
 */
export function cancelRefundAnswer(
  error: any,
  o: {
    orderNumber: string;
    /** Stripe was asked for the refund. False when what failed came before that. */
    asked: boolean;
    /** What was to go back to the card, in cents, where that is known. */
    owedCents: number | null;
    /** Money already handed back outside Stripe, which the refund leaves out: a keg deposit, unless `handedBackIsDeposit` is false. */
    handedBack: number;
    /** False when some of it is a cancelled order's money recorded as paid back (handedBackInWords). */
    handedBackIsDeposit?: boolean;
  },
): CancelRefundAnswer {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const day = new Date().toLocaleDateString("en-US", { timeZone: PICKUP_POLICY.timezone });
  const cancelled = `Order #${o.orderNumber} is cancelled`;
  const isDeposit = o.handedBackIsDeposit ?? true;
  const keg = o.handedBack > 0 ? handedBackInWords(o.handedBack, isDeposit) : null;

  if (!o.asked) {
    const next = `Refund what is left of the payment in Stripe${keg ? `, less ${keg}` : ""}.`;
    return {
      outcome: "not_asked",
      status: 500,
      message: `${cancelled}, but the refund couldn't be started, so nothing was refunded. ${next}`,
      alert: `The refund for cancelling ${o.orderNumber} couldn't be started, so nothing was refunded and the customer wasn't emailed. The order stays cancelled. ${next}`,
      note: `Cancelled, but the refund couldn't be started; the customer wasn't refunded (${day})`,
    };
  }

  if (stripeRefusedIt(error)) {
    if (error?.code === "charge_already_refunded") {
      return { outcome: "nothing_left", message: "Order cancelled. No refund was made: Stripe shows the payment as already refunded in full." };
    }
    if (cardFailedARefundBefore(error)) {
      const why = "Stripe won't send another refund to the card that paid it, because an earlier refund to it failed";
      // Paid back outside Stripe, the money is on record only once an admin records it:
      // until then the order reads as not refunded (server/cancelled-order-money.ts).
      const next = (o.owedCents != null
        ? `Pay the customer the ${usd(o.owedCents / 100)} another way.${keg ? ` That leaves out ${keg}.` : ""}`
        : `Pay the customer what is left of the payment another way${keg ? `, less ${keg}` : ""}.`) + ` ${RECORD_PAID_BACK}`;
      return {
        outcome: "refused",
        status: 409,
        message: `${cancelled}, but nothing was refunded: ${why}. ${next}`,
        alert: `The refund for cancelling ${o.orderNumber} couldn't be made: ${why}. The customer has not had the money back and wasn't emailed. The order stays cancelled. ${next}`,
        note: `Cancelled, but Stripe won't refund that card again; the customer wasn't refunded (${day})`,
      };
    }
    const said = String(error?.message ?? "").trim().replace(/\.+$/, "");
    const stripeSaid = said ? ` Stripe said: ${said}.` : "";
    const next = "Look at the payment in Stripe to see what, if anything, the customer is still owed.";
    return {
      outcome: "refused",
      status: 409,
      message: `${cancelled}, but Stripe turned the refund down, so nothing was refunded.${stripeSaid} ${next}`,
      alert: `Stripe turned down the refund for cancelling ${o.orderNumber}, so nothing was refunded and the customer wasn't emailed.${stripeSaid} The order stays cancelled. ${next}`,
      note: `Cancelled, but Stripe turned the refund down; the customer wasn't refunded (${day})`,
    };
  }

  // The order is held as it is until the refund's fate is known (server/cancel-money-lock.ts).
  const held = "Until that is known the order can't be changed, and nothing can be recorded as paid back on it.";
  return {
    outcome: "unconfirmed",
    status: 500,
    message: `${cancelled}, but the refund wasn't confirmed, so it may or may not have gone through. ${CHECK_REFUND}`,
    alert: `The refund for cancelling ${o.orderNumber} wasn't confirmed, so it may or may not have gone through. The order stays cancelled. ${CHECK_REFUND} ${held} If the refund was made, the customer has the money back, though the app sent them no email about it.`,
    note: `Cancelled, but the refund wasn't confirmed: use Check refund on the order (${day})`,
  };
}

/**
 * What the admin is told when Stripe took the request and handed back a refund it has already
 * failed, or one that was canceled: the order is cancelled and the money never reaches the
 * customer. That is followed up like a refund Stripe fails later (failCancellationRefund in
 * server/refund-failures.ts), which notes the order and raises the alert that says what to
 * do next. `alerted` is false where that couldn't be written.
 */
export function cancelRefundFailedAnswer(o: { orderNumber: string; amount: number; handedBack: number; handedBackIsDeposit?: boolean; alerted: boolean }): { status: number; message: string } {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const keg = o.handedBack > 0 ? `, beyond ${handedBackInWords(o.handedBack, o.handedBackIsDeposit ?? true)}` : "";
  return {
    status: 409,
    message:
      `Order #${o.orderNumber} is cancelled, but Stripe didn't complete the ${usd(o.amount)} refund: the customer has not been refunded. ` +
      (o.alerted ? "The alert in Site Events says what to do next." : `Look at the payment in Stripe to see what the customer is still owed${keg}.`),
  };
}

/**
 * How money already handed back outside Stripe is named when a cancellation's refund leaves
 * it out. It is a keg deposit handed back in cash, as it has always been said, unless some
 * of it is the money of an earlier cancellation recorded as paid back
 * (server/cancelled-order-money.ts): an order cancelled, paid back, opened again and
 * cancelled with a refund.
 */
export function handedBackInWords(handedBack: number, isDeposit: boolean): string {
  return isDeposit
    ? `the $${handedBack.toFixed(2)} keg deposit already handed back`
    : `the $${handedBack.toFixed(2)} already handed back outside Stripe`;
}

/**
 * Keeps what cancelRefundAnswer said: a line on the order's notes and an alert in Site
 * Events, written together. The page shows the answer for half a minute, and nothing else
 * in the app shows that a cancelled order's payment was never returned. Never throws: the
 * admin is answered whether or not this could be written.
 */
export async function recordCancelRefundProblem(
  orderId: string,
  problem: Exclude<CancelRefundAnswer, { outcome: "nothing_left" }>,
  detail: Record<string, unknown>,
): Promise<void> {
  try {
    const emailAlert = await db.transaction(async (tx) => {
      const [order] = await tx.select({ notes: retailOrders.notes }).from(retailOrders).where(eq(retailOrders.id, orderId)).for("update");
      await tx
        .update(retailOrders)
        .set({ notes: `${order?.notes ? order.notes + " — " : ""}${problem.note}`, updatedAt: new Date() })
        .where(eq(retailOrders.id, orderId));
      return recordEventInTransaction(tx, {
        severity: "alert",
        kind: problem.outcome === "unconfirmed" ? "refund.cancel_unconfirmed" : "refund.cancel_not_made",
        message: problem.alert,
        detail: { outcome: problem.outcome, ...detail },
        ref: { type: "retail_order", id: orderId },
      });
    });
    emailAlert();
  } catch (e: any) {
    console.error(`[CANCEL ORDER] The refund problem on order ${orderId} (${problem.outcome}) couldn't be recorded: ${e?.message}`);
  }
}
