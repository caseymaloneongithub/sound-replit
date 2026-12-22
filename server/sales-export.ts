/**
 * The site's sales data as three CSV files and a guide to them (owner, 2026-11-29: "a
 * nightly read-only export of the site's sales data to Google Drive ... One CSV each for
 * orders, subscriptions (status, renewals, failed charges) and products ... Include
 * whatever that will need to understand the schema").
 *
 * Read-only by construction: everything is read inside ONE read-only, repeatable-read
 * transaction, so the files describe the same instant and nothing here can write.
 *
 * No personal details leave the site. A retail customer appears only as a pseudonym
 * (customer_key); names, emails, phones, street addresses, notes and payment ids are
 * never put in a file, which keeps the export outside what the privacy policy promises
 * about customer data. A wholesale account is a business: its name and the town it is
 * delivered to are included.
 *
 * Each file is one list of columns. The CSV header, the CSV cells and the guide's column
 * tables all come from that list, so the guide cannot drift from the files.
 */
import { createHmac } from "node:crypto";
import { isNull } from "drizzle-orm";
import { formatInTimeZone } from "date-fns-tz";
import {
  flavors,
  productTypes,
  products as earlierProducts,
  retailOrderItems,
  retailOrderItemsV2,
  retailOrderRefunds,
  retailOrders,
  retailProductFlavors,
  retailProducts,
  retailSubscriptionItems,
  retailSubscriptions,
  wholesaleCustomers,
  wholesaleLocations,
  wholesaleOrderAdjustments,
  wholesaleOrderItems,
  wholesaleOrders,
  wholesaleUnitTypeFlavors,
  wholesaleUnitTypes,
} from "@shared/schema";
import { retailPaymentState } from "@shared/customer-history";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { pickedDay as sharedPickedDay } from "@shared/picked-day";
import { frequencyToDays } from "@shared/subscription-frequency";
import { db } from "./db";
import { resolveUnitPrice } from "./billing-cron";
import { refundedOutsideBooks } from "./keg-deposits";
import { amountOwed, effectiveAmountPaid } from "./retail-order-edits";

const TZ = PICKUP_POLICY.timezone;

/**
 * When the export is written each night: twenty minutes after the 4:00 AM subscription
 * billing run, so the night's renewals and failed charges are in it. The guide quotes
 * the same words, so the schedule and what the guide says cannot part ways.
 */
export const NIGHTLY_EXPORT = { cron: "20 4 * * *", timezone: TZ, label: "4:20 AM Pacific" } as const;

export type ExportFile = { name: string; mimeType: string; content: string; rows?: number };

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

type Kind = "id" | "text" | "whole number" | "dollars" | "percent" | "date" | "date and time" | "true/false";
type Cell = string | number | boolean | null | undefined;
type Column<R> = {
  name: string;
  kind: Kind;
  about: string;
  /** The values a text column can take, each with what it means. */
  values?: [value: string, meaning: string][];
  get: (row: R) => Cell;
};
type Table<R> = {
  file: string;
  /** What one row is. */
  rowIs: string;
  /** What makes a row unique. */
  key: string;
  notes: string[];
  columns: Column<R>[];
  rows: R[];
};

const money = (n: number) => Number(n.toFixed(2));
const num = (v: string | number | null | undefined) => (v == null || v === "" ? 0 : Number(v));

/** A moment, as the Pacific calendar day it fell on. */
const pacificDay = (d: Date | null | undefined) => (d ? formatInTimeZone(d, TZ, "yyyy-MM-dd") : null);

/**
 * A column that means a DAY (pickup, delivery, due date), as that day. The site stores
 * one as midnight on whatever device picked it, so a delivery day chosen in New York sits
 * three hours before the same day chosen in Seattle, and reading every value as Pacific
 * time would put it on the evening before. Midnight anywhere in the US is on the hour
 * between 04:00 and 10:00 UTC of that same date. A day sent as plain YYYY-MM-DD is stored
 * as 00:00 UTC of that date (review, 2026-11-30: a pickup typed as November 30 came out as
 * the 29th). So a value on the hour from 00:00 to 10:00 UTC is its UTC date; anything else
 * was stamped with the time of day and is read as Pacific time.
 *
 * The rule itself is in shared/picked-day.ts, where the pages read it too.
 */
export function pickedDay(d: Date | null | undefined): string | null {
  return sharedPickedDay(d);
}

function cellText(kind: Kind, v: Cell): string {
  if (v == null || v === "") return "";
  if (kind === "dollars" || kind === "percent") return Number(v).toFixed(2);
  if (kind === "true/false") return v ? "true" : "false";
  if (kind === "whole number") return String(Math.round(Number(v)));
  const text = String(v);
  // A spreadsheet reads text that opens with one of these as a formula. Only free text
  // (names) can; a leading apostrophe makes it plain text there and is easy to strip.
  return kind === "text" && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

const quoted = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCsv<R>(table: Pick<Table<R>, "columns" | "rows">): string {
  const lines = [table.columns.map((c) => quoted(c.name)).join(",")];
  for (const row of table.rows) lines.push(table.columns.map((c) => quoted(cellText(c.kind, c.get(row)))).join(","));
  return lines.join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------------------
// Reading the site
// ---------------------------------------------------------------------------

/**
 * A retail customer's pseudonym: the same email always gives the same key, and the key
 * cannot be turned back into the email without this server's secret. Blank when the
 * server has no secret to key it with.
 */
function retailCustomerKey(email: string | null | undefined): string | null {
  const secret = process.env.SESSION_SECRET || process.env.PAY_LINK_SECRET;
  const address = (email ?? "").trim().toLowerCase();
  if (!secret || !address) return null;
  return "r_" + createHmac("sha256", secret).update(`sales-export:customer:${address}`).digest("hex").slice(0, 16);
}

async function readSite() {
  return db.transaction(
    async (tx) => {
      const retail = await tx
        .select({
          id: retailOrders.id,
          orderNumber: retailOrders.orderNumber,
          userId: retailOrders.userId,
          customerEmail: retailOrders.customerEmail,
          orderDate: retailOrders.orderDate,
          pickupDate: retailOrders.pickupDate,
          status: retailOrders.status,
          subtotal: retailOrders.subtotal,
          taxAmount: retailOrders.taxAmount,
          depositAmount: retailOrders.depositAmount,
          discountAmount: retailOrders.discountAmount,
          totalAmount: retailOrders.totalAmount,
          fulfillmentMethod: retailOrders.fulfillmentMethod,
          shipState: retailOrders.shipState,
          shipZip: retailOrders.shipZip,
          shippingAmount: retailOrders.shippingAmount,
          amountPaid: retailOrders.amountPaid,
          stripePaymentIntentId: retailOrders.stripePaymentIntentId,
          stripeInvoiceId: retailOrders.stripeInvoiceId,
          isSubscriptionOrder: retailOrders.isSubscriptionOrder,
          depositRefundedAt: retailOrders.depositRefundedAt,
          fulfilledAt: retailOrders.fulfilledAt,
        })
        .from(retailOrders)
        .where(isNull(retailOrders.deletedAt));
      // Every refund recorded on a retail order, in one read. The ones made in Stripe
      // outside the app are not in an order's paid amount and come off it in orderRows;
      // the other kinds say whether a keg deposit went back by one of those.
      const refunds = await tx
        .select({ orderId: retailOrderRefunds.orderId, kind: retailOrderRefunds.kind, status: retailOrderRefunds.status, amount: retailOrderRefunds.amount })
        .from(retailOrderRefunds);
      const retailLines = await tx
        .select({
          id: retailOrderItemsV2.id,
          orderId: retailOrderItemsV2.orderId,
          retailProductId: retailOrderItemsV2.retailProductId,
          selectedFlavorId: retailOrderItemsV2.selectedFlavorId,
          quantity: retailOrderItemsV2.quantity,
          unitPrice: retailOrderItemsV2.unitPrice,
        })
        .from(retailOrderItemsV2);
      // Lines recorded against the site's earlier product list. Subscriptions billed by
      // Stripe itself still write these, and an order can carry both kinds of line.
      const legacyLines = await tx
        .select({ orderId: retailOrderItems.orderId, productId: retailOrderItems.productId, quantity: retailOrderItems.quantity, unitPrice: retailOrderItems.unitPrice })
        .from(retailOrderItems);
      const legacyProducts = await tx
        .select({ id: earlierProducts.id, name: earlierProducts.name, flavorId: earlierProducts.flavorId, container: earlierProducts.container, productTypeId: earlierProducts.productTypeId })
        .from(earlierProducts);
      const legacyTypes = await tx.select({ id: productTypes.id, name: productTypes.name }).from(productTypes);
      const wholesale = await tx
        .select({
          id: wholesaleOrders.id,
          invoiceNumber: wholesaleOrders.invoiceNumber,
          customerId: wholesaleOrders.customerId,
          locationId: wholesaleOrders.locationId,
          fulfillmentMethod: wholesaleOrders.fulfillmentMethod,
          orderDate: wholesaleOrders.orderDate,
          deliveryDate: wholesaleOrders.deliveryDate,
          status: wholesaleOrders.status,
          totalAmount: wholesaleOrders.totalAmount,
          fulfilledAt: wholesaleOrders.fulfilledAt,
          dueDate: wholesaleOrders.dueDate,
          paidAt: wholesaleOrders.paidAt,
          paymentInitiatedAt: wholesaleOrders.paymentInitiatedAt,
          paymentFailedAt: wholesaleOrders.paymentFailedAt,
        })
        .from(wholesaleOrders)
        .where(isNull(wholesaleOrders.deletedAt));
      const wholesaleLines = await tx
        .select({
          id: wholesaleOrderItems.id,
          orderId: wholesaleOrderItems.orderId,
          unitTypeId: wholesaleOrderItems.unitTypeId,
          flavorId: wholesaleOrderItems.flavorId,
          quantity: wholesaleOrderItems.quantity,
          unitPrice: wholesaleOrderItems.unitPrice,
        })
        .from(wholesaleOrderItems);
      const adjustments = await tx.select({ orderId: wholesaleOrderAdjustments.orderId, amount: wholesaleOrderAdjustments.amount }).from(wholesaleOrderAdjustments);
      const customers = await tx.select({ id: wholesaleCustomers.id, businessName: wholesaleCustomers.businessName }).from(wholesaleCustomers);
      const locations = await tx
        .select({ id: wholesaleLocations.id, locationName: wholesaleLocations.locationName, city: wholesaleLocations.city, state: wholesaleLocations.state, zipCode: wholesaleLocations.zipCode })
        .from(wholesaleLocations);
      const subs = await tx
        .select({
          id: retailSubscriptions.id,
          userId: retailSubscriptions.userId,
          customerEmail: retailSubscriptions.customerEmail,
          subscriptionFrequency: retailSubscriptions.subscriptionFrequency,
          status: retailSubscriptions.status,
          billingType: retailSubscriptions.billingType,
          billingStatus: retailSubscriptions.billingStatus,
          nextChargeAt: retailSubscriptions.nextChargeAt,
          retryCount: retailSubscriptions.retryCount,
          startDate: retailSubscriptions.startDate,
          nextDeliveryDate: retailSubscriptions.nextDeliveryDate,
          cancelledAt: retailSubscriptions.cancelledAt,
          // Read to tie an order to its subscription; never written to a file.
          lastPaymentIntentId: retailSubscriptions.lastPaymentIntentId,
        })
        .from(retailSubscriptions);
      const subItems = await tx
        .select({
          subscriptionId: retailSubscriptionItems.subscriptionId,
          retailProductId: retailSubscriptionItems.retailProductId,
          selectedFlavorId: retailSubscriptionItems.selectedFlavorId,
          quantity: retailSubscriptionItems.quantity,
          unitPriceAtSignup: retailSubscriptionItems.unitPriceAtSignup,
        })
        .from(retailSubscriptionItems);
      const products = await tx
        .select({
          id: retailProducts.id,
          productType: retailProducts.productType,
          productName: retailProducts.productName,
          flavorId: retailProducts.flavorId,
          unitType: retailProducts.unitType,
          unitDescription: retailProducts.unitDescription,
          price: retailProducts.price,
          deposit: retailProducts.deposit,
          subscriptionDiscount: retailProducts.subscriptionDiscount,
          isActive: retailProducts.isActive,
          displayOrder: retailProducts.displayOrder,
          container: retailProducts.container,
        })
        .from(retailProducts);
      const productFlavors = await tx.select({ retailProductId: retailProductFlavors.retailProductId, flavorId: retailProductFlavors.flavorId }).from(retailProductFlavors);
      const unitTypes = await tx
        .select({
          id: wholesaleUnitTypes.id,
          name: wholesaleUnitTypes.name,
          container: wholesaleUnitTypes.container,
          description: wholesaleUnitTypes.description,
          defaultPrice: wholesaleUnitTypes.defaultPrice,
          isActive: wholesaleUnitTypes.isActive,
          displayOrder: wholesaleUnitTypes.displayOrder,
        })
        .from(wholesaleUnitTypes);
      const unitTypeFlavors = await tx.select({ unitTypeId: wholesaleUnitTypeFlavors.unitTypeId, flavorId: wholesaleUnitTypeFlavors.flavorId }).from(wholesaleUnitTypeFlavors);
      const flavorRows = await tx.select({ id: flavors.id, name: flavors.name, isActive: flavors.isActive, displayOrder: flavors.displayOrder }).from(flavors);
      return { retail, refunds, retailLines, legacyLines, legacyProducts, legacyTypes, wholesale, wholesaleLines, adjustments, customers, locations, subs, subItems, products, productFlavors, unitTypes, unitTypeFlavors, flavorRows };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

type Site = Awaited<ReturnType<typeof readSite>>;

function groupBy<T>(rows: T[], key: (row: T) => string | null | undefined): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (k == null) continue;
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

const byName = (a: string, b: string) => a.localeCompare(b, "en");

// ---------------------------------------------------------------------------
// orders.csv
// ---------------------------------------------------------------------------

type OrderLine = {
  orderId: string;
  channel: "retail" | "wholesale";
  orderNumber: string;
  orderedAt: Date;
  orderType: "one_time" | "subscription" | "wholesale";
  subscriptionId: string | null;
  status: string;
  countsAsSale: boolean;
  fulfillment: string;
  scheduledDay: string | null;
  fulfilledDay: string | null;
  customerKey: string | null;
  customerName: string | null;
  locationName: string | null;
  destCity: string | null;
  destState: string | null;
  destZip: string | null;
  subtotal: number;
  tax: number;
  deposit: number;
  shipping: number;
  adjustments: number;
  total: number;
  amountPaid: number;
  paymentState: string | null;
  dueDay: string | null;
  paidDay: string | null;
  lineCount: number;
  lineNumber: number;
  productId: string | null;
  productName: string | null;
  container: string | null;
  flavorId: string | null;
  flavor: string | null;
  quantity: number | null;
  unitPrice: number | null;
  lineTotal: number | null;
};

type Line = { productId: string | null; productName: string | null; container: string | null; flavorId: string | null; flavor: string | null; quantity: number; unitPrice: number };
const lineOrder = (a: Line, b: Line) => byName(a.productName ?? "", b.productName ?? "") || byName(a.flavor ?? "", b.flavor ?? "") || a.unitPrice - b.unitPrice;

/** One row per line, or a single row with no product for an order that has no lines. */
function spread(order: Omit<OrderLine, "lineCount" | "lineNumber" | "productId" | "productName" | "container" | "flavorId" | "flavor" | "quantity" | "unitPrice" | "lineTotal">, lines: Line[]): OrderLine[] {
  const sorted = lines.slice().sort(lineOrder);
  if (!sorted.length) return [{ ...order, lineCount: 0, lineNumber: 1, productId: null, productName: null, container: null, flavorId: null, flavor: null, quantity: null, unitPrice: null, lineTotal: null }];
  return sorted.map((l, i) => ({ ...order, lineCount: sorted.length, lineNumber: i + 1, ...l, lineTotal: money(l.quantity * l.unitPrice) }));
}

/** The name a retail product is sold under: its own name, or its unit when it has none. */
const retailProductName = (p: Site["products"][number]) => p.productName?.trim() || p.unitType;

/**
 * Order lines recorded against the site's earlier product list (retail_order_items), said
 * in today's terms, by order. Leaving them out would understate what was sold: an order
 * with only these would have no lines at all, and one with both kinds would lose a part
 * (review, 2026-11-30). The earlier list knows the flavor and the package; the product in
 * products.csv is filled in when exactly one package there is the same thing.
 */
function earlierLines(site: Site): Map<string, Line[]> {
  const flavorName = new Map(site.flavorRows.map((f) => [f.id, f.name]));
  const today = new Map(site.products.map((p) => [p.id, p]));
  const earlier = new Map(site.legacyProducts.map((p) => [p.id, p]));
  const typeName = new Map(site.legacyTypes.map((t) => [t.id, t.name]));
  const offered = groupBy(site.productFlavors, (pf) => pf.retailProductId);
  const out = new Map<string, Line[]>();
  for (const l of site.legacyLines) {
    const old = earlier.get(l.productId);
    // The code that writes these falls back to today's product id when it finds no earlier product.
    const direct = today.get(l.productId);
    const flavorId = old?.flavorId ?? direct?.flavorId ?? null;
    const container = old?.container ?? direct?.container ?? null;
    const same = direct ? [direct]
      : container ? site.products.filter((p) => p.container === container && (!flavorId || p.flavorId === flavorId || (offered.get(p.id) ?? []).some((pf) => pf.flavorId === flavorId)))
      : [];
    const p = same.length === 1 ? same[0] : undefined;
    const line: Line = {
      productId: p?.id ?? null,
      productName: p ? retailProductName(p) : old ? typeName.get(old.productTypeId) ?? old.name : null,
      container,
      flavorId,
      flavor: flavorId ? flavorName.get(flavorId) ?? null : old?.name ?? null,
      quantity: l.quantity,
      unitPrice: num(l.unitPrice),
    };
    const list = out.get(l.orderId);
    if (list) list.push(line);
    else out.set(l.orderId, [line]);
  }
  return out;
}

function orderRows(site: Site, subscriptionOf: (order: Site["retail"][number]) => string | null): OrderLine[] {
  const flavorName = new Map(site.flavorRows.map((f) => [f.id, f.name]));
  const product = new Map(site.products.map((p) => [p.id, p]));
  const earlier = earlierLines(site);
  const unitType = new Map(site.unitTypes.map((u) => [u.id, u]));
  const customer = new Map(site.customers.map((c) => [c.id, c]));
  const location = new Map(site.locations.map((l) => [l.id, l]));
  const retailLines = groupBy(site.retailLines, (l) => l.orderId);
  const wholesaleLines = groupBy(site.wholesaleLines, (l) => l.orderId);
  const adjustments = groupBy(site.adjustments, (a) => a.orderId);
  const refunds = groupBy(site.refunds, (r) => r.orderId);
  const rows: OrderLine[] = [];

  for (const o of site.retail) {
    const owed = amountOwed(o);
    // What the order's own books say it has been paid, less the refunds the site made.
    const paid = money(effectiveAmountPaid(o));
    // A refund made in the Stripe dashboard leaves those books alone (it may be a goodwill
    // credit as easily as a cancellation: server/refund-notices.ts), so they go on counting
    // money that has gone back. `amount_paid` is what is kept, the figure the customer's
    // page adds up (2026-12-22: $100 paid with $40 refunded in Stripe was exported as $100
    // paid, under a guide that calls the column net of refunds). Whether the order is paid
    // still goes by the books: such a refund is not money owed again.
    const kept = money(Math.max(0, paid - refundedOutsideBooks(o, refunds.get(o.id) ?? [])));
    const lines = (retailLines.get(o.id) ?? []).map((l): Line => {
      const p = product.get(l.retailProductId);
      const flavorId = l.selectedFlavorId ?? p?.flavorId ?? null;
      return {
        productId: l.retailProductId,
        productName: p ? retailProductName(p) : null,
        container: p?.container ?? null,
        flavorId,
        flavor: flavorId ? flavorName.get(flavorId) ?? null : null,
        quantity: l.quantity,
        unitPrice: num(l.unitPrice),
      };
    }).concat(earlier.get(o.id) ?? []);
    // Shipped by carrier, or driven to the customer on a delivery day (owner, 2026-12-22):
    // either way the order goes somewhere, and the state and ZIP say where.
    const shipped = o.fulfillmentMethod === "ship" || o.fulfillmentMethod === "delivery";
    rows.push(
      ...spread(
        {
          orderId: o.id,
          channel: "retail",
          orderNumber: o.orderNumber,
          orderedAt: o.orderDate,
          orderType: o.isSubscriptionOrder ? "subscription" : "one_time",
          subscriptionId: o.isSubscriptionOrder ? subscriptionOf(o) : null,
          status: o.status,
          countsAsSale: o.status !== "cancelled",
          fulfillment: o.fulfillmentMethod,
          scheduledDay: pickedDay(o.pickupDate),
          fulfilledDay: pacificDay(o.fulfilledAt),
          customerKey: retailCustomerKey(o.customerEmail),
          customerName: null,
          locationName: null,
          destCity: null,
          destState: shipped ? o.shipState : null,
          destZip: shipped ? o.shipZip : null,
          subtotal: num(o.subtotal),
          tax: num(o.taxAmount),
          deposit: num(o.depositAmount),
          shipping: num(o.shippingAmount),
          // A coupon code's discount (2026-12-07) comes off the order, so it is a credit here.
          adjustments: money(-num(o.discountAmount)),
          total: num(o.totalAmount),
          amountPaid: kept,
          paymentState: retailPaymentState(o.status, paid, owed, kept),
          dueDay: null,
          paidDay: null,
        },
        lines,
      ),
    );
  }

  for (const o of site.wholesale) {
    const lines = (wholesaleLines.get(o.id) ?? []).map((l): Line => {
      const u = l.unitTypeId ? unitType.get(l.unitTypeId) : undefined;
      return {
        productId: l.unitTypeId,
        productName: u?.name ?? null,
        container: u?.container ?? null,
        flavorId: l.flavorId,
        flavor: l.flavorId ? flavorName.get(l.flavorId) ?? null : null,
        quantity: l.quantity,
        unitPrice: num(l.unitPrice),
      };
    });
    const where = o.locationId ? location.get(o.locationId) : undefined;
    const delivered = o.fulfillmentMethod === "delivery";
    const total = num(o.totalAmount);
    rows.push(
      ...spread(
        {
          orderId: o.id,
          channel: "wholesale",
          orderNumber: o.invoiceNumber,
          orderedAt: o.orderDate,
          orderType: "wholesale",
          subscriptionId: null,
          status: o.status,
          countsAsSale: true,
          fulfillment: o.fulfillmentMethod,
          scheduledDay: pickedDay(o.deliveryDate),
          fulfilledDay: pacificDay(o.fulfilledAt),
          customerKey: o.customerId,
          customerName: customer.get(o.customerId)?.businessName ?? null,
          locationName: where?.locationName ?? null,
          destCity: delivered ? where?.city ?? null : null,
          destState: delivered ? where?.state ?? null : null,
          destZip: delivered ? where?.zipCode ?? null : null,
          subtotal: money(lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0)),
          tax: 0,
          deposit: 0,
          shipping: 0,
          adjustments: money((adjustments.get(o.id) ?? []).reduce((sum, a) => sum + num(a.amount), 0)),
          total,
          amountPaid: o.paidAt ? total : 0,
          paymentState: o.paidAt ? "paid" : o.paymentFailedAt ? "payment_failed" : o.paymentInitiatedAt ? "payment_pending" : "unpaid",
          dueDay: pickedDay(o.dueDate),
          paidDay: pacificDay(o.paidAt),
        },
        lines,
      ),
    );
  }

  return rows.sort((a, b) => a.orderedAt.getTime() - b.orderedAt.getTime() || byName(a.orderNumber, b.orderNumber) || a.lineNumber - b.lineNumber);
}

function ordersTable(rows: OrderLine[]): Table<OrderLine> {
  return {
    file: "orders.csv",
    rowIs: "One line of one order: a product, in a flavor, with a quantity and a price. An order with three lines has three rows.",
    key: "`order_id` with `line_number`",
    notes: [
      "Everything from `order_id` to `order_line_count` describes the whole order and repeats on each of its rows. To count orders or add up order amounts, use only the rows where `line_number` is 1, or those amounts are counted once per line.",
      "To add up what was sold, sum `line_total` (or `quantity`) over the rows where `counts_as_sale` is true. Lines are at list price: a retail coupon code's discount is on the order, in `order_adjustments`.",
      "Retail and wholesale orders are both here; `channel` says which. Orders that staff deleted are left out. A cancelled retail order is kept, with `counts_as_sale` false.",
      "`order_total` = `order_subtotal` + `order_tax` + `order_deposit` + `order_shipping` + `order_adjustments`.",
      "Rows are sorted by `ordered_at`, then `order_number`, then `line_number`.",
    ],
    rows,
    columns: [
      { name: "order_id", kind: "id", about: "The site's id for the order. Never changes.", get: (r) => r.orderId },
      {
        name: "channel",
        kind: "text",
        about: "Who bought.",
        values: [
          ["retail", "the public: one-time orders and subscription orders, paid by card on the site"],
          ["wholesale", "a shop, cafe, restaurant or grocer, invoiced"],
        ],
        get: (r) => r.channel,
      },
      { name: "order_number", kind: "text", about: "The number people see: the retail order number, or the wholesale invoice number.", get: (r) => r.orderNumber },
      { name: "ordered_at", kind: "date and time", about: "When the order was placed.", get: (r) => r.orderedAt.toISOString() },
      { name: "order_date", kind: "date", about: "The day the order was placed.", get: (r) => pacificDay(r.orderedAt) },
      {
        name: "order_type",
        kind: "text",
        about: "What kind of order.",
        values: [
          ["one_time", "a retail order placed once"],
          ["subscription", "a retail order made by charging a subscription: the first charge at signup, or a renewal"],
          ["wholesale", "a wholesale order"],
        ],
        get: (r) => r.orderType,
      },
      {
        name: "subscription_id",
        kind: "id",
        about: "For a subscription order, the subscription that produced it: `subscription_id` in subscriptions.csv. Blank for every other order. Also blank for a subscription order whose customer had more than one subscription running when it was placed, where the site cannot tell which one it renewed.",
        get: (r) => r.subscriptionId,
      },
      {
        name: "status",
        kind: "text",
        about: "Where the order is.",
        values: [
          ["pending", "placed, not yet packed"],
          ["ready_for_pickup", "retail: packed and waiting for the customer"],
          ["packed", "retail, shipped orders: boxed, label not yet bought"],
          ["packaged", "wholesale: packed for delivery"],
          ["fulfilled", "retail: picked up, shipped, or delivered by the brewery's driver"],
          ["delivered", "wholesale: delivered, or collected"],
          ["cancelled", "retail: cancelled"],
        ],
        get: (r) => r.status,
      },
      { name: "counts_as_sale", kind: "true/false", about: "False for a cancelled order, true otherwise. Filter on this before adding up sales.", get: (r) => r.countsAsSale },
      {
        name: "fulfillment",
        kind: "text",
        about: "How the order reaches the customer.",
        values: [
          ["pickup", "collected at the brewery in Ballard, Seattle"],
          ["ship", "retail: shipped cold-packed by carrier"],
          ["delivery", "delivered by the brewery's driver: wholesale orders, and the occasional retail order"],
        ],
        get: (r) => r.fulfillment,
      },
      { name: "scheduled_date", kind: "date", about: "The day it is due to be picked up, shipped or delivered. Blank when none is set.", get: (r) => r.scheduledDay },
      { name: "fulfilled_date", kind: "date", about: "The day it was handed over, shipped or delivered. Blank until then.", get: (r) => r.fulfilledDay },
      {
        name: "customer_key",
        kind: "id",
        about: "Who bought, without saying who they are. Retail: a pseudonym starting `r_`; the same person always has the same key, here and in subscriptions.csv. Wholesale: the site's id for the account.",
        get: (r) => r.customerKey,
      },
      { name: "customer_name", kind: "text", about: "Wholesale: the business's name. Always blank for retail.", get: (r) => r.customerName },
      { name: "location_name", kind: "text", about: "Wholesale: which of the account's locations the order is for. Blank for retail, and when the order names none.", get: (r) => r.locationName },
      { name: "dest_city", kind: "text", about: "Wholesale deliveries: the town delivered to. Blank otherwise.", get: (r) => r.destCity },
      { name: "dest_state", kind: "text", about: "Two-letter state, for wholesale deliveries and for retail orders that ship or are delivered. Blank for pickups.", get: (r) => r.destState },
      { name: "dest_zip", kind: "text", about: "ZIP code, for wholesale deliveries and for retail orders that ship or are delivered. Blank for pickups.", get: (r) => r.destZip },
      { name: "order_subtotal", kind: "dollars", about: "The products on the order, before tax, deposits, shipping and adjustments.", get: (r) => r.subtotal },
      { name: "order_tax", kind: "dollars", about: "Sales tax charged. Retail only; wholesale is sold for resale and carries none.", get: (r) => r.tax },
      { name: "order_deposit", kind: "dollars", about: "Refundable keg deposits on the order. Not revenue.", get: (r) => r.deposit },
      { name: "order_shipping", kind: "dollars", about: "Shipping charged to the customer: carrier and packaging. Retail orders that ship only.", get: (r) => r.shipping },
      { name: "order_adjustments", kind: "dollars", about: "Wholesale: fees and credits added to the invoice, such as a pallet fee or a credit for a damaged case. Retail: a coupon code's discount, as a negative amount. Negative for a net credit.", get: (r) => r.adjustments },
      { name: "order_total", kind: "dollars", about: "What the order comes to, all in.", get: (r) => r.total },
      {
        name: "amount_paid",
        kind: "dollars",
        about:
          "What has been paid so far and kept. Retail: refunds are taken off, those made directly in Stripe as well as the site's own (one made in Stripe counts once it has gone through), and a returned keg deposit no longer counts. So it can be less than the order comes to on an order whose `payment_state` is `paid`. A cancelled order shows an amount only while money taken for it has not been refunded or paid back. Wholesale: the invoice total once it is paid, 0 until then.",
        get: (r) => r.amountPaid,
      },
      {
        name: "payment_state",
        kind: "text",
        about:
          "Whether the order is paid. Retail: a refund made directly in Stripe does not change it, since it can be a goodwill credit and is not money owed again. An order paid in full stays `paid`, and `amount_paid` shows what was kept. Blank for a cancelled order on which nothing was kept.",
        values: [
          ["paid", "paid in full"],
          ["partly_paid", "retail: something is still owed after an edit to the order"],
          ["unpaid", "nothing paid yet. For wholesale, the invoice is open; it is overdue once `due_date` has passed"],
          ["payment_pending", "wholesale: a bank payment was started and has not settled"],
          ["payment_failed", "wholesale: a bank payment was returned"],
        ],
        get: (r) => r.paymentState,
      },
      { name: "due_date", kind: "date", about: "Wholesale: the day the invoice is due, 30 days after the order unless changed. Blank for retail.", get: (r) => r.dueDay },
      { name: "paid_date", kind: "date", about: "Wholesale: the day the payment arrived. Blank for retail, which is paid when ordered.", get: (r) => r.paidDay },
      { name: "order_line_count", kind: "whole number", about: "How many lines the order has. 0 for an order with no product lines, which still has one row.", get: (r) => r.lineCount },
      { name: "line_number", kind: "whole number", about: "Which line of the order this row is, from 1. Every order has exactly one row numbered 1.", get: (r) => r.lineNumber },
      { name: "product_id", kind: "id", about: "What was sold: `product_id` in products.csv. Blank on a line recorded against the site's earlier product list when no one package in products.csv is the same thing; `container` and `flavor` still say what it was.", get: (r) => r.productId },
      { name: "product_name", kind: "text", about: "The package sold, for example `Case of 12 Cans` or `1/6 Barrel Keg`.", get: (r) => r.productName },
      { name: "container", kind: "text", about: "The physical package. The same words are used for retail and wholesale, so this is the column to group packages by.", values: CONTAINERS, get: (r) => r.container },
      { name: "flavor_id", kind: "id", about: "The flavor: `flavor_id` in products.csv.", get: (r) => r.flavorId },
      { name: "flavor", kind: "text", about: "The flavor's name, for example `Mist`. `Mixed` is a case of assorted flavors.", get: (r) => r.flavor },
      { name: "quantity", kind: "whole number", about: "How many of that package.", get: (r) => r.quantity },
      { name: "unit_price", kind: "dollars", about: "The price of one, as charged on this order. Can differ from the list price: subscribers get a discount and wholesale accounts can have their own prices.", get: (r) => r.unitPrice },
      { name: "line_total", kind: "dollars", about: "`quantity` x `unit_price`.", get: (r) => r.lineTotal },
    ],
  };
}

const CONTAINERS: [string, string][] = [
  ["can-case", "a case of twelve 12 oz cans"],
  ["bottle-case", "a case of twelve 16 oz bottles"],
  ["keg-sixth", "a 1/6 barrel keg, 5.16 gallons"],
  ["6-pack", "a six-pack, used for samples"],
];

// ---------------------------------------------------------------------------
// subscriptions.csv
// ---------------------------------------------------------------------------

type SubscriptionRow = {
  id: string;
  customerKey: string | null;
  status: string;
  billingStatus: string;
  billingType: string;
  frequency: string;
  frequencyDays: number;
  startedDay: string | null;
  cancelledDay: string | null;
  nextChargeDay: string | null;
  nextPickupDay: string | null;
  items: string;
  itemCount: number;
  units: number;
  subtotal: number;
  failedAttempts: number;
  paymentProblem: boolean;
  ordersCount: number;
  firstOrderDay: string | null;
  lastOrderDay: string | null;
  paidToDate: number;
};

/**
 * Which subscription a subscription order belongs to. An order row has no link to its
 * subscription, so the export says only what it can be sure of (review, 2026-11-30):
 *   - the order's payment is the one the subscription says it took last; or
 *   - the customer has only ever had one subscription; or
 *   - only one of theirs was running when the order was placed (a day's grace either
 *     side: the first order is written moments before or after the subscription).
 * A customer with two running at once, a weekly and a monthly say, gets a blank instead of
 * a guess. Picking the one that started last put the weekly's renewals on the monthly, and
 * with them its `orders_count` and `paid_to_date`.
 */
function subscriptionMatcher(site: Site): (order: Site["retail"][number]) => string | null {
  const email = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
  const byUser = groupBy(site.subs, (s) => s.userId);
  const byEmail = groupBy(site.subs, (s) => email(s.customerEmail) || null);
  const byPayment = new Map<string, string>();
  for (const s of site.subs) if (s.lastPaymentIntentId) byPayment.set(s.lastPaymentIntentId, s.id);
  const DAY = 24 * 60 * 60 * 1000;
  return (order) => {
    const paidBy = order.stripePaymentIntentId ? byPayment.get(order.stripePaymentIntentId) : undefined;
    if (paidBy) return paidBy;
    const theirs = new Map<string, Site["subs"][number]>();
    for (const s of [...(order.userId ? byUser.get(order.userId) ?? [] : []), ...(byEmail.get(email(order.customerEmail)) ?? [])]) theirs.set(s.id, s);
    const candidates = Array.from(theirs.values());
    if (candidates.length <= 1) return candidates[0]?.id ?? null;
    const at = order.orderDate.getTime();
    const running = candidates.filter((s) => s.startDate.getTime() <= at + DAY && (!s.cancelledAt || at <= s.cancelledAt.getTime() + DAY));
    return running.length === 1 ? running[0].id : null;
  };
}

function subscriptionRows(site: Site, orders: OrderLine[]): SubscriptionRow[] {
  const flavorName = new Map(site.flavorRows.map((f) => [f.id, f.name]));
  const product = new Map(site.products.map((p) => [p.id, p]));
  const items = groupBy(site.subItems, (i) => i.subscriptionId);
  // One row per order (its first line), cancelled ones aside: the charges that stood.
  const charged = groupBy(orders.filter((o) => o.lineNumber === 1 && o.countsAsSale && o.subscriptionId), (o) => o.subscriptionId);
  return site.subs
    .map((s): SubscriptionRow => {
      const mine = (items.get(s.id) ?? []).map((i) => {
        const p = product.get(i.retailProductId);
        const flavorId = i.selectedFlavorId ?? p?.flavorId ?? null;
        return {
          quantity: i.quantity,
          name: p ? retailProductName(p) : "",
          flavor: flavorId ? flavorName.get(flavorId) ?? "" : "",
          price: resolveUnitPrice({ unitPriceAtSignup: i.unitPriceAtSignup, retailProduct: p ? { price: p.price, subscriptionDiscount: p.subscriptionDiscount } : null }),
        };
      });
      const theirOrders = (charged.get(s.id) ?? []).slice().sort((a, b) => a.orderedAt.getTime() - b.orderedAt.getTime());
      const live = s.status !== "cancelled";
      return {
        id: s.id,
        customerKey: retailCustomerKey(s.customerEmail),
        status: s.status,
        billingStatus: s.billingStatus,
        billingType: s.billingType,
        frequency: s.subscriptionFrequency,
        frequencyDays: frequencyToDays(s.subscriptionFrequency),
        startedDay: pacificDay(s.startDate),
        cancelledDay: pacificDay(s.cancelledAt),
        nextChargeDay: live ? pacificDay(s.nextChargeAt) : null,
        nextPickupDay: live ? pickedDay(s.nextDeliveryDate) : null,
        items: mine
          .map((i) => `${i.quantity} x ${i.name}${i.flavor ? ` (${i.flavor})` : ""}`)
          .sort(byName)
          .join("; "),
        itemCount: mine.length,
        units: mine.reduce((sum, i) => sum + i.quantity, 0),
        subtotal: money(mine.reduce((sum, i) => sum + i.quantity * i.price, 0)),
        failedAttempts: s.retryCount,
        paymentProblem: live && (s.retryCount > 0 || s.billingStatus !== "active"),
        ordersCount: theirOrders.length,
        firstOrderDay: theirOrders.length ? pacificDay(theirOrders[0].orderedAt) : null,
        lastOrderDay: theirOrders.length ? pacificDay(theirOrders[theirOrders.length - 1].orderedAt) : null,
        paidToDate: money(theirOrders.reduce((sum, o) => sum + o.amountPaid, 0)),
      };
    })
    .sort((a, b) => byName(a.startedDay ?? "", b.startedDay ?? "") || byName(a.id, b.id));
}

function subscriptionsTable(rows: SubscriptionRow[]): Table<SubscriptionRow> {
  return {
    file: "subscriptions.csv",
    rowIs: "One subscription: a standing retail order that is charged and packed on a schedule.",
    key: "`subscription_id`",
    notes: [
      "A subscription is charged at 4:00 AM Pacific on the Monday of the week its order is to be picked up, and each charge that goes through makes one order in orders.csv (`order_type` = `subscription`, with this `subscription_id`). Those orders are its renewals; the first one is the signup.",
      "A failed charge is tried again after 2 days and after 4 more. `failed_charge_attempts` counts the failures since the last charge that went through, and goes back to 0 when one does. After 3 the subscription is paused (`status` = `paused`, `billing_status` = `retrying`) until the customer fixes their card or staff retry it. The site keeps no history of failures that were later resolved.",
      "A subscriber who skips a pickup simply has a later `next_charge_date`.",
      "Rows are sorted by `started_date`.",
    ],
    rows,
    columns: [
      { name: "subscription_id", kind: "id", about: "The site's id for the subscription. Never changes.", get: (r) => r.id },
      { name: "customer_key", kind: "id", about: "The subscriber, as the same pseudonym used in orders.csv.", get: (r) => r.customerKey },
      {
        name: "status",
        kind: "text",
        about: "Whether the subscription is running.",
        values: [
          ["active", "running"],
          ["paused", "stopped for now: by the customer, or because charges kept failing"],
          ["cancelled", "ended"],
          ["pending", "signed up, first charge not yet confirmed"],
        ],
        get: (r) => r.status,
      },
      {
        name: "billing_status",
        kind: "text",
        about: "How the last charge went.",
        values: [
          ["active", "nothing waiting. Check `failed_charge_attempts`: a charge can have failed with another try still scheduled"],
          ["retrying", "three charges in a row failed; no more are tried until the card is fixed"],
          ["awaiting_auth", "the customer's bank wants them to approve the charge"],
          ["awaiting_confirmation", "a charge was sent and its result is not in yet"],
        ],
        get: (r) => r.billingStatus,
      },
      {
        name: "billing_type",
        kind: "text",
        about: "What charges it.",
        values: [
          ["local_managed", "the site charges the saved card on its own schedule. Every current subscription"],
          ["stripe_managed", "an older arrangement where Stripe ran the schedule"],
        ],
        get: (r) => r.billingType,
      },
      {
        name: "frequency",
        kind: "text",
        about: "How often it renews.",
        values: [
          ["weekly", "every week"],
          ["bi-weekly", "every 2 weeks"],
          ["every-4-weeks", "every 4 weeks"],
          ["every-6-weeks", "every 6 weeks"],
          ["every-8-weeks", "every 8 weeks"],
        ],
        get: (r) => r.frequency,
      },
      { name: "frequency_days", kind: "whole number", about: "The same, in days: 7, 14, 28, 42 or 56.", get: (r) => r.frequencyDays },
      { name: "started_date", kind: "date", about: "The day the subscription began.", get: (r) => r.startedDay },
      { name: "cancelled_date", kind: "date", about: "The day it was cancelled. Blank unless cancelled.", get: (r) => r.cancelledDay },
      { name: "next_charge_date", kind: "date", about: "The day of the next charge, or of the next retry after a failed one. Blank once cancelled.", get: (r) => r.nextChargeDay },
      { name: "next_pickup_date", kind: "date", about: "The day the next order is to be picked up. Blank once cancelled.", get: (r) => r.nextPickupDay },
      { name: "items", kind: "text", about: "What each renewal contains, written out: quantity, package and flavor, with `;` between items.", get: (r) => r.items },
      { name: "item_count", kind: "whole number", about: "How many different items are on it.", get: (r) => r.itemCount },
      { name: "units_per_order", kind: "whole number", about: "How many packages each renewal contains in all.", get: (r) => r.units },
      { name: "order_subtotal", kind: "dollars", about: "What each renewal charges for its products, before sales tax. The price was fixed when the customer signed up, subscriber discount included.", get: (r) => r.subtotal },
      { name: "failed_charge_attempts", kind: "whole number", about: "Charges that have failed since the last one that went through. 0 when all is well.", get: (r) => r.failedAttempts },
      { name: "payment_problem", kind: "true/false", about: "True when a subscription that has not been cancelled has a failed charge outstanding or a charge waiting on the customer or the bank. The one column to filter on for failed charges.", get: (r) => r.paymentProblem },
      { name: "orders_count", kind: "whole number", about: "How many orders it has produced, the first one included, cancelled ones left out. Counts the orders in orders.csv that carry this `subscription_id`.", get: (r) => r.ordersCount },
      { name: "first_order_date", kind: "date", about: "The day of its first order on this site. Blank if it has none yet.", get: (r) => r.firstOrderDay },
      { name: "last_order_date", kind: "date", about: "The day of its most recent order: the last renewal that went through.", get: (r) => r.lastOrderDay },
      { name: "paid_to_date", kind: "dollars", about: "What those orders brought in, refunds taken off: the sum of their `amount_paid`, tax included.", get: (r) => r.paidToDate },
    ],
  };
}

// ---------------------------------------------------------------------------
// products.csv
// ---------------------------------------------------------------------------

type ProductRow = {
  channel: "retail" | "wholesale";
  productId: string;
  productName: string;
  container: string | null;
  unitDescription: string | null;
  flavorId: string | null;
  flavor: string | null;
  listPrice: number;
  deposit: number | null;
  subscriberDiscount: number | null;
  subscriberPrice: number | null;
  productActive: boolean;
  flavorActive: boolean | null;
  offeredNow: boolean;
  productOrder: number;
  flavorOrder: number;
};

function productRows(site: Site): ProductRow[] {
  const flavor = new Map(site.flavorRows.map((f) => [f.id, f]));
  const rows: ProductRow[] = [];
  /** Every flavor a package is offered in, then every other flavor it has ever been sold or subscribed in. */
  const flavorsOf = (offered: (string | null)[], sold: (string | null | undefined)[]) => {
    const now = new Set(offered.filter((id): id is string => !!id));
    const ever = new Set(Array.from(now));
    for (const id of sold) if (id) ever.add(id);
    return { now, ever: Array.from(ever) };
  };

  const retailFlavors = groupBy(site.productFlavors, (pf) => pf.retailProductId);
  // Lines from the earlier product list count as sold too, where they name a package here,
  // so every product and flavor an order row carries has its row in this file.
  const earlierSold = ([] as Line[]).concat(...Array.from(earlierLines(site).values())).map((l) => ({ id: l.productId, flavorId: l.flavorId }));
  const retailSold = groupBy([...site.retailLines.map((l) => ({ id: l.retailProductId, flavorId: l.selectedFlavorId })), ...site.subItems.map((i) => ({ id: i.retailProductId, flavorId: i.selectedFlavorId })), ...earlierSold], (x) => x.id);
  for (const p of site.products) {
    const { now, ever } = flavorsOf(p.flavorId ? [p.flavorId] : (retailFlavors.get(p.id) ?? []).map((pf) => pf.flavorId), (retailSold.get(p.id) ?? []).map((x) => x.flavorId));
    const price = num(p.price);
    const discount = num(p.subscriptionDiscount);
    for (const flavorId of ever.length ? ever : [null]) {
      const f = flavorId ? flavor.get(flavorId) : undefined;
      rows.push({
        channel: "retail",
        productId: p.id,
        productName: retailProductName(p),
        container: p.container,
        unitDescription: p.unitDescription,
        flavorId,
        flavor: f?.name ?? null,
        listPrice: price,
        deposit: num(p.deposit),
        subscriberDiscount: discount,
        subscriberPrice: money(price * (1 - discount / 100)),
        productActive: p.isActive,
        flavorActive: f ? f.isActive : null,
        offeredNow: p.isActive && !!f?.isActive && !!flavorId && now.has(flavorId),
        productOrder: p.displayOrder,
        flavorOrder: f?.displayOrder ?? 0,
      });
    }
  }

  const unitFlavors = groupBy(site.unitTypeFlavors, (uf) => uf.unitTypeId);
  const unitSold = groupBy(site.wholesaleLines, (l) => l.unitTypeId);
  for (const u of site.unitTypes) {
    const { now, ever } = flavorsOf((unitFlavors.get(u.id) ?? []).map((uf) => uf.flavorId), (unitSold.get(u.id) ?? []).map((l) => l.flavorId));
    for (const flavorId of ever.length ? ever : [null]) {
      const f = flavorId ? flavor.get(flavorId) : undefined;
      rows.push({
        channel: "wholesale",
        productId: u.id,
        productName: u.name,
        container: u.container,
        unitDescription: u.description,
        flavorId,
        flavor: f?.name ?? null,
        listPrice: num(u.defaultPrice),
        deposit: null,
        subscriberDiscount: null,
        subscriberPrice: null,
        productActive: u.isActive,
        flavorActive: f ? f.isActive : null,
        offeredNow: u.isActive && !!f?.isActive && !!flavorId && now.has(flavorId),
        productOrder: u.displayOrder,
        flavorOrder: f?.displayOrder ?? 0,
      });
    }
  }

  return rows.sort(
    (a, b) => byName(a.channel, b.channel) || a.productOrder - b.productOrder || byName(a.productName, b.productName) || byName(a.productId, b.productId) || a.flavorOrder - b.flavorOrder || byName(a.flavor ?? "", b.flavor ?? ""),
  );
}

function productsTable(rows: ProductRow[]): Table<ProductRow> {
  return {
    file: "products.csv",
    rowIs: "One thing that can be bought: a package, in a flavor, through a channel. `Case of 12 Cans` of `Mist` sold retail is one row, and the same case sold wholesale is another.",
    key: "`product_id` with `flavor_id`",
    notes: [
      "An order line in orders.csv matches the row with the same `product_id` and `flavor_id`.",
      "Prices here are today's list prices. What a customer was actually charged is `unit_price` in orders.csv.",
      "A package and flavor that were sold in the past and are no longer offered stay in the file, with `offered_now` false, so every order line still has its row.",
      "Rows are sorted by `channel`, then package, then flavor.",
    ],
    rows,
    columns: [
      {
        name: "channel",
        kind: "text",
        about: "Who it is sold to.",
        values: [
          ["retail", "the public"],
          ["wholesale", "shops, cafes, restaurants and grocers"],
        ],
        get: (r) => r.channel,
      },
      { name: "product_id", kind: "id", about: "The site's id for the package in that channel. A retail package and a wholesale package have different ids even when they are the same case; use `container` to see they are the same thing.", get: (r) => r.productId },
      { name: "product_name", kind: "text", about: "The package's name, for example `Case of 12 Cans`.", get: (r) => r.productName },
      { name: "container", kind: "text", about: "The physical package, in the same words for both channels.", values: CONTAINERS, get: (r) => r.container },
      { name: "unit_description", kind: "text", about: "What is in one, in words.", get: (r) => r.unitDescription },
      { name: "flavor_id", kind: "id", about: "The site's id for the flavor. The same flavor has the same id in both channels.", get: (r) => r.flavorId },
      { name: "flavor", kind: "text", about: "The flavor's name. `Mixed` is a case of assorted flavors.", get: (r) => r.flavor },
      { name: "list_price", kind: "dollars", about: "Today's price for one. Wholesale: the standard price; an account can have its own.", get: (r) => r.listPrice },
      { name: "deposit", kind: "dollars", about: "Retail: the refundable deposit charged with one, for kegs. Blank for wholesale.", get: (r) => r.deposit },
      { name: "subscriber_discount_percent", kind: "percent", about: "Retail: the percentage taken off for a subscriber. Blank for wholesale.", get: (r) => r.subscriberDiscount },
      { name: "subscriber_price", kind: "dollars", about: "Retail: `list_price` less that discount, which is what a new subscriber pays. Blank for wholesale.", get: (r) => r.subscriberPrice },
      { name: "product_active", kind: "true/false", about: "Whether the package is on sale at all.", get: (r) => r.productActive },
      { name: "flavor_active", kind: "true/false", about: "Whether the flavor is being made.", get: (r) => r.flavorActive },
      { name: "offered_now", kind: "true/false", about: "True when the site lists this package in this flavor today. It says nothing about stock: a listed flavor can be sold out.", get: (r) => r.offeredNow },
    ],
  };
}

// ---------------------------------------------------------------------------
// The guide
// ---------------------------------------------------------------------------

const mdCell = (s: string) => s.replace(/\|/g, "\\|");

function tableSection<R>(t: Table<R>): string[] {
  const out = [`## ${t.file}`, "", `**One row is:** ${t.rowIs}`, "", `**A row is identified by:** ${t.key}`, ""];
  for (const note of t.notes) out.push(`- ${note}`);
  out.push("", "| Column | Type | Meaning |", "|---|---|---|");
  for (const c of t.columns) {
    const values = c.values?.length ? " Values: " + c.values.map(([v, meaning]) => `\`${v}\` = ${meaning}`).join("; ") + "." : "";
    out.push(`| \`${c.name}\` | ${c.kind} | ${mdCell(c.about + values)} |`);
  }
  out.push("");
  return out;
}

function guide(generatedAt: Date, orders: Table<OrderLine>, subscriptions: Table<SubscriptionRow>, products: Table<ProductRow>): string {
  const orderCount = orders.rows.filter((r) => r.lineNumber === 1).length;
  const lines = [
    "# Website exports: Puget Sound Kombucha Co. sales data",
    "",
    `Written ${formatInTimeZone(generatedAt, TZ, "EEEE, MMMM d, yyyy 'at' h:mm a zzz")} by the website, soundkombucha.com.`,
    "",
    `These files are a copy of the website's sales records. The website writes them fresh every night at ${NIGHTLY_EXPORT.label}, just after the night's subscription charges, and each night's files replace the last. They go one way only: nothing in this folder is read back by the website, so editing or deleting a file here changes nothing on the site and is undone the next night.`,
    "",
    "| File | One row is | Rows now |",
    "|---|---|---|",
    `| orders.csv | one line of one order | ${orders.rows.length} lines of ${orderCount} orders |`,
    `| subscriptions.csv | one subscription | ${subscriptions.rows.length} |`,
    `| products.csv | one package in one flavor in one channel | ${products.rows.length} |`,
    "| README.md | this guide | |",
    "",
    "## The business, briefly",
    "",
    "Puget Sound Kombucha Co. brews kombucha in Ballard, Seattle, and sells it two ways.",
    "",
    "- **Wholesale** is most of the business: shops, cafes, restaurants and grocers order cases and kegs, the brewery delivers them, and the account is invoiced and pays later.",
    "- **Retail** is the public buying on the website and paying by card: one-time orders, and subscriptions that renew on a schedule. Retail orders are picked up at the brewery; now and then the brewery's driver delivers one. Cases of cans can also be shipped when shipping is switched on.",
    "",
    "A product is a package (a case of cans, a case of bottles, a keg) in a flavor (Mist, Bonfire, Sunbreak and so on).",
    "",
    "## How to read the files",
    "",
    "- Each file is a CSV in UTF-8 with one header row. A field holding a comma, a quote or a line break is wrapped in double quotes, with a quote inside written twice.",
    "- **Blank** means there is no value: not applicable, or not yet known. It never means zero.",
    "- **date** is `YYYY-MM-DD`, the calendar day in Seattle (Pacific time).",
    "- **date and time** is ISO 8601 in UTC, for example `2026-11-30T12:00:00.000Z`.",
    "- **dollars** is US dollars with two decimals and no symbol, for example `36.00`. A credit is negative.",
    "- **percent** is a number of percent, for example `10.00` for 10%.",
    "- **true/false** is the word `true` or `false`.",
    "- **id** is the website's own identifier. It is stable from night to night, so it is safe to remember.",
    "- **text** that begins with `=`, `+`, `-` or `@` has an apostrophe put in front, so a spreadsheet does not read it as a formula.",
    "",
    "## Who the customers are",
    "",
    "No personal details are in these files. A retail customer appears only as `customer_key`, a made-up key that is the same for the same person every night and across files, and cannot be turned back into a name or an email. There are no names, emails, phone numbers, street addresses or card details. A wholesale account is a business and appears under its business name, with the town it is delivered to.",
    "",
    "## How the files connect",
    "",
    "- orders.csv `product_id` + `flavor_id` match products.csv `product_id` + `flavor_id`.",
    "- orders.csv `subscription_id` matches subscriptions.csv `subscription_id`, on the orders a subscription produced.",
    "- orders.csv `customer_key` matches subscriptions.csv `customer_key` for the same retail customer.",
    "",
    "## Common questions",
    "",
    "- **Sales in a period:** in orders.csv, keep rows where `counts_as_sale` is true and `order_date` is in the period, and sum `line_total`. That is product sales before tax, deposits, shipping and invoice adjustments, retail coupon discounts included. Split by `channel` for retail against wholesale.",
    "- **Billed and received, all in:** keep rows where `line_number` is 1 and `counts_as_sale` is true, and sum `order_total` for what was billed or `amount_paid` for what has come in, refunds already taken off.",
    "- **Units by flavor or package:** sum `quantity` by `flavor` and `container`, where `counts_as_sale` is true.",
    "- **Biggest wholesale accounts:** `channel` = `wholesale`, sum `line_total` by `customer_name`.",
    "- **Open wholesale invoices:** `channel` = `wholesale`, `line_number` = 1, `payment_state` not `paid`. Overdue when `due_date` is before today.",
    "- **Subscribers now:** subscriptions.csv rows where `status` is `active`.",
    "- **Failed charges:** subscriptions.csv rows where `payment_problem` is true.",
    "- **Renewals:** orders.csv rows where `order_type` is `subscription` and `line_number` is 1, grouped by `subscription_id`; or `orders_count` and `last_order_date` in subscriptions.csv.",
    "- **Churn:** subscriptions.csv rows with a `cancelled_date`, against `started_date`.",
    "",
    ...tableSection(orders),
    ...tableSection(subscriptions),
    ...tableSection(products),
    "## What is not here",
    "",
    "- Customers' personal details, as above.",
    "- Orders that staff deleted, and retail carts that were never checked out.",
    "- Refunds as rows of their own. A retail refund is seen only in a lower `amount_paid`.",
    "- Costs, inventory, production and anything else that is not a sale.",
    "- Any sale that never went through the website.",
    "",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------

/** The export as it stands right now: three CSV files and the guide to them. */
export async function buildSalesExport(now: Date = new Date()): Promise<ExportFile[]> {
  const site = await readSite();
  const orders = ordersTable(orderRows(site, subscriptionMatcher(site)));
  const subscriptions = subscriptionsTable(subscriptionRows(site, orders.rows));
  const products = productsTable(productRows(site));
  const csv = <R>(t: Table<R>): ExportFile => ({ name: t.file, mimeType: "text/csv", content: toCsv(t), rows: t.rows.length });
  return [csv(orders), csv(subscriptions), csv(products), { name: "README.md", mimeType: "text/markdown", content: guide(now, orders, subscriptions, products) }];
}
