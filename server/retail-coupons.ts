/**
 * Coupon codes for retail orders (owner, 2026-12-07: "Can we add a coupon code for retail
 * sales? Only visible when a code is active.", then "Can we decide which products the codes
 * apply to? Can we have an option to have it apply to the first subscription order?"). The
 * rules are shared/retail-coupons.ts; this is the database side: checking a code a customer
 * typed, whether the checkout should offer the code box at all, and the admin page's routes.
 *
 * A code is used by every order that carries its id and isn't cancelled or deleted; that is
 * what its use limit and "once per customer" count. Two checkouts racing for a code's last use
 * can both get it: the shop would rather honour a code than refuse a customer already paying.
 */
import type { Express, RequestHandler } from "express";
import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import { z } from "zod";
import { db } from "./db";
import { flavors, retailCoupons, retailOrders, retailProducts, type RetailCoupon } from "@shared/schema";
import {
  COUPON_CODE_PATTERN,
  COUPON_STATE_LABELS,
  COUPON_TIME_ZONE,
  couponDiscountCents,
  couponEligibleCents,
  couponLabel,
  couponState,
  normalizeCouponCode,
  type CouponKind,
  type CouponLine,
  type CouponUse,
} from "@shared/retail-coupons";

/** A code that can't be used, with the sentence the customer sees. */
export class CouponError extends Error {
  constructor(message: string, public status = 400, public code = "coupon_invalid") {
    super(message);
  }
}

/** Today in the shop's zone, YYYY-MM-DD. */
export const shopToday = (now = new Date()): string => formatInTimeZone(now, COUPON_TIME_ZONE, "yyyy-MM-dd");

/** The code as applied to one checkout. */
export interface AppliedCoupon {
  id: string;
  code: string;
  kind: CouponKind;
  value: number;
  label: string;
  /** The products it covers; null = every product. */
  productIds: string[] | null;
  discountCents: number;
}

const money = (cents: number) => `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}`;

/** Orders that used each code: every one not cancelled or deleted. */
async function usesOf(ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: retailOrders.couponId, n: sql<number>`count(*)::int` })
    .from(retailOrders)
    .where(and(inArray(retailOrders.couponId, ids), isNull(retailOrders.deletedAt), ne(retailOrders.status, "cancelled")))
    .groupBy(retailOrders.couponId);
  return new Map(rows.map((r) => [r.id as string, Number(r.n)]));
}

/** Is any code live today, for a one-time order and for a new subscription? The checkout shows the box only then. */
export async function couponsAvailable(): Promise<{ oneTime: boolean; firstSubscription: boolean }> {
  const on = await db.select().from(retailCoupons).where(eq(retailCoupons.isActive, true));
  if (on.length === 0) return { oneTime: false, firstSubscription: false };
  const uses = await usesOf(on.map((c) => c.id));
  const today = shopToday();
  const live = on.filter((c) => couponState(c, uses.get(c.id) ?? 0, today) === "live");
  return { oneTime: live.some((c) => c.forOneTime), firstSubscription: live.some((c) => c.forFirstSubscription) };
}

/**
 * The code a customer typed, checked against the lines it would be used on (list prices, or
 * the subscription price for a new subscription, before any code). `email` is the customer's,
 * for a once-per-customer code. Throws CouponError with the reason when the code can't be used.
 */
export async function applyCoupon(raw: string, opts: { lines: CouponLine[]; email?: string | null; use: CouponUse }): Promise<AppliedCoupon> {
  const code = normalizeCouponCode(raw);
  if (!COUPON_CODE_PATTERN.test(code)) throw new CouponError("That code isn't valid.");
  const [coupon] = await db.select().from(retailCoupons).where(eq(retailCoupons.code, code));
  if (!coupon) throw new CouponError("That code isn't valid.");

  const uses = (await usesOf([coupon.id])).get(coupon.id) ?? 0;
  const state = couponState(coupon, uses, shopToday());
  if (state === "off") throw new CouponError("That code isn't active right now.");
  if (state === "scheduled") throw new CouponError("That code isn't active yet.");
  if (state === "ended") throw new CouponError("That code has expired.");
  if (state === "used-up") throw new CouponError("That code has been used up.");
  if (opts.use === "one_time" && !coupon.forOneTime) {
    throw new CouponError("That code is for the first order of a new subscription.");
  }
  if (opts.use === "first_subscription" && !coupon.forFirstSubscription) {
    throw new CouponError("That code doesn't work on subscriptions.");
  }

  const productsCents = opts.lines.reduce((s, l) => s + l.cents, 0);
  const minCents = coupon.minSubtotal === null ? 0 : Math.round(Number(coupon.minSubtotal) * 100);
  if (productsCents < minCents) {
    throw new CouponError(`That code needs at least ${money(minCents)} of products in the order.`);
  }
  if (coupon.oncePerCustomer && opts.email) {
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(retailOrders)
      .where(and(
        eq(retailOrders.couponId, coupon.id),
        sql`lower(${retailOrders.customerEmail}) = lower(${opts.email})`,
        isNull(retailOrders.deletedAt),
        ne(retailOrders.status, "cancelled"),
      ));
    if (Number(n) > 0) throw new CouponError("That code has already been used with this email address.");
  }

  const kind = coupon.kind as CouponKind;
  const value = Number(coupon.value);
  const productIds = coupon.productIds && coupon.productIds.length > 0 ? coupon.productIds : null;
  const eligibleCents = couponEligibleCents(opts.lines, productIds);
  if (eligibleCents <= 0) throw new CouponError("That code doesn't cover anything in your cart.");
  const discountCents = couponDiscountCents(kind, value, eligibleCents);
  if (discountCents <= 0) throw new CouponError("That code doesn't take anything off this order.");
  return { id: coupon.id, code: coupon.code, kind, value, label: couponLabel(kind, value), productIds, discountCents };
}

/** A stored order's coupon line for a receipt, or nothing. */
export function receiptDiscountFor(order: { discountAmount?: string | null; couponCode?: string | null }) {
  const amount = Number(order.discountAmount ?? 0);
  return amount > 0 ? { code: order.couponCode ?? "coupon", amount } : undefined;
}

// --- The admin page ------------------------------------------------------------------------

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date.");
const couponInput = z
  .object({
    code: z.string().transform(normalizeCouponCode)
      .refine((c) => COUPON_CODE_PATTERN.test(c), "A code is 3 to 32 letters, digits, dashes or underscores."),
    kind: z.enum(["percent", "amount"]),
    value: z.coerce.number().positive("The discount must be more than zero.").max(10000),
    isActive: z.boolean().optional(),
    startsOn: dateString.nullable().optional(),
    endsOn: dateString.nullable().optional(),
    maxUses: z.coerce.number().int().positive("A use limit must be at least 1.").nullable().optional(),
    oncePerCustomer: z.boolean().optional(),
    minSubtotal: z.coerce.number().min(0).max(100000).nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
    // None named (null or empty) = every product.
    productIds: z.array(z.string().trim().min(1).max(64)).max(200).nullable().optional(),
    forOneTime: z.boolean().optional(),
    forFirstSubscription: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "percent" && v.value > 100) ctx.addIssue({ code: "custom", path: ["value"], message: "A percent can't be more than 100." });
    if (v.startsOn && v.endsOn && v.endsOn < v.startsOn) ctx.addIssue({ code: "custom", path: ["endsOn"], message: "The end date is before the start date." });
    if ((v.forOneTime ?? true) === false && !v.forFirstSubscription) {
      ctx.addIssue({ code: "custom", path: ["forOneTime"], message: "Choose where the code works: one-time orders, a new subscription's first order, or both." });
    }
  });

/** The products a code can name, for the admin page's picker. */
async function productChoices() {
  const rows = await db
    .select({ id: retailProducts.id, productName: retailProducts.productName, unit: retailProducts.unitDescription, flavor: flavors.name, isActive: retailProducts.isActive, order: retailProducts.displayOrder })
    .from(retailProducts)
    .leftJoin(flavors, eq(flavors.id, retailProducts.flavorId))
    .orderBy(asc(retailProducts.displayOrder), asc(retailProducts.unitDescription));
  return rows.map((r) => {
    const name = r.productName || r.flavor;
    return { id: r.id, label: name && name !== r.unit ? `${name} · ${r.unit}` : r.unit, isActive: r.isActive };
  });
}

/** What the admin page lists for each code. */
async function listCoupons() {
  const rows = await db.select().from(retailCoupons).orderBy(asc(retailCoupons.code));
  const uses = await usesOf(rows.map((r) => r.id));
  // Ever carried by an order, cancelled ones included: those can't be deleted.
  const everUsed = new Set((await db.selectDistinct({ id: retailOrders.couponId }).from(retailOrders)
    .where(isNotNull(retailOrders.couponId))).map((r) => r.id));
  const discounts = rows.length
    ? await db
      .select({ id: retailOrders.couponId, total: sql<string>`coalesce(sum(${retailOrders.discountAmount}), 0)::text` })
      .from(retailOrders)
      .where(and(inArray(retailOrders.couponId, rows.map((r) => r.id)), isNull(retailOrders.deletedAt), ne(retailOrders.status, "cancelled")))
      .groupBy(retailOrders.couponId)
    : [];
  const given = new Map(discounts.map((d) => [d.id as string, Number(d.total)]));
  const today = shopToday();
  return rows.map((c) => {
    const n = uses.get(c.id) ?? 0;
    const state = couponState(c, n, today);
    return {
      ...shape(c),
      uses: n,
      discountGiven: given.get(c.id) ?? 0,
      state,
      stateLabel: COUPON_STATE_LABELS[state],
      label: couponLabel(c.kind, Number(c.value)),
      deletable: !everUsed.has(c.id),
    };
  });
}

const shape = (c: RetailCoupon) => ({
  id: c.id,
  code: c.code,
  kind: c.kind as CouponKind,
  value: Number(c.value),
  isActive: c.isActive,
  startsOn: c.startsOn,
  endsOn: c.endsOn,
  maxUses: c.maxUses,
  oncePerCustomer: c.oncePerCustomer,
  minSubtotal: c.minSubtotal === null ? null : Number(c.minSubtotal),
  note: c.note,
  productIds: c.productIds && c.productIds.length > 0 ? c.productIds : null,
  forOneTime: c.forOneTime,
  forFirstSubscription: c.forFirstSubscription,
});

const fieldsOf = (v: z.infer<typeof couponInput>) => ({
  code: v.code,
  kind: v.kind,
  value: v.value.toFixed(2),
  isActive: v.isActive ?? true,
  startsOn: v.startsOn ?? null,
  endsOn: v.endsOn ?? null,
  maxUses: v.maxUses ?? null,
  oncePerCustomer: v.oncePerCustomer ?? false,
  minSubtotal: v.minSubtotal === null || v.minSubtotal === undefined ? null : v.minSubtotal.toFixed(2),
  note: v.note ? v.note : null,
  productIds: v.productIds && v.productIds.length > 0 ? Array.from(new Set(v.productIds)) : null,
  forOneTime: v.forOneTime ?? true,
  forFirstSubscription: v.forFirstSubscription ?? false,
});

function sendError(res: any, e: any, what: string) {
  if (e instanceof z.ZodError) return res.status(400).json({ message: e.issues[0]?.message ?? "Please check the form." });
  if (e?.code === "23505" || e?.cause?.code === "23505") return res.status(409).json({ message: "That code already exists." });
  if (e instanceof CouponError) return res.status(e.status).json({ message: e.message });
  console.error(`Coupons: couldn't ${what}:`, e);
  res.status(500).json({ message: `Couldn't ${what}.` });
}

export function registerRetailCouponRoutes(app: Express, deps: { isAuthenticated: RequestHandler; isAdmin: RequestHandler }) {
  const { isAuthenticated, isAdmin } = deps;

  // Public: whether the checkout shows the code box, for a one-time order and for a new
  // subscription. Says nothing about which codes exist.
  app.get("/api/checkout/coupons-available", async (_req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      const live = await couponsAvailable();
      res.json({ available: live.oneTime, subscription: live.firstSubscription });
    } catch (e) {
      console.error("Coupons: couldn't check for live codes:", e);
      res.json({ available: false, subscription: false });
    }
  });

  app.get("/api/admin/coupons", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      res.json({ today: shopToday(), coupons: await listCoupons(), products: await productChoices() });
    } catch (e) { sendError(res, e, "load the codes"); }
  });

  app.post("/api/admin/coupons", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const v = couponInput.parse(req.body ?? {});
      const actor = (req.originalUser || req.user)?.id ?? null;
      const [row] = await db.insert(retailCoupons).values({ ...fieldsOf(v), createdByUserId: actor }).returning();
      res.status(201).json(shape(row));
    } catch (e) { sendError(res, e, "save the code"); }
  });

  app.patch("/api/admin/coupons/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const [existing] = await db.select().from(retailCoupons).where(eq(retailCoupons.id, req.params.id));
      if (!existing) return res.status(404).json({ message: "That code is gone." });
      // A switch flip sends only isActive; an edit sends the whole form.
      const body = req.body ?? {};
      if (Object.keys(body).length === 1 && typeof body.isActive === "boolean") {
        const [row] = await db.update(retailCoupons).set({ isActive: body.isActive, updatedAt: new Date() }).where(eq(retailCoupons.id, existing.id)).returning();
        return res.json(shape(row));
      }
      const v = couponInput.parse({ ...shape(existing), ...body });
      const [row] = await db.update(retailCoupons).set({ ...fieldsOf(v), updatedAt: new Date() }).where(eq(retailCoupons.id, existing.id)).returning();
      res.json(shape(row));
    } catch (e) { sendError(res, e, "save the code"); }
  });

  // Only a code no order has ever carried can go; one that was used is switched off instead,
  // so the orders keep what they were charged under.
  app.delete("/api/admin/coupons/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(retailOrders).where(eq(retailOrders.couponId, req.params.id));
      if (Number(n) > 0) {
        return res.status(409).json({ message: `That code is on ${n} ${Number(n) === 1 ? "order" : "orders"}, so it stays. Switch it off instead.` });
      }
      const gone = await db.delete(retailCoupons).where(eq(retailCoupons.id, req.params.id)).returning({ id: retailCoupons.id });
      if (gone.length === 0) return res.status(404).json({ message: "That code is gone." });
      res.json({ deleted: true });
    } catch (e: any) {
      // A subscription signup still holding it (its first order not made yet) keeps it too.
      if (e?.code === "23503" || e?.cause?.code === "23503") return res.status(409).json({ message: "A new subscription is still using that code. Switch it off instead." });
      sendError(res, e, "delete the code");
    }
  });
}
