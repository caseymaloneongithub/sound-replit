import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Pagination, PaginationContent, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious, PaginationEllipsis } from "@/components/ui/pagination";
import { Loader2, XCircle, ArrowUpDown, DollarSign, ChevronDown, ChevronRight, HandCoins, Pencil, Mail, Trash2, Plus, SearchCheck } from "lucide-react";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { cancelledNotRefundedToast, cancelWithRefundErrorToast, checkRefundToast, refundErrorToast } from "@/lib/refund-errors";
import { flavorOptionLabel } from "@/lib/flavor-display";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { KegDepositsPanel } from "@/components/staff/keg-deposits-panel";
import type { RetailOrder } from "@shared/schema";
import { RetailCustomerLink } from "@/components/customers/customer-link";
import { RETAIL_DELIVERY, dayInWords, deliveryAddressFull, readDeliveryRecord, retailScheduledDay } from "@shared/retail-delivery";

interface OrderItem {
  id: string;
  quantity: number;
  unitPrice: string;
  productName: string;
  flavorName: string | null;
  unitDescription: string;
  retailProductId: string;
  selectedFlavorId: string | null;
  notes: string | null;
}

type EditorProduct = {
  id: string;
  productName: string;
  /** Legacy per-flavor products carry no productName; the flavor names them. */
  flavor?: { name: string } | null;
  price: string;
  deposit?: string | null;
  isActive: boolean;
  productType: string;
  unitDescription: string;
  allowSplit?: boolean;
  flavors?: Array<{ id: string; name: string; isActive: boolean }>;
};

interface RetailOrderWithItems extends RetailOrder {
  items: OrderItem[];
  /** What the customer has paid so far, net of refunds (server-computed). */
  amountPaid: string;
  /** The total less any deposit already handed back (server-computed). */
  amountOwed: string;
  /** Lines on BOTH item tables — legacy lines aren't listed but still count. */
  lineCount: number;
  /**
   * On a cancelled order only, and only when there is some: what was taken for it and has
   * not been refunded or paid back since (server/cancelled-order-money.ts).
   */
  notRefunded?: string;
  /**
   * On an order that reads Overpaid only, and only when there is some: what Stripe shows
   * refunded on it outside the app, which the order's paid amount has not taken in. Shown
   * where money is recorded as paid back, so that refund isn't recorded a second time.
   */
  refundedInStripe?: string;
  /**
   * On a cancelled order only: it was cancelled with a refund, and whether the refund was
   * made never reached the order's record. The order is held as it is until "Check refund"
   * has asked Stripe (server/cancel-money-lock.ts), so that is offered in place of
   * "Record as paid back".
   */
  refundUnconfirmed?: boolean;
}

/** What an order that isn't cancelled shows as overpaid: what it has been paid, less what it owes. */
const overpaidOn = (o: RetailOrderWithItems) =>
  Math.max(0, Number((Number(o.amountPaid ?? 0) - Number(o.amountOwed ?? o.totalAmount)).toFixed(2)));
/** What can be recorded as paid back on an order: a cancelled order's money still held, or what any other shows as overpaid. */
const canBePaidBack = (o: RetailOrderWithItems) => (o.status === 'cancelled' ? Number(o.notRefunded ?? 0) : overpaidOn(o));

const isOpenStatus = (s: string) => s === 'pending' || s === 'ready_for_pickup' || s === 'packed';
const invalidateOrders = () => queryClient.invalidateQueries({ predicate: q => String(q.queryKey[0]).startsWith('/api/retail/orders') });
/** A status change or cancellation moves an order on or off the Keg Deposits tab. */
const invalidateDeposits = () => queryClient.invalidateQueries({ predicate: q => String(q.queryKey[0]).startsWith('/api/retail/orders/deposits') });

const PAGE_SIZE = 25;

const STATUSES = ['pending', 'ready_for_pickup', 'packed', 'fulfilled', 'cancelled'] as const;

function getStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return 'Pending';
    case 'ready_for_pickup': return 'Ready for Pickup';
    case 'packed': return 'Packed (ships Monday)';
    case 'fulfilled': return 'Fulfilled';
    case 'cancelled': return 'Cancelled';
    default: return status;
  }
}

/**
 * A status as the status box words it: an order that ships is Shipped, not Fulfilled,
 * and one driven to the customer (owner, 2026-12-22) is Delivered.
 */
function statusOptionLabel(status: string, ships: boolean, delivers = false): string {
  switch (status) {
    case 'pending': return 'Pending';
    case 'ready_for_pickup': return delivers ? 'Ready' : 'Ready for Pickup';
    case 'packed': return 'Packed';
    case 'fulfilled': return ships ? 'Shipped' : delivers ? 'Delivered' : 'Fulfilled';
    case 'cancelled': return 'Cancelled';
    default: return status;
  }
}

/**
 * Where a staff login may move an order: on to ready for pickup, or packed when it ships,
 * and then to fulfilled. Never back and never cancelled (owner, 2026-12-10; the server
 * refuses the rest). Shipped is an admin's as well, since it buys the label. An order on
 * a delivery day has one move, to delivered: it is never ready for pickup.
 */
const STAFF_STEP: Record<string, number> = { pending: 0, ready_for_pickup: 1, packed: 1, fulfilled: 2 };
function staffMoves(status: string, ships: boolean, delivers = false): string[] {
  if (!(status in STAFF_STEP)) return [];
  return (ships ? ['packed'] : delivers ? ['fulfilled'] : ['ready_for_pickup', 'fulfilled']).filter((to) => STAFF_STEP[to] > STAFF_STEP[status]);
}

function getPageNumbers(currentPage: number, totalPages: number): (number | 'ellipsis')[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const pages: (number | 'ellipsis')[] = [1];

  if (currentPage > 3) {
    pages.push('ellipsis');
  }

  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);

  for (let i = start; i <= end; i++) {
    pages.push(i);
  }

  if (currentPage < totalPages - 2) {
    pages.push('ellipsis');
  }

  pages.push(totalPages);
  return pages;
}

export default function RetailOrders() {
  const { toast } = useToast();
  // A staff login has this page too (owner, 2026-12-14): it sees every order and the keg
  // deposits, moves an order forward and emails a receipt. What moves money or changes
  // what an order is worth is an admin's (owner, 2026-12-10: "I don't want staff doing
  // anything with money"): refunds, cancelling, returning a deposit, the items, the label.
  const { user } = useAuth();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const [activeTab, setActiveTab] = useState('pending');
  const [expandedOrders, setExpandedOrders] = useState<Set<string>>(new Set());
  // The order whose money is being recorded as paid back outside Stripe: a cancelled order's
  // payment, or what an open one shows as overpaid (RecordPaidBackDialog).
  const [payingBack, setPayingBack] = useState<RetailOrderWithItems | null>(null);
  const [tabPages, setTabPages] = useState<Record<string, number>>({
    pending: 1,
    ready_for_pickup: 1,
    fulfilled: 1,
    cancelled: 1,
  });
  const [sortOrders, setSortOrders] = useState<Record<string, 'asc' | 'desc'>>({
    pending: 'asc',
    ready_for_pickup: 'desc',
    fulfilled: 'desc',
    cancelled: 'desc',
  });

  // The Keg Deposits tab lists by deposit, not by status (KegDepositsPanel).
  const isDepositsTab = activeTab === 'keg_deposits';
  const currentPage = tabPages[activeTab] || 1;
  const offset = (currentPage - 1) * PAGE_SIZE;

  // Fetch order counts for all tab badges
  const { data: orderCounts } = useQuery<Record<string, number>>({
    queryKey: ['/api/retail/orders/counts'],
  });

  // Fetch orders for the active tab with pagination
  const { data: ordersData, isLoading } = useQuery<{ orders: RetailOrderWithItems[]; total: number }>({
    queryKey: [`/api/retail/orders?status=${activeTab}&limit=${PAGE_SIZE}&offset=${offset}`],
    enabled: !isDepositsTab,
  });

  // Product catalog for the open-order item editor (flavor/split pickers), an admin's.
  const { data: editorProducts = [] } = useQuery<EditorProduct[]>({
    queryKey: ['/api/retail-products'],
    enabled: isAdmin,
  });

  const orders = ordersData?.orders ?? [];
  const totalOrders = ordersData?.total ?? 0;
  const totalPages = Math.ceil(totalOrders / PAGE_SIZE);

  const setPage = (page: number) => {
    setTabPages(prev => ({ ...prev, [activeTab]: page }));
    setExpandedOrders(new Set());
  };

  const updateOrderStatusMutation = useMutation({
    mutationFn: async ({ orderId, status, ship }: { orderId: string; status: string; ship?: boolean }) => {
      // A shipped order is marked Shipped by buying its label(s) — the shipping
      // route does that and sets fulfilled; the bare status route refuses it.
      if (ship && status === 'fulfilled') {
        return await apiRequest('POST', `/api/staff/shipping/orders/${orderId}/labels`, {});
      }
      return await apiRequest('PATCH', `/api/retail/orders/${orderId}/status`, { status });
    },
    onSuccess: (data: any, { status }) => {
      queryClient.invalidateQueries({ queryKey: ['/api/retail/orders/counts'] });
      invalidateDeposits();
      // Invalidate all tab queries since status change moves orders between tabs
      STATUSES.forEach(s => {
        queryClient.invalidateQueries({
          predicate: (query) => {
            const key = query.queryKey[0];
            return typeof key === 'string' && key.startsWith(`/api/retail/orders?status=${s}`);
          },
        });
      });
      // Cancelling here refunds nothing. Where the order was paid for, say so: "Order
      // updated" over a cancelled order reads as if the money had gone back.
      const notRefunded = status === 'cancelled' ? Number(data?.notRefunded ?? 0) : 0;
      if (notRefunded > 0) {
        toast(cancelledNotRefundedToast(notRefunded));
        return;
      }
      toast({
        title: "Order updated",
        description: "Retail order status has been updated successfully",
      });
    },
    onError: (error: any) => {
      // The order may have changed since the list loaded (put on a delivery day, say,
      // where Ready for Pickup no longer applies): show it as it stands now.
      invalidateOrders();
      toast({
        title: "Error",
        description: apiErrorMessage(error, "Failed to update order status"),
        variant: "destructive",
      });
    },
  });

  const refreshAfterCancel = () => {
    queryClient.invalidateQueries({ queryKey: ['/api/retail/orders/counts'] });
    invalidateDeposits();
    STATUSES.forEach(s => {
      queryClient.invalidateQueries({
        predicate: (query) => {
          const key = query.queryKey[0];
          return typeof key === 'string' && key.startsWith(`/api/retail/orders?status=${s}`);
        },
      });
    });
  };

  const cancelOrderWithRefundMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest('POST', `/api/retail/orders/${orderId}/cancel-with-refund`);
    },
    onSuccess: (data: any) => {
      refreshAfterCancel();
      toast({
        title: "Order cancelled",
        // The server says how much went to the card: a keg deposit already handed back
        // in cash is left out of the refund.
        description: data?.message || "Order has been cancelled and refund has been processed",
      });
    },
    onError: (error: unknown) => {
      // The order may be cancelled with its refund not made: show it as it is.
      refreshAfterCancel();
      // Whether the order was cancelled, how its refund stands and what to do next
      // (cancelWithRefundErrorToast). The server keeps the same as an alert in Site Events.
      toast({ ...cancelWithRefundErrorToast(error), variant: "destructive" });
    },
  });

  // How a cancellation's unconfirmed refund stands at Stripe. The server's sentence says
  // what it found and what, if anything, is left to do; the order is shown as it is now.
  const checkRefundMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest('POST', `/api/retail/orders/${orderId}/cancel-refund/check`);
    },
    onSuccess: (data: any) => {
      refreshAfterCancel();
      toast(checkRefundToast(data));
    },
    onError: (error: unknown) => {
      refreshAfterCancel();
      toast({
        title: "Refund not checked",
        description: apiErrorMessage(error, "The refund couldn't be checked just now, and the order is as it was. Try again in a moment."),
        variant: "destructive",
      });
    },
  });

  const sendReceiptMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest('POST', `/api/retail/orders/${orderId}/send-receipt`);
    },
    onSuccess: (data: any) => {
      toast({ title: "Receipt sent", description: `Emailed to ${data.sentTo}` });
    },
    onError: (error: any) => {
      toast({ title: "Couldn't send receipt", description: error.message, variant: "destructive" });
    },
  });

  const refundDepositMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest('POST', `/api/retail/orders/${orderId}/refund-deposit`);
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({
        predicate: (query) => {
          const key = query.queryKey[0];
          return typeof key === 'string' && key.startsWith('/api/retail/orders');
        },
      });
      // The server may have completed an EARLIER refund (of either kind) that
      // hadn't been recorded, rather than the one asked for — say which.
      toast({
        title: data?.reconciled
          ? `Earlier ${data.kind === 'deposit' ? 'deposit' : 'overpayment'} refund completed`
          : "Deposit refunded",
        description: data?.message || `Deposit of $${Number(data?.amount ?? 0).toFixed(2)} has been refunded successfully`,
      });
    },
    onError: (error: unknown) => {
      // The order may have changed even so: a refund Stripe failed leaves a note on it.
      queryClient.invalidateQueries({
        predicate: (query) => {
          const key = query.queryKey[0];
          return typeof key === 'string' && key.startsWith('/api/retail/orders');
        },
      });
      // The server's own sentence, or that the refund wasn't confirmed (refundErrorToast).
      toast({ ...refundErrorToast(error), variant: "destructive" });
    },
  });

  const toggleSort = (status: string) => {
    setSortOrders(prev => ({
      ...prev,
      [status]: prev[status] === 'asc' ? 'desc' : 'asc',
    }));
  };

  const toggleExpand = (orderId: string) => {
    setExpandedOrders(prev => {
      const next = new Set(prev);
      if (next.has(orderId)) {
        next.delete(orderId);
      } else {
        next.add(orderId);
      }
      return next;
    });
  };

  const getSortedOrders = () => {
    const sortOrder = sortOrders[activeTab] || 'desc';
    return [...orders].sort((a, b) => {
      const dateA = new Date(a.orderDate).getTime();
      const dateB = new Date(b.orderDate).getTime();
      return sortOrder === 'asc' ? dateA - dateB : dateB - dateA;
    });
  };

  const renderOrdersTable = () => {
    const sortedOrders = getSortedOrders();
    const sortOrder = sortOrders[activeTab] || 'desc';
    const status = activeTab;

    if (sortedOrders.length === 0 && !isLoading) {
      return (
        <Card>
          <CardContent className="py-12 text-center">
            <p className="text-muted-foreground">No {getStatusLabel(status).toLowerCase()} orders found</p>
          </CardContent>
        </Card>
      );
    }

    const consolidatedItems = (status === 'pending' || status === 'ready_for_pickup') ? (() => {
      const itemMap: Record<string, { productName: string; unitDescription: string; quantity: number }> = {};

      sortedOrders.forEach(order => {
        order.items?.forEach(item => {
          const key = `${item.productName}-${item.unitDescription}`;
          if (!itemMap[key]) {
            itemMap[key] = {
              productName: item.productName,
              unitDescription: item.unitDescription,
              quantity: 0,
            };
          }
          itemMap[key].quantity += item.quantity;
        });
      });

      return Object.values(itemMap).sort((a, b) => a.productName.localeCompare(b.productName));
    })() : [];

    const summaryTitle = status === 'pending' ? 'Items to Prepare' : 'Items Packaged';

    return (
      <div className="space-y-4">
        {(status === 'pending' || status === 'ready_for_pickup') && consolidatedItems.length > 0 && (
          <Card data-testid={`card-items-summary-${status}`}>
            <CardContent className="pt-6">
              <div className="flex items-center justify-between gap-2 mb-4 flex-wrap">
                <h3 className="font-semibold text-lg flex items-center gap-2">
                  {summaryTitle}
                  {totalPages > 1 && (
                    <span className="text-sm font-normal text-muted-foreground">(this page)</span>
                  )}
                </h3>
                <Badge variant="secondary" data-testid={`badge-item-count-${status}`}>
                  {consolidatedItems.length} {consolidatedItems.length === 1 ? 'product' : 'products'}
                </Badge>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {consolidatedItems.map((item, index) => (
                  <div
                    key={index}
                    className="flex justify-between items-center bg-muted/50 rounded-md px-3 py-2"
                    data-testid={`summary-item-${status}-${index}`}
                  >
                    <div className="flex-1">
                      <span className="font-medium">{item.productName}</span>
                      {item.unitDescription && (
                        <span className="text-muted-foreground text-sm ml-1">
                          ({item.unitDescription})
                        </span>
                      )}
                    </div>
                    <Badge variant="default" className="ml-2">
                      {item.quantity}
                    </Badge>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}

        <div className="flex justify-between items-center">
          <span className="text-sm text-muted-foreground">
            {totalOrders} {totalOrders === 1 ? 'order' : 'orders'}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => toggleSort(status)}
            data-testid={`button-sort-${status}`}
          >
            <ArrowUpDown className="w-4 h-4 mr-2" />
            {sortOrder === 'asc' ? 'Oldest to Newest' : 'Newest to Oldest'}
          </Button>
        </div>

        <Card>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10"></TableHead>
                  <TableHead>Order #</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedOrders.map((order) => {
                  const isExpanded = expandedOrders.has(order.id);
                  return (
                    <Collapsible key={order.id} open={isExpanded} onOpenChange={() => toggleExpand(order.id)} asChild>
                      <>
                        <TableRow
                          className="cursor-pointer hover-elevate"
                          data-testid={`row-retail-order-${order.id}`}
                        >
                          <TableCell>
                            <CollapsibleTrigger asChild>
                              <Button variant="ghost" size="icon" className="h-5 w-5" data-testid={`button-expand-${order.id}`}>
                                {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                              </Button>
                            </CollapsibleTrigger>
                          </TableCell>
                          <TableCell className="font-medium" data-testid={`text-order-number-${order.id}`}>
                            #{order.orderNumber}
                          </TableCell>
                          <TableCell data-testid={`text-customer-name-${order.id}`}>
                            <RetailCustomerLink userId={order.userId} email={order.customerEmail}>{order.customerName}</RetailCustomerLink>
                          </TableCell>
                          <TableCell>
                            <div className="text-sm">
                              <div data-testid={`text-customer-email-${order.id}`}>{order.customerEmail}</div>
                              <div className="text-muted-foreground" data-testid={`text-customer-phone-${order.id}`}>{order.customerPhone}</div>
                              {order.fulfillmentMethod === 'ship' && (
                                <div className="mt-1 text-xs text-muted-foreground" data-testid={`text-ship-to-${order.id}`}>
                                  <span className="font-medium text-foreground">Ships to</span> {[order.shipAddress1, order.shipAddress2].filter(Boolean).join(', ')}, {order.shipCity}, {order.shipState} {order.shipZip}
                                  {Array.isArray(order.shippingLabels) && (order.shippingLabels as any[]).filter((l: any) => l.trackingNumber).length > 0 && (
                                    <span> · {(order.shippingLabels as any[]).filter((l: any) => l.trackingNumber).map((l: any, i: number) => l.trackingUrl
                                      ? <a key={i} href={l.trackingUrl} target="_blank" rel="noreferrer" className="underline">{l.trackingNumber}</a>
                                      : <span key={i}>{l.trackingNumber}</span>).reduce((acc: any[], el: any, i: number) => i === 0 ? [el] : [...acc, ', ', el], [])}</span>
                                  )}
                                </div>
                              )}
                              {order.fulfillmentMethod === RETAIL_DELIVERY && (() => {
                                const day = retailScheduledDay(order.pickupDate);
                                const driverNotes = readDeliveryRecord(order.shippingQuote)?.notes;
                                return (
                                  <div className="mt-1 text-xs text-muted-foreground" data-testid={`text-deliver-to-${order.id}`}>
                                    <span className="font-medium text-foreground">Delivery{day ? ` ${dayInWords(day)}` : ""}</span>{" "}
                                    to {deliveryAddressFull({ address1: order.shipAddress1 ?? "", address2: order.shipAddress2, city: order.shipCity ?? "", state: order.shipState ?? "", zip: order.shipZip ?? "" })}
                                    {driverNotes && <span className="block">Driver: {driverNotes}</span>}
                                  </div>
                                );
                              })()}
                            </div>
                          </TableCell>
                          <TableCell data-testid={`text-order-date-${order.id}`}>
                            {new Date(order.orderDate).toLocaleDateString()}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="font-semibold" data-testid={`text-order-total-${order.id}`}>
                              ${Number(order.totalAmount).toFixed(2)}
                            </div>
                            {Number(order.depositAmount || 0) > 0 && (
                              <div className="text-xs text-muted-foreground">
                                Dep: ${Number(order.depositAmount).toFixed(2)}
                                {order.depositRefundedAt && (
                                  <span className="text-green-600 dark:text-green-400"> (Ref)</span>
                                )}
                              </div>
                            )}
                            {order.refundUnconfirmed ? (
                              <div className="text-xs font-medium text-cedar whitespace-nowrap" data-testid={`text-refund-unconfirmed-${order.id}`}>
                                Refund not confirmed
                              </div>
                            ) : order.notRefunded && (
                              <div className="text-xs font-medium text-cedar whitespace-nowrap" data-testid={`text-not-refunded-${order.id}`}>
                                ${Number(order.notRefunded).toFixed(2)} not refunded
                              </div>
                            )}
                          </TableCell>
                          <TableCell>
                            {(() => {
                              const ships = order.fulfillmentMethod === 'ship';
                              const delivers = order.fulfillmentMethod === RETAIL_DELIVERY;
                              // For an admin any status can move to any other (owner, 2026-10-22).
                              // Leaving Fulfilled gives the stock back and re-fulfilling takes it
                              // again, by the ledger, so nothing here needs to be final. A staff
                              // login is offered only the moves it may make (staffMoves).
                              // An order on a delivery day is never made ready for pickup: the
                              // step it stood at when it was put on the day is shown, not offered.
                              const midStep = delivers
                                ? (order.status === 'ready_for_pickup' || order.status === 'packed' ? [order.status] : [])
                                : [ships ? 'packed' : 'ready_for_pickup'];
                              const options = isAdmin
                                ? ['pending', ...midStep, 'fulfilled', 'cancelled']
                                : [order.status, ...staffMoves(order.status, ships, delivers)];
                              if (!isAdmin && options.length === 1) {
                                return (
                                  <span className="inline-flex h-8 items-center text-sm text-muted-foreground" data-testid={`text-retail-order-status-${order.id}`}>
                                    {statusOptionLabel(order.status, ships, delivers)}
                                  </span>
                                );
                              }
                              return (
                                <Select
                                  value={order.status}
                                  onValueChange={(newStatus) =>
                                    updateOrderStatusMutation.mutate({ orderId: order.id, status: newStatus, ship: ships })
                                  }
                                  disabled={updateOrderStatusMutation.isPending}
                                >
                                  <SelectTrigger className="w-[140px] h-8" data-testid={`select-retail-order-status-${order.id}`}>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {options.map((s) => (
                                      <SelectItem key={s} value={s} data-testid={`status-${s.replace(/_/g, '-')}`}>{statusOptionLabel(s, ships, delivers)}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              );
                            })()}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex gap-1 justify-end flex-wrap">
                              <Button
                                variant="outline"
                                size="sm"
                                title="Email the order receipt to the customer"
                                disabled={sendReceiptMutation.isPending}
                                onClick={() => {
                                  if (confirm(`Email the receipt for #${order.orderNumber} to ${order.customerEmail}?`)) {
                                    sendReceiptMutation.mutate(order.id);
                                  }
                                }}
                                data-testid={`button-send-receipt-${order.id}`}
                              >
                                <Mail className="w-3 h-3" />
                              </Button>
                              {isAdmin && Number(order.depositAmount || 0) > 0 && !order.depositRefundedAt && order.stripePaymentIntentId && (
                                <AlertDialog>
                                  <AlertDialogTrigger asChild>
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      disabled={refundDepositMutation.isPending}
                                      data-testid={`button-refund-deposit-${order.id}`}
                                    >
                                      <DollarSign className="w-3 h-3" />
                                    </Button>
                                  </AlertDialogTrigger>
                                  <AlertDialogContent>
                                    <AlertDialogHeader>
                                      <AlertDialogTitle>Refund Deposit?</AlertDialogTitle>
                                      <AlertDialogDescription>
                                        This will refund the deposit of ${Number(order.depositAmount).toFixed(2)} to the customer's payment method for order #{order.orderNumber}.
                                        This action cannot be undone.
                                      </AlertDialogDescription>
                                    </AlertDialogHeader>
                                    <AlertDialogFooter>
                                      <AlertDialogCancel data-testid="button-cancel-deposit-refund-dialog">Cancel</AlertDialogCancel>
                                      <AlertDialogAction
                                        onClick={() => refundDepositMutation.mutate(order.id)}
                                        data-testid="button-confirm-deposit-refund"
                                      >
                                        Confirm Refund
                                      </AlertDialogAction>
                                    </AlertDialogFooter>
                                  </AlertDialogContent>
                                </AlertDialog>
                              )}
                              {isAdmin && order.status !== 'cancelled' && order.status !== 'fulfilled' && order.stripePaymentIntentId && (
                                <AlertDialog>
                                  <AlertDialogTrigger asChild>
                                    <Button
                                      variant="destructive"
                                      size="sm"
                                      disabled={cancelOrderWithRefundMutation.isPending}
                                      data-testid={`button-cancel-order-${order.id}`}
                                    >
                                      <XCircle className="w-3 h-3" />
                                    </Button>
                                  </AlertDialogTrigger>
                                  <AlertDialogContent>
                                    <AlertDialogHeader>
                                      <AlertDialogTitle>Cancel Order with Refund?</AlertDialogTitle>
                                      <AlertDialogDescription>
                                        {Number(order.depositAmount || 0) > 0 && order.depositRefundedAt ? (
                                          <>
                                            This will cancel order #{order.orderNumber} and refund what is left of the payment to the customer's payment method.
                                            The ${Number(order.depositAmount).toFixed(2)} keg deposit is recorded as already returned: if it was handed back in cash, the refund leaves it out.
                                          </>
                                        ) : Number(order.amountPaid ?? 0) + 0.005 < Number(order.amountOwed ?? order.totalAmount) ? (
                                          // Paid less than it comes to: a balance still due, or an order cancelled
                                          // before, refunded or paid back in part, and opened again. The refund is
                                          // what is left of the payment, never "a full refund" of the total.
                                          <>
                                            This will cancel order #{order.orderNumber} and refund what is left of the payment to the customer's payment method.
                                            The order is recorded as paid ${Number(order.amountPaid ?? 0).toFixed(2)} of its ${Number(order.totalAmount).toFixed(2)}, so the refund is not the full ${Number(order.totalAmount).toFixed(2)}.
                                          </>
                                        ) : (
                                          <>This will cancel order #{order.orderNumber} and process a full refund of ${Number(order.totalAmount).toFixed(2)} to the customer's payment method.</>
                                        )}
                                        {" "}This action cannot be undone.
                                      </AlertDialogDescription>
                                    </AlertDialogHeader>
                                    <AlertDialogFooter>
                                      <AlertDialogCancel data-testid="button-cancel-refund-dialog">Cancel</AlertDialogCancel>
                                      <AlertDialogAction
                                        onClick={() => cancelOrderWithRefundMutation.mutate(order.id)}
                                        data-testid="button-confirm-refund"
                                      >
                                        Confirm Refund
                                      </AlertDialogAction>
                                    </AlertDialogFooter>
                                  </AlertDialogContent>
                                </AlertDialog>
                              )}
                              {/* Money on a cancelled order that went back outside Stripe is
                                  recorded here. Recording it is money, so an admin's. */}
                              {/* Cancelled with a refund that was never confirmed: nothing
                                  can be recorded as paid back until Stripe has been asked. */}
                              {isAdmin && order.refundUnconfirmed && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  title="Ask Stripe whether this order's refund was made"
                                  disabled={checkRefundMutation.isPending}
                                  onClick={() => checkRefundMutation.mutate(order.id)}
                                  data-testid={`button-check-refund-${order.id}`}
                                >
                                  {checkRefundMutation.isPending && checkRefundMutation.variables === order.id
                                    ? <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                                    : <SearchCheck className="w-3 h-3 mr-1" />}
                                  Check refund
                                </Button>
                              )}
                              {isAdmin && order.notRefunded && !order.refundUnconfirmed && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  title="Record that this money went back to the customer outside Stripe"
                                  onClick={() => setPayingBack(order)}
                                  data-testid={`button-record-paid-back-${order.id}`}
                                >
                                  <HandCoins className="w-3 h-3 mr-1" />
                                  Record as paid back
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                        <CollapsibleContent asChild>
                          <TableRow className="bg-muted/30">
                            <TableCell colSpan={8} className="p-0">
                              <div className="px-6 py-4">
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                  <div>
                                    <h4 className="text-sm font-medium mb-2">
                                      Order Items
                                    </h4>
                                    {order.items && order.items.length > 0 ? (
                                      <div className="space-y-1">
                                        {order.items.map((item) => (
                                          <OrderItemRow
                                            key={item.id}
                                            orderId={order.id}
                                            orderStatus={order.status}
                                            orderPaid={!!order.stripePaymentIntentId}
                                            mayEdit={isAdmin}
                                            canDelete={(order.lineCount ?? order.items.length) > 1}
                                            item={item}
                                            // Pre-consolidation lines (old per-flavor products,
                                            // absent from the active list) edit through the
                                            // multi-flavor product for the same unit.
                                            product={
                                              editorProducts.find(p => p.id === item.retailProductId && p.productType === 'multi-flavor')
                                              ?? editorProducts.find(p => p.productType === 'multi-flavor'
                                                && p.unitDescription.replace(/\s+/g, '').toLowerCase() === item.unitDescription.replace(/\s+/g, '').toLowerCase()
                                                && (p.flavors?.length ?? 0) > 0)
                                            }
                                          />
                                        ))}
                                      </div>
                                    ) : (
                                      <p className="text-sm text-muted-foreground">No items</p>
                                    )}
                                    {isAdmin && isOpenStatus(order.status) && (
                                      <AddItemRow orderId={order.id} products={editorProducts} />
                                    )}
                                  </div>
                                  <div>
                                    <h4 className="text-sm font-medium mb-2">Order Summary</h4>
                                    <div className="text-sm space-y-1 bg-background rounded-md px-3 py-2">
                                      <div className="flex justify-between">
                                        <span className="text-muted-foreground">Subtotal:</span>
                                        <span>${Number(order.subtotal).toFixed(2)}</span>
                                      </div>
                                      {Number(order.discountAmount || 0) > 0 && (
                                        <div className="flex justify-between" data-testid={`text-order-discount-${order.id}`}>
                                          <span className="text-muted-foreground">Discount{order.couponCode ? ` (${order.couponCode})` : ''}:</span>
                                          <span>-${Number(order.discountAmount).toFixed(2)}</span>
                                        </div>
                                      )}
                                      {Number(order.shippingAmount || 0) > 0 && (
                                        <div className="flex justify-between">
                                          <span className="text-muted-foreground">Shipping:</span>
                                          <span>${Number(order.shippingAmount).toFixed(2)}</span>
                                        </div>
                                      )}
                                      <div className="flex justify-between">
                                        <span className="text-muted-foreground">Tax:</span>
                                        <span>${Number(order.taxAmount).toFixed(2)}</span>
                                      </div>
                                      {Number(order.depositAmount || 0) > 0 && (
                                        <div className="flex justify-between">
                                          <span className="text-muted-foreground">Deposit:</span>
                                          <span>
                                            ${Number(order.depositAmount).toFixed(2)}
                                            {order.depositRefundedAt && (
                                              <span className="text-green-600 dark:text-green-400 ml-1">(Refunded)</span>
                                            )}
                                          </span>
                                        </div>
                                      )}
                                      <div className="flex justify-between font-semibold border-t pt-1 mt-1">
                                        <span>Total:</span>
                                        <span>${Number(order.totalAmount).toFixed(2)}</span>
                                      </div>
                                      <PaymentBalance order={order} canRefund={isAdmin} onRecordPaidBack={() => setPayingBack(order)} />
                                      {order.refundUnconfirmed ? (
                                        <div className="pt-1 space-y-0.5" data-testid={`summary-refund-unconfirmed-${order.id}`}>
                                          <div className="flex justify-between font-medium text-cedar">
                                            <span>Refund not confirmed</span>
                                            {order.notRefunded && <span>${Number(order.notRefunded).toFixed(2)}</span>}
                                          </div>
                                          <p className="text-xs text-muted-foreground">
                                            This order was cancelled with a refund, and the site never heard whether it was made. Check refund asks Stripe. Until then the order can't be changed and nothing can be recorded as paid back.
                                          </p>
                                        </div>
                                      ) : order.notRefunded && (
                                        <div className="pt-1 space-y-0.5" data-testid={`summary-not-refunded-${order.id}`}>
                                          <div className="flex justify-between font-medium text-cedar">
                                            <span>Not refunded</span>
                                            <span>${Number(order.notRefunded).toFixed(2)}</span>
                                          </div>
                                          <p className="text-xs text-muted-foreground">
                                            Taken for this order, and not refunded or paid back since it was cancelled.
                                          </p>
                                        </div>
                                      )}
                                      {order.fulfilledAt && (
                                        <div className="text-xs text-muted-foreground pt-2 border-t mt-2">
                                          Fulfilled: {new Date(order.fulfilledAt).toLocaleString()}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </TableCell>
                          </TableRow>
                        </CollapsibleContent>
                      </>
                    </Collapsible>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </Card>

        {totalPages > 1 && (
          <Pagination>
            <PaginationContent>
              <PaginationItem>
                <PaginationPrevious
                  onClick={() => setPage(Math.max(1, currentPage - 1))}
                  className={currentPage <= 1 ? 'pointer-events-none opacity-50' : 'cursor-pointer'}
                />
              </PaginationItem>
              {getPageNumbers(currentPage, totalPages).map((pageNum, i) =>
                pageNum === 'ellipsis' ? (
                  <PaginationItem key={`ellipsis-${i}`}>
                    <PaginationEllipsis />
                  </PaginationItem>
                ) : (
                  <PaginationItem key={pageNum}>
                    <PaginationLink
                      isActive={pageNum === currentPage}
                      onClick={() => setPage(pageNum)}
                      className="cursor-pointer"
                    >
                      {pageNum}
                    </PaginationLink>
                  </PaginationItem>
                )
              )}
              <PaginationItem>
                <PaginationNext
                  onClick={() => setPage(Math.min(totalPages, currentPage + 1))}
                  className={currentPage >= totalPages ? 'pointer-events-none opacity-50' : 'cursor-pointer'}
                />
              </PaginationItem>
            </PaginationContent>
          </Pagination>
        )}
      </div>
    );
  };

  const handleTabChange = (tab: string) => {
    setActiveTab(tab);
    setExpandedOrders(new Set());
  };

  return (
    <StaffLayout>
      {/* Sized by the screen, not by its widest table: the tables scroll inside their
          cards and the tabs wrap, where on a phone the whole page used to scroll sideways. */}
      <div className="max-w-7xl mx-auto px-6 py-12 [contain:inline-size]">
        <div className="mb-8">
          <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: 'var(--font-heading)' }}>
            Retail Orders
          </h1>
          <p className="text-muted-foreground">
            View and manage retail customer orders
          </p>
        </div>

        <Tabs value={activeTab} onValueChange={handleTabChange} data-testid="tabs-retail-orders">
          <TabsList className="mb-6 h-auto flex-wrap justify-start">
            <TabsTrigger value="pending" data-testid="tab-pending">
              Pending
              {(orderCounts?.pending ?? 0) > 0 && (
                <Badge variant="secondary" className="ml-2">
                  {orderCounts!.pending}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="ready_for_pickup" data-testid="tab-ready-for-pickup">
              Ready for Pickup
              {(orderCounts?.ready_for_pickup ?? 0) > 0 && (
                <Badge variant="secondary" className="ml-2">
                  {orderCounts!.ready_for_pickup}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="packed" data-testid="tab-packed">
              Packed
              {(orderCounts?.packed ?? 0) > 0 && (
                <Badge variant="secondary" className="ml-2">
                  {orderCounts!.packed}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="fulfilled" data-testid="tab-fulfilled">
              Fulfilled
              {(orderCounts?.fulfilled ?? 0) > 0 && (
                <Badge variant="secondary" className="ml-2">
                  {orderCounts!.fulfilled}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="cancelled" data-testid="tab-cancelled">
              Cancelled
              {(orderCounts?.cancelled ?? 0) > 0 && (
                <Badge variant="secondary" className="ml-2">
                  {orderCounts!.cancelled}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="keg_deposits" data-testid="tab-keg-deposits">
              Keg Deposits
              {(orderCounts?.keg_deposits ?? 0) > 0 && (
                <Badge variant="secondary" className="ml-2">
                  {orderCounts!.keg_deposits}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>

          {isDepositsTab ? (
            <TabsContent value="keg_deposits">
              <KegDepositsPanel canReturn={isAdmin} />
            </TabsContent>
          ) : isLoading ? (
            <div className="flex items-center justify-center py-12 gap-2">
              <Loader2 className="w-6 h-6 animate-spin" />
              <span className="text-muted-foreground">Loading orders...</span>
            </div>
          ) : (
            <>
              <TabsContent value="pending">
                {renderOrdersTable()}
              </TabsContent>
              <TabsContent value="ready_for_pickup">
                {renderOrdersTable()}
              </TabsContent>
              <TabsContent value="packed">
                {renderOrdersTable()}
              </TabsContent>
              <TabsContent value="fulfilled">
                {renderOrdersTable()}
              </TabsContent>
              <TabsContent value="cancelled">
                {renderOrdersTable()}
              </TabsContent>
            </>
          )}
        </Tabs>
      </div>
      <RecordPaidBackDialog order={payingBack} onClose={() => setPayingBack(null)} />
    </StaffLayout>
  );
}

/**
 * One order item, editable on OPEN orders: flavor and single↔split swaps on
 * multi-flavor products (owner, 2026-09-04), and since 2026-09-14 quantity and
 * removal on paid orders too — the order tracks what was paid and the summary
 * shows the balance or overpayment (see PaymentBalance).
 */
function OrderItemRow({ orderId, orderStatus, orderPaid, mayEdit, canDelete, item, product }: {
  orderId: string;
  orderStatus: string;
  orderPaid: boolean;
  /** An order's items are an admin's to change: a staff login sees them. */
  mayEdit: boolean;
  canDelete: boolean;
  item: OrderItem;
  product?: EditorProduct;
}) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [flavorId, setFlavorId] = useState('');
  const [pickTwoOn, setPickTwoOn] = useState(false);
  const [pickA, setPickA] = useState('');
  const [pickB, setPickB] = useState('');
  const [quantity, setQuantity] = useState(item.quantity);

  const isOpen = orderStatus === 'pending' || orderStatus === 'ready_for_pickup';
  const isMulti = product?.productType === 'multi-flavor';
  const isSplitProduct = !!product?.allowSplit;
  const activeFlavors = (product?.flavors ?? []).filter(f => f.isActive);
  const canEdit = isOpen && mayEdit;

  const splitMatch = /^Split: 6 (.+) \/ 6 (.+)$/.exec(item.notes ?? '');

  const beginEdit = () => {
    setQuantity(item.quantity);
    if (splitMatch) {
      const mixed = activeFlavors.find(f => f.name === 'Mixed');
      setFlavorId(mixed?.id ?? '');
      setPickTwoOn(true);
      setPickA(activeFlavors.find(f => f.name === splitMatch[1])?.id ?? '');
      setPickB(activeFlavors.find(f => f.name === splitMatch[2])?.id ?? '');
    } else {
      // Old per-flavor lines carry no selectedFlavorId — match by name so the
      // picker opens on the item's current flavor.
      setFlavorId(item.selectedFlavorId ?? activeFlavors.find(f => f.name === item.flavorName)?.id ?? '');
      setPickTwoOn(false);
      setPickA('');
      setPickB('');
    }
    setEditing(true);
  };

  const flavorName = activeFlavors.find(f => f.id === flavorId)?.name;
  const mixedChoice = isSplitProduct && flavorName === 'Mixed';
  const pickTwoActive = mixedChoice && pickTwoOn;
  const pickTwoReady = !!pickA && !!pickB && pickA !== pickB;
  const canSave = (!isMulti || !!flavorId) && (!pickTwoActive || pickTwoReady);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const body: Record<string, unknown> = {};
      if (isMulti) {
        body.selectedFlavorId = pickTwoActive ? pickA : flavorId;
        body.splitFlavorId = pickTwoActive ? pickB : null;
      }
      if (quantity !== item.quantity) body.quantity = quantity;
      return apiRequest('PATCH', `/api/retail/orders/${orderId}/items/${item.id}`, body);
    },
    onSuccess: () => {
      invalidateOrders();
      setEditing(false);
      toast({ title: 'Order updated' });
    },
    onError: (e: any) => {
      toast({ title: "Couldn't update item", description: e.message, variant: 'destructive' });
    },
  });

  const removeMutation = useMutation({
    mutationFn: async () => apiRequest('DELETE', `/api/retail/orders/${orderId}/items/${item.id}`),
    onSuccess: () => {
      invalidateOrders();
      toast({ title: 'Item removed', description: orderPaid ? 'Check the balance in the order summary.' : undefined });
    },
    onError: (e: any) => toast({ title: "Couldn't remove item", description: e.message, variant: 'destructive' }),
  });

  return (
    <div className="text-sm bg-background rounded-md px-3 py-2" data-testid={`order-item-${item.id}`}>
      <div className="flex justify-between items-center">
        <div className="flex-1">
          <span className="font-medium">{item.productName}</span>
          {item.unitDescription && (
            <span className="text-muted-foreground ml-2">({item.unitDescription})</span>
          )}
          {item.notes && (
            <div className="text-xs text-muted-foreground">{item.notes}</div>
          )}
        </div>
        <div className="flex items-center gap-4">
          <span className="text-muted-foreground">x{item.quantity}</span>
          <span className="font-medium">${(Number(item.unitPrice) * item.quantity).toFixed(2)}</span>
          {canEdit && !editing && (
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={beginEdit} aria-label="Edit item" data-testid={`button-edit-item-${item.id}`}>
              <Pencil className="w-3.5 h-3.5" />
            </Button>
          )}
          {canEdit && canDelete && !editing && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" disabled={removeMutation.isPending} aria-label="Remove item" data-testid={`button-remove-item-${item.id}`}>
                  <Trash2 className="w-3.5 h-3.5" />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Remove {item.productName}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    {item.quantity} × {item.productName}{item.unitDescription ? ` (${item.unitDescription})` : ''} comes off the order and the totals are recalculated.
                    {orderPaid ? " Nothing is refunded automatically — the order summary will show what the customer overpaid, with a button to refund it." : ""}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep it</AlertDialogCancel>
                  <AlertDialogAction onClick={() => removeMutation.mutate()} data-testid={`button-confirm-remove-item-${item.id}`}>Remove</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </div>

      {editing && (
        <div className="mt-2 pt-2 border-t space-y-2">
          {isMulti && (
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground w-16">Flavor</span>
              <Select value={flavorId} onValueChange={setFlavorId}>
                <SelectTrigger className="h-8 flex-1" data-testid={`select-edit-item-flavor-${item.id}`}>
                  <SelectValue placeholder="Choose a flavor" />
                </SelectTrigger>
                <SelectContent>
                  {activeFlavors.map(f => (
                    <SelectItem key={f.id} value={f.id}>{flavorOptionLabel(f.name)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {mixedChoice && (
            <div className="pl-16 ml-2 space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <Button type="button" size="sm" variant={pickTwoOn ? 'outline' : 'secondary'} onClick={() => setPickTwoOn(false)}>
                  A little of everything
                </Button>
                <Button type="button" size="sm" variant={pickTwoOn ? 'secondary' : 'outline'} onClick={() => setPickTwoOn(true)}>
                  Pick 2 flavors
                </Button>
              </div>
              {pickTwoOn && (
                <div className="grid grid-cols-2 gap-2">
                  <Select value={pickA} onValueChange={setPickA}>
                    <SelectTrigger className="h-8" data-testid={`select-edit-pick2-a-${item.id}`}>
                      <SelectValue placeholder="First flavor" />
                    </SelectTrigger>
                    <SelectContent>
                      {activeFlavors.filter(f => f.name !== 'Mixed' && f.id !== pickB).map(f => (
                        <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select value={pickB} onValueChange={setPickB}>
                    <SelectTrigger className="h-8" data-testid={`select-edit-pick2-b-${item.id}`}>
                      <SelectValue placeholder="Second flavor" />
                    </SelectTrigger>
                    <SelectContent>
                      {activeFlavors.filter(f => f.name !== 'Mixed' && f.id !== pickA).map(f => (
                        <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground w-16">Qty</span>
            <Select value={String(quantity)} onValueChange={(v) => setQuantity(parseInt(v))}>
              <SelectTrigger className="h-8 w-24" data-testid={`select-edit-item-qty-${item.id}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(q => (
                  <SelectItem key={q} value={String(q)}>{q}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {orderPaid && quantity !== item.quantity && (
              <span className="text-xs text-muted-foreground">Paid order — the summary will show the difference.</span>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)} data-testid={`button-cancel-edit-item-${item.id}`}>
              Cancel
            </Button>
            <Button size="sm" disabled={!canSave || saveMutation.isPending} onClick={() => saveMutation.mutate()} data-testid={`button-save-edit-item-${item.id}`}>
              {saveMutation.isPending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** "Add item" under an open order's lines: product, flavor (multi-flavor
 *  products), quantity. Priced at the product's current price by the server. */
function AddItemRow({ orderId, products }: { orderId: string; products: EditorProduct[] }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [productId, setProductId] = useState('');
  const [flavorId, setFlavorId] = useState('');
  const [quantity, setQuantity] = useState(1);
  // Mixed on a split-capable product: "a little of everything" (plain Mixed)
  // or "pick 2 flavors" (a split) — the same choice the shop and the line
  // editor offer (owner, 2026-09-14: it was missing here).
  const [pickTwoOn, setPickTwoOn] = useState(false);
  const [pickA, setPickA] = useState('');
  const [pickB, setPickB] = useState('');

  const active = products.filter(p => p.isActive);
  const product = active.find(p => p.id === productId);
  const isMulti = product?.productType === 'multi-flavor';
  const flavors = (product?.flavors ?? []).filter(f => f.isActive);
  const flavorName = flavors.find(f => f.id === flavorId)?.name;
  const mixedChoice = !!product?.allowSplit && flavorName === 'Mixed';
  const pickTwoActive = mixedChoice && pickTwoOn;
  const pickTwoReady = !!pickA && !!pickB && pickA !== pickB;
  const ready = !!product && (!isMulti || !!flavorId) && (!pickTwoActive || pickTwoReady);

  const reset = () => {
    setProductId('');
    setFlavorId('');
    setQuantity(1);
    setPickTwoOn(false);
    setPickA('');
    setPickB('');
  };

  const addMutation = useMutation({
    mutationFn: async () => apiRequest('POST', `/api/retail/orders/${orderId}/items`, {
      retailProductId: productId,
      selectedFlavorId: isMulti ? (pickTwoActive ? pickA : flavorId) : null,
      splitFlavorId: pickTwoActive ? pickB : null,
      quantity,
    }),
    onSuccess: () => {
      invalidateOrders();
      setOpen(false);
      reset();
      toast({ title: 'Item added' });
    },
    onError: (e: any) => toast({ title: "Couldn't add item", description: e.message, variant: 'destructive' }),
  });

  if (!open) {
    return (
      <Button variant="outline" size="sm" className="mt-2" onClick={() => setOpen(true)} data-testid={`button-add-item-${orderId}`}>
        <Plus className="w-3.5 h-3.5 mr-1" /> Add item
      </Button>
    );
  }

  return (
    <div className="mt-2 text-sm bg-background rounded-md px-3 py-2 space-y-2" data-testid={`add-item-${orderId}`}>
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground w-16">Product</span>
        <Select value={productId} onValueChange={(v) => { setProductId(v); setFlavorId(''); setPickTwoOn(false); setPickA(''); setPickB(''); }}>
          <SelectTrigger className="h-8 flex-1" data-testid={`select-add-item-product-${orderId}`}>
            <SelectValue placeholder="Choose a product" />
          </SelectTrigger>
          <SelectContent>
            {active.map(p => (
              <SelectItem key={p.id} value={p.id}>{p.productName || p.flavor?.name || 'Product'} ({p.unitDescription}) — ${Number(p.price).toFixed(2)}{Number(p.deposit ?? 0) > 0 ? ` + $${Number(p.deposit).toFixed(2)} deposit` : ''}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {isMulti && (
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground w-16">Flavor</span>
          <Select value={flavorId} onValueChange={(v) => { setFlavorId(v); setPickTwoOn(false); setPickA(''); setPickB(''); }}>
            <SelectTrigger className="h-8 flex-1" data-testid={`select-add-item-flavor-${orderId}`}>
              <SelectValue placeholder="Choose a flavor" />
            </SelectTrigger>
            <SelectContent>
              {flavors.map(f => (
                <SelectItem key={f.id} value={f.id}>{flavorOptionLabel(f.name)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {mixedChoice && (
        <div className="pl-16 ml-2 space-y-2" data-testid={`add-item-mixed-choice-${orderId}`}>
          <div className="grid grid-cols-2 gap-2">
            <Button type="button" size="sm" variant={pickTwoOn ? 'outline' : 'secondary'} onClick={() => setPickTwoOn(false)} data-testid={`button-add-item-everything-${orderId}`}>
              A little of everything
            </Button>
            <Button type="button" size="sm" variant={pickTwoOn ? 'secondary' : 'outline'} onClick={() => setPickTwoOn(true)} data-testid={`button-add-item-pick2-${orderId}`}>
              Pick 2 flavors
            </Button>
          </div>
          {pickTwoOn && (
            <div className="grid grid-cols-2 gap-2">
              <Select value={pickA} onValueChange={setPickA}>
                <SelectTrigger className="h-8" data-testid={`select-add-item-pick2-a-${orderId}`}>
                  <SelectValue placeholder="First flavor" />
                </SelectTrigger>
                <SelectContent>
                  {flavors.filter(f => f.name !== 'Mixed' && f.id !== pickB).map(f => (
                    <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={pickB} onValueChange={setPickB}>
                <SelectTrigger className="h-8" data-testid={`select-add-item-pick2-b-${orderId}`}>
                  <SelectValue placeholder="Second flavor" />
                </SelectTrigger>
                <SelectContent>
                  {flavors.filter(f => f.name !== 'Mixed' && f.id !== pickA).map(f => (
                    <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
      )}
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground w-16">Qty</span>
        <Select value={String(quantity)} onValueChange={(v) => setQuantity(parseInt(v))}>
          <SelectTrigger className="h-8 w-24" data-testid={`select-add-item-qty-${orderId}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(q => (
              <SelectItem key={q} value={String(q)}>{q}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => { setOpen(false); reset(); }} data-testid={`button-cancel-add-item-${orderId}`}>Cancel</Button>
        <Button size="sm" disabled={!ready || addMutation.isPending} onClick={() => addMutation.mutate()} data-testid={`button-save-add-item-${orderId}`}>
          {addMutation.isPending ? 'Adding…' : 'Add to order'}
        </Button>
      </div>
    </div>
  );
}

/**
 * A cancelled order's money, or part of it, paid back to the customer outside Stripe: cash,
 * a check (owner's task, 2026-12-22; server/cancelled-order-money.ts). It records what was
 * done and moves no money. A refund made in Stripe needs none of this: the site hears of it
 * from Stripe and takes it off by itself.
 *
 * The same for an order that isn't cancelled and reads Overpaid (owner, 2026-12-22): the
 * difference after an edit, paid back another way because the card couldn't take the
 * refund. There a refund made in Stripe is not taken off by itself, and must not be
 * recorded here either: it would be counted twice. The dialog says so, with the amount
 * where the order has one.
 */
function RecordPaidBackDialog({ order, onClose }: { order: RetailOrderWithItems | null; onClose: () => void }) {
  const { toast } = useToast();
  // Kept while the dialog closes, so its text doesn't blank out mid-animation.
  const [shown, setShown] = useState<RetailOrderWithItems | null>(null);
  const [amount, setAmount] = useState("");
  // One key for each time the dialog opens: a second click, or trying again after an
  // answer that never came, is recorded once.
  const [key, setKey] = useState("");
  // Each opening starts from what is held now, whatever was typed the time before.
  useEffect(() => {
    if (!order) return;
    setShown(order);
    setAmount(canBePaidBack(order).toFixed(2));
    setKey(crypto.randomUUID());
  }, [order]);
  const o = order ?? shown;
  const cancelled = o?.status === 'cancelled';
  const held = o ? canBePaidBack(o) : 0;
  const typed = amount.trim();
  const cents = /^\d+(\.\d{1,2})?$/.test(typed) ? Math.round(Number(typed) * 100) : NaN;
  const tooMuch = cents > Math.round(held * 100);
  const ready = cents > 0 && !tooMuch;

  const record = useMutation({
    mutationFn: async (orderId: string) => apiRequest('POST', `/api/retail/orders/${orderId}/paid-back`, { amount: cents / 100, key }),
    onSuccess: (res: any) => {
      invalidateOrders();
      onClose();
      toast({ title: "Recorded as paid back", description: res?.message || "No card was refunded." });
    },
    onError: (e) => {
      // The order may have changed since the list loaded: show it as it stands now.
      invalidateOrders();
      toast({ title: "Couldn't record it", description: apiErrorMessage(e, "Couldn't record that. Nothing was changed: try again."), variant: "destructive" });
    },
  });

  return (
    <Dialog open={!!order} onOpenChange={(open) => { if (!open && !record.isPending) onClose(); }}>
      <DialogContent className="max-w-md">
        {o && (
          <>
            <DialogHeader>
              <DialogTitle>Record money paid back on #{o.orderNumber}</DialogTitle>
              <DialogDescription>
                {cancelled
                  ? <>${held.toFixed(2)} was taken for this cancelled order and has not been refunded.</>
                  : <>This order shows ${held.toFixed(2)} as overpaid: the customer paid more than it now comes to.</>}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 text-sm">
              <p>
                {cancelled
                  ? "Paid the customer back in cash, by check, or another way that didn't go through Stripe? Record it here."
                  : "Paid the customer the difference in cash, by check, or another way that didn't go through Stripe? Record it here."}
                {" "}Nothing is refunded and the customer gets no email.
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="paid-back-amount">Amount paid back</Label>
                <div className="flex items-center gap-2">
                  <span className="text-muted-foreground">$</span>
                  <Input
                    id="paid-back-amount"
                    inputMode="decimal"
                    className="w-32"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    disabled={record.isPending}
                    data-testid="input-paid-back-amount"
                  />
                </div>
                {tooMuch && (
                  <p className="text-xs text-destructive" data-testid="text-paid-back-too-much">
                    Only ${held.toFixed(2)} is {cancelled ? "still held" : "overpaid"} on this order.
                  </p>
                )}
              </div>
              {cancelled ? (
                <p className="text-muted-foreground">
                  A refund made in Stripe doesn't need recording: the site takes it off by itself.
                </p>
              ) : o.refundedInStripe ? (
                <p className="font-medium text-destructive" data-testid="text-paid-back-stripe-refund">
                  Stripe shows ${Number(o.refundedInStripe).toFixed(2)} refunded on this order outside the app. Don't record that
                  refund here: it would be counted twice. Record only money that went back another way.
                </p>
              ) : (
                <p className="text-muted-foreground">
                  Only for money that didn't go through Stripe. A refund made in Stripe is not recorded here.
                </p>
              )}
            </div>
            <DialogFooter>
              <Button variant="ghost" disabled={record.isPending} onClick={onClose} data-testid="button-cancel-paid-back">Cancel</Button>
              <Button disabled={!ready || !key || record.isPending} onClick={() => record.mutate(o.id)} data-testid="button-confirm-paid-back">
                {record.isPending ? "Recording..." : "Record as paid back"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Paid-so-far against the current total. After an edit on a paid order this
 *  is where the money question is answered: a balance the customer settles at
 *  pickup, or an overpayment staff refund with one explicit click. */
function PaymentBalance({ order, canRefund, onRecordPaidBack }: { order: RetailOrderWithItems; canRefund: boolean; onRecordPaidBack?: () => void }) {
  const { toast } = useToast();
  const paid = Number(order.amountPaid ?? 0);
  // Against what's owed (a returned deposit comes off both sides), not the raw total.
  const owed = Number(order.amountOwed ?? order.totalAmount);
  const diff = Number((owed - paid).toFixed(2));
  const isPaid = !!order.stripePaymentIntentId || !!order.stripeInvoiceId;

  const refundMutation = useMutation({
    mutationFn: async () => apiRequest('POST', `/api/retail/orders/${order.id}/refund-difference`),
    onSuccess: (res: any) => {
      invalidateOrders();
      toast({
        title: res?.reconciled
          ? `Earlier ${res.kind === 'deposit' ? 'deposit' : 'overpayment'} refund completed`
          : `Refunded $${Number(res?.amount ?? -diff).toFixed(2)}`,
        description: res?.message || 'Back to the card the order was paid with.',
      });
    },
    onError: (e: any) => {
      // The order may have changed even so: a refund Stripe failed leaves a note on it.
      invalidateOrders();
      toast({ ...refundErrorToast(e), variant: 'destructive' });
    },
  });

  if (!isPaid || order.status === 'cancelled') return null;
  if (diff === 0) {
    return <div className="flex justify-between text-xs text-muted-foreground pt-1"><span>Paid</span><span>${paid.toFixed(2)}</span></div>;
  }
  if (diff > 0) {
    return (
      <div className="pt-1 space-y-0.5" data-testid={`balance-due-${order.id}`}>
        <div className="flex justify-between text-xs text-muted-foreground"><span>Paid</span><span>${paid.toFixed(2)}</span></div>
        <div className="flex justify-between font-medium text-cedar"><span>Balance due at pickup</span><span>${diff.toFixed(2)}</span></div>
      </div>
    );
  }
  return (
    <div className="pt-1 space-y-1" data-testid={`overpaid-${order.id}`}>
      <div className="flex justify-between text-xs text-muted-foreground"><span>Paid</span><span>${paid.toFixed(2)}</span></div>
      <div className="flex justify-between items-center font-medium text-cedar">
        <span>Overpaid</span>
        <span>${(-diff).toFixed(2)}</span>
      </div>
      {/* Stays available after fulfillment: an overpayment is owed back whether or
          not the order has been picked up. The refund is an admin's to make. */}
      {canRefund && order.stripePaymentIntentId && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button size="sm" variant="outline" className="w-full" disabled={refundMutation.isPending} data-testid={`button-refund-difference-${order.id}`}>
              <DollarSign className="w-3.5 h-3.5 mr-1" />
              {refundMutation.isPending ? 'Refunding…' : `Refund $${(-diff).toFixed(2)} to card`}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Refund ${(-diff).toFixed(2)}?</AlertDialogTitle>
              <AlertDialogDescription>
                A partial refund of ${(-diff).toFixed(2)} goes back to the card that paid order #{order.orderNumber}. The order's paid amount becomes ${owed.toFixed(2)}.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Not now</AlertDialogCancel>
              <AlertDialogAction onClick={() => refundMutation.mutate()} data-testid={`button-confirm-refund-difference-${order.id}`}>Refund</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {/* The difference paid back another way, where the card can't take the refund (owner,
          2026-12-22): recorded, no money moved. Also the only way for an order paid by a
          Stripe invoice, which has no card payment here to refund. Recording it is money,
          so an admin's. */}
      {canRefund && onRecordPaidBack && (
        <Button
          size="sm"
          variant="outline"
          className="w-full"
          title="Record that this money went back to the customer outside Stripe"
          disabled={refundMutation.isPending}
          onClick={onRecordPaidBack}
          data-testid={`button-record-overpaid-paid-back-${order.id}`}
        >
          <HandCoins className="w-3.5 h-3.5 mr-1" />
          Record as paid back
        </Button>
      )}
    </div>
  );
}
