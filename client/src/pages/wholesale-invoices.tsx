import { useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { WholesaleOrder, WholesaleCustomer, User } from "@shared/schema";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { FileText, Eye, Check, Mail, CalendarIcon, Loader2, DollarSign, Clock, AlertCircle, ArrowUp, ArrowDown, ArrowUpDown } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { format, addDays, startOfDay } from "date-fns";
import { Link } from "wouter";
import { DELETED_ORDERS_KEY } from "@/components/wholesale/deleted-orders";
import { CUSTOMER_STORES_KEY, CustomerFilter, filterCustomers, useCustomerFilter, type CustomerStoreNames } from "@/components/customers/customer-filter";
import { WholesaleCustomerLink, wholesaleCustomerPath } from "@/components/customers/customer-link";
import type { DeletedWholesaleOrders } from "@shared/wholesale-deleted-orders";
import { breweryToday } from "@shared/material-health";
import { dueDayInWords, dueStanding, invoiceDueDay, isOverdue } from "@shared/invoice-due";
import { localMidnightOf } from "@shared/picked-day";

type InvoiceSortKey = 'due' | 'number';

const SORT_TITLES: Record<InvoiceSortKey, { asc: string; desc: string; idle: string }> = {
  number: {
    asc: 'Lowest number first — click for highest first',
    desc: 'Highest number first — click for lowest first',
    idle: 'Sort by invoice number',
  },
  due: {
    asc: 'Oldest first — click for newest first',
    desc: 'Newest first — click for oldest first',
    idle: 'Sort by due date',
  },
};

type WholesaleOrderWithPayment = WholesaleOrder & {
  dueDate?: string | null;
  paidAt?: string | null;
  invoiceSentAt?: string | null;
  paymentReminderStage?: number | null;
  paymentReminderAt?: string | null;
};

/** The last overdue reminder, as the row shows it: "Reminded Oct 8 · 1 wk". */
const reminderNote = (order: WholesaleOrderWithPayment): string | null => {
  if (!order.paymentReminderAt || order.paidAt) return null;
  const stage = order.paymentReminderStage ?? 0;
  const when = format(new Date(order.paymentReminderAt), "MMM d");
  return `Reminded ${when} · ${stage === 0 ? "due" : `${Math.floor(stage / 7)} wk`}`;
};

export default function WholesaleInvoices() {
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState("unpaid");
  const [markPaidDialogOpen, setMarkPaidDialogOpen] = useState(false);
  const [sendInvoiceDialogOpen, setSendInvoiceDialogOpen] = useState(false);
  const [sendTo, setSendTo] = useState("");
  // Why the To line is empty when it is (no inbox on file for the store) — the
  // server's rule never substitutes another address.
  const [sendNote, setSendNote] = useState("");
  // The To line as the server filled it in; the send says whether staff changed it.
  const [sendDefaultTo, setSendDefaultTo] = useState("");
  const [sendSubject, setSendSubject] = useState("");
  const [sendMessage, setSendMessage] = useState("");
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  // Each preview request gets a sequence number; a response that isn't the
  // latest is dropped. Otherwise invoice A's slow preview, arriving after the
  // dialog was reopened for invoice B, would put A's recipients on B
  // (reviewer, 2026-09-14).
  const previewSeq = useRef(0);
  const fetchPreview = async (orderId: string, fields: { to: string; subject: string; message: string; dueDateValue?: Date }) => {
    const seq = ++previewSeq.current;
    setPreviewBusy(true);
    try {
      const to = fields.to.split(/[,;]/).map((e) => e.trim()).filter(Boolean);
      const data = await apiRequest("POST", `/api/wholesale/orders/${orderId}/send-invoice`, {
        preview: true,
        dueDate: fields.dueDateValue?.toISOString(),
        to: to.length ? to : undefined,
        subject: fields.subject.trim() || undefined,
        message: fields.message.trim() || undefined,
      });
      if (seq !== previewSeq.current) return;
      setPreviewHtml(data.html);
      // With no To typed, the server decides who this invoice goes to — applied
      // only if the To line is STILL blank when the answer lands, so something
      // typed while the preview loaded is never overwritten.
      if (to.length === 0) {
        setSendTo((current) => (current.trim() === "" ? (data.to ?? []).join(", ") : current));
        setSendDefaultTo((data.to ?? []).join(", "));
        setSendNote(data.note ?? "");
      }
    } catch (e: any) {
      if (seq === previewSeq.current) toast({ title: "Couldn't build preview", description: e.message, variant: "destructive" });
    } finally {
      if (seq === previewSeq.current) setPreviewBusy(false);
    }
  };
  const [setDueDateDialogOpen, setSetDueDateDialogOpen] = useState(false);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState<Date | undefined>(undefined);

  const { data: user } = useQuery<User>({
    queryKey: ["/api/user"],
  });

  const isAdmin = user?.role === "admin" || user?.role === "super_admin";

  const {
    data: ordersData,
    isLoading: ordersLoading,
    isFetching: ordersFetching,
    error: ordersError,
    refetch: refetchOrders,
  } = useQuery<{ orders: WholesaleOrderWithPayment[]; total: number }>({
    queryKey: ["/api/wholesale/orders"],
  });
  const orders = ordersData?.orders ?? [];
  // Asked for and not read: the request failed, or it waits for a connection. The page
  // used to answer that with $0.00 unpaid and "All invoices are paid!".
  const ordersUnread = ordersData === undefined && !ordersLoading;

  const { data: customers = [], isLoading: customersLoading } = useQuery<WholesaleCustomer[]>({
    queryKey: ["/api/wholesale/customers"],
  });

  // One customer's invoices: the cards and every tab (owner, 2026-12-21: "easily filter
  // wholesale orders and invoices by customer"). Kept in the address as ?customer=, so a
  // reload keeps it and a customer's page can link straight here.
  const [customerId, setCustomerId] = useCustomerFilter();
  const who = (customerId && customers.find(c => c.id === customerId)?.businessName) || "this customer";
  const shownOrders = customerId ? orders.filter(o => o.customerId === customerId) : orders;
  // Every store's name, so the filter finds a customer by a store with no orders in this
  // list. Without it (not loaded yet, or not read) the stores on the rows still work.
  const { data: storeNames } = useQuery<CustomerStoreNames>({ queryKey: CUSTOMER_STORES_KEY });
  const filterChoices = filterCustomers(customers, orders, storeNames?.stores);

  // A deleted order's invoice is on none of these tabs. Say how many there are and where
  // they are kept, so an invoice that can't be found here has somewhere to be looked for
  // (owner, 2026-12-21: a paid invoice was nowhere to be seen, and had been deleted).
  const { data: deletedData } = useQuery<DeletedWholesaleOrders>({
    queryKey: DELETED_ORDERS_KEY,
    enabled: isAdmin,
  });
  const deletedCount = (deletedData?.orders ?? []).filter(d => !customerId || d.customerId === customerId).length;

  const getCustomerName = (customerId: string) => {
    const customer = customers.find(c => c.id === customerId);
    return customer?.businessName || "Unknown Customer";
  };

  const getCustomer = (customerId: string) => {
    return customers.find(c => c.id === customerId);
  };

  // Sorting, from the Invoice # and Due Date column headers (owner, 2026-09-25:
  // "sort the invoices by number ascending or descending", then "Let's sort by
  // invoice number ascending by default."). Clicking the column already sorting
  // flips its direction; clicking the other switches to it, lowest/oldest first.
  const [sort, setSort] = useState<{ key: InvoiceSortKey; dir: 'asc' | 'desc' }>({ key: 'number', dir: 'asc' });
  const sortBy = (key: InvoiceSortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  // "INV-2026-0046": the digit runs compare as numbers, so INV-2026-10000 comes
  // after INV-2026-9999 and a new year's numbers after last year's.
  const byNumber = (a: WholesaleOrderWithPayment, b: WholesaleOrderWithPayment) =>
    a.invoiceNumber.localeCompare(b.invoiceNumber, undefined, { numeric: true, sensitivity: 'base' });
  const compareInvoices = (a: WholesaleOrderWithPayment, b: WholesaleOrderWithPayment) => {
    const sign = sort.dir === 'asc' ? 1 : -1;
    if (sort.key === 'number') return sign * byNumber(a, b);
    // By due date, invoices with no due date sink to the bottom either way;
    // the same due date lists by number.
    const dueA = invoiceDueDay(a.dueDate);
    const dueB = invoiceDueDay(b.dueDate);
    if (!dueA || !dueB) return (dueA ? -1 : dueB ? 1 : 0) || byNumber(a, b);
    return sign * dueA.localeCompare(dueB) || byNumber(a, b);
  };
  // A header that sorts the lists; the arrow shows the order in force.
  const sortHeader = (key: InvoiceSortKey, label: string) => {
    const active = sort.key === key;
    const title = active ? SORT_TITLES[key][sort.dir] : SORT_TITLES[key].idle;
    return (
      <button
        type="button"
        className={`inline-flex items-center gap-1 hover:text-foreground ${active ? 'text-foreground' : ''}`}
        onClick={() => sortBy(key)}
        title={title}
        data-testid={key === 'number' ? 'button-sort-invoice-number' : 'button-sort-due-date'}
      >
        {label}
        {!active
          ? <ArrowUpDown className="w-3 h-3 opacity-40" />
          : sort.dir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />}
      </button>
    );
  };

  // Filter invoices by payment status
  const sortedOrders = [...shownOrders].sort(compareInvoices);
  const unpaidInvoices = sortedOrders.filter(o => !o.paidAt);
  const paidInvoices = sortedOrders.filter(o => o.paidAt);
  // Overdue from the day after the due day, by the brewery's calendar: the one rule the
  // customer's page, the customer's own Orders page and the reminder emails go by too
  // (shared/invoice-due.ts; review, 2026-12-22). This page used to set the stored moment
  // against the clock, so an invoice due today was already in this figure and the same
  // customer read as more overdue here than on their own page.
  const today = breweryToday();
  const overdueInvoices = unpaidInvoices.filter(o => isOverdue(o, today));

  const markPaidMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest("POST", `/api/wholesale/orders/${orderId}/mark-paid`, {});
    },
    onSuccess: () => {
      toast({
        title: "Invoice Marked as Paid",
        description: "The invoice has been marked as paid successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
      setMarkPaidDialogOpen(false);
      setSelectedOrderId(null);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to mark invoice as paid",
        variant: "destructive",
      });
    },
  });

  const sendInvoiceMutation = useMutation({
    mutationFn: async ({ orderId, dueDateValue }: { orderId: string; dueDateValue: Date }) => {
      const to = sendTo.split(/[,;]/).map((e) => e.trim()).filter(Boolean);
      return await apiRequest("POST", `/api/wholesale/orders/${orderId}/send-invoice`, {
        dueDate: dueDateValue.toISOString(),
        to: to.length ? to : undefined,
        toEdited: sendTo.trim() !== sendDefaultTo.trim(),
        subject: sendSubject.trim() || undefined,
        message: sendMessage.trim() || undefined,
      });
    },
    onSuccess: (data: any) => {
      toast({
        title: "Invoice Sent",
        description: data.message || "Invoice email sent successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
      setSendInvoiceDialogOpen(false);
      setSelectedOrderId(null);
      setDueDate(undefined);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to send invoice",
        variant: "destructive",
      });
    },
  });

  const setDueDateMutation = useMutation({
    mutationFn: async ({ orderId, dueDateValue }: { orderId: string; dueDateValue: Date }) => {
      return await apiRequest("POST", `/api/wholesale/orders/${orderId}/set-due-date`, {
        dueDate: dueDateValue.toISOString(),
      });
    },
    onSuccess: (data: any) => {
      toast({
        title: "Due Date Set",
        description: data.message || "Due date updated successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
      setSetDueDateDialogOpen(false);
      setSelectedOrderId(null);
      setDueDate(undefined);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to set due date",
        variant: "destructive",
      });
    },
  });

  const handleMarkPaid = (orderId: string) => {
    setSelectedOrderId(orderId);
    setMarkPaidDialogOpen(true);
  };

  const handleSendInvoice = (orderId: string) => {
    setSelectedOrderId(orderId);
    // Get existing due date or default to 30 days from today
    const order = orders.find(o => o.id === orderId);
    // A new due date is a day, 30 days from today: midnight here, as the calendar gives a
    // picked day, so it reads back everywhere as the day this dialog shows.
    const due = order?.dueDate ? new Date(order.dueDate) : addDays(startOfDay(new Date()), 30);
    setDueDate(due);
    // Recipients come from the server's one rule (wholesale-recipients.ts) via
    // the preview — never computed here.
    const subject = `Invoice ${order?.invoiceNumber ?? ""} - Puget Sound Kombucha Co.`;
    setSendTo("");
    // Reset the remembered default too: if this preview fails, a leftover
    // default from another invoice would make a typed To look "unedited".
    setSendDefaultTo("");
    setSendNote("");
    setSendSubject(subject);
    setSendMessage("");
    setPreviewHtml(null);
    setSendInvoiceDialogOpen(true);
    // Preview loads immediately — nobody should have to ask for it.
    fetchPreview(orderId, { to: "", subject, message: "", dueDateValue: due });
  };

  const handleSetDueDate = (orderId: string) => {
    setSelectedOrderId(orderId);
    // Get existing due date or default to 30 days from today
    const order = orders.find(o => o.id === orderId);
    const dueDay = invoiceDueDay(order?.dueDate);
    if (dueDay) {
      // The day it is due, not the stored moment: read in a time zone to the west of where
      // it was picked, the moment is the evening before.
      setDueDate(localMidnightOf(dueDay));
    } else {
      setDueDate(addDays(startOfDay(new Date()), 30));
    }
    setSetDueDateDialogOpen(true);
  };

  const confirmMarkPaid = () => {
    if (selectedOrderId) {
      markPaidMutation.mutate(selectedOrderId);
    }
  };

  const confirmSendInvoice = () => {
    if (selectedOrderId && dueDate) {
      sendInvoiceMutation.mutate({ orderId: selectedOrderId, dueDateValue: dueDate });
    }
  };

  const confirmSetDueDate = () => {
    if (selectedOrderId && dueDate) {
      // The same day picked again keeps the date exactly as stored: the reminders count a
      // new stored date as a new due date and would start over.
      const stored = orders.find(o => o.id === selectedOrderId)?.dueDate;
      const unchanged = !!stored && invoiceDueDay(stored) === format(dueDate, "yyyy-MM-dd");
      setDueDateMutation.mutate({ orderId: selectedOrderId, dueDateValue: unchanged ? new Date(stored!) : dueDate });
    }
  };

  const getPaymentStatus = (order: WholesaleOrderWithPayment) => {
    if (order.paidAt) {
      return { label: "Paid", variant: "default" as const };
    }
    // "3 days overdue", "Due today", "Due in 1 day": whole calendar days, in the same
    // words as the customer's page.
    const standing = dueStanding(order.dueDate, today);
    if (standing) return { label: standing.label, variant: standing.overdue ? "destructive" as const : "secondary" as const };
    return { label: "Pending", variant: "outline" as const };
  };

  // Whether the goods have actually gone out — payment status alone hides that an
  // unpaid invoice may simply be undelivered.
  const getDeliveryStatus = (order: WholesaleOrderWithPayment) => {
    if (order.status === 'delivered') {
      return { label: order.fulfillmentMethod === 'pickup' ? 'Picked up' : 'Delivered', cls: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 border-0' };
    }
    if (order.status === 'packaged') return { label: 'Packaged', cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200 border-0' };
    return { label: 'Not delivered', cls: 'bg-muted text-muted-foreground border-0' };
  };

  const renderInvoiceRow = (order: WholesaleOrderWithPayment) => {
    const paymentStatus = getPaymentStatus(order);
    const customer = getCustomer(order.customerId);

    return (
      <TableRow key={order.id} data-testid={`row-invoice-${order.id}`}>
        <TableCell className="font-medium">
          <Link href={`/wholesale/invoice/${order.id}`}>
            <span className="text-primary hover:underline cursor-pointer" data-testid={`link-invoice-${order.id}`}>
              {order.invoiceNumber}
            </span>
          </Link>
        </TableCell>
        <TableCell>
          <WholesaleCustomerLink id={customer?.id}>{getCustomerName(order.customerId)}</WholesaleCustomerLink>
          {(order as any).locationName && (order as any).locationName !== "Main Location" && (
            <span className="text-muted-foreground"> — {(order as any).locationName}</span>
          )}
        </TableCell>
        <TableCell>{format(new Date(order.orderDate), "MMM dd, yyyy")}</TableCell>
        <TableCell>
          {(() => { const d = getDeliveryStatus(order); return (
            <Badge className={d.cls} data-testid={`badge-delivery-${order.id}`}>{d.label}</Badge>
          ); })()}
        </TableCell>
        <TableCell>
          {dueDayInWords(order.dueDate, "MMM dd, yyyy") ?? "Not set"}
        </TableCell>
        <TableCell className="text-right font-semibold">
          ${Number(order.totalAmount).toFixed(2)}
        </TableCell>
        <TableCell>
          <Badge variant={paymentStatus.variant} className="gap-1">
            {paymentStatus.label}
          </Badge>
        </TableCell>
        <TableCell>
          {/* Color-coded at a glance (owner, 2026-09-04): green = paid (nothing to
              do), blue = sent and waiting, amber = not sent yet (needs action). */}
          {order.paidAt ? (
            <span className="inline-flex items-center rounded-full bg-green-100 text-green-900 dark:bg-green-900/40 dark:text-green-200 px-2 py-0.5 text-xs font-medium whitespace-nowrap">
              Paid
            </span>
          ) : order.invoiceSentAt ? (
            <span className="inline-flex flex-col items-start gap-0.5">
              <span className="inline-flex items-center rounded-full bg-sky-100 text-sky-900 dark:bg-sky-900/40 dark:text-sky-200 px-2 py-0.5 text-xs font-medium whitespace-nowrap">
                Sent {format(new Date(order.invoiceSentAt), "MMM dd")}
              </span>
              {reminderNote(order) && (
                <span className="text-xs text-muted-foreground whitespace-nowrap pl-2" data-testid={`text-reminded-${order.id}`}>
                  {reminderNote(order)}
                </span>
              )}
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200 px-2 py-0.5 text-xs font-medium whitespace-nowrap">
              Not sent
            </span>
          )}
        </TableCell>
        <TableCell>
          <div className="flex items-center gap-2">
            <Link href={`/wholesale/invoice/${order.id}`}>
              <Button variant="ghost" size="icon" data-testid={`button-view-invoice-${order.id}`}>
                <Eye className="h-4 w-4" />
              </Button>
            </Link>
            {isAdmin && !order.paidAt && (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => handleSetDueDate(order.id)}
                  title="Set Due Date"
                  data-testid={`button-set-due-date-${order.id}`}
                >
                  <CalendarIcon className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => handleSendInvoice(order.id)}
                  title="Send Invoice"
                  data-testid={`button-send-invoice-${order.id}`}
                >
                  <Mail className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => handleMarkPaid(order.id)}
                  title="Mark as Paid"
                  data-testid={`button-mark-paid-${order.id}`}
                >
                  <DollarSign className="h-4 w-4" />
                </Button>
              </>
            )}
          </div>
        </TableCell>
      </TableRow>
    );
  };

  if (!isAdmin) {
    return (
      <StaffLayout>
        <div className="max-w-7xl mx-auto px-6 py-12">
          <Card>
            <CardContent className="py-12 text-center">
              <p className="text-muted-foreground">You don't have permission to view invoices.</p>
            </CardContent>
          </Card>
        </div>
      </StaffLayout>
    );
  }

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12">
        <div className="mb-8">
          <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: 'var(--font-heading)' }}>
            Invoice Management
          </h1>
          <p className="text-muted-foreground">
            Track and manage wholesale invoice payments
          </p>
          {deletedCount > 0 && (
            <p className="mt-2 text-sm text-muted-foreground" data-testid="text-deleted-invoices">
              {deletedCount === 1 ? "1 deleted order" : `${deletedCount} deleted orders`}
              {customerId ? ` for ${who}` : ""} {deletedCount === 1 ? "is" : "are"} not listed here.{" "}
              <Link
                href={`/staff-portal/wholesale/orders?tab=deleted${customerId ? `&customer=${customerId}` : ""}`}
                className="underline underline-offset-2 hover:text-foreground"
                data-testid="link-deleted-orders"
              >
                See {deletedCount === 1 ? "it" : "them"} under Wholesale Orders, Deleted
              </Link>
              .
            </p>
          )}
        </div>

        {ordersUnread ? (
          // Not read is not "nothing owed": say which, with a way to ask again.
          <Card>
            <CardContent className="flex flex-col items-center gap-3 py-12 text-center" data-testid="text-invoices-unread">
              <p className="text-muted-foreground">
                {ordersError
                  ? `The invoices couldn't be loaded: ${apiErrorMessage(ordersError, "the request failed")}`
                  : "Waiting for a connection to load the invoices."}
              </p>
              <Button variant="outline" size="sm" onClick={() => refetchOrders()} disabled={ordersFetching} data-testid="button-retry-invoices">
                {ordersFetching && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Try again
              </Button>
            </CardContent>
          </Card>
        ) : (
        <>
        <div className="mb-6 flex max-w-[calc(100vw-3rem)] flex-wrap items-center gap-x-4 gap-y-2">
          <CustomerFilter
            customers={filterChoices}
            value={customerId}
            onChange={setCustomerId}
            noun={["invoice", "invoices"]}
            loading={customersLoading}
          />
          {customerId && (
            <p className="text-sm text-muted-foreground" data-testid="text-customer-filter-note">
              The figures and lists below are for {who} only.{" "}
              <Link
                href={wholesaleCustomerPath(customerId)}
                className="underline underline-offset-2 hover:text-foreground"
                data-testid="link-filtered-customer-page"
              >
                Open this customer's page
              </Link>
            </p>
          )}
        </div>

        {/* Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Total Unpaid</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                ${unpaidInvoices.reduce((sum, o) => sum + Number(o.totalAmount), 0).toFixed(2)}
              </div>
              <p className="text-xs text-muted-foreground">{unpaidInvoices.length} invoices</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Overdue</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-destructive">
                ${overdueInvoices.reduce((sum, o) => sum + Number(o.totalAmount), 0).toFixed(2)}
              </div>
              <p className="text-xs text-muted-foreground">{overdueInvoices.length} invoices</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Paid This Month</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-green-600">
                ${paidInvoices
                  .filter(o => {
                    const paidDate = new Date(o.paidAt!);
                    const now = new Date();
                    return paidDate.getMonth() === now.getMonth() && paidDate.getFullYear() === now.getFullYear();
                  })
                  .reduce((sum, o) => sum + Number(o.totalAmount), 0).toFixed(2)}
              </div>
              <p className="text-xs text-muted-foreground">
                {paidInvoices.filter(o => {
                  const paidDate = new Date(o.paidAt!);
                  const now = new Date();
                  return paidDate.getMonth() === now.getMonth() && paidDate.getFullYear() === now.getFullYear();
                }).length} invoices
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Total Paid</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                ${paidInvoices.reduce((sum, o) => sum + Number(o.totalAmount), 0).toFixed(2)}
              </div>
              <p className="text-xs text-muted-foreground">{paidInvoices.length} invoices</p>
            </CardContent>
          </Card>
        </div>

        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-6">
          <TabsList>
            <TabsTrigger value="unpaid" data-testid="tab-unpaid">
              <Clock className="w-4 h-4 mr-2" />
              Unpaid ({unpaidInvoices.length})
            </TabsTrigger>
            <TabsTrigger value="overdue" data-testid="tab-overdue">
              <AlertCircle className="w-4 h-4 mr-2" />
              Overdue ({overdueInvoices.length})
            </TabsTrigger>
            <TabsTrigger value="paid" data-testid="tab-paid">
              <Check className="w-4 h-4 mr-2" />
              Paid ({paidInvoices.length})
            </TabsTrigger>
            <TabsTrigger value="all" data-testid="tab-all">
              <FileText className="w-4 h-4 mr-2" />
              All ({sortedOrders.length})
            </TabsTrigger>
          </TabsList>

          {ordersLoading ? (
            <div className="flex items-center justify-center py-12 gap-2">
              <Loader2 className="w-6 h-6 animate-spin" />
              <span className="text-muted-foreground">Loading invoices...</span>
            </div>
          ) : (
            <>
              <TabsContent value="unpaid">
                {unpaidInvoices.length === 0 ? (
                  <Card>
                    <CardContent className="py-12 text-center">
                      <p className="text-muted-foreground" data-testid="text-no-unpaid">
                        {customerId ? (sortedOrders.length === 0 ? `No invoices for ${who}.` : `No unpaid invoices for ${who}.`) : "All invoices are paid!"}
                      </p>
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{sortHeader('number', 'Invoice #')}</TableHead>
                          <TableHead>Customer</TableHead>
                          <TableHead>Order Date</TableHead>
                          <TableHead>Delivery</TableHead>
                          <TableHead>{sortHeader('due', 'Due Date')}</TableHead>
                          <TableHead className="text-right">Amount</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Sent</TableHead>
                          <TableHead>Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {unpaidInvoices.map(renderInvoiceRow)}
                      </TableBody>
                    </Table>
                  </Card>
                )}
              </TabsContent>

              <TabsContent value="overdue">
                {overdueInvoices.length === 0 ? (
                  <Card>
                    <CardContent className="py-12 text-center">
                      <p className="text-muted-foreground" data-testid="text-no-overdue">
                        {customerId ? `No overdue invoices for ${who}.` : "No overdue invoices!"}
                      </p>
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{sortHeader('number', 'Invoice #')}</TableHead>
                          <TableHead>Customer</TableHead>
                          <TableHead>Order Date</TableHead>
                          <TableHead>Delivery</TableHead>
                          <TableHead>{sortHeader('due', 'Due Date')}</TableHead>
                          <TableHead className="text-right">Amount</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Sent</TableHead>
                          <TableHead>Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {overdueInvoices.map(renderInvoiceRow)}
                      </TableBody>
                    </Table>
                  </Card>
                )}
              </TabsContent>

              <TabsContent value="paid">
                {paidInvoices.length === 0 ? (
                  <Card>
                    <CardContent className="py-12 text-center">
                      <p className="text-muted-foreground" data-testid="text-no-paid">
                        {customerId ? `No paid invoices for ${who} yet.` : "No paid invoices yet"}
                      </p>
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{sortHeader('number', 'Invoice #')}</TableHead>
                          <TableHead>Customer</TableHead>
                          <TableHead>Order Date</TableHead>
                          <TableHead>Delivery</TableHead>
                          <TableHead>{sortHeader('due', 'Due Date')}</TableHead>
                          <TableHead className="text-right">Amount</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Sent</TableHead>
                          <TableHead>Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {paidInvoices.map(renderInvoiceRow)}
                      </TableBody>
                    </Table>
                  </Card>
                )}
              </TabsContent>

              <TabsContent value="all">
                {sortedOrders.length === 0 ? (
                  <Card>
                    <CardContent className="py-12 text-center">
                      <p className="text-muted-foreground" data-testid="text-no-invoices">{customerId ? `No invoices for ${who}.` : "No invoices found"}</p>
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{sortHeader('number', 'Invoice #')}</TableHead>
                          <TableHead>Customer</TableHead>
                          <TableHead>Order Date</TableHead>
                          <TableHead>Delivery</TableHead>
                          <TableHead>{sortHeader('due', 'Due Date')}</TableHead>
                          <TableHead className="text-right">Amount</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Sent</TableHead>
                          <TableHead>Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {sortedOrders.map(renderInvoiceRow)}
                      </TableBody>
                    </Table>
                  </Card>
                )}
              </TabsContent>
            </>
          )}
        </Tabs>
        </>
        )}
      </div>

      {/* Mark as Paid Dialog */}
      <Dialog open={markPaidDialogOpen} onOpenChange={setMarkPaidDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Mark Invoice as Paid</DialogTitle>
            <DialogDescription>
              Are you sure you want to mark this invoice as paid? This action records the current date as the payment date.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMarkPaidDialogOpen(false)}>
              Cancel
            </Button>
            <Button 
              onClick={confirmMarkPaid} 
              disabled={markPaidMutation.isPending}
              data-testid="button-confirm-mark-paid"
            >
              {markPaidMutation.isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Marking...
                </>
              ) : (
                <>
                  <Check className="mr-2 h-4 w-4" />
                  Mark as Paid
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Send Invoice Dialog with Due Date */}
      <Dialog open={sendInvoiceDialogOpen} onOpenChange={setSendInvoiceDialogOpen}>
        <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Send Invoice</DialogTitle>
            <DialogDescription>
              {selectedOrderId && orders.find(o => o.id === selectedOrderId)?.dueDate
                ? "Send the invoice email to the customer."
                : "Set the payment due date and send the invoice email to the customer."}
            </DialogDescription>
          </DialogHeader>
          {selectedOrderId && !orders.find(o => o.id === selectedOrderId)?.dueDate && (
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label>Payment Due Date</Label>
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      className="w-full justify-start text-left font-normal"
                      data-testid="button-select-due-date"
                    >
                      <CalendarIcon className="mr-2 h-4 w-4" />
                      {dueDate ? format(dueDate, "PPP") : "Select due date"}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="start">
                    <Calendar
                      mode="single"
                      selected={dueDate}
                      onSelect={setDueDate}
                      disabled={(date) => date < new Date()}
                      initialFocus
                    />
                  </PopoverContent>
                </Popover>
                <p className="text-xs text-muted-foreground">
                  Default is 30 days from today. You can adjust as needed.
                </p>
              </div>
            </div>
          )}
          {selectedOrderId && orders.find(o => o.id === selectedOrderId)?.dueDate && (
            <div className="py-4">
              <p className="text-sm text-muted-foreground">
                Due date: <span className="font-medium text-foreground">{dueDayInWords(orders.find(o => o.id === selectedOrderId)!.dueDate, "MMMM d, yyyy")}</span>
              </p>
            </div>
          )}
          <div className="space-y-3 pb-2">
            <div className="space-y-1.5">
              <Label htmlFor="send-to">To</Label>
              {/* Locked until the defaults arrive, so a correction typed early can't be
                  overwritten by the first preview's response. */}
              <Input id="send-to" value={sendTo} onChange={(e) => setSendTo(e.target.value)} placeholder="Separate several with commas" disabled={previewBusy && previewHtml === null} data-testid="input-send-to" />
              {sendNote && !sendTo.trim() && (
                <p className="text-xs text-destructive" data-testid="text-send-note">{sendNote}</p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="send-subject">Subject</Label>
              <Input id="send-subject" value={sendSubject} onChange={(e) => setSendSubject(e.target.value)} data-testid="input-send-subject" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="send-message">Email text (optional)</Label>
              <Textarea id="send-message" rows={2} value={sendMessage} onChange={(e) => setSendMessage(e.target.value)} placeholder="Shown at the top of the email" data-testid="input-send-message" />
            </div>
            <div className="flex items-center justify-between">
              <Label className="text-sm text-muted-foreground">Preview</Label>
              <Button variant="outline" size="sm" disabled={previewBusy || !selectedOrderId}
                onClick={() => selectedOrderId && fetchPreview(selectedOrderId, { to: sendTo, subject: sendSubject, message: sendMessage, dueDateValue: dueDate })}
                data-testid="button-update-preview">
                {previewBusy ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : null}
                Update preview
              </Button>
            </div>
            {previewHtml ? (
              <iframe title="Email preview" srcDoc={previewHtml} sandbox="" className="w-full h-80 rounded-md border bg-white" data-testid="iframe-email-preview" />
            ) : (
              <div className="h-24 rounded-md border flex items-center justify-center text-sm text-muted-foreground">
                {previewBusy ? "Building preview…" : "Click Update preview to see the full email"}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSendInvoiceDialogOpen(false)}>
              Cancel
            </Button>
            <Button 
              onClick={confirmSendInvoice} 
              disabled={sendInvoiceMutation.isPending || !dueDate || !sendTo.trim()}
              data-testid="button-confirm-send-invoice"
            >
              {sendInvoiceMutation.isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Sending...
                </>
              ) : (
                <>
                  <Mail className="mr-2 h-4 w-4" />
                  Send Invoice
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Set Due Date Dialog (without sending) */}
      <Dialog open={setDueDateDialogOpen} onOpenChange={setSetDueDateDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Set Due Date</DialogTitle>
            <DialogDescription>
              Set the payment due date for this invoice without sending an email.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label>Payment Due Date</Label>
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    variant="outline"
                    className="w-full justify-start text-left font-normal"
                    data-testid="button-select-due-date-only"
                  >
                    <CalendarIcon className="mr-2 h-4 w-4" />
                    {dueDate ? format(dueDate, "PPP") : "Select due date"}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0" align="start">
                  <Calendar
                    mode="single"
                    selected={dueDate}
                    onSelect={setDueDate}
                    disabled={(date) => date < new Date()}
                    initialFocus
                  />
                </PopoverContent>
              </Popover>
              <p className="text-xs text-muted-foreground">
                This will update the due date without sending the invoice email.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSetDueDateDialogOpen(false)}>
              Cancel
            </Button>
            <Button 
              onClick={confirmSetDueDate} 
              disabled={setDueDateMutation.isPending || !dueDate}
              data-testid="button-confirm-set-due-date"
            >
              {setDueDateMutation.isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                <>
                  <CalendarIcon className="mr-2 h-4 w-4" />
                  Set Due Date
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </StaffLayout>
  );
}
