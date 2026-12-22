/**
 * One wholesale customer's own page (owner, 2026-12-21: "all customers (retail and
 * wholesale) to have their name linked everywhere to an individual page that show
 * complete history of placing orders, deliveries/pickups, invoicing, payments and some
 * summary cards at the top").
 *
 * The server sends everything in one answer (server/customer-history.ts) and has already
 * done the arithmetic and turned every date into a day at the brewery
 * (shared/customer-history.ts). This file only lays it out: the cards, then one tab for
 * each thing the request names. Admins only, like the customer list it hangs from.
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
import {
  bankDebitOnItsWay,
  daysBetween,
  money,
  type WholesaleCustomerHistory,
  type WholesaleHistoryOrder,
} from "@shared/customer-history";
import { NothingYet, OrderLines, SummaryCard, ago, count, dollars, linesInWords, showDay } from "@/components/customers/history-parts";

const GOOD = "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 border-0";
const BLUE = "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200 border-0";
const QUIET = "bg-muted text-muted-foreground border-0";

const storeOf = (o: WholesaleHistoryOrder) => (o.locationName && o.locationName !== "Main Location" ? o.locationName : null);
/** An order's store, or in grey that it has none of its own. */
const storeCell = (o: WholesaleHistoryOrder) =>
  storeOf(o) ?? <span className="text-muted-foreground">{o.locationId ? "Main location" : "None"}</span>;
const wentOut = (o: WholesaleHistoryOrder) => o.status === "delivered";
const wentOutWord = (o: WholesaleHistoryOrder) => (o.fulfillmentMethod === "pickup" ? "Picked up" : "Delivered");

/** Where an order stands on its way out of the brewery. */
function fulfilmentBadge(o: WholesaleHistoryOrder) {
  if (wentOut(o)) return { label: wentOutWord(o), cls: GOOD };
  if (o.status === "packaged") return { label: "Packaged", cls: BLUE };
  return { label: "Pending", cls: QUIET };
}

/** Where an invoice stands, in the words the Invoices page uses. */
function invoiceState(o: WholesaleHistoryOrder): { label: string; variant: "default" | "destructive" | "secondary" | "outline"; note: string | null } {
  if (o.paidDay) {
    const late = o.dueDay ? daysBetween(o.dueDay, o.paidDay) : 0;
    return { label: "Paid", variant: "default", note: late > 0 ? `${count(late, "day", "days")} after it was due` : null };
  }
  const bank = bankDebitOnItsWay(o)
    ? `Bank payment on its way since ${showDay(o.bankDebitStartedDay)}`
    : o.paymentFailedDay ? `A bank payment came back unpaid on ${showDay(o.paymentFailedDay)}` : null;
  if (o.daysPastDue == null) return { label: "Unpaid, no due date", variant: "outline", note: bank };
  if (o.daysPastDue > 0) return { label: `${count(o.daysPastDue, "day", "days")} overdue`, variant: "destructive", note: bank };
  if (o.daysPastDue === 0) return { label: "Due today", variant: "secondary", note: bank };
  return { label: `Due in ${count(-o.daysPastDue, "day", "days")}`, variant: "secondary", note: bank };
}

/** How an invoice was paid, as far as the site knows. */
function paidHowInWords(o: WholesaleHistoryOrder): string {
  if (o.paidHow === "recorded") return o.paidRecordedBy ? `Marked as paid by ${o.paidRecordedBy}` : "Marked as paid here";
  if (o.paidHow === "bank") return "Bank debit, on the pay link";
  if (o.paidHow === "online") return "Card, on the pay link";
  return "Paid, with no record of how";
}

/** The overdue reminder last emailed for an unpaid invoice: "Dec 8, 2026, 1 week overdue". */
function reminderInWords(o: WholesaleHistoryOrder): string | null {
  if (!o.remindedDay) return null;
  const stage = o.reminderStage ?? 0;
  const weeks = Math.floor(stage / 7);
  return `${showDay(o.remindedDay)}, ${stage === 0 ? "on the due day" : `${count(weeks, "week", "weeks")} overdue`}`;
}

export default function WholesaleCustomerHistoryPage() {
  const [, params] = useRoute("/staff-portal/wholesale/customers/:id");
  const id = params?.id ?? "";
  const { data, isLoading, error, refetch, isFetching } = useQuery<WholesaleCustomerHistory>({
    queryKey: ["/api/customer-history/wholesale", id],
    enabled: !!id,
    // Money and what is owed: read again on every visit, never shown from an old copy.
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
      href="/staff-portal/wholesale/customers"
      className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      data-testid="link-back-to-customers"
    >
      <ArrowLeft className="h-4 w-4" />
      Wholesale Customers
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
            // A page that could not be read is not a customer with no history: say which.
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

  const { customer, summary, stores, orders, wave, today } = data;
  const year = today.slice(0, 4);
  const waveTotal = money(wave.reduce((total, w) => total + w.invoiced, 0));
  const waveThisYear = money(wave.filter((w) => w.periodStart.slice(0, 4) === year).reduce((total, w) => total + w.invoiced, 0));
  // The Store column is for a customer with stores to tell apart.
  const showStore = stores.length > 1 || orders.some((o) => storeOf(o));
  // A chain has an address for every store: the header names the first and counts the rest.
  const [firstEmail, ...moreEmails] = customer.emails;
  const facts = [
    customer.contactName,
    firstEmail,
    customer.phone,
  ].filter(Boolean);

  // Deliveries and pickups: what has still to go out first, soonest first, then what
  // has gone, newest first.
  const toGoOut = orders.filter((o) => !wentOut(o)).sort((a, b) => (a.fulfilDay ?? "9999").localeCompare(b.fulfilDay ?? "9999"));
  const gone = orders.filter(wentOut).sort((a, b) => (b.fulfilDay ?? "").localeCompare(a.fulfilDay ?? ""));

  // Payments, newest first, a day's invoices together: one check often pays several.
  const paid = orders.filter((o) => o.paidDay).sort((a, b) => b.paidDay!.localeCompare(a.paidDay!) || a.invoiceNumber.localeCompare(b.invoiceNumber));
  const paidDays = Array.from(new Set(paid.map((o) => o.paidDay!)));
  const onItsWay = orders.filter(bankDebitOnItsWay);
  const cameBack = orders.filter((o) => !o.paidDay && o.paymentFailedDay);

  const invoiceLink = (o: WholesaleHistoryOrder) => (
    <Link href={`/wholesale/invoice/${o.id}`} className="font-medium text-primary hover:underline" data-testid={`link-invoice-${o.id}`}>
      {o.invoiceNumber}
    </Link>
  );

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12 grid grid-cols-[minmax(0,1fr)]">
        {back}
        <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: "var(--font-heading)" }} data-testid="text-customer-name">
              {customer.businessName}
            </h1>
            {facts.length > 0 && (
              <p className="break-words text-muted-foreground" data-testid="text-customer-contact">
                {facts.join(" · ")}
                {moreEmails.length > 0 && (
                  <span title={moreEmails.join("\n")} data-testid="text-more-emails">
                    {" "}· {count(moreEmails.length, "more email address", "more email addresses")}
                  </span>
                )}
              </p>
            )}
            <p className="mt-1 text-sm text-muted-foreground" data-testid="text-customer-facts">
              {[
                "Wholesale customer",
                stores.length > 1 ? count(stores.length, "store", "stores") : null,
                customer.logins > 0 ? `${count(customer.logins, "login", "logins")} on the ordering portal` : "no login on the ordering portal",
              ].filter(Boolean).join(" · ")}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href={`/staff-portal/wholesale/orders?tab=all&customer=${customer.id}`} data-testid="link-customer-orders">
                In Wholesale Orders
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link href={`/staff-portal/wholesale/invoices?customer=${customer.id}`} data-testid="link-customer-invoices">
                In Invoices
              </Link>
            </Button>
          </div>
        </div>

        <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="summary-cards">
          <SummaryCard title="Invoiced" value={dollars(summary.invoiced)} testId="card-invoiced">
            <p>
              {count(summary.orders, "order", "orders")} on the site
              {summary.notDelivered > 0 && `, ${summary.notDelivered} not yet delivered`}
            </p>
            {summary.orders > 0 && <p>{dollars(summary.invoicedThisYear)} in {year}</p>}
            {waveTotal > 0 && (
              <p data-testid="text-wave-in-card">
                Plus {dollars(waveTotal)} in Wave before the site
                {waveThisYear > 0 && summary.orders > 0 && `: ${dollars(money(summary.invoicedThisYear + waveThisYear))} in ${year} with it`}
              </p>
            )}
          </SummaryCard>
          <SummaryCard title="Paid" value={dollars(summary.paid)} tone={summary.paid > 0 ? "good" : "plain"} testId="card-paid">
            <p>{count(summary.paidCount, "invoice", "invoices")}</p>
            {summary.usualDaysToPay != null && (
              <p>
                {summary.usualDaysToPay === 0
                  ? "Usually pays the day the order goes out"
                  : `Usually pays ${count(summary.usualDaysToPay, "day", "days")} after the order goes out`}
              </p>
            )}
            {summary.paidLateCount > 0 && <p>{count(summary.paidLateCount, "invoice", "invoices")} paid after the due date</p>}
          </SummaryCard>
          <SummaryCard title="Unpaid" value={dollars(summary.unpaid)} testId="card-unpaid">
            <p>{summary.unpaidCount === 0 ? "Nothing unpaid" : count(summary.unpaidCount, "invoice", "invoices")}</p>
            {summary.onItsWayCount > 0 && (
              <p>
                {dollars(summary.onItsWay)} of it is {summary.onItsWayCount === 1 ? "a bank payment" : `${summary.onItsWayCount} bank payments`} on the way
              </p>
            )}
          </SummaryCard>
          <SummaryCard title="Overdue" value={dollars(summary.overdue)} tone={summary.overdue > 0 ? "bad" : "plain"} testId="card-overdue">
            {summary.overdueCount === 0 ? (
              <p>Nothing overdue</p>
            ) : (
              <>
                <p>{count(summary.overdueCount, "invoice", "invoices")}</p>
                <p>The oldest is {count(summary.oldestOverdueDays ?? 0, "day", "days")} past due</p>
              </>
            )}
          </SummaryCard>
          <SummaryCard title="Last order" value={summary.lastOrderDay ? showDay(summary.lastOrderDay) : "None yet"} testId="card-last-order">
            {summary.daysSinceLastOrder != null && <p>{ago(summary.daysSinceLastOrder).replace(/^./, (c) => c.toUpperCase())}</p>}
            {summary.usualGapDays != null && <p>Usually orders {summary.usualGapDays <= 1 ? "every day" : `every ${summary.usualGapDays} days`}</p>}
            {summary.firstOrderDay && summary.firstOrderDay !== summary.lastOrderDay && <p>First order on the site {showDay(summary.firstOrderDay)}</p>}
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

        <div className="mb-8 space-y-1 text-sm text-muted-foreground">
          {wave.map((w) => (
            <p key={`${w.periodStart}-${w.through}`} data-testid="text-wave-period">
              Before the site, in Wave: {dollars(w.invoiced)} invoiced and {dollars(w.paid)} paid, {showDay(w.periodStart)} to {showDay(w.through)}.
              Those invoices are not listed below.
            </p>
          ))}
          {data.deletedOrders > 0 && (
            <p data-testid="text-deleted-orders">
              {data.deletedOrders === 1 ? "1 deleted order is" : `${data.deletedOrders} deleted orders are`} in none of this.{" "}
              <Link
                href={`/staff-portal/wholesale/orders?tab=deleted&customer=${customer.id}`}
                className="underline underline-offset-2 hover:text-foreground"
                data-testid="link-deleted-orders"
              >
                See {data.deletedOrders === 1 ? "it" : "them"} under Wholesale Orders, Deleted
              </Link>
              .
            </p>
          )}
        </div>

        {stores.length > 1 && (
          <div className="mb-8">
            <h2 className="mb-3 text-lg font-semibold">Stores</h2>
            <div className="rounded-md border">
              <Table data-testid="table-stores">
                <TableHeader>
                  <TableRow>
                    <TableHead>Store</TableHead>
                    <TableHead>Address</TableHead>
                    <TableHead className="text-right">Orders</TableHead>
                    <TableHead className="text-right">Invoiced</TableHead>
                    <TableHead>Last order</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stores.map((s) => (
                    <TableRow key={s.id} data-testid={`row-store-${s.id}`}>
                      <TableCell className="font-medium">
                        {s.name}
                        {!s.active && <Badge className={`ml-2 ${QUIET}`}>Not active</Badge>}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{s.address}</TableCell>
                      <TableCell className="text-right tabular-nums">{s.orders}</TableCell>
                      <TableCell className="text-right tabular-nums">{dollars(s.invoiced)}</TableCell>
                      <TableCell>{s.lastOrderDay ? showDay(s.lastOrderDay) : <span className="text-muted-foreground">None</span>}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )}

        <Tabs defaultValue="orders" data-testid="tabs-customer-history">
          <TabsList className="mb-6 h-auto flex-wrap">
            <TabsTrigger value="orders" data-testid="tab-orders">Orders ({orders.length})</TabsTrigger>
            <TabsTrigger value="deliveries" data-testid="tab-deliveries">Deliveries and pickups ({orders.length})</TabsTrigger>
            <TabsTrigger value="invoices" data-testid="tab-invoices">Invoices ({orders.length})</TabsTrigger>
            <TabsTrigger value="payments" data-testid="tab-payments">Payments ({paid.length})</TabsTrigger>
          </TabsList>

          {/* Orders, as they were placed */}
          <TabsContent value="orders">
            {orders.length === 0 ? (
              <NothingYet>No orders on the site for this customer.</NothingYet>
            ) : (
              <div className="rounded-md border">
                <Table data-testid="table-orders">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[44px]"></TableHead>
                      <TableHead>Invoice</TableHead>
                      <TableHead>Ordered</TableHead>
                      {showStore && <TableHead>Store</TableHead>}
                      <TableHead>PO #</TableHead>
                      <TableHead>Items</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {orders.map((o) => {
                      const isOpen = open.has(o.id);
                      const badge = fulfilmentBadge(o);
                      return (
                        <Fragment key={o.id}>
                          <TableRow data-testid={`row-order-${o.id}`}>
                            <TableCell>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5"
                                onClick={() => toggle(o.id)}
                                aria-label={`${isOpen ? "Hide" : "Show"} the lines of ${o.invoiceNumber}`}
                                data-testid={`button-expand-${o.id}`}
                              >
                                {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                              </Button>
                            </TableCell>
                            <TableCell className="whitespace-nowrap">{invoiceLink(o)}</TableCell>
                            <TableCell>
                              <div className="whitespace-nowrap">{showDay(o.orderedDay)}</div>
                              <div className="text-xs text-muted-foreground">
                                {o.placedOnlineBy ? `On the portal, by ${o.placedOnlineBy}` : "Entered by the brewery"}
                              </div>
                            </TableCell>
                            {showStore && <TableCell>{storeCell(o)}</TableCell>}
                            <TableCell>{o.poNumber ?? <span className="text-muted-foreground">None</span>}</TableCell>
                            <TableCell className="max-w-[22rem] text-sm text-muted-foreground">
                              <span className="line-clamp-2" title={linesInWords(o.lines)}>{linesInWords(o.lines) || "No lines"}</span>
                            </TableCell>
                            <TableCell><Badge className={badge.cls}>{badge.label}</Badge></TableCell>
                            <TableCell className="text-right font-semibold tabular-nums">{dollars(o.total)}</TableCell>
                          </TableRow>
                          {isOpen && (
                            <TableRow data-testid={`row-order-lines-${o.id}`}>
                              <TableCell colSpan={showStore ? 8 : 7} className="bg-muted/50">
                                <div className="px-6 py-3">
                                  <OrderLines lines={o.lines} extras={o.fees} total={o.total} />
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

          {/* Deliveries and pickups */}
          <TabsContent value="deliveries">
            {orders.length === 0 ? (
              <NothingYet>Nothing has been delivered or picked up yet.</NothingYet>
            ) : (
              <div className="rounded-md border">
                <Table data-testid="table-deliveries">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Day</TableHead>
                      <TableHead>How</TableHead>
                      {showStore && <TableHead>Store</TableHead>}
                      <TableHead>Invoice</TableHead>
                      <TableHead>What</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...toGoOut, ...gone].map((o) => {
                      const badge = fulfilmentBadge(o);
                      const late = !wentOut(o) && o.fulfilDay ? daysBetween(o.fulfilDay, today) : 0;
                      return (
                        <TableRow key={o.id} data-testid={`row-delivery-${o.id}`}>
                          <TableCell>
                            {o.fulfilDay ? (
                              <>
                                <div className="whitespace-nowrap">{showDay(o.fulfilDay)}</div>
                                {!wentOut(o) && (
                                  <div className={`text-xs ${late > 0 ? "text-destructive" : "text-muted-foreground"}`}>
                                    {late > 0 ? `Planned, ${count(late, "day", "days")} ago` : "Planned"}
                                  </div>
                                )}
                              </>
                            ) : (
                              <span className="text-muted-foreground">{wentOut(o) ? "Day not recorded" : "No day set"}</span>
                            )}
                          </TableCell>
                          <TableCell>{o.fulfillmentMethod === "pickup" ? "Pickup at the brewery" : "Delivery"}</TableCell>
                          {showStore && <TableCell>{storeCell(o)}</TableCell>}
                          <TableCell className="whitespace-nowrap">{invoiceLink(o)}</TableCell>
                          <TableCell className="max-w-[26rem] text-sm text-muted-foreground">
                            <span className="line-clamp-2" title={linesInWords(o.lines)}>{linesInWords(o.lines) || "No lines"}</span>
                          </TableCell>
                          <TableCell><Badge className={badge.cls}>{badge.label}</Badge></TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
            <p className="mt-3 text-xs text-muted-foreground">
              A delivered order's day is the delivery day set for it, or the day it was marked delivered when none was set.
              The site does not keep who delivered it or which route it was on.
            </p>
          </TabsContent>

          {/* Invoices */}
          <TabsContent value="invoices">
            {orders.length === 0 ? (
              <NothingYet>No invoices for this customer.</NothingYet>
            ) : (
              <div className="rounded-md border">
                <Table data-testid="table-invoices">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Invoice</TableHead>
                      <TableHead>Ordered</TableHead>
                      <TableHead>Emailed</TableHead>
                      <TableHead>Due</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Last reminder</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {orders.map((o) => {
                      const state = invoiceState(o);
                      return (
                        <TableRow key={o.id} data-testid={`row-invoice-${o.id}`}>
                          <TableCell className="whitespace-nowrap">{invoiceLink(o)}</TableCell>
                          <TableCell className="whitespace-nowrap">{showDay(o.orderedDay)}</TableCell>
                          <TableCell className="whitespace-nowrap">
                            {o.invoiceSentDay ? showDay(o.invoiceSentDay) : <span className="text-muted-foreground">Not emailed</span>}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            {o.dueDay ? showDay(o.dueDay) : <span className="text-muted-foreground">Not set</span>}
                          </TableCell>
                          <TableCell className="text-right font-semibold tabular-nums">{dollars(o.total)}</TableCell>
                          <TableCell>
                            <Badge variant={state.variant} data-testid={`badge-invoice-state-${o.id}`}>{state.label}</Badge>
                            {o.paidDay && <div className="mt-1 whitespace-nowrap text-xs text-muted-foreground">{showDay(o.paidDay)}</div>}
                            {state.note && <div className="mt-1 text-xs text-muted-foreground">{state.note}</div>}
                          </TableCell>
                          <TableCell className="text-sm">
                            {reminderInWords(o) ?? <span className="text-muted-foreground">None</span>}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </TabsContent>

          {/* Payments */}
          <TabsContent value="payments" className="space-y-6">
            {(onItsWay.length > 0 || cameBack.length > 0) && (
              <div className="space-y-1 text-sm" data-testid="text-bank-payments">
                {onItsWay.map((o) => (
                  <p key={o.id}>
                    A bank payment of {dollars(o.total)} for {invoiceLink(o)} has been on its way since {showDay(o.bankDebitStartedDay)}.
                  </p>
                ))}
                {cameBack.map((o) => (
                  <p key={o.id} className="text-destructive">
                    A bank payment for {invoiceLink(o)} came back unpaid on {showDay(o.paymentFailedDay)}. The invoice is still unpaid.
                  </p>
                ))}
              </div>
            )}
            {paid.length === 0 ? (
              <NothingYet>No payments yet.</NothingYet>
            ) : (
              <div className="rounded-md border">
                <Table data-testid="table-payments">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Paid</TableHead>
                      <TableHead>Invoice</TableHead>
                      <TableHead>How</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {paidDays.map((day) => {
                      const ofDay = paid.filter((o) => o.paidDay === day);
                      return (
                        <Fragment key={day}>
                          {ofDay.map((o, i) => (
                            <TableRow key={o.id} data-testid={`row-payment-${o.id}`}>
                              <TableCell className="whitespace-nowrap">{i === 0 ? showDay(day) : ""}</TableCell>
                              <TableCell className="whitespace-nowrap">{invoiceLink(o)}</TableCell>
                              <TableCell>{paidHowInWords(o)}</TableCell>
                              <TableCell className="text-right tabular-nums">{dollars(o.total)}</TableCell>
                            </TableRow>
                          ))}
                          {ofDay.length > 1 && (
                            <TableRow className="bg-muted/50 font-medium" data-testid={`row-payment-day-${day}`}>
                              <TableCell colSpan={3}>
                                {showDay(day)}: {ofDay.length} invoices together
                              </TableCell>
                              <TableCell className="text-right tabular-nums">{dollars(money(ofDay.reduce((total, o) => total + o.total, 0)))}</TableCell>
                            </TableRow>
                          )}
                        </Fragment>
                      );
                    })}
                    <TableRow className="font-semibold" data-testid="row-payments-total">
                      <TableCell colSpan={3}>All payments</TableCell>
                      <TableCell className="text-right tabular-nums">{dollars(summary.paid)}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              "Marked as paid" is money taken outside the site, a check for instance: the day shown is the day it was marked, and the
              site keeps no check number. An invoice is either paid in full or unpaid here. Part payments are not recorded.
            </p>
          </TabsContent>
        </Tabs>
      </div>
    </StaffLayout>
  );
}
