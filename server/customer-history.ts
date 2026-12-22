/**
 * A customer's own page: everything on file about one wholesale customer or one retail
 * customer, in one answer (owner, 2026-12-21: "all customers (retail and wholesale) to
 * have their name linked everywhere to an individual page that show complete history of
 * placing orders, deliveries/pickups, invoicing, payments and some summary cards at the
 * top").
 *
 * Reading only: nothing here writes. It is all for admins, like the customer lists and
 * the Invoices page: the page is lifetime sales and who has paid what.
 *
 * The shapes and the arithmetic behind the cards are in shared/customer-history.ts. This
 * file turns rows into them. Two things it settles for the page:
 *
 * - Days. A column that holds a moment (ordered, paid, emailed) becomes the brewery's
 *   calendar day of that moment. A column that holds a day someone picked (delivery,
 *   due, pickup) is stored as midnight on the device that picked it, and is read by
 *   pickedDay(), the nightly sales export's rule for those columns.
 * - Deleted orders are in none of it. The page is told how many there are.
 */
import type { Express, RequestHandler } from "express";
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "./db";
import {
  flavors,
  products,
  retailOrderItems,
  retailOrderItemsV2,
  retailOrderRefunds,
  retailOrders,
  retailProducts,
  retailStaffCharges,
  retailSubscriptionItems,
  retailSubscriptions,
  users,
  waveCustomerIncome,
  wholesaleCustomers,
  wholesaleLocations,
  wholesaleOrderAdjustments,
  wholesaleOrderItems,
  wholesaleOrders,
  wholesaleUnitTypes,
} from "@shared/schema";
import { breweryToday } from "@shared/material-health";
import { daysPastDue, invoiceDueDay } from "@shared/invoice-due";
import {
  money,
  retailPaymentState,
  summarizeRetail,
  summarizeStores,
  summarizeWholesale,
  type CustomerDirectory,
  type HistoryLine,
  type RetailChargeAttempt,
  type RetailCustomerHistory,
  type RetailHistoryOrder,
  type RetailPaidHow,
  type RetailRefund,
  type RetailSubscription,
  type WaveIncome,
  type WholesaleCustomerHistory,
  type WholesaleHistoryOrder,
  type WholesalePaidHow,
} from "@shared/customer-history";
import { amountOwed, effectiveAmountPaid, isPaidOrder } from "./retail-order-edits";
import { refundedOutsideBooks } from "./keg-deposits";
import { pickedDay } from "./sales-export";
import { RETAIL_DELIVERY, deliveryAddressLine } from "@shared/retail-delivery";

/** The brewery's calendar day of a moment. */
const dayOf = (at: Date | null | undefined) => (at ? breweryToday(at) : null);

const personName = (u: { firstName: string | null; lastName: string | null; username?: string | null; email?: string | null }) =>
  `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || u.username || u.email || "Someone";

/** id -> name, for the people an order's row points at. */
async function namesOf(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = Array.from(new Set(ids.filter((id): id is string => !!id)));
  if (wanted.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, firstName: users.firstName, lastName: users.lastName, username: users.username, email: users.email })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((u) => [u.id, personName(u)]));
}

const groupBy = <T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> => {
  const out = new Map<K, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
};

const linesTotal = (lines: HistoryLine[]) => money(lines.reduce((total, l) => total + l.quantity * l.unitPrice, 0));

// ───────────────────────────── Wholesale ─────────────────────────────

function paidHowOf(o: typeof wholesaleOrders.$inferSelect): WholesalePaidHow | null {
  if (!o.paidAt) return null;
  if (o.paidByUserId) return "recorded";
  if (o.stripePaymentIntentId) return o.paymentInitiatedAt ? "bank" : "online";
  return "unknown";
}

export async function wholesaleCustomerHistory(customerId: string, today = breweryToday()): Promise<WholesaleCustomerHistory | null> {
  const [customer] = await db.select().from(wholesaleCustomers).where(eq(wholesaleCustomers.id, customerId));
  if (!customer) return null;

  const [locations, rows, [deleted], [logins], wave] = await Promise.all([
    db.select().from(wholesaleLocations).where(eq(wholesaleLocations.customerId, customerId)),
    db
      .select()
      .from(wholesaleOrders)
      .where(and(eq(wholesaleOrders.customerId, customerId), isNull(wholesaleOrders.deletedAt)))
      .orderBy(desc(wholesaleOrders.orderDate), desc(wholesaleOrders.invoiceNumber)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(wholesaleOrders)
      .where(and(eq(wholesaleOrders.customerId, customerId), isNotNull(wholesaleOrders.deletedAt))),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(users)
      .where(and(eq(users.wholesaleCustomerId, customerId), isNull(users.deletedAt))),
    db.select().from(waveCustomerIncome).where(eq(waveCustomerIncome.customerId, customerId)),
  ]);

  const orderIds = rows.map((o) => o.id);
  const [items, adjustments, names] = await Promise.all([
    orderIds.length
      ? db
          .select({
            orderId: wholesaleOrderItems.orderId,
            quantity: wholesaleOrderItems.quantity,
            unitPrice: wholesaleOrderItems.unitPrice,
            flavor: flavors.name,
            unit: wholesaleUnitTypes.name,
            product: products.name,
          })
          .from(wholesaleOrderItems)
          .leftJoin(flavors, eq(flavors.id, wholesaleOrderItems.flavorId))
          .leftJoin(wholesaleUnitTypes, eq(wholesaleUnitTypes.id, wholesaleOrderItems.unitTypeId))
          .leftJoin(products, eq(products.id, wholesaleOrderItems.productId))
          .where(inArray(wholesaleOrderItems.orderId, orderIds))
      : [],
    orderIds.length
      ? db
          .select()
          .from(wholesaleOrderAdjustments)
          .where(inArray(wholesaleOrderAdjustments.orderId, orderIds))
          .orderBy(wholesaleOrderAdjustments.createdAt)
      : [],
    namesOf(rows.flatMap((o) => [o.placedByUserId, o.paidByUserId])),
  ]);
  const itemsByOrder = groupBy(items, (i) => i.orderId);
  const feesByOrder = groupBy(adjustments, (a) => a.orderId);
  const locationName = new Map(locations.map((l) => [l.id, l.locationName]));

  const orders: WholesaleHistoryOrder[] = rows.map((o) => {
    const lines: HistoryLine[] = (itemsByOrder.get(o.id) ?? [])
      .map((i) => ({
        // A line is a flavor in a unit; a line from the first product list names its product.
        name: i.flavor && i.unit ? `${i.flavor} (${i.unit})` : i.product || i.flavor || i.unit || "Item",
        quantity: i.quantity,
        unitPrice: Number(i.unitPrice),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const dueDay = invoiceDueDay(o.dueDate);
    return {
      id: o.id,
      invoiceNumber: o.invoiceNumber,
      orderedDay: breweryToday(o.orderDate),
      placedOnlineBy: o.placedByUserId ? names.get(o.placedByUserId) ?? "A customer login" : null,
      locationId: o.locationId,
      locationName: o.locationId ? locationName.get(o.locationId) ?? null : null,
      fulfillmentMethod: o.fulfillmentMethod === "pickup" ? "pickup" : "delivery",
      status: o.status,
      fulfilDay: pickedDay(o.deliveryDate),
      poNumber: o.poNumber?.trim() || null,
      lines,
      subtotal: linesTotal(lines),
      fees: (feesByOrder.get(o.id) ?? []).map((a) => ({ label: a.label, amount: Number(a.amount) })),
      total: Number(o.totalAmount),
      invoiceSentDay: dayOf(o.invoiceSentAt),
      dueDay,
      daysPastDue: o.paidAt ? null : daysPastDue(o.dueDate, today),
      paidDay: dayOf(o.paidAt),
      paidHow: paidHowOf(o),
      paidRecordedBy: o.paidAt && o.paidByUserId ? names.get(o.paidByUserId) ?? null : null,
      bankDebitStartedDay: dayOf(o.paymentInitiatedAt),
      paymentFailedDay: dayOf(o.paymentFailedAt),
      remindedDay: o.paidAt ? null : dayOf(o.paymentReminderAt),
      reminderStage: o.paidAt ? null : o.paymentReminderStage,
    };
  });

  // Wave kept each store of a multi-store account as its own customer: one figure a period.
  const wavePeriods = groupBy(wave, (w) => `${w.periodStart}|${w.invoicedThrough ?? w.periodEnd}`);
  const waveIncome: WaveIncome[] = Array.from(wavePeriods.values())
    .map((period) => ({
      periodStart: period[0].periodStart,
      through: period[0].invoicedThrough ?? period[0].periodEnd,
      invoiced: money(period.reduce((total, w) => total + Number(w.invoiced), 0)),
      paid: money(period.reduce((total, w) => total + Number(w.paid), 0)),
    }))
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart));

  const emails = Array.from(new Set([customer.email, ...(customer.emails ?? [])].map((e) => e?.trim()).filter((e): e is string => !!e)));
  return {
    customer: {
      id: customer.id,
      businessName: customer.businessName,
      contactName: customer.contactName?.trim() || null,
      emails,
      phone: customer.phone?.trim() || null,
      logins: logins?.n ?? 0,
    },
    today,
    summary: summarizeWholesale(orders, today),
    stores: summarizeStores(
      locations.map((l) => ({
        id: l.id,
        name: l.locationName,
        address: [l.address, l.city, [l.state, l.zipCode].filter(Boolean).join(" ")].map((p) => p?.trim()).filter(Boolean).join(", "),
        active: l.isActive,
      })),
      orders,
    ),
    orders,
    deletedOrders: deleted?.n ?? 0,
    wave: waveIncome,
  };
}

// ─────────────────────────────── Retail ───────────────────────────────

type RetailOrderRow = typeof retailOrders.$inferSelect;

/** The lines of a set of retail orders, said the way the Retail Orders page says them. */
async function retailLines(orderIds: string[]): Promise<Map<string, HistoryLine[]>> {
  if (orderIds.length === 0) return new Map();
  const [current, earlier] = await Promise.all([
    db
      .select({
        orderId: retailOrderItemsV2.orderId,
        quantity: retailOrderItemsV2.quantity,
        unitPrice: retailOrderItemsV2.unitPrice,
        flavor: flavors.name,
        productName: retailProducts.productName,
        unit: retailProducts.unitDescription,
      })
      .from(retailOrderItemsV2)
      .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
      .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
      .where(inArray(retailOrderItemsV2.orderId, orderIds)),
    // The site's first product list: a few old orders still carry lines on it.
    db
      .select({ orderId: retailOrderItems.orderId, quantity: retailOrderItems.quantity, unitPrice: retailOrderItems.unitPrice, name: products.name })
      .from(retailOrderItems)
      .innerJoin(products, eq(products.id, retailOrderItems.productId))
      .where(inArray(retailOrderItems.orderId, orderIds)),
  ]);
  const out = new Map<string, HistoryLine[]>();
  const add = (orderId: string, line: HistoryLine) => {
    const list = out.get(orderId);
    if (list) list.push(line);
    else out.set(orderId, [line]);
  };
  for (const i of current) {
    const what = i.flavor || i.productName?.trim() || "Item";
    add(i.orderId, { name: i.unit ? `${what} (${i.unit})` : what, quantity: i.quantity, unitPrice: Number(i.unitPrice) });
  }
  for (const i of earlier) add(i.orderId, { name: i.name, quantity: i.quantity, unitPrice: Number(i.unitPrice) });
  return out;
}

export async function retailCustomerHistory(userId: string, today = breweryToday()): Promise<RetailCustomerHistory | null> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) return null;

  // An order placed without signing in belongs to the account with its email.
  const email = user.email?.trim().toLowerCase() || null;
  const theirs = email
    ? or(eq(retailOrders.userId, userId), and(isNull(retailOrders.userId), sql`lower(${retailOrders.customerEmail}) = ${email}`))
    : eq(retailOrders.userId, userId);
  const theirSubscriptions = email
    ? or(eq(retailSubscriptions.userId, userId), and(isNull(retailSubscriptions.userId), sql`lower(${retailSubscriptions.customerEmail}) = ${email}`))
    : eq(retailSubscriptions.userId, userId);

  const [rows, [deleted], charges, subscriptionRows, wholesale] = await Promise.all([
    db
      .select()
      .from(retailOrders)
      .where(and(theirs, isNull(retailOrders.deletedAt)))
      .orderBy(desc(retailOrders.orderDate), desc(retailOrders.orderNumber)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(retailOrders)
      .where(and(theirs, isNotNull(retailOrders.deletedAt))),
    db.select().from(retailStaffCharges).where(eq(retailStaffCharges.userId, userId)).orderBy(desc(retailStaffCharges.createdAt)),
    db.select().from(retailSubscriptions).where(theirSubscriptions).orderBy(desc(retailSubscriptions.startDate)),
    user.wholesaleCustomerId
      ? db
          .select({ id: wholesaleCustomers.id, businessName: wholesaleCustomers.businessName })
          .from(wholesaleCustomers)
          .where(eq(wholesaleCustomers.id, user.wholesaleCustomerId))
      : [],
  ]);

  const orderIds = rows.map((o) => o.id);
  const subscriptionIds = subscriptionRows.map((s) => s.id);
  const [linesByOrder, refundRows, subscriptionItems, names] = await Promise.all([
    retailLines(orderIds),
    orderIds.length
      ? db.select().from(retailOrderRefunds).where(inArray(retailOrderRefunds.orderId, orderIds)).orderBy(desc(retailOrderRefunds.createdAt))
      : [],
    subscriptionIds.length
      ? db
          .select({
            subscriptionId: retailSubscriptionItems.subscriptionId,
            quantity: retailSubscriptionItems.quantity,
            flavor: flavors.name,
            productName: retailProducts.productName,
            unit: retailProducts.unitDescription,
          })
          .from(retailSubscriptionItems)
          .innerJoin(retailProducts, eq(retailProducts.id, retailSubscriptionItems.retailProductId))
          .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailSubscriptionItems.selectedFlavorId}, ${retailProducts.flavorId})`))
          .where(inArray(retailSubscriptionItems.subscriptionId, subscriptionIds))
      : [],
    namesOf(charges.map((c) => c.staffUserId)),
  ]);

  // The card-on-file charge that paid for an order, by order.
  const chargeByOrder = new Map(charges.filter((c) => c.status === "succeeded" && c.orderId).map((c) => [c.orderId!, c]));
  const paidHowOf = (o: RetailOrderRow): { how: RetailPaidHow; detail: string | null } => {
    const charge = chargeByOrder.get(o.id);
    if (charge) {
      const by = charge.staffUserId ? names.get(charge.staffUserId) : null;
      return { how: "card_on_file", detail: by ? `${charge.cardLabel}, by ${by}` : charge.cardLabel };
    }
    if (isPaidOrder(o)) return { how: o.isSubscriptionOrder ? "subscription" : "checkout", detail: null };
    if (Number(o.totalAmount) === 0) return { how: "no_charge", detail: null };
    return { how: "at_pickup", detail: null };
  };

  const refundsByOrder = groupBy(refundRows, (r) => r.orderId);
  const orders: RetailHistoryOrder[] = rows.map((o) => {
    const lines = (linesByOrder.get(o.id) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    const owed = amountOwed(o);
    const paid = money(effectiveAmountPaid(o));
    // A refund made in the Stripe dashboard leaves the order's books alone, so `paid` goes
    // on counting it. What is kept takes it off (review, 2026-12-22).
    const refundedOutside = refundedOutsideBooks(o, refundsByOrder.get(o.id) ?? []);
    const kept = money(Math.max(0, paid - refundedOutside));
    const shipped = o.fulfillmentMethod === "ship";
    const delivery = o.fulfillmentMethod === RETAIL_DELIVERY;
    const { how, detail } = paidHowOf(o);
    return {
      id: o.id,
      orderNumber: o.orderNumber,
      orderedDay: breweryToday(o.orderDate),
      status: o.status,
      fulfillmentMethod: shipped ? "ship" : delivery ? "delivery" : "pickup",
      isSubscriptionOrder: o.isSubscriptionOrder,
      lines,
      subtotal: Number(o.subtotal),
      discount: Number(o.discountAmount ?? 0),
      couponCode: o.couponCode?.trim() || null,
      tax: Number(o.taxAmount),
      deposit: Number(o.depositAmount ?? 0),
      shipping: Number(o.shippingAmount ?? 0),
      total: Number(o.totalAmount),
      owed,
      paid,
      refundedOutside,
      kept,
      // By the books, but for a cancelled order with nothing kept: see retailPaymentState.
      paymentState: retailPaymentState(o.status, paid, owed, kept),
      paidHow: how,
      paidDetail: detail,
      pickupDay: shipped ? null : pickedDay(o.pickupDate),
      fulfilledDay: dayOf(o.fulfilledAt),
      shippedDay: dayOf(o.shippedAt),
      deliveredDay: dayOf(o.deliveredAt),
      shipTo: shipped
        ? [o.shipCity, o.shipState].map((p) => p?.trim()).filter(Boolean).join(", ") || null
        : delivery
          ? deliveryAddressLine({ address1: o.shipAddress1 ?? "", address2: o.shipAddress2, city: o.shipCity ?? "" }) || null
          : null,
      depositReturnedDay: dayOf(o.depositRefundedAt),
      notes: o.notes?.trim() || null,
    };
  });

  const orderNumber = new Map(rows.map((o) => [o.id, o.orderNumber]));
  const refunds: RetailRefund[] = refundRows.map((r) => ({
    id: r.id,
    orderId: r.orderId,
    orderNumber: orderNumber.get(r.orderId) ?? "",
    day: breweryToday(r.completedAt ?? r.createdAt),
    kind: r.kind,
    amount: Number(r.amount),
    status: r.status,
  }));

  const chargeAttempts: RetailChargeAttempt[] = charges
    .filter((c) => c.status !== "succeeded")
    .map((c) => ({
      id: c.id,
      day: breweryToday(c.createdAt),
      card: c.cardLabel,
      amount: money(c.amountCents / 100),
      status: c.status,
      by: c.staffUserId ? names.get(c.staffUserId) ?? null : null,
    }));

  const itemsBySubscription = groupBy(subscriptionItems, (i) => i.subscriptionId);
  const subscriptions: RetailSubscription[] = subscriptionRows.map((s) => ({
    id: s.id,
    status: s.status,
    billingStatus: s.billingStatus,
    frequency: s.subscriptionFrequency,
    startDay: dayOf(s.startDate),
    // A cancelled subscription keeps the date it would have charged next: not a charge to come.
    nextChargeDay: s.status === "active" ? dayOf(s.nextChargeAt) : null,
    cancelledDay: dayOf(s.cancelledAt),
    lines: (itemsBySubscription.get(s.id) ?? []).map((i) => {
      const what = i.flavor || i.productName?.trim() || "Item";
      return { name: i.unit ? `${what} (${i.unit})` : what, quantity: i.quantity };
    }),
  }));

  return {
    customer: {
      id: user.id,
      name: personName(user),
      email: user.email?.trim() || null,
      phone: user.phoneNumber?.trim() || null,
      address:
        [user.address, user.city, [user.state, user.zipCode].map((p) => p?.trim()).filter(Boolean).join(" ")]
          .map((p) => p?.trim())
          .filter(Boolean)
          .join(", ") || null,
      role: user.role,
      sinceDay: dayOf(user.createdAt),
      closedDay: dayOf(user.deletedAt),
      wholesale: wholesale[0] ?? null,
    },
    today,
    summary: summarizeRetail(orders, refunds, today),
    orders,
    refunds,
    chargeAttempts,
    subscriptions,
    deletedOrders: deleted?.n ?? 0,
  };
}

/** Which account an order placed without signing in belongs to, by its email. */
async function customerDirectory(): Promise<CustomerDirectory> {
  const rows = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(and(isNull(users.deletedAt), isNotNull(users.email), ne(users.email, "")));
  const retailByEmail: Record<string, string> = {};
  for (const u of rows) {
    const key = u.email!.trim().toLowerCase();
    if (key) retailByEmail[key] = u.id;
  }
  return { retailByEmail };
}

export function registerCustomerHistoryRoutes(app: Express, guards: { isAuthenticated: RequestHandler; isAdmin: RequestHandler }) {
  const { isAuthenticated, isAdmin } = guards;

  app.get("/api/customer-history/wholesale/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const history = await wholesaleCustomerHistory(req.params.id);
      if (!history) return res.status(404).json({ message: "No wholesale customer with that id." });
      res.json(history);
    } catch (error: any) {
      console.error("[customer-history] wholesale:", error);
      res.status(500).json({ message: "This customer's history could not be read." });
    }
  });

  app.get("/api/customer-history/retail/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const history = await retailCustomerHistory(req.params.id);
      if (!history) return res.status(404).json({ message: "No customer with that id." });
      res.json(history);
    } catch (error: any) {
      console.error("[customer-history] retail:", error);
      res.status(500).json({ message: "This customer's history could not be read." });
    }
  });

  app.get("/api/customer-history/directory", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      res.json(await customerDirectory());
    } catch (error: any) {
      console.error("[customer-history] directory:", error);
      res.status(500).json({ message: "The customer directory could not be read." });
    }
  });
}
