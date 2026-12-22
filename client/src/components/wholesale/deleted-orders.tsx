/**
 * Deleted wholesale orders on the Wholesale Orders page, for admins (owner, 2026-12-21:
 * an invoice the customer had paid by check could not be found. It had been deleted, and
 * no screen said so).
 *
 * DeletedOrdersPanel is the Deleted tab: each deleted order with its lines, when it was
 * deleted and by whom, and Put back. DeletedInvoiceNotice is what a search for a deleted
 * order's invoice number shows above the tabs, so the search never comes back empty with
 * nothing said. DeletedOrdersUnread stands in for both when the deleted orders could not
 * be read, which is not the same as there being none. The server works out how an order
 * would come back
 * (server/wholesale-deleted-orders.ts); the wording of it is here, used before the click
 * and after it.
 */
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { format } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";
import { ChevronDown, ChevronRight, Loader2, Trash2, Undo2 } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { WholesaleCustomerLink } from "@/components/customers/customer-link";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { dueDayInWords } from "@shared/invoice-due";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { WHOLESALE_STOCK_OUT_STATUSES, isOpenWholesaleStatus, type ComesBack, type DeletedWholesaleOrder, type PutBackResult } from "@shared/wholesale-deleted-orders";

export const DELETED_ORDERS_KEY = ["/api/wholesale/deleted-orders"];

/**
 * Letters and digits only, lower case, so "INV-2026-0131", "inv 2026 0131" and "0131" all
 * find the same invoice. What the page's search compares, for orders in the list and
 * deleted ones alike.
 */
export const searchKey = (text: string | null | undefined) => (text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

const dollars = (n: string | number) => `$${Number(n).toFixed(2)}`;
const day = (at: string) => format(new Date(at), "MMM d, yyyy");
const dayAndTime = (at: string) => format(new Date(at), "MMM d, yyyy 'at' h:mm a");

/** "today", "tomorrow" or "on Tue, Dec 22": a calendar day at the brewery, read against today there. */
function onDay(ymd: string): string {
  const utc = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  const ahead = Math.round((utc(ymd) - utc(formatInTimeZone(new Date(), PICKUP_POLICY.timezone, "yyyy-MM-dd"))) / 86_400_000);
  if (ahead === 0) return "today";
  if (ahead === 1) return "tomorrow";
  return `on ${format(new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10))), "EEE, MMM d")}`;
}

type Labeler = (status: string) => string;

/**
 * What putting the order back does and doesn't do to stock, and the status it has
 * afterwards. Each of these sentences is said twice: before the click (`isBack` false, in
 * the question) and after it (true, in the answer).
 */
function stockSentence(statusWhenDeleted: string, back: ComesBack, label: Labeler, isBack: boolean): string {
  if (back.stockWentBack) {
    return isBack
      ? `It was ${label(statusWhenDeleted)} when it was deleted, and deleting it had put its stock back on the shelf. ` +
        `Putting it back took no stock, so it is ${label(back.status)} now: mark it Delivered again and its stock leaves.`
      : `It was ${label(statusWhenDeleted)} when it was deleted, and deleting it put its stock back on the shelf. ` +
        `Putting it back takes no stock, so it comes back as ${label(back.status)}: mark it Delivered again and its stock leaves.`;
  }
  if (WHOLESALE_STOCK_OUT_STATUSES.includes(back.status)) {
    return isBack
      ? `It is ${label(back.status)}, as it was. It had taken no stock when it was deleted, and putting it back took none.`
      : `It comes back as ${label(back.status)}. It had taken no stock when it was deleted, and putting it back takes none.`;
  }
  return isBack
    ? `It is ${label(back.status)}, as it was. Putting it back took no stock: stock leaves when an order is marked Delivered.`
    : `It comes back as ${label(back.status)}. Putting it back takes no stock: stock leaves when an order is marked Delivered.`;
}

/**
 * An order that comes back open is work again: the Orders Board lists every open order,
 * however old. Worth saying, most of all for one deleted months ago.
 */
function boardSentence(back: ComesBack, isBack: boolean): string | null {
  if (!isOpenWholesaleStatus(back.status)) return null;
  return isBack
    ? "It is an open order again, so the Orders Board lists it until it is delivered."
    : "It will be an open order again, so the Orders Board lists it until it is delivered.";
}

function paymentSentence(order: Pick<DeletedWholesaleOrder, "payment" | "paidAt">, isBack: boolean): string {
  if (order.payment === "paid") {
    return isBack ? "It is paid, as it was." : `It was paid${order.paidAt ? ` on ${day(order.paidAt)}` : ""} and comes back paid.`;
  }
  if (order.payment === "processing") {
    return isBack
      ? "The bank payment that had been started on it shows as processing again."
      : "A bank payment had been started on it and had not finished. It comes back showing that payment as processing.";
  }
  return isBack ? "It is unpaid." : "It comes back unpaid.";
}

/**
 * The overdue reminder the customer would be emailed once the order is back, or null.
 * `isBack` is false before the click: a deleted order can't be marked paid or given a
 * new due date, so the way to stop the reminder only opens once it is back.
 */
function reminderSentence(back: ComesBack, isBack: boolean): string | null {
  const r = back.reminders;
  if (!r) return null;
  // The due day as every other screen reads it (shared/invoice-due.ts), not the stored
  // moment in this device's time zone.
  const dueDay = dueDayInWords(r.dueDate) ?? day(r.dueDate);
  const due = r.daysOverdue > 0
    ? `was due ${dueDay}, ${r.daysOverdue} ${r.daysOverdue === 1 ? "day" : "days"} ago`
    : r.daysOverdue === 0 ? "is due today" : `is due ${dueDay}`;
  return `Its invoice was emailed and it ${due}, so the overdue reminders take it up again: the customer is emailed the next one ${onDay(r.nextDay)}, in the morning. ` +
    (isBack
      ? "To stop that, mark it paid or give it a later due date before then."
      : "To stop that, mark it paid or give it a later due date as soon as it is back.");
}

/**
 * A search matched the invoice number of one or more deleted orders: say so, with when
 * and by whom, and offer the way to them. Up to three are named; more are counted.
 */
export function DeletedInvoiceNotice({ matches, onShow }: { matches: DeletedWholesaleOrder[]; onShow: (orderId?: string) => void }) {
  if (matches.length === 0) return null;
  const box = "rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100";
  if (matches.length > 3) {
    return (
      <div className={`${box} flex flex-wrap items-center justify-between gap-2`} data-testid="notice-deleted-matches">
        <span>{matches.length} deleted orders have an invoice number that matches.</span>
        <Button variant="outline" size="sm" onClick={() => onShow()} data-testid="button-show-deleted-matches">Show them under Deleted</Button>
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid="notice-deleted-matches">
      {matches.map((o) => (
        <div key={o.id} className={`${box} flex flex-wrap items-center justify-between gap-2`} data-testid={`notice-deleted-${o.id}`}>
          <span>
            <Trash2 className="mr-1.5 inline h-3.5 w-3.5 align-[-2px]" />
            <strong>{o.invoiceNumber}</strong> (<WholesaleCustomerLink id={o.customerId}>{o.customerName}</WholesaleCustomerLink>, {dollars(o.totalAmount)}) was deleted on {dayAndTime(o.deletedAt)}
            {o.deletedBy ? ` by ${o.deletedBy}` : ". Who deleted it was not recorded"}.
          </span>
          <Button variant="outline" size="sm" onClick={() => onShow(o.id)} data-testid={`button-show-deleted-${o.id}`}>Show it under Deleted</Button>
        </div>
      ))}
    </div>
  );
}

/**
 * The deleted orders could not be read (the request failed, or the browser is offline).
 * Said in so many words, with another go on offer: an unread list shown as an empty one
 * is how a deleted invoice goes missing a second time (review, 2026-12-21).
 */
export function DeletedOrdersUnread({ text, retrying, onRetry, testId, centered = false }: {
  text: string;
  retrying: boolean;
  onRetry: () => void;
  testId: string;
  centered?: boolean;
}) {
  return (
    <div
      className={`flex flex-wrap items-center gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100 ${centered ? "justify-center text-center" : "justify-between"}`}
      role="status"
      data-testid={testId}
    >
      <span>{text}</span>
      <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying} data-testid={`${testId}-retry`}>
        {retrying && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        Try again
      </Button>
    </div>
  );
}

export function DeletedOrdersPanel({ orders, total, emptyText, deleterRecorded, statusLabel, openOrder, onPutBack }: {
  /** The deleted orders to list: all of them, or those a search or a chosen customer leaves. */
  orders: DeletedWholesaleOrder[];
  /** How many there are before any search. */
  total: number;
  /** What to say when there are deleted orders and none is listed. Without it: that none matches the search. */
  emptyText?: string;
  deleterRecorded: boolean;
  statusLabel: Labeler;
  /** An order to open the lines of, when the page sends someone here for it: a new object each time it does. */
  openOrder: { id: string } | null;
  onPutBack: (result: PutBackResult) => void;
}) {
  const { toast } = useToast();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState<DeletedWholesaleOrder | null>(null);

  useEffect(() => {
    if (openOrder) setExpanded((prev) => new Set(prev).add(openOrder.id));
  }, [openOrder]);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: DELETED_ORDERS_KEY });
    queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
    queryClient.invalidateQueries({ queryKey: ["/api/wholesale/all-order-items"] });
  };

  const putBack = useMutation({
    mutationFn: (orderId: string): Promise<PutBackResult> => apiRequest("POST", `/api/wholesale/deleted-orders/${orderId}/put-back`),
    onSuccess: (result) => {
      const reminder = reminderSentence(result.comesBack, true);
      toast({
        title: `${result.invoiceNumber} is back`,
        description: [
          stockSentence(result.statusWhenDeleted, result.comesBack, statusLabel, true),
          boardSentence(result.comesBack, true),
          paymentSentence({ payment: result.payment, paidAt: null }, true),
          reminder,
        ].filter(Boolean).join(" "),
        // A reminder on its way to the customer is worth reading in full.
        duration: reminder ? 20000 : 10000,
      });
      setConfirming(null);
      refresh();
      onPutBack(result);
    },
    onError: (error) => {
      toast({ title: "Not put back", description: apiErrorMessage(error, "Couldn't put the order back. Nothing was changed."), variant: "destructive" });
      setConfirming(null);
      // Most likely it was put back from another window: show what is true now.
      refresh();
    },
  });

  if (total === 0) {
    return (
      <Card>
        <CardContent className="py-12 text-center">
          <p className="text-muted-foreground">No orders have been deleted.</p>
        </CardContent>
      </Card>
    );
  }

  const unrecorded = orders.some((o) => !o.deletedBy);
  const note = (children: ReactNode, testId: string) => (
    <p className="text-sm text-muted-foreground" data-testid={testId}>{children}</p>
  );

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        {note("A deleted order is kept here with its lines and can be put back. Deleting one puts back any stock it had taken.", "text-deleted-intro")}
        {!deleterRecorded
          ? note("Who deletes an order isn't being recorded yet: the database is waiting for its update (scripts/migrate-wholesale-order-deleted-by.sql). Until then every order here says \"Not recorded\".", "text-deleter-not-recording")
          : unrecorded && note("\"Not recorded\" means the order was deleted before the site kept who deleted an order. Nothing on file says who it was.", "text-deleter-unrecorded")}
      </div>

      {orders.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <p className="text-muted-foreground" data-testid="text-no-deleted-listed">{emptyText ?? "No deleted orders match the search."}</p>
          </CardContent>
        </Card>
      ) : (
        <div className="border rounded-md">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[50px]"></TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Order Date</TableHead>
                <TableHead>When deleted, it was</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead>Deleted</TableHead>
                <TableHead>Deleted by</TableHead>
                <TableHead className="w-[120px]"></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {orders.map((o) => {
                const isOpen = expanded.has(o.id);
                return (
                  <Fragment key={o.id}>
                    <TableRow data-testid={`row-deleted-order-${o.id}`}>
                      <TableCell>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-5 w-5"
                          onClick={() => toggle(o.id)}
                          aria-label={`${isOpen ? "Hide" : "Show"} the lines of ${o.invoiceNumber}`}
                          data-testid={`button-expand-deleted-${o.id}`}
                        >
                          {isOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                        </Button>
                      </TableCell>
                      <TableCell className="min-w-[11rem]">
                        <div className="font-medium">
                          <WholesaleCustomerLink id={o.customerId}>{o.customerName}</WholesaleCustomerLink>
                          {o.locationName && o.locationName !== "Main Location" && (
                            <span className="font-normal text-muted-foreground"> — {o.locationName}</span>
                          )}
                        </div>
                        <div className="whitespace-nowrap text-sm text-muted-foreground">Invoice: {o.invoiceNumber}</div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{new Date(o.orderDate).toLocaleDateString()}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="secondary">{statusLabel(o.status)}</Badge>
                          <span className="whitespace-nowrap text-sm text-muted-foreground">
                            {o.payment === "paid" ? "Paid" : o.payment === "processing" ? "Payment processing" : "Unpaid"}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right font-semibold">{dollars(o.totalAmount)}</TableCell>
                      <TableCell className="whitespace-nowrap" data-testid={`text-deleted-at-${o.id}`}>
                        <div>{day(o.deletedAt)}</div>
                        <div className="text-xs text-muted-foreground">{format(new Date(o.deletedAt), "h:mm a")}</div>
                      </TableCell>
                      <TableCell className="min-w-[6rem]" data-testid={`text-deleted-by-${o.id}`}>
                        {o.deletedBy ?? <span className="text-muted-foreground">Not recorded</span>}
                      </TableCell>
                      <TableCell>
                        <Button variant="outline" size="sm" onClick={() => setConfirming(o)} data-testid={`button-put-back-${o.id}`}>
                          <Undo2 className="w-4 h-4 mr-2" />
                          Put back
                        </Button>
                      </TableCell>
                    </TableRow>

                    {isOpen && (
                      <TableRow>
                        <TableCell colSpan={8} className="bg-muted/50">
                          <div className="py-3 px-6 space-y-3" data-testid={`lines-deleted-order-${o.id}`}>
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>Product</TableHead>
                                  <TableHead className="text-right">Quantity</TableHead>
                                  <TableHead className="text-right">Unit Price</TableHead>
                                  <TableHead className="text-right">Subtotal</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {o.lines.length === 0 && (
                                  <TableRow>
                                    <TableCell colSpan={4} className="text-muted-foreground">This order has no lines.</TableCell>
                                  </TableRow>
                                )}
                                {o.lines.map((l) => (
                                  <TableRow key={l.id}>
                                    <TableCell>{l.name}</TableCell>
                                    <TableCell className="text-right">{l.quantity}</TableCell>
                                    <TableCell className="text-right">{dollars(l.unitPrice)}</TableCell>
                                    <TableCell className="text-right">{dollars(Number(l.unitPrice) * l.quantity)}</TableCell>
                                  </TableRow>
                                ))}
                                {o.adjustments.map((a) => (
                                  <TableRow key={a.id}>
                                    <TableCell colSpan={3}>{a.label}</TableCell>
                                    <TableCell className="text-right">{Number(a.amount) < 0 ? `-${dollars(-Number(a.amount))}` : dollars(a.amount)}</TableCell>
                                  </TableRow>
                                ))}
                                {(o.adjustments.length > 0 || o.lines.length > 1) && (
                                  <TableRow className="font-semibold">
                                    <TableCell colSpan={3}>Total</TableCell>
                                    <TableCell className="text-right">{dollars(o.totalAmount)}</TableCell>
                                  </TableRow>
                                )}
                              </TableBody>
                            </Table>
                            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                              <div>
                                <span className="text-muted-foreground">Fulfillment:</span>{" "}
                                {o.fulfillmentMethod === "pickup" ? "Pickup at the brewery" : `Delivery${o.locationName ? ` — ${o.locationName}` : ""}`}
                              </div>
                              <div>
                                <span className="text-muted-foreground">Delivery date:</span>{" "}
                                {o.deliveryDate ? day(o.deliveryDate) : "none set"}
                              </div>
                              <div>
                                <span className="text-muted-foreground">PO #:</span> {o.poNumber || "none"}
                              </div>
                              {o.notes && (
                                <div className="col-span-2">
                                  <span className="text-muted-foreground">Notes:</span>{" "}
                                  <span className="italic whitespace-pre-line">{o.notes}</span>
                                </div>
                              )}
                            </div>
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

      <AlertDialog open={!!confirming} onOpenChange={(open) => !open && !putBack.isPending && setConfirming(null)}>
        <AlertDialogContent>
          {confirming && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Put {confirming.invoiceNumber} back?</AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <div className="space-y-3 text-sm text-muted-foreground">
                    <p>
                      {confirming.customerName}, {dollars(confirming.totalAmount)}, deleted on {dayAndTime(confirming.deletedAt)}
                      {confirming.deletedBy ? ` by ${confirming.deletedBy}` : ""}. It goes back with the same lines and total, and
                      shows again everywhere orders do, the customer's own order history included.
                    </p>
                    <p data-testid="text-put-back-stock">
                      {stockSentence(confirming.status, confirming.comesBack, statusLabel, false)}
                      {boardSentence(confirming.comesBack, false) && ` ${boardSentence(confirming.comesBack, false)}`}
                    </p>
                    <p data-testid="text-put-back-payment">{paymentSentence(confirming, false)}</p>
                    {reminderSentence(confirming.comesBack, false) && (
                      <p
                        className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
                        data-testid="text-put-back-reminder"
                      >
                        <strong>The customer will be emailed.</strong> {reminderSentence(confirming.comesBack, false)}
                      </p>
                    )}
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={putBack.isPending} data-testid="button-cancel-put-back">Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={putBack.isPending}
                  onClick={(e) => {
                    // Stays open until the server answers, so the answer lands in view.
                    e.preventDefault();
                    putBack.mutate(confirming.id);
                  }}
                  data-testid="button-confirm-put-back"
                >
                  {putBack.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  Put back
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
