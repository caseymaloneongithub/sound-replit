/**
 * A customer's own page (owner, 2026-12-21: "I would like all customers (retail and
 * wholesale) to have their name linked everywhere to an individual page that show
 * complete history of placing orders, deliveries/pickups, invoicing, payments and some
 * summary cards at the top").
 *
 * This file is what the page is made of: the rows the server sends for one customer, and
 * the arithmetic behind the cards, kept free of the database so it can be checked on its
 * own. server/customer-history.ts reads the rows; the two pages under
 * client/src/pages/*-customer-history.tsx show them.
 *
 * Every date here is a calendar day at the brewery, "YYYY-MM-DD", worked out on the
 * server. The pages never turn a timestamp into a day themselves, so the page reads the
 * same from Arizona as from Seattle.
 */

export const money = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const utcDay = (ymd: string) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));

/** Whole calendar days from one day to another: negative when `to` is the earlier. */
export const daysBetween = (from: string, to: string) => Math.round((utcDay(to) - utcDay(from)) / 86_400_000);

/** The middle value: of an even count, the mean of the middle two. Null of nothing. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** How often someone orders: the middle gap, in days, between the days they ordered on. */
export function usualGapInDays(orderedDays: string[]): number | null {
  const days = Array.from(new Set(orderedDays)).sort();
  if (days.length < 3) return null; // two orders are one gap: not yet a habit
  const gaps = days.slice(1).map((day, i) => daysBetween(days[i], day));
  const mid = median(gaps);
  return mid == null ? null : Math.round(mid);
}

export type HistoryLine = { name: string; quantity: number; unitPrice: number };

export type TopProduct = { name: string; quantity: number };

/** What was ordered most, by quantity, over a set of orders. */
export function topProducts(lines: HistoryLine[], limit = 3): TopProduct[] {
  const byName = new Map<string, number>();
  for (const line of lines) byName.set(line.name, (byName.get(line.name) ?? 0) + line.quantity);
  return Array.from(byName, ([name, quantity]) => ({ name, quantity }))
    .filter((p) => p.quantity > 0)
    .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name))
    .slice(0, limit);
}

// ───────────────────────────── Wholesale ─────────────────────────────

/**
 * How an invoice was paid, as far as the order's row can say:
 * - 'recorded': someone here pressed Mark as Paid (a check, usually);
 * - 'bank': paid on the pay link by bank debit, which takes days to arrive;
 * - 'online': paid on the pay link and settled at once (a card);
 * - 'unknown': paid, with nothing on the row to say how.
 */
export type WholesalePaidHow = "recorded" | "bank" | "online" | "unknown";

export type WholesaleHistoryOrder = {
  id: string;
  invoiceNumber: string;
  orderedDay: string;
  /** The customer's own login, when one placed the order on the portal. An order typed in here carries none. */
  placedOnlineBy: string | null;
  locationId: string | null;
  locationName: string | null;
  fulfillmentMethod: "delivery" | "pickup";
  status: string; // 'pending' | 'packaged' | 'delivered'
  /** The delivery or pickup day: the planned one until the order has gone out, then the day it went. */
  fulfilDay: string | null;
  poNumber: string | null;
  lines: HistoryLine[];
  subtotal: number;
  /** Fees and credits on the invoice, signed. */
  fees: Array<{ label: string; amount: number }>;
  total: number;
  invoiceSentDay: string | null;
  dueDay: string | null;
  /** Unpaid with a due day: days past it today (0 = due today, negative = not due yet). Null once paid. */
  daysPastDue: number | null;
  paidDay: string | null;
  paidHow: WholesalePaidHow | null;
  /** Who pressed Mark as Paid. */
  paidRecordedBy: string | null;
  /** A bank debit the customer has authorised that has not arrived yet. */
  bankDebitStartedDay: string | null;
  /** A bank debit that came back unpaid. */
  paymentFailedDay: string | null;
  remindedDay: string | null;
  /** Days overdue the last reminder was for: 0 = on the due day, then 7, 14, ... */
  reminderStage: number | null;
};

export type WaveIncome = {
  periodStart: string;
  /** The last day the figures cover. */
  through: string;
  invoiced: number;
  paid: number;
};

export type WholesaleStore = {
  id: string;
  name: string;
  address: string;
  active: boolean;
  orders: number;
  invoiced: number;
  lastOrderDay: string | null;
};

export type WholesaleSummary = {
  orders: number;
  notDelivered: number;
  firstOrderDay: string | null;
  lastOrderDay: string | null;
  daysSinceLastOrder: number | null;
  usualGapDays: number | null;
  invoiced: number;
  invoicedThisYear: number;
  averageOrder: number | null;
  paid: number;
  paidCount: number;
  /** The middle number of days from the day an order went out to the day it was paid. */
  usualDaysToPay: number | null;
  paidLateCount: number;
  unpaid: number;
  unpaidCount: number;
  overdue: number;
  overdueCount: number;
  oldestOverdueDays: number | null;
  /** Bank debits on their way: part of unpaid until they arrive. */
  onItsWay: number;
  onItsWayCount: number;
  topProducts: TopProduct[];
};

const sum = (values: number[]) => money(values.reduce((total, v) => total + v, 0));

/** A bank debit that is on its way: authorised, not settled, not come back. */
export const bankDebitOnItsWay = (o: Pick<WholesaleHistoryOrder, "paidDay" | "bankDebitStartedDay" | "paymentFailedDay">) =>
  !o.paidDay && !!o.bankDebitStartedDay && !o.paymentFailedDay;

export function summarizeWholesale(orders: WholesaleHistoryOrder[], today: string): WholesaleSummary {
  const orderedDays = orders.map((o) => o.orderedDay).sort();
  const lastOrderDay = orderedDays.length ? orderedDays[orderedDays.length - 1] : null;
  const paid = orders.filter((o) => o.paidDay);
  const unpaid = orders.filter((o) => !o.paidDay);
  const overdue = unpaid.filter((o) => (o.daysPastDue ?? 0) > 0);
  const onItsWay = unpaid.filter(bankDebitOnItsWay);
  const daysToPay = paid
    .filter((o) => o.fulfilDay && o.status === "delivered")
    .map((o) => Math.max(0, daysBetween(o.fulfilDay!, o.paidDay!)));
  const usualDaysToPay = median(daysToPay);
  const invoiced = sum(orders.map((o) => o.total));
  return {
    orders: orders.length,
    notDelivered: orders.filter((o) => o.status !== "delivered").length,
    firstOrderDay: orderedDays[0] ?? null,
    lastOrderDay,
    daysSinceLastOrder: lastOrderDay ? Math.max(0, daysBetween(lastOrderDay, today)) : null,
    usualGapDays: usualGapInDays(orderedDays),
    invoiced,
    invoicedThisYear: sum(orders.filter((o) => o.orderedDay.slice(0, 4) === today.slice(0, 4)).map((o) => o.total)),
    averageOrder: orders.length ? money(invoiced / orders.length) : null,
    paid: sum(paid.map((o) => o.total)),
    paidCount: paid.length,
    usualDaysToPay: usualDaysToPay == null ? null : Math.round(usualDaysToPay),
    paidLateCount: paid.filter((o) => o.dueDay && daysBetween(o.dueDay, o.paidDay!) > 0).length,
    unpaid: sum(unpaid.map((o) => o.total)),
    unpaidCount: unpaid.length,
    overdue: sum(overdue.map((o) => o.total)),
    overdueCount: overdue.length,
    oldestOverdueDays: overdue.length ? Math.max(...overdue.map((o) => o.daysPastDue!)) : null,
    onItsWay: sum(onItsWay.map((o) => o.total)),
    onItsWayCount: onItsWay.length,
    topProducts: topProducts(orders.flatMap((o) => o.lines)),
  };
}

/** Each store's share of a customer's orders, busiest first. Orders with no store are left out. */
export function summarizeStores(
  stores: Array<Pick<WholesaleStore, "id" | "name" | "address" | "active">>,
  orders: WholesaleHistoryOrder[],
): WholesaleStore[] {
  return stores
    .map((store) => {
      const own = orders.filter((o) => o.locationId === store.id);
      const days = own.map((o) => o.orderedDay).sort();
      return { ...store, orders: own.length, invoiced: sum(own.map((o) => o.total)), lastOrderDay: days[days.length - 1] ?? null };
    })
    .sort((a, b) => b.invoiced - a.invoiced || b.orders - a.orders || a.name.localeCompare(b.name));
}

export type WholesaleCustomerHistory = {
  customer: {
    id: string;
    businessName: string;
    contactName: string | null;
    emails: string[];
    phone: string | null;
    /** People who can sign in for this customer. */
    logins: number;
  };
  today: string;
  summary: WholesaleSummary;
  stores: WholesaleStore[];
  /** Newest first. */
  orders: WholesaleHistoryOrder[];
  /** Deleted orders are in none of the figures; the page says how many there are. */
  deletedOrders: number;
  /** Sales from the bookkeeping used before this app, when a report of them was loaded. */
  wave: WaveIncome[];
};

// ─────────────────────────────── Retail ───────────────────────────────

/** 'paid' | 'partly_paid' | 'unpaid', or null for a cancelled order with nothing kept. */
export type RetailPaymentState = "paid" | "partly_paid" | "unpaid" | null;

/**
 * Whether a retail order is paid: one rule, for the customer's page and for the nightly
 * sales export (server/sales-export.ts). Retail is paid at checkout, so anything else is
 * the exception: an order entered by staff, or one edited after it was paid.
 *
 * It goes by the order's own books, `paid` against `owed`: a refund made in the Stripe
 * dashboard leaves the books alone and is not money owed again, so the order stays paid.
 *
 * A cancelled order with nothing kept has no payment state at all, and that one question
 * is asked of `kept`, what is left once the refunds made in Stripe are taken off. A
 * cancellation's refund leaves on the books exactly what had gone back that way before it
 * (cancellationRefundMade, server/refund-failures.ts), so by the books alone an order
 * with nothing left of its payment read as partly paid (2026-12-22).
 */
export function retailPaymentState(status: string, paid: number, owed: number, kept: number): RetailPaymentState {
  if (status === "cancelled" && kept <= 0) return null;
  if (paid >= owed - 0.005) return "paid";
  return paid > 0 ? "partly_paid" : "unpaid";
}

/**
 * How a retail order was paid for:
 * - 'checkout': by card when it was placed on the site;
 * - 'subscription': a subscription's card, charged when it began or on a renewal day;
 * - 'card_on_file': staff placed it and charged the customer's saved card;
 * - 'no_charge': an order that came to nothing;
 * - 'at_pickup': staff placed it to be paid for at pickup. The app keeps no record of that payment.
 */
export type RetailPaidHow = "checkout" | "subscription" | "card_on_file" | "no_charge" | "at_pickup";

export type RetailHistoryOrder = {
  id: string;
  orderNumber: string;
  orderedDay: string;
  status: string; // 'pending' | 'ready_for_pickup' | 'packed' | 'fulfilled' | 'cancelled'
  // 'delivery' (owner, 2026-12-22): driven to the customer on a delivery day.
  fulfillmentMethod: "pickup" | "ship" | "delivery";
  isSubscriptionOrder: boolean;
  lines: HistoryLine[];
  subtotal: number;
  discount: number;
  couponCode: string | null;
  tax: number;
  deposit: number;
  shipping: number;
  total: number;
  /** The total less any keg deposit already handed back. */
  owed: number;
  /**
   * What the customer has paid, less refunds, as the order's own books have it. A refund
   * made in the Stripe dashboard is not in it: those leave the books alone, so the order
   * goes on reading as paid (it may have been a goodwill credit).
   */
  paid: number;
  /** Refunds made in Stripe outside the app that have gone through and are not in `paid`. */
  refundedOutside: number;
  /** What is kept of the customer's money: paid, less refundedOutside. The figure to add up. */
  kept: number;
  paymentState: RetailPaymentState;
  paidHow: RetailPaidHow;
  /** For a card on file: "Visa ···· 4242, by Casey". */
  paidDetail: string | null;
  /** The planned pickup day; for an order we deliver, the delivery day. */
  pickupDay: string | null;
  /** The day it was picked up, delivered by us, or handed to the carrier. */
  fulfilledDay: string | null;
  shippedDay: string | null;
  /** A shipped order: the day the carrier delivered it. */
  deliveredDay: string | null;
  /** A shipped order's city and state; for an order we deliver, the address it goes to. */
  shipTo: string | null;
  depositReturnedDay: string | null;
  notes: string | null;
};

export type RetailRefund = {
  id: string;
  orderId: string;
  orderNumber: string;
  day: string;
  /** 'overpayment' | 'deposit' | 'stripe' | 'cash' | 'cancellation' | 'paid_back' | 'overpayment_paid_back' */
  kind: string;
  amount: number;
  /** 'pending' | 'done' | 'failed', or 'unconfirmed': a cancellation's refund that was asked for and whose fate isn't known yet. */
  status: string;
};

/** A card-on-file charge that did not go through, or whose outcome is not known yet. */
export type RetailChargeAttempt = {
  id: string;
  day: string;
  card: string;
  amount: number;
  /** 'pending' | 'failed' | 'uncertain' */
  status: string;
  by: string | null;
};

export type RetailSubscription = {
  id: string;
  /** 'active' | 'paused' | 'cancelled' ... as stored. */
  status: string;
  billingStatus: string | null;
  frequency: string;
  startDay: string | null;
  nextChargeDay: string | null;
  cancelledDay: string | null;
  lines: Array<{ name: string; quantity: number }>;
};

export type RetailSummary = {
  /** Orders that were not cancelled. */
  orders: number;
  cancelled: number;
  subscriptionOrders: number;
  firstOrderDay: string | null;
  lastOrderDay: string | null;
  daysSinceLastOrder: number | null;
  usualGapDays: number | null;
  /** What the orders came to, cancelled ones left out, less keg deposits handed back. */
  sales: number;
  averageOrder: number | null;
  /** Paid through the site and kept: less every refund, the ones made in Stripe outside the app too. */
  paid: number;
  /**
   * The part of `paid` that sits on cancelled orders: taken, and not refunded or paid back
   * since (2026-12-22; server/cancelled-order-money.ts). Money to hand back, or kept on
   * purpose.
   */
  notRefunded: number;
  notRefundedCount: number;
  /** Still to pay on orders not yet handed over. */
  due: number;
  dueCount: number;
  refunded: number;
  refundCount: number;
  depositsHeld: number;
  depositsHeldCount: number;
  topProducts: TopProduct[];
};

/** A keg deposit still held: taken, not handed back, on an order that was not cancelled. */
export const depositHeld = (o: Pick<RetailHistoryOrder, "deposit" | "depositReturnedDay" | "status">) =>
  o.deposit > 0 && !o.depositReturnedDay && o.status !== "cancelled";

/** An order still to be handed over: money owed on it is due at pickup. */
const stillOpen = (status: string) => status !== "fulfilled" && status !== "cancelled";

export function summarizeRetail(orders: RetailHistoryOrder[], refunds: RetailRefund[], today: string): RetailSummary {
  const kept = orders.filter((o) => o.status !== "cancelled");
  const orderedDays = kept.map((o) => o.orderedDay).sort();
  const lastOrderDay = orderedDays.length ? orderedDays[orderedDays.length - 1] : null;
  const due = kept.filter((o) => stillOpen(o.status) && o.owed - o.paid > 0.005);
  const held = orders.filter(depositHeld);
  const done = refunds.filter((r) => r.status === "done");
  const notRefunded = orders.filter((o) => o.status === "cancelled" && o.kept > 0.005);
  const sales = sum(kept.map((o) => o.owed));
  return {
    orders: kept.length,
    cancelled: orders.length - kept.length,
    subscriptionOrders: kept.filter((o) => o.isSubscriptionOrder).length,
    firstOrderDay: orderedDays[0] ?? null,
    lastOrderDay,
    daysSinceLastOrder: lastOrderDay ? Math.max(0, daysBetween(lastOrderDay, today)) : null,
    usualGapDays: usualGapInDays(orderedDays),
    sales,
    averageOrder: kept.length ? money(sales / kept.length) : null,
    // What is kept, not what each order's books say: a refund made in the Stripe dashboard
    // leaves the books alone, and this figure counted it as money still held (review,
    // 2026-12-22). What is due goes by the books: such a refund is not money owed again.
    paid: sum(orders.map((o) => o.kept)),
    notRefunded: sum(notRefunded.map((o) => o.kept)),
    notRefundedCount: notRefunded.length,
    due: sum(due.map((o) => o.owed - o.paid)),
    dueCount: due.length,
    refunded: sum(done.map((r) => r.amount)),
    refundCount: done.length,
    depositsHeld: sum(held.map((o) => o.deposit)),
    depositsHeldCount: held.length,
    topProducts: topProducts(kept.flatMap((o) => o.lines)),
  };
}

export type RetailCustomerHistory = {
  customer: {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    address: string | null;
    /** 'user' for a shop customer; a staff or wholesale login can have retail orders too. */
    role: string;
    sinceDay: string | null;
    /** Set when the account was closed. Its orders stay. */
    closedDay: string | null;
    /** The wholesale customer this login belongs to, when it has one. */
    wholesale: { id: string; businessName: string } | null;
  };
  today: string;
  summary: RetailSummary;
  /** Newest first. */
  orders: RetailHistoryOrder[];
  refunds: RetailRefund[];
  chargeAttempts: RetailChargeAttempt[];
  subscriptions: RetailSubscription[];
  /** Deleted orders are in none of the figures. */
  deletedOrders: number;
};

/** Which account a retail order's name leads to: admins ask for this once and keep it. */
export type CustomerDirectory = {
  /** Lower-cased email to account id, for an order placed without signing in. */
  retailByEmail: Record<string, string>;
};
