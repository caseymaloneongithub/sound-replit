/**
 * One retail customer's own page: the shop account's orders, pickups and shipments,
 * payments and refunds, and subscriptions, with summary cards at the top (owner,
 * 2026-12-21; see wholesale-customer-history.tsx, its wholesale twin).
 *
 * The page is an account's. An order placed without signing in is on it when its email
 * is the account's (server/customer-history.ts). Admins only, like Retail Customers.
 */
import { Fragment, useState } from "react";
import { Link, useRoute } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { apiErrorMessage } from "@/lib/queryClient";
import { daysBetween, depositHeld, type RetailCustomerHistory, type RetailHistoryOrder } from "@shared/customer-history";
import { WholesaleCustomerLink } from "@/components/customers/customer-link";
import { NothingYet, OrderLines, SummaryCard, ago, count, dollars, linesInWords, showDay } from "@/components/customers/history-parts";

const GOOD = "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 border-0";
const BLUE = "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200 border-0";
const QUIET = "bg-muted text-muted-foreground border-0";
const AMBER = "bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100 border-0";

const shipped = (o: RetailHistoryOrder) => o.fulfillmentMethod === "ship";
/** Driven to the customer on a delivery day (owner, 2026-12-22). */
const delivery = (o: RetailHistoryOrder) => o.fulfillmentMethod === "delivery";
const handedOver = (o: RetailHistoryOrder) => o.status === "fulfilled";
const cancelled = (o: RetailHistoryOrder) => o.status === "cancelled";
/** Paid by card through the site: at checkout, by a subscription, or a card on file. */
const cardPaid = (o: RetailHistoryOrder) => o.paidHow === "checkout" || o.paidHow === "subscription" || o.paidHow === "card_on_file";
/** "#12", "#12 and #15", "#12, #15 and #20". */
const numbersInWords = (orders: RetailHistoryOrder[]) => {
  const numbers = orders.map((o) => `#${o.orderNumber}`);
  return numbers.length <= 1 ? numbers.join("") : `${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
};

/** Where an order stands. */
function statusBadge(o: RetailHistoryOrder) {
  if (cancelled(o)) return { label: "Cancelled", cls: QUIET };
  if (handedOver(o)) return { label: shipped(o) ? "Shipped" : delivery(o) ? "Delivered" : "Picked up", cls: GOOD };
  if (o.status === "ready_for_pickup") return { label: delivery(o) ? "Ready" : "Ready for pickup", cls: BLUE };
  if (o.status === "packed") return { label: "Packed", cls: BLUE };
  return { label: "Pending", cls: QUIET };
}

/**
 * Whether an order is paid, in a word or two. `refundUnconfirmed`: it was cancelled with a
 * refund, and whether the refund was made isn't on its record yet (the refund's row reads
 * "Not confirmed"). Retail Orders says the same of it, and has "Check refund".
 */
function paymentBadge(o: RetailHistoryOrder, refundUnconfirmed = false): { label: string; cls: string } {
  if (o.paidHow === "no_charge") return { label: "No charge", cls: QUIET };
  if (o.paidHow === "at_pickup") {
    if (cancelled(o)) return { label: "Nothing taken", cls: QUIET };
    // Staff took the money at the counter: the site was never told how much or how.
    const where = delivery(o) ? "on delivery" : "at pickup";
    return handedOver(o) ? { label: `Paid ${where}`, cls: QUIET } : { label: `${dollars(o.owed - o.paid)} due ${where}`, cls: AMBER };
  }
  // A cancelled order with money still here: taken, and not refunded or paid back since
  // (2026-12-22; server/cancelled-order-money.ts). Retail Orders says the same of it.
  if (cancelled(o) && refundUnconfirmed) return { label: "Refund not confirmed", cls: AMBER };
  if (cancelled(o) && o.kept > 0.005) return { label: `${dollars(o.kept)} not refunded`, cls: AMBER };
  // A refund made in the Stripe dashboard leaves the order's books alone, so it still
  // reads as paid: say where the money went.
  if (o.paymentState === "paid" && o.refundedOutside > 0.005) {
    return o.kept > 0.005 ? { label: "Paid, part refunded", cls: GOOD } : { label: "Refunded in Stripe", cls: QUIET };
  }
  if (o.paymentState === "paid") return { label: "Paid", cls: GOOD };
  if (o.paymentState === "partly_paid") return { label: "Partly paid", cls: AMBER };
  if (o.paymentState === "unpaid") return { label: "Unpaid", cls: AMBER };
  return { label: "Nothing kept", cls: QUIET };
}

/** How an order was paid for. */
function paidHowInWords(o: RetailHistoryOrder): string {
  if (o.paidHow === "checkout") return "Card, at checkout on the site";
  if (o.paidHow === "subscription") return "Subscription card";
  if (o.paidHow === "card_on_file") return `Card on file${o.paidDetail ? `: ${o.paidDetail}` : ""}`;
  if (o.paidHow === "no_charge") return "No charge";
  if (delivery(o)) return handedOver(o) ? "On delivery: the site has no record of the payment" : "To be paid on delivery";
  return handedOver(o) ? "At pickup: the site has no record of the payment" : "To be paid at pickup";
}

const REFUND_KINDS: Record<string, string> = {
  overpayment: "Overpayment handed back",
  deposit: "Keg deposit returned to the card",
  cash: "Keg deposit returned in cash",
  stripe: "Refund made in Stripe",
  cancellation: "Cancelled order refunded",
  paid_back: "Cancelled order paid back outside Stripe",
  overpayment_paid_back: "Overpayment paid back outside Stripe",
};
const REFUND_STATUS: Record<string, { label: string; cls: string }> = {
  done: { label: "Done", cls: GOOD },
  pending: { label: "On its way", cls: AMBER },
  failed: { label: "Failed", cls: "bg-destructive text-destructive-foreground border-0" },
  // A cancellation's refund that was asked for, with no word yet on whether it was made.
  unconfirmed: { label: "Not confirmed", cls: AMBER },
};
const CHARGE_STATUS: Record<string, string> = {
  failed: "Did not go through",
  uncertain: "Outcome not known",
  pending: "Not finished",
};
const FREQUENCIES: Record<string, string> = {
  weekly: "Every week",
  "bi-weekly": "Every 2 weeks",
  "every-4-weeks": "Every 4 weeks",
  "every-6-weeks": "Every 6 weeks",
  "every-8-weeks": "Every 8 weeks",
};
const ROLES: Record<string, string> = {
  user: "Shop customer",
  wholesale_customer: "Wholesale login",
  staff: "Staff login",
  admin: "Admin login",
  super_admin: "Admin login",
};

/** The day that matters for getting an order to the customer, and what kind of day it is. */
function handoverDay(o: RetailHistoryOrder): { day: string | null; kind: string } {
  if (shipped(o)) {
    if (o.deliveredDay) return { day: o.deliveredDay, kind: "Delivered by the carrier" };
    if (o.shippedDay) return { day: o.shippedDay, kind: "Shipped" };
    if (o.fulfilledDay) return { day: o.fulfilledDay, kind: "Shipped" };
    return { day: null, kind: "Not shipped yet" };
  }
  // Picked up with no day on file for it: the planned day is all there is, and says so.
  const done = delivery(o) ? "Delivered" : "Picked up";
  if (handedOver(o)) return o.fulfilledDay ? { day: o.fulfilledDay, kind: done } : { day: o.pickupDay, kind: `${done}: the planned day` };
  return { day: o.pickupDay, kind: delivery(o) ? "Delivery planned" : "Pickup planned" };
}

export default function RetailCustomerHistoryPage() {
  const [, params] = useRoute("/retail/customers/:id");
  const id = params?.id ?? "";
  const { data, isLoading, error, refetch, isFetching } = useQuery<RetailCustomerHistory>({
    queryKey: ["/api/customer-history/retail", id],
    enabled: !!id,
    // Money: read again on every visit.
    staleTime: 0,
  });
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (orderId: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });

  const back = (
    <Link
      href="/retail/customers"
      className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      data-testid="link-back-to-customers"
    >
      <ArrowLeft className="h-4 w-4" />
      Retail Customers
    </Link>
  );

  if (!data) {
    return (
      <StaffLayout>
        <div className="max-w-7xl mx-auto px-6 py-12 grid grid-cols-[minmax(0,1fr)]">
          {back}
          {isLoading ? (
            <div className="flex items-center justify-center gap-2 py-12" data-testid="text-history-loading">
              <Loader2 className="h-6 w-6 animate-spin" />
              <span className="text-muted-foreground">Loading this customer's history...</span>
            </div>
          ) : (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 py-12 text-center" data-testid="text-history-failed">
                <p className="text-muted-foreground">
                  {error ? apiErrorMessage(error, "This customer's history could not be read.") : "Waiting for a connection to load this customer's history."}
                </p>
                <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching} data-testid="button-retry-history">
                  {isFetching && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Try again
                </Button>
              </CardContent>
            </Card>
          )}
        </div>
      </StaffLayout>
    );
  }

  const { customer, summary, orders, refunds, chargeAttempts, subscriptions, today } = data;
  const facts = [customer.email, customer.phone, customer.address].filter(Boolean);
  const activeSubscriptions = subscriptions.filter((s) => s.status === "active").length;

  // Pickups and shipments: what is still to hand over first, soonest first, then what
  // has gone, newest first. A cancelled order went nowhere.
  const goingOut = orders.filter((o) => !cancelled(o));
  const toHandOver = goingOut.filter((o) => !handedOver(o)).sort((a, b) => (handoverDay(a).day ?? "9999").localeCompare(handoverDay(b).day ?? "9999"));
  const handed = goingOut.filter(handedOver).sort((a, b) => (handoverDay(b).day ?? "").localeCompare(handoverDay(a).day ?? ""));

  // Money still owed is due when the order changes hands: at pickup, or at the door for
  // an order on a delivery day. The card says which.
  const dueOrders = toHandOver.filter((o) => o.owed - o.paid > 0.005);
  const dueTitle = dueOrders.length > 0 && dueOrders.every(delivery)
    ? "Due on delivery"
    : dueOrders.some(delivery) ? "Due at pickup or delivery" : "Due at pickup";

  // Payments: every order that took money, or was meant to.
  const payments = orders.filter((o) => !(cancelled(o) && o.paid <= 0 && o.paidHow !== "checkout" && o.paidHow !== "subscription" && o.paidHow !== "card_on_file"));

  // Cancelled orders that were paid by card, read as nothing kept, and have no refund of
  // any kind on record. A cancelled order's payment is taken as gone back, but the site
  // only knows that where it made the refund itself or Stripe told it of one. These it
  // can't vouch for: cancelled before a cancellation's refund was put on record
  // (2026-12-22), or cancelled from the status box, which refunds nothing. The page says so
  // under Refunds, where the refund would be looked for.
  const noRefundOnRecord = orders.filter(
    (o) => cancelled(o) && cardPaid(o) && o.kept <= 0.005 && !refunds.some((r) => r.orderId === o.id),
  );

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12 grid grid-cols-[minmax(0,1fr)]">
        {back}
        <div className="mb-8">
          <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: "var(--font-heading)" }} data-testid="text-customer-name">
            {customer.name}
          </h1>
          {facts.length > 0 && <p className="break-words text-muted-foreground" data-testid="text-customer-contact">{facts.join(" · ")}</p>}
          <p className="mt-1 text-sm text-muted-foreground" data-testid="text-customer-facts">
            {[
              ROLES[customer.role] ?? "Account",
              customer.sinceDay ? `account opened ${showDay(customer.sinceDay)}` : null,
              activeSubscriptions > 0 ? count(activeSubscriptions, "active subscription", "active subscriptions") : null,
            ].filter(Boolean).join(" · ")}
          </p>
          {customer.closedDay && (
            <p className="mt-1 text-sm text-destructive" data-testid="text-account-closed">
              This account was closed on {showDay(customer.closedDay)}. Its orders are kept.
            </p>
          )}
          {customer.wholesale && (
            <p className="mt-1 text-sm text-muted-foreground" data-testid="text-wholesale-login">
              This login orders wholesale for{" "}
              <WholesaleCustomerLink id={customer.wholesale.id}>{customer.wholesale.businessName}</WholesaleCustomerLink>. Wholesale orders are on that page.
            </p>
          )}
        </div>

        <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="summary-cards">
          <SummaryCard title="Sales" value={dollars(summary.sales)} testId="card-sales">
            <p>
              {count(summary.orders, "order", "orders")}
              {summary.subscriptionOrders > 0 && `, ${summary.subscriptionOrders} from a subscription`}
            </p>
            {summary.cancelled > 0 && <p>{count(summary.cancelled, "cancelled order", "cancelled orders")} left out</p>}
          </SummaryCard>
          <SummaryCard title="Paid" value={dollars(summary.paid)} tone={summary.paid > 0 ? "good" : "plain"} testId="card-paid">
            <p>Through the site, after refunds</p>
            {summary.refundCount > 0 && <p>{dollars(summary.refunded)} handed back in {count(summary.refundCount, "refund", "refunds")}</p>}
            {summary.notRefundedCount > 0 && (
              <p className="text-amber-700 dark:text-amber-300" data-testid="text-paid-not-refunded">
                {dollars(summary.notRefunded)} of it is on {count(summary.notRefundedCount, "cancelled order", "cancelled orders")}, not refunded
              </p>
            )}
          </SummaryCard>
          <SummaryCard title={dueTitle} value={dollars(summary.due)} tone={summary.due > 0 ? "bad" : "plain"} testId="card-due">
            <p>{summary.dueCount === 0 ? "Nothing due" : `On ${count(summary.dueCount, "order", "orders")} not yet handed over`}</p>
          </SummaryCard>
          <SummaryCard title="Keg deposits held" value={dollars(summary.depositsHeld)} testId="card-deposits">
            <p>{summary.depositsHeldCount === 0 ? "No keg out" : `On ${count(summary.depositsHeldCount, "order", "orders")}: a keg is still out`}</p>
          </SummaryCard>
          <SummaryCard title="Last order" value={summary.lastOrderDay ? showDay(summary.lastOrderDay) : "None yet"} testId="card-last-order">
            {summary.daysSinceLastOrder != null && <p>{ago(summary.daysSinceLastOrder).replace(/^./, (c) => c.toUpperCase())}</p>}
            {summary.usualGapDays != null && <p>Usually orders {summary.usualGapDays <= 1 ? "every day" : `every ${summary.usualGapDays} days`}</p>}
            {summary.firstOrderDay && summary.firstOrderDay !== summary.lastOrderDay && <p>First order {showDay(summary.firstOrderDay)}</p>}
          </SummaryCard>
          <SummaryCard title="Average order" value={summary.averageOrder != null ? dollars(summary.averageOrder) : "None yet"} testId="card-average-order">
            {summary.topProducts.length > 0 && (
              <>
                <p>Most ordered:</p>
                {summary.topProducts.map((p) => (
                  <p key={p.name}>{p.quantity} × {p.name}</p>
                ))}
              </>
            )}
          </SummaryCard>
        </div>

        <div className="mb-8 text-sm text-muted-foreground">
          {data.deletedOrders > 0 && (
            <p data-testid="text-deleted-orders">
              {data.deletedOrders === 1 ? "1 deleted order is" : `${data.deletedOrders} deleted orders are`} in none of this.
            </p>
          )}
        </div>

        <Tabs defaultValue="orders" data-testid="tabs-customer-history">
          <TabsList className="mb-6 h-auto flex-wrap">
            <TabsTrigger value="orders" data-testid="tab-orders">Orders ({orders.length})</TabsTrigger>
            <TabsTrigger value="handovers" data-testid="tab-handovers">Pickups, deliveries and shipping ({goingOut.length})</TabsTrigger>
            <TabsTrigger value="payments" data-testid="tab-payments">Payments and refunds ({payments.length + refunds.length})</TabsTrigger>
            <TabsTrigger value="subscriptions" data-testid="tab-subscriptions">Subscriptions ({subscriptions.length})</TabsTrigger>
          </TabsList>

          {/* Orders, as they were placed */}
          <TabsContent value="orders">
            {orders.length === 0 ? (
              <NothingYet>No orders for this customer.</NothingYet>
            ) : (
              <div className="rounded-md border">
                <Table data-testid="table-orders">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[44px]"></TableHead>
                      <TableHead>Order</TableHead>
                      <TableHead>Ordered</TableHead>
                      <TableHead>Items</TableHead>
                      <TableHead>How</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                      <TableHead>Payment</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {orders.map((o) => {
                      const isOpen = open.has(o.id);
                      const status = statusBadge(o);
                      const payment = paymentBadge(o, refunds.some((r) => r.orderId === o.id && r.status === "unconfirmed"));
                      return (
                        <Fragment key={o.id}>
                          <TableRow data-testid={`row-order-${o.id}`}>
                            <TableCell>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5"
                                onClick={() => toggle(o.id)}
                                aria-label={`${isOpen ? "Hide" : "Show"} the lines of order ${o.orderNumber}`}
                                data-testid={`button-expand-${o.id}`}
                              >
                                {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                              </Button>
                            </TableCell>
                            <TableCell className="whitespace-nowrap font-medium">#{o.orderNumber}</TableCell>
                            <TableCell>
                              <div className="whitespace-nowrap">{showDay(o.orderedDay)}</div>
                              {o.isSubscriptionOrder && <div className="text-xs text-muted-foreground">Subscription</div>}
                            </TableCell>
                            <TableCell className="max-w-[22rem] text-sm text-muted-foreground">
                              <span className="line-clamp-2" title={linesInWords(o.lines)}>{linesInWords(o.lines) || "No lines"}</span>
                            </TableCell>
                            <TableCell>{shipped(o) ? "Shipped" : delivery(o) ? "Delivery" : "Pickup"}</TableCell>
                            <TableCell><Badge className={status.cls}>{status.label}</Badge></TableCell>
                            <TableCell className="text-right font-semibold tabular-nums">{dollars(o.total)}</TableCell>
                            <TableCell><Badge className={payment.cls} data-testid={`badge-payment-${o.id}`}>{payment.label}</Badge></TableCell>
                          </TableRow>
                          {isOpen && (
                            <TableRow data-testid={`row-order-lines-${o.id}`}>
                              <TableCell colSpan={8} className="bg-muted/50">
                                <div className="space-y-2 px-6 py-3">
                                  <OrderLines
                                    lines={o.lines}
                                    extras={[
                                      { label: o.couponCode ? `Discount (code ${o.couponCode})` : "Discount", amount: -o.discount },
                                      { label: "Tax", amount: o.tax },
                                      { label: "Keg deposit", amount: o.deposit },
                                      { label: "Shipping", amount: o.shipping },
                                    ]}
                                    total={o.total}
                                  />
                                  <p className="text-sm text-muted-foreground">
                                    {paidHowInWords(o)}
                                    {o.paid > 0 && `. ${dollars(o.paid)} paid`}
                                    {o.paid > 0 && o.refundedOutside > 0.005 && `, ${dollars(o.paid - o.kept)} of it refunded in Stripe`}
                                    {o.depositReturnedDay && `. Keg deposit returned ${showDay(o.depositReturnedDay)}`}
                                    .
                                  </p>
                                  {o.notes && <p className="text-sm italic text-muted-foreground">Notes: {o.notes}</p>}
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </Fragment>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>

          {/* Pickups and shipments */}
          <TabsContent value="handovers">
            {goingOut.length === 0 ? (
              <NothingYet>Nothing has been picked up, delivered or shipped yet.</NothingYet>
            ) : (
              <div className="rounded-md border">
                <Table data-testid="table-handovers">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Day</TableHead>
                      <TableHead>How</TableHead>
                      <TableHead>Order</TableHead>
                      <TableHead>What</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...toHandOver, ...handed].map((o) => {
                      const status = statusBadge(o);
                      const { day, kind } = handoverDay(o);
                      const late = !handedOver(o) && !shipped(o) && day ? daysBetween(day, today) : 0;
                      return (
                        <TableRow key={o.id} data-testid={`row-handover-${o.id}`}>
                          <TableCell>
                            {day ? <div className="whitespace-nowrap">{showDay(day)}</div> : <div className="text-muted-foreground">No day set</div>}
                            <div className={`text-xs ${late > 0 ? "text-destructive" : "text-muted-foreground"}`}>
                              {late > 0 ? `${kind}, ${count(late, "day", "days")} ago` : kind}
                            </div>
                          </TableCell>
                          <TableCell>
                            {shipped(o)
                              ? `Shipped${o.shipTo ? ` to ${o.shipTo}` : ""}`
                              : delivery(o)
                                ? `Delivery${o.shipTo ? ` to ${o.shipTo}` : ""}`
                                : "Pickup at the brewery"}
                            {depositHeld(o) && <div className="text-xs text-muted-foreground">Keg out: {dollars(o.deposit)} deposit held</div>}
                            {o.depositReturnedDay && <div className="text-xs text-muted-foreground">Keg back {showDay(o.depositReturnedDay)}</div>}
                          </TableCell>
                          <TableCell className="whitespace-nowrap font-medium">#{o.orderNumber}</TableCell>
                          <TableCell className="max-w-[26rem] text-sm text-muted-foreground">
                            <span className="line-clamp-2" title={linesInWords(o.lines)}>{linesInWords(o.lines) || "No lines"}</span>
                          </TableCell>
                          <TableCell><Badge className={status.cls}>{status.label}</Badge></TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>

          {/* Payments and refunds */}
          <TabsContent value="payments" className="space-y-8">
            <div>
              <h2 className="mb-3 text-lg font-semibold">Payments</h2>
              {payments.length === 0 ? (
                <NothingYet>No payments yet.</NothingYet>
              ) : (
                <div className="rounded-md border">
                  <Table data-testid="table-payments">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Ordered</TableHead>
                        <TableHead>Order</TableHead>
                        <TableHead>How</TableHead>
                        <TableHead className="text-right">Order total</TableHead>
                        <TableHead className="text-right">Paid, after refunds</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {payments.map((o) => (
                        <TableRow key={o.id} data-testid={`row-payment-${o.id}`}>
                          <TableCell className="whitespace-nowrap">{showDay(o.orderedDay)}</TableCell>
                          <TableCell className="whitespace-nowrap font-medium">
                            #{o.orderNumber}
                            {cancelled(o) && <Badge className={`ml-2 ${QUIET}`}>Cancelled</Badge>}
                          </TableCell>
                          <TableCell>{paidHowInWords(o)}</TableCell>
                          <TableCell className="text-right tabular-nums">{dollars(o.total)}</TableCell>
                          <TableCell className="text-right tabular-nums">
                            {o.paidHow === "at_pickup" && o.paid <= 0 ? <span className="text-muted-foreground">Not recorded</span> : dollars(o.kept)}
                            {cancelled(o) && o.kept > 0.005 && (
                              <div className="text-xs font-normal text-amber-700 dark:text-amber-300" data-testid={`text-payment-not-refunded-${o.id}`}>Not refunded</div>
                            )}
                            {o.paid > 0 && o.refundedOutside > 0.005 && (
                              <div className="text-xs font-normal text-muted-foreground" data-testid={`text-refunded-outside-${o.id}`}>
                                {dollars(o.paid)} paid, {dollars(o.paid - o.kept)} refunded in Stripe
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                      <TableRow className="font-semibold" data-testid="row-payments-total">
                        <TableCell colSpan={4}>Paid through the site, after refunds</TableCell>
                        <TableCell className="text-right tabular-nums">{dollars(summary.paid)}</TableCell>
                      </TableRow>
                    </TableBody>
                  </Table>
                </div>
              )}
              <p className="mt-3 text-xs text-muted-foreground">
                An order placed on the site is paid when it is placed, so its payment day is the day it was ordered. Money taken at
                pickup is not entered on the site, so it is not in these figures.
              </p>
            </div>

            <div>
              <h2 className="mb-3 text-lg font-semibold">Refunds</h2>
              {refunds.length === 0 ? (
                <NothingYet>No refunds.</NothingYet>
              ) : (
                <div className="rounded-md border">
                  <Table data-testid="table-refunds">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Day</TableHead>
                        <TableHead>Order</TableHead>
                        <TableHead>What for</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                        <TableHead>Status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {refunds.map((r) => {
                        const status = REFUND_STATUS[r.status] ?? { label: r.status, cls: QUIET };
                        return (
                          <TableRow key={r.id} data-testid={`row-refund-${r.id}`}>
                            <TableCell className="whitespace-nowrap">{showDay(r.day)}</TableCell>
                            <TableCell className="whitespace-nowrap font-medium">{r.orderNumber ? `#${r.orderNumber}` : ""}</TableCell>
                            <TableCell>{REFUND_KINDS[r.kind] ?? r.kind}</TableCell>
                            <TableCell className="text-right tabular-nums">{dollars(r.amount)}</TableCell>
                            <TableCell><Badge className={status.cls}>{status.label}</Badge></TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
              {noRefundOnRecord.length > 0 && (
                <p className="mt-3 text-xs text-muted-foreground" data-testid="text-no-refund-on-record">
                  {noRefundOnRecord.length === 1
                    ? `Order ${numbersInWords(noRefundOnRecord)} was paid by card and later cancelled, and the site has no refund on record for it. It was cancelled before the site kept a record of these refunds, or cancelled without a refund: the payment in Stripe shows which.`
                    : `Orders ${numbersInWords(noRefundOnRecord)} were paid by card and later cancelled, and the site has no refund on record for them. They were cancelled before the site kept a record of these refunds, or cancelled without a refund: the payments in Stripe show which.`}
                </p>
              )}
            </div>

            {chargeAttempts.length > 0 && (
              <div>
                <h2 className="mb-3 text-lg font-semibold">Card charges that did not go through</h2>
                <div className="rounded-md border">
                  <Table data-testid="table-charge-attempts">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Day</TableHead>
                        <TableHead>Card</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                        <TableHead>What happened</TableHead>
                        <TableHead>Tried by</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {chargeAttempts.map((c) => (
                        <TableRow key={c.id} data-testid={`row-charge-${c.id}`}>
                          <TableCell className="whitespace-nowrap">{showDay(c.day)}</TableCell>
                          <TableCell>{c.card}</TableCell>
                          <TableCell className="text-right tabular-nums">{dollars(c.amount)}</TableCell>
                          <TableCell>{CHARGE_STATUS[c.status] ?? c.status}</TableCell>
                          <TableCell>{c.by ?? <span className="text-muted-foreground">Not recorded</span>}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="mt-3 text-xs text-muted-foreground">No order was made from any of these, and none of them is in the figures above.</p>
              </div>
            )}
          </TabsContent>

          {/* Subscriptions */}
          <TabsContent value="subscriptions">
            {subscriptions.length === 0 ? (
              <NothingYet>No subscriptions.</NothingYet>
            ) : (
              <div className="rounded-md border">
                <Table data-testid="table-subscriptions">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Status</TableHead>
                      <TableHead>How often</TableHead>
                      <TableHead>What</TableHead>
                      <TableHead>Started</TableHead>
                      <TableHead>Next charge</TableHead>
                      <TableHead>Cancelled</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {subscriptions.map((s) => (
                      <TableRow key={s.id} data-testid={`row-subscription-${s.id}`}>
                        <TableCell>
                          <Badge className={s.status === "active" ? GOOD : s.status === "paused" ? AMBER : QUIET}>
                            {s.status === "active" ? "Active" : s.status === "paused" ? "Paused" : s.status === "cancelled" ? "Cancelled" : s.status}
                          </Badge>
                          {s.status === "active" && s.billingStatus && s.billingStatus !== "active" && (
                            <div className="mt-1 text-xs text-destructive">
                              {s.billingStatus === "retrying" ? "Last charge failed: trying again" : "Waiting on the customer's bank or card"}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>{FREQUENCIES[s.frequency] ?? s.frequency}</TableCell>
                        <TableCell className="max-w-[26rem] text-sm text-muted-foreground">{linesInWords(s.lines) || "No lines"}</TableCell>
                        <TableCell className="whitespace-nowrap">{s.startDay ? showDay(s.startDay) : ""}</TableCell>
                        <TableCell className="whitespace-nowrap">{s.nextChargeDay ? showDay(s.nextChargeDay) : <span className="text-muted-foreground">None</span>}</TableCell>
                        <TableCell className="whitespace-nowrap">{s.cancelledDay ? showDay(s.cancelledDay) : <span className="text-muted-foreground">No</span>}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>
    </StaffLayout>
  );
}
