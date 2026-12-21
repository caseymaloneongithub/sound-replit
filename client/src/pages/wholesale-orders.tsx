import { useState, Fragment, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { WholesaleOrder, WholesaleCustomer, WholesaleOrderItem, WholesaleUnitType, WholesaleLocation, Flavor } from "@shared/schema";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Eye, CalendarIcon, FileText, ArrowUpDown, Loader2, ChevronRight, ChevronDown, Pencil, Plus, Trash2, Search, X } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { DeletedOrdersPanel, DeletedInvoiceNotice, DeletedOrdersUnread, DELETED_ORDERS_KEY, searchKey } from "@/components/wholesale/deleted-orders";
import type { DeletedWholesaleOrders } from "@shared/wholesale-deleted-orders";
import { CUSTOMER_STORES_KEY, CustomerFilter, filterCustomers, useCustomerFilter, type CustomerStoreNames } from "@/components/customers/customer-filter";
import { WholesaleCustomerLink } from "@/components/customers/customer-link";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { stockMovedNote } from "@/lib/stock-moved";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { format } from "date-fns";

function getStatusColor(status: string): string {
  switch (status) {
    case 'pending': return 'bg-yellow-500';
    case 'packaged': return 'bg-blue-500';
    case 'delivered': return 'bg-green-500';
    default: return 'bg-gray-500';
  }
}

function getStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return 'Pending';
    case 'packaged': return 'Packaged';
    case 'delivered': return 'Delivered';
    default: return status;
  }
}

// The tabs, in the order they stand. All holds every order whatever its status (owner,
// 2026-12-21); Deleted is an admin's.
const TABS = ['pending', 'packaged', 'delivered', 'all', 'deleted'];

interface EditItem {
  unitTypeId: string;
  flavorId: string;
  quantity: number;
}

/**
 * What the save toast should add about saved delivery routes, from the order
 * PATCH response: routesCleared > 0 = a route that drove to this order was
 * deleted; null = the server couldn't check. Undefined when there's nothing to say.
 */
function routeNote(data: any): string | undefined {
  if (data?.routesCleared === null) {
    return "Saved, but saved delivery routes couldn't be checked — if the old day has a route, delete it and optimize again on the Routes page.";
  }
  if (Number(data?.routesCleared ?? 0) > 0) {
    return "Saved. A saved delivery route included this order and was cleared — optimize that day again on the Routes page.";
  }
  return undefined;
}

export default function WholesaleOrders() {
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  // A link can ask for a tab: the Invoices page points at Deleted for an invoice that
  // isn't in its lists, and a customer's page at All with that customer chosen.
  const [activeTab, setActiveTab] = useState(() => {
    const asked = new URLSearchParams(window.location.search).get('tab') ?? '';
    return TABS.includes(asked) ? asked : 'pending';
  });
  const [sortOrders, setSortOrders] = useState<Record<string, 'asc' | 'desc'>>({
    pending: 'asc',      // oldest to newest by default
    packaged: 'desc',
    delivered: 'desc',
    all: 'desc',
  });
  // Bulk delivery-day assignment: row checkboxes feed this; cleared on tab switch
  // so a hidden selection can never be acted on from another tab.
  const [selectedForBulk, setSelectedForBulk] = useState<Set<string>>(new Set());
  const [isEditMode, setIsEditMode] = useState(false);
  const [editItems, setEditItems] = useState<EditItem[]>([]);
  const [editNotes, setEditNotes] = useState('');
  const [editPoNumber, setEditPoNumber] = useState('');
  // PO number and notes arrive after the fact — accounts payable often sends the
  // PO once the invoice lands (owner, 2026-10-07) — so the details view edits
  // just those two at any status, delivered included, without the item editor.
  const [isEditingDetails, setIsEditingDetails] = useState(false);
  const [detailsPo, setDetailsPo] = useState('');
  const [detailsNotes, setDetailsNotes] = useState('');
  // Delivery <-> pickup, or a different store, after the fact (owner, 2026-09-16).
  const [editFulfillment, setEditFulfillment] = useState<'delivery' | 'pickup'>('delivery');
  const [editLocationId, setEditLocationId] = useState('');
  const { toast } = useToast();
  // Each tab's dollar total is revenue, which is admin-and-up (owner, 2026-09-30:
  // "Hide 1 and 2 for staff"); staff keep the order count and each order's own total.
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';
  const showsRevenue = isAdmin;
  // A staff login sets delivery days and moves an order forward (owner, 2026-12-10), and
  // opens an order's invoice to view and print it (owner, 2026-12-14). Editing and
  // deleting are an admin's.
  // Deleting an order is admin-only on the server (DELETE /api/wholesale/orders/:id),
  // so staff don't see a Delete button that could only fail (owner, 2026-10-20).

  // Finding one order across every tab: by invoice number, customer, store or PO number.
  const [search, setSearch] = useState('');
  // One customer's orders, on every tab (owner, 2026-12-21: "easily filter wholesale
  // orders and invoices by customer"). Kept in the address as ?customer=, so a reload
  // keeps it and a customer's page can link straight here.
  const [customerId, setCustomerId] = useCustomerFilter();
  // The deleted order a search sent someone to: the Deleted tab opens its lines. A new
  // object each time, so asking for the same order again opens it again.
  const [openDeleted, setOpenDeleted] = useState<{ id: string } | null>(null);

  const {
    data: ordersData,
    isLoading,
    isFetching: ordersFetching,
    error: ordersError,
    refetch: refetchOrders,
  } = useQuery<{ orders: (WholesaleOrder & { locationName?: string | null; locationEmail?: string | null; locationContactName?: string | null; locationContactPhone?: string | null })[]; total: number }>({
    queryKey: ["/api/wholesale/orders"],
  });
  const orders = ordersData?.orders ?? [];
  // Asked for and not read: the request failed, or it waits for a connection. That is
  // not a brewery with no orders, and the page must not say it is.
  const ordersUnread = ordersData === undefined && !isLoading;

  const { data: customers = [], isLoading: customersLoading } = useQuery<WholesaleCustomer[]>({
    queryKey: ["/api/wholesale/customers"],
  });

  // Deleted orders are kept, and an admin can see them and put one back (owner,
  // 2026-12-21: a paid invoice could not be found, and nothing said it had been deleted).
  // A staff login never asks for them: the list is admin-only on the server.
  const {
    data: deletedData,
    isLoading: deletedLoading,
    isFetching: deletedFetching,
    refetch: refetchDeleted,
  } = useQuery<DeletedWholesaleOrders>({
    queryKey: DELETED_ORDERS_KEY,
    enabled: isAdmin,
  });
  const deletedOrders = deletedData?.orders ?? [];
  // Whether the deleted orders have been read at all. Until they have (the request is
  // still out, or it failed, or the browser is offline) there is no list to search, and
  // none is not the same as an empty one: the page used to say "deleted ones included"
  // of a search it had not been able to make, the very answer the Deleted tab was built
  // to rule out (review, 2026-12-21).
  const deletedRead = deletedData !== undefined;
  const deletedUnread = isAdmin && !deletedRead;
  // Unread and no longer on its way: the request failed, or it waits for a connection.
  const deletedFailed = deletedUnread && !deletedLoading;

  // The search narrows every tab at once. A deleted order whose invoice number matches is
  // also named above the tabs, so a search for one never just comes back empty.
  const searchText = search.trim();
  const query = searchKey(search);
  const customerNames = new Map(customers.map(c => [c.id, c.businessName]));
  const matchesSearch = (fields: Array<string | null | undefined>) => !query || fields.some(field => searchKey(field).includes(query));
  const orderMatches = (o: (typeof orders)[number]) => matchesSearch([o.invoiceNumber, customerNames.get(o.customerId), o.locationName, o.poNumber]);
  const deletedMatches = (d: (typeof deletedOrders)[number]) => matchesSearch([d.invoiceNumber, d.customerName, d.locationName, d.poNumber]);
  // The chosen customer narrows every tab too, Deleted included.
  const ofCustomer = <T extends { customerId: string }>(rows: T[]) => (customerId ? rows.filter(row => row.customerId === customerId) : rows);
  const visibleOrders = ofCustomer(orders).filter(orderMatches);
  const visibleDeleted = ofCustomer(deletedOrders).filter(deletedMatches);
  const deletedInvoiceMatches = query ? ofCustomer(deletedOrders).filter(d => searchKey(d.invoiceNumber).includes(query)) : [];
  // What the chosen customer keeps out of a typed search: other customers' orders that
  // match it. Said under the search, so a search never comes back empty only because a
  // customer was still chosen.
  const hiddenByCustomer = customerId && query
    ? orders.filter(o => o.customerId !== customerId && orderMatches(o)).length
      + deletedOrders.filter(d => d.customerId !== customerId && deletedMatches(d)).length
    : 0;
  const who = (customerId && customerNames.get(customerId)) || 'this customer';
  // Each customer with how many orders are theirs and their stores, which is what the
  // filter suggests from. The stores are every store the customer has, so a store with
  // no orders in this list still finds its customer; until that list has loaded, or if
  // it can't be read, the stores on the rows still work.
  const { data: storeNames } = useQuery<CustomerStoreNames>({ queryKey: CUSTOMER_STORES_KEY });
  const filterChoices = filterCustomers(customers, orders, storeNames?.stores);
  const narrowed = !!query || !!customerId;

  const { data: unitTypes = [] } = useQuery<(WholesaleUnitType & { flavors?: Flavor[] })[]>({
    queryKey: ["/api/wholesale-unit-types", 'withFlavors'],
    queryFn: async () => apiRequest('GET', '/api/wholesale-unit-types?includeFlavors=true'),
  });

  const { data: flavors = [] } = useQuery<Flavor[]>({
    queryKey: ["/api/flavors"],
  });

  // Fetch all order items for all orders
  const { data: allOrderItems = [] } = useQuery<WholesaleOrderItem[]>({
    queryKey: ["/api/wholesale/all-order-items"],
  });

  const { data: orderItems = [] } = useQuery<WholesaleOrderItem[]>({
    queryKey: ["/api/wholesale/orders", selectedOrderId, "items"],
    enabled: !!selectedOrderId,
  });

  const selectedOrder = orders?.find(o => o.id === selectedOrderId);
  const selectedCustomer = customers?.find(c => c.id === selectedOrder?.customerId);
  // The details dialog shows THIS order's contact, the way the expanded row does:
  // the store's own contact when the order has a location, then the email given
  // at submission, then the account. It used to show the account alone, so every
  // Evergreens store read as the AP mailbox with no name (owner, 2026-10-07).
  const orderContact = selectedOrder && selectedCustomer ? {
    name: selectedOrder.locationContactName || selectedCustomer.contactName,
    email: selectedOrder.locationEmail || selectedOrder.contactEmail || selectedCustomer.email,
    phone: selectedOrder.locationContactPhone || selectedCustomer.phone,
  } : null;

  const { data: customerLocations = [] } = useQuery<WholesaleLocation[]>({
    queryKey: ["/api/wholesale/customers", selectedOrder?.customerId, "locations"],
    // Only the edit form lists locations, and only an admin edits.
    enabled: isAdmin && !!selectedOrder?.customerId,
  });
  const locationLabel = (loc: WholesaleLocation) =>
    `${loc.locationName}${loc.address ? ` — ${loc.address}${loc.city ? `, ${loc.city}` : ''}` : ''}`;

  const updateStatusMutation = useMutation({
    mutationFn: async ({ orderId, status }: { orderId: string; status: string }) => {
      return await apiRequest("PATCH", `/api/wholesale/orders/${orderId}`, { status });
    },
    onSuccess: () => {
      toast({
        title: "Status Updated",
        description: "Order status has been updated successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update order status",
        variant: "destructive",
      });
    },
  });

  const updateDeliveryDateMutation = useMutation({
    mutationFn: async ({ orderId, date }: { orderId: string; date: Date | null }) => {
      return await apiRequest("PATCH", `/api/wholesale/orders/${orderId}`, { 
        deliveryDate: date ? date.toISOString() : null 
      });
    },
    onSuccess: (data: any) => {
      // A moved order leaves any saved route for its old day wrong; the server
      // clears that route (routesCleared > 0) or says it couldn't check (null).
      toast({
        title: "Delivery Date Updated",
        description: routeNote(data) ?? "Order delivery date has been updated successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update delivery date",
        variant: "destructive",
      });
    },
  });

  // One PATCH per order, sequentially — reuses the single-order endpoint so each
  // order gets the same due-date re-anchoring as a one-off date change.
  const bulkDeliveryDateMutation = useMutation({
    // Never throws for one order's failure: every order is attempted, and the
    // ones that saved keep their route warnings even when a later one fails —
    // a thrown error used to discard them, leaving staff without the invoice
    // numbers to repair (review, 2026-09-21).
    mutationFn: async ({ orderIds, date }: { orderIds: string[]; date: Date }) => {
      const saved: any[] = [];
      const failed: Array<{ orderId: string; message: string }> = [];
      for (const orderId of orderIds) {
        try {
          saved.push(await apiRequest("PATCH", `/api/wholesale/orders/${orderId}`, {
            deliveryDate: date.toISOString(),
          }));
        } catch (e: any) {
          failed.push({ orderId, message: e?.message || "request failed" });
        }
      }
      return { saved, failed };
    },
    onSuccess: ({ saved, failed }, { date }) => {
      const cleared = saved.filter((r) => Number(r?.routesCleared ?? 0) > 0).map((r) => r?.invoiceNumber);
      const unchecked = saved.filter((r) => r?.routesCleared === null).map((r) => r?.invoiceNumber);
      const notes: string[] = [];
      if (cleared.length) notes.push(`Saved routes that included ${cleared.join(', ')} were cleared — optimize those days again on the Routes page.`);
      if (unchecked.length) notes.push(`Saved routes couldn't be checked for ${unchecked.join(', ')} — if their old days have routes, delete and optimize again.`);
      const invoiceOf = (id: string) => orders.find((o) => o.id === id)?.invoiceNumber ?? id;
      const savedLine = `${saved.length} ${saved.length === 1 ? 'order' : 'orders'} scheduled for ${format(date, 'MMM d, yyyy')}.`;
      if (failed.length) {
        const failedLine = `Not saved: ${failed.map((f) => `${invoiceOf(f.orderId)} (${f.message})`).join('; ')}.`;
        toast({
          title: failed.length === saved.length + failed.length ? "Delivery day not set" : "Delivery day partly set",
          description: [saved.length ? savedLine : null, failedLine, ...notes].filter(Boolean).join(' '),
          variant: "destructive",
        });
        // Keep the failed ones selected so a retry is one click.
        setSelectedForBulk(new Set(failed.map((f) => f.orderId)));
      } else {
        toast({
          title: "Delivery day set",
          description: [savedLine, ...notes].join(' '),
        });
        setSelectedForBulk(new Set());
      }
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
    },
  });

  const toggleBulkSelection = (orderId: string) => {
    setSelectedForBulk(prev => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  };

  const updateOrderMutation = useMutation({
    mutationFn: async ({ orderId, items, notes, poNumber, fulfillmentMethod, locationId }: { orderId: string; items?: EditItem[]; notes: string; poNumber: string; fulfillmentMethod: 'delivery' | 'pickup'; locationId: string | null }) => {
      return await apiRequest("PATCH", `/api/wholesale/orders/${orderId}`, {
        // Lines go only when they changed: a paid invoice's lines are locked, and
        // sending them back unchanged would block a fulfillment-only edit.
        ...(items ? { items } : {}),
        notes: notes || null,
        poNumber: poNumber.trim() || null,
        fulfillmentMethod,
        locationId,
      });
    },
    onSuccess: (data: any) => {
      // Changing a delivered order's lines moves finished-goods stock with them; the
      // toast says by how much, and passes on a below-zero warning without blocking.
      toast({
        title: "Order Updated",
        description: [routeNote(data), stockMovedNote(data)].filter(Boolean).join(" ") || "Order has been updated successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/all-order-items"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders", selectedOrderId, "items"] });
      setIsEditMode(false);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update order",
        variant: "destructive",
      });
    },
  });

  const deleteOrderMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest("DELETE", `/api/wholesale/orders/${orderId}`);
    },
    onSuccess: (_data, orderId) => {
      const invoiceNumber = orders.find(o => o.id === orderId)?.invoiceNumber ?? "The order";
      toast({
        title: "Order Deleted",
        description: `${invoiceNumber} is on the Deleted tab now and can be put back from there.`,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/all-order-items"] });
      queryClient.invalidateQueries({ queryKey: DELETED_ORDERS_KEY });
      handleCloseDialog();
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to delete order",
        variant: "destructive",
      });
    },
  });

  const initializeEditMode = () => {
    if (selectedOrder && orderItems) {
      setEditItems(orderItems.map(item => ({
        unitTypeId: item.unitTypeId || '',
        flavorId: item.flavorId || '',
        quantity: item.quantity,
      })));
      setEditNotes(selectedOrder.notes || '');
      setEditPoNumber((selectedOrder as any).poNumber || '');
      setEditFulfillment(selectedOrder.fulfillmentMethod === 'pickup' ? 'pickup' : 'delivery');
      setEditLocationId(selectedOrder.locationId || '');
      setIsEditingDetails(false);
      setIsEditMode(true);
    }
  };

  const handleAddItem = () => {
    setEditItems([...editItems, { unitTypeId: '', flavorId: '', quantity: 1 }]);
  };

  const handleRemoveItem = (index: number) => {
    setEditItems(editItems.filter((_, i) => i !== index));
  };

  const handleItemChange = (index: number, field: keyof EditItem, value: string | number) => {
    const newItems = [...editItems];
    if (field === 'quantity') {
      newItems[index][field] = Number(value);
    } else {
      newItems[index][field] = value as string;
    }
    setEditItems(newItems);
  };

  const handleSaveOrder = () => {
    if (!selectedOrderId) return;
    const validItems = editItems.filter(item => item.unitTypeId && item.flavorId && item.quantity > 0);
    if (validItems.length === 0) {
      toast({
        title: "Error",
        description: "Order must have at least one valid item",
        variant: "destructive",
      });
      return;
    }
    if (editFulfillment === 'delivery' && !editLocationId) {
      toast({
        title: "Where is it going?",
        description: "Choose a delivery location, or set the order to pickup.",
        variant: "destructive",
      });
      return;
    }
    const lineKey = (l: { unitTypeId: string | null; flavorId: string | null; quantity: number }) => `${l.unitTypeId}|${l.flavorId}|${l.quantity}`;
    const itemsChanged =
      validItems.length !== orderItems.length ||
      validItems.map(lineKey).sort().join('\n') !== orderItems.map(lineKey).sort().join('\n');
    updateOrderMutation.mutate({
      orderId: selectedOrderId,
      items: itemsChanged ? validItems : undefined,
      notes: editNotes,
      poNumber: editPoNumber,
      fulfillmentMethod: editFulfillment,
      locationId: editFulfillment === 'delivery' ? editLocationId : null,
    });
  };

  const updateOrderDetailsMutation = useMutation({
    mutationFn: async ({ orderId, poNumber, notes }: { orderId: string; poNumber: string; notes: string }) =>
      apiRequest("PATCH", `/api/wholesale/orders/${orderId}`, {
        poNumber: poNumber.trim() || null,
        notes: notes.trim() || null,
      }),
    onSuccess: () => {
      toast({ title: "Order updated", description: "PO number and notes saved." });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
      setIsEditingDetails(false);
    },
    onError: (error: any) => {
      toast({ title: "Couldn't save", description: error.message, variant: "destructive" });
    },
  });

  const openDetailsEditor = () => {
    if (!selectedOrder) return;
    setDetailsPo(selectedOrder.poNumber || '');
    setDetailsNotes(selectedOrder.notes || '');
    setIsEditingDetails(true);
  };

  const handleCloseDialog = () => {
    setSelectedOrderId(null);
    setIsEditMode(false);
    setIsEditingDetails(false);
    setEditItems([]);
    setEditNotes('');
  };

  const toggleSort = (status: string) => {
    setSortOrders(prev => ({
      ...prev,
      [status]: prev[status] === 'asc' ? 'desc' : 'asc',
    }));
  };

  const toggleRowExpansion = (orderId: string) => {
    setExpandedRows(prev => {
      const newSet = new Set(prev);
      if (newSet.has(orderId)) {
        newSet.delete(orderId);
      } else {
        newSet.add(orderId);
      }
      return newSet;
    });
  };

  // `status` is a tab: one of the three statuses, or 'all' for every order.
  const getFilteredAndSortedOrders = (status: string) => {
    const filtered = visibleOrders.filter(order => status === 'all' || order.status === status);
    const sortOrder = sortOrders[status] || 'desc';
    
    return filtered.sort((a, b) => {
      const dateA = new Date(a.orderDate).getTime();
      const dateB = new Date(b.orderDate).getTime();
      return sortOrder === 'asc' ? dateA - dateB : dateB - dateA;
    });
  };

  const renderOrdersTable = (status: string) => {
    const filteredOrders = getFilteredAndSortedOrders(status);
    const sortOrder = sortOrders[status] || 'desc';
    // "pending orders", "Pending Orders"; on the All tab just "orders".
    const kind = status === 'all' ? '' : `${getStatusLabel(status).toLowerCase()} `;
    const Kind = status === 'all' ? '' : `${getStatusLabel(status)} `;

    if (filteredOrders.length === 0) {
      return (
        <Card>
          <CardContent className="py-12 text-center">
            <p className="text-muted-foreground" data-testid={`text-no-orders-${status}`}>
              {query
                ? `No ${kind}orders${customerId ? ` for ${who}` : ''} match "${searchText}"`
                : customerId ? `No ${kind}orders for ${who}` : `No ${kind}orders found`}
            </p>
          </CardContent>
        </Card>
      );
    }

    // Calculate totals for this status
    const totalOrders = filteredOrders.length;
    const totalAmount = filteredOrders.reduce((sum, order) => sum + Number(order.totalAmount), 0);

    // Bulk delivery-day assignment lives on the open tabs; delivered orders keep
    // their dates (a date change there re-anchors net-30 due dates one at a time). The
    // All tab holds delivered orders too, so it has no bulk bar and no prep list: both
    // are the open tabs' work.
    const isOpenTab = status === 'pending' || status === 'packaged';
    const allowBulk = isOpenTab;
    const selectedIds = filteredOrders.filter(o => selectedForBulk.has(o.id)).map(o => o.id);

    // Consolidate items for all orders in this status
    const orderIds = filteredOrders.map(order => order.id);
    const statusItems = allOrderItems.filter(item => 
      orderIds.includes(item.orderId) && item.unitTypeId && item.flavorId
    );
    
    // Group items by unitTypeId + flavorId combination
    const consolidatedItems = statusItems.reduce((acc, item) => {
      if (!item.unitTypeId || !item.flavorId) return acc;
      
      const key = `${item.unitTypeId}-${item.flavorId}`;
      if (!acc[key]) {
        acc[key] = {
          unitTypeId: item.unitTypeId,
          flavorId: item.flavorId,
          quantity: 0,
        };
      }
      acc[key].quantity += item.quantity;
      return acc;
    }, {} as Record<string, { unitTypeId: string; flavorId: string; quantity: number }>);

    const consolidatedList = Object.values(consolidatedItems);

    return (
      <div className="space-y-4">
        {/* Consolidated Items Summary - Grid Layout (the open tabs only) */}
        {consolidatedList.length > 0 && isOpenTab && (
          <Card>
            <CardContent className="pt-6">
              <div className="flex items-center justify-between mb-4">
                <h3 className="font-semibold text-lg">
                  Items to Prepare
                  {/* Narrowed by a search or to one customer, this is not the whole prep list: say so. */}
                  {narrowed && (
                    <span className="ml-2 text-sm font-normal text-muted-foreground" data-testid={`text-prep-narrowed-${status}`}>
                      {customerId
                        ? (query ? `for ${who}, orders matching "${searchText}" only` : `for ${who} only`)
                        : `for the orders matching "${searchText}" only`}
                    </span>
                  )}
                </h3>
                <Badge variant="secondary" data-testid={`badge-item-count-${status}`}>
                  {consolidatedList.length} {consolidatedList.length === 1 ? 'item type' : 'item types'}
                </Badge>
              </div>
              
              {/* Build grid: flavors across top, units on side */}
              {(() => {
                // Show ALL flavors in columns
                const gridFlavors = flavors;
                
                // Get unique unit types from consolidated items only
                const uniqueUnitTypeIds = Array.from(new Set(consolidatedList.map(item => item.unitTypeId)));
                const gridUnitTypes = uniqueUnitTypeIds.map(id => unitTypes.find(ut => ut.id === id)).filter(Boolean);
                
                // Create a lookup map for quantities
                const quantityMap = new Map<string, number>();
                consolidatedList.forEach(item => {
                  const key = `${item.unitTypeId}-${item.flavorId}`;
                  quantityMap.set(key, item.quantity);
                });
                
                return (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="font-semibold">Unit Type</TableHead>
                          {gridFlavors.map(flavor => (
                            <TableHead key={flavor!.id} className="text-center font-semibold">
                              {flavor!.name}
                            </TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {gridUnitTypes.map(unitType => (
                          <TableRow key={unitType!.id}>
                            <TableCell className="font-medium">{unitType!.name}</TableCell>
                            {gridFlavors.map(flavor => {
                              const key = `${unitType!.id}-${flavor!.id}`;
                              const quantity = quantityMap.get(key);
                              return (
                                <TableCell 
                                  key={flavor!.id} 
                                  className="text-center"
                                  data-testid={`grid-cell-${unitType!.id}-${flavor!.id}`}
                                >
                                  {quantity ? (
                                    <Badge variant="default">{quantity}</Badge>
                                  ) : (
                                    <span className="text-muted-foreground">—</span>
                                  )}
                                </TableCell>
                              );
                            })}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                );
              })()}
            </CardContent>
          </Card>
        )}

        <div className="flex items-center justify-between gap-3">
          {allowBulk && selectedIds.length > 0 ? (
            <div className="flex items-center gap-3 rounded-md border bg-muted/40 px-3 py-1.5" data-testid={`bulk-bar-${status}`}>
              <span className="text-sm font-medium" data-testid="text-bulk-count">
                {selectedIds.length} selected
              </span>
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="sm" disabled={bulkDeliveryDateMutation.isPending} data-testid="button-bulk-delivery-date">
                    {bulkDeliveryDateMutation.isPending ? (
                      <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    ) : (
                      <CalendarIcon className="w-4 h-4 mr-2" />
                    )}
                    Set delivery day
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0" align="start">
                  <Calendar
                    mode="single"
                    onSelect={(date) => {
                      if (date && !bulkDeliveryDateMutation.isPending) {
                        bulkDeliveryDateMutation.mutate({ orderIds: selectedIds, date });
                      }
                    }}
                  />
                </PopoverContent>
              </Popover>
              <Button variant="ghost" size="sm" onClick={() => setSelectedForBulk(new Set())} data-testid="button-bulk-clear">
                Clear
              </Button>
            </div>
          ) : <div />}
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

        <div className="border rounded-md">
          <Table>
            <TableHeader>
              <TableRow>
                {allowBulk && (
                  <TableHead className="w-[40px]">
                    <Checkbox
                      checked={filteredOrders.length > 0 && filteredOrders.every(o => selectedForBulk.has(o.id))}
                      onCheckedChange={(checked) => {
                        setSelectedForBulk(checked ? new Set(filteredOrders.map(o => o.id)) : new Set());
                      }}
                      aria-label="Select all orders"
                      data-testid={`checkbox-select-all-${status}`}
                    />
                  </TableHead>
                )}
                <TableHead className="w-[50px]"></TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Order Date</TableHead>
                <TableHead>Order Items</TableHead>
                <TableHead>Scheduled Delivery</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="w-[100px]">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {/* Summary Row */}
              <TableRow className="bg-muted/50 font-semibold" data-testid={`row-summary-${status}`}>
                <TableCell colSpan={allowBulk ? 7 : 6} data-testid={`text-summary-${status}`}>
                  {narrowed
                    ? `${Kind}Orders${customerId ? ` for ${who}` : ''}${query ? ` Matching "${searchText}"` : ''}`
                    : status === 'all' ? 'All Orders' : `Total ${Kind}Orders`}
                </TableCell>
                <TableCell className="text-right" data-testid={`text-total-amount-${status}`}>
                  {showsRevenue ? `$${totalAmount.toFixed(2)}` : null}
                </TableCell>
                <TableCell className="text-muted-foreground" data-testid={`text-total-orders-${status}`}>
                  {totalOrders} {totalOrders === 1 ? 'order' : 'orders'}
                </TableCell>
              </TableRow>
              {filteredOrders.map((order) => {
                const customer = customers?.find(c => c.id === order.customerId);
                const isExpanded = expandedRows.has(order.id);
                
                return (
                  <Fragment key={order.id}>
                    <TableRow data-testid={`row-wholesale-order-${order.id}`}>
                      {allowBulk && (
                        <TableCell>
                          <Checkbox
                            checked={selectedForBulk.has(order.id)}
                            onCheckedChange={() => toggleBulkSelection(order.id)}
                            aria-label={`Select order ${order.invoiceNumber}`}
                            data-testid={`checkbox-bulk-${order.id}`}
                          />
                        </TableCell>
                      )}
                      <TableCell>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => toggleRowExpansion(order.id)}
                          data-testid={`button-expand-${order.id}`}
                          className="h-5 w-5"
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-4 h-4" />
                          ) : (
                            <ChevronRight className="w-4 h-4" />
                          )}
                        </Button>
                      </TableCell>
                      <TableCell>
                        <div className="font-medium" data-testid={`text-customer-${order.id}`}>
                          <WholesaleCustomerLink id={customer?.id}>{customer?.businessName || 'Unknown Customer'}</WholesaleCustomerLink>
                          {order.locationName && order.locationName !== 'Main Location' && (
                            <span className="font-normal text-muted-foreground"> — {order.locationName}</span>
                          )}
                        </div>
                        <div className="text-sm text-muted-foreground">
                          Invoice: {order.invoiceNumber}
                        </div>
                      </TableCell>
                      <TableCell data-testid={`text-order-date-${order.id}`}>
                        {new Date(order.orderDate).toLocaleDateString()}
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setSelectedOrderId(order.id)}
                          data-testid={`button-view-items-${order.id}`}
                        >
                          <Eye className="w-4 h-4 mr-2" />
                          View Items
                        </Button>
                      </TableCell>
                      <TableCell>
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button
                              variant="outline"
                              size="sm"
                              className="justify-start text-left font-normal"
                              data-testid={`button-delivery-date-${order.id}`}
                            >
                              <CalendarIcon className="mr-2 h-4 w-4" />
                              {order.deliveryDate ? (
                                format(new Date(order.deliveryDate), "MMM dd, yyyy")
                              ) : (
                                <span className="text-muted-foreground">Set date</span>
                              )}
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-auto p-0" align="start">
                            <Calendar
                              mode="single"
                              selected={order.deliveryDate ? new Date(order.deliveryDate) : undefined}
                              onSelect={(date) => {
                                updateDeliveryDateMutation.mutate({ 
                                  orderId: order.id, 
                                  date: date || null 
                                });
                              }}
                              disabled={updateDeliveryDateMutation.isPending}
                              initialFocus
                            />
                          </PopoverContent>
                        </Popover>
                      </TableCell>
                      <TableCell>
                        <Select
                          value={order.status}
                          onValueChange={(newStatus) => 
                            updateStatusMutation.mutate({ orderId: order.id, status: newStatus })
                          }
                          disabled={updateStatusMutation.isPending}
                        >
                          <SelectTrigger 
                            className="w-[140px]" 
                            data-testid={`select-wholesale-order-status-${order.id}`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="pending" disabled={!isAdmin} data-testid="status-pending">
                              Pending
                            </SelectItem>
                            <SelectItem value="packaged" data-testid="status-packaged">
                              Packaged
                            </SelectItem>
                            <SelectItem value="delivered" data-testid="status-delivered">
                              Delivered
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </TableCell>
                      <TableCell className="text-right font-semibold" data-testid={`text-total-${order.id}`}>
                        ${Number(order.totalAmount).toFixed(2)}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <Button
                            size="icon"
                            variant="ghost"
                            onClick={() => window.open(`/wholesale/invoice/${order.id}`, '_blank')}
                            data-testid={`button-invoice-${order.id}`}
                            title="View Invoice"
                          >
                            <FileText className="w-4 h-4" />
                          </Button>
                          {isAdmin && (
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <Button
                                size="icon"
                                variant="ghost"
                                data-testid={`button-delete-order-${order.id}`}
                                title="Delete Order"
                                className="text-destructive hover:text-destructive"
                              >
                                <Trash2 className="w-4 h-4" />
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>Delete Order</AlertDialogTitle>
                                <AlertDialogDescription>
                                  Delete order {order.invoiceNumber}? It leaves every list, and any stock it took goes back.
                                  It is kept on the Deleted tab, where it can be put back.
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel data-testid={`button-cancel-delete-${order.id}`}>Cancel</AlertDialogCancel>
                                <AlertDialogAction
                                  onClick={() => deleteOrderMutation.mutate(order.id)}
                                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                  data-testid={`button-confirm-delete-${order.id}`}
                                >
                                  {deleteOrderMutation.isPending ? (
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                  ) : "Delete"}
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                    
                    {isExpanded && (
                      <TableRow>
                        <TableCell colSpan={allowBulk ? 9 : 8} className="bg-muted/50">
                          <div className="py-4 px-6 space-y-3">
                            <h4 className="font-semibold text-sm">Customer Details</h4>
                            {/* This order's contact, not the account's: the store's own
                                contact when the order has a location, then the email given
                                at submission, then the account as a last resort. */}
                            <div className="grid grid-cols-2 gap-4 text-sm">
                              <div>
                                <span className="text-muted-foreground">Contact:</span>{" "}
                                <span className="font-medium">{order.locationContactName || customer?.contactName}</span>
                              </div>
                              <div>
                                <span className="text-muted-foreground">Email:</span>{" "}
                                <span className="font-medium">{order.locationEmail || order.contactEmail || customer?.email}</span>
                              </div>
                              <div>
                                <span className="text-muted-foreground">Phone:</span>{" "}
                                <span className="font-medium">{order.locationContactPhone || customer?.phone}</span>
                              </div>
                            </div>
                            {order.notes && (
                              <div className="pt-3 border-t">
                                <span className="text-muted-foreground text-sm">Notes:</span>{" "}
                                <span className="text-sm italic">{order.notes}</span>
                              </div>
                            )}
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
      </div>
    );
  };

  // Counted after the search, so each tab's badge says how many of its orders match.
  const orderCounts = {
    pending: visibleOrders.filter(o => o.status === 'pending').length,
    packaged: visibleOrders.filter(o => o.status === 'packaged').length,
    delivered: visibleOrders.filter(o => o.status === 'delivered').length,
    all: visibleOrders.length,
  };
  // Where a search's matches are, as links to the tabs that hold them.
  const matchTabs = [
    { tab: 'pending', count: orderCounts.pending },
    { tab: 'packaged', count: orderCounts.packaged },
    { tab: 'delivered', count: orderCounts.delivered },
  ].filter(part => part.count > 0);
  const matchCount = orderCounts.pending + orderCounts.packaged + orderCounts.delivered;
  // The Deleted tab is an admin's. Anyone else who lands on it (a link, a login that is
  // not an admin's) sees Pending.
  const shownTab = activeTab === 'deleted' && !isAdmin ? 'pending' : activeTab;
  const showTab = (tab: string) => {
    setActiveTab(tab);
    setSelectedForBulk(new Set());
    // The tab is kept in the address, beside the chosen customer, so a reload shows the
    // same list. Pending is the page's own first tab and needs no saying.
    const url = new URL(window.location.href);
    if (tab === 'pending') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    window.history.replaceState(window.history.state, '', url);
  };
  // A selection made before the list was narrowed is dropped, as on a tab switch.
  const chooseCustomer = (id: string | null) => { setCustomerId(id); setSelectedForBulk(new Set()); };
  const showDeleted = (orderId?: string) => {
    if (orderId) setOpenDeleted({ id: orderId });
    showTab('deleted');
  };
  const tabLink = (tab: string, text: string) => (
    <button
      type="button"
      className={`underline underline-offset-2 hover:text-foreground ${shownTab === tab ? 'font-medium text-foreground' : ''}`}
      onClick={() => showTab(tab)}
      data-testid={`link-matches-${tab}`}
    >
      {text}
    </button>
  );

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12">
        <div className="mb-8">
          <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: 'var(--font-heading)' }}>
            Wholesale Orders
          </h1>
          <p className="text-muted-foreground">
            Manage and track wholesale customer orders
          </p>
        </div>

        {isLoading ? (
          <div className="flex items-center justify-center py-12 gap-2">
            <Loader2 className="w-6 h-6 animate-spin" />
            <span className="text-muted-foreground">Loading orders...</span>
          </div>
        ) : ordersUnread ? (
          // Not read is not empty: say which, with a way to ask again.
          <Card>
            <CardContent className="flex flex-col items-center gap-3 py-12 text-center" data-testid="text-orders-unread">
              <p className="text-muted-foreground">
                {ordersError
                  ? `The orders couldn't be loaded: ${apiErrorMessage(ordersError, 'the request failed')}`
                  : 'Waiting for a connection to load the orders.'}
              </p>
              <Button variant="outline" size="sm" onClick={() => refetchOrders()} disabled={ordersFetching} data-testid="button-retry-orders">
                {ordersFetching && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Try again
              </Button>
            </CardContent>
          </Card>
        ) : orders.length === 0 && deletedOrders.length === 0 && !deletedFailed ? (
          <Card>
            <CardContent className="py-12 text-center">
              <p className="text-muted-foreground">No wholesale orders found</p>
            </CardContent>
          </Card>
        ) : (
          <>
          <div className="mb-6 space-y-3">
            {/* Kept to the width of the screen: the table below can be wider than it, and
                the filter must not ride out of view with it. */}
            <div className="flex max-w-[calc(100vw-3rem)] flex-wrap items-center gap-3">
            <div className="relative w-full max-w-md">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                // A selection made before the list was narrowed is dropped, as on a tab switch.
                onChange={(e) => { setSearch(e.target.value); setSelectedForBulk(new Set()); }}
                placeholder="Search by invoice number, customer or PO #"
                aria-label="Search orders"
                className="pl-9 pr-9"
                data-testid="input-search-orders"
              />
              {search && (
                // A plain button: the Button component is position: relative (its hover
                // layer), which would drop it out of the box and under it.
                <button
                  type="button"
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  onClick={() => { setSearch(''); setSelectedForBulk(new Set()); }}
                  aria-label="Clear the search"
                  data-testid="button-clear-search"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <CustomerFilter
              customers={filterChoices}
              value={customerId}
              onChange={chooseCustomer}
              noun={['order', 'orders']}
              loading={customersLoading}
            />
            </div>
            {narrowed && (
              <div className="space-y-2" data-testid="search-summary">
                <p className="text-sm text-muted-foreground" data-testid="text-search-matches">
                  {/* Three sentences, one shape: a typed search, a chosen customer, or both. */}
                  {matchCount === 0
                    ? (() => {
                      const everywhere = isAdmin && deletedRead && visibleDeleted.length === 0;
                      if (!query) return everywhere ? `No orders for ${who}, deleted ones included.` : `No orders in the list for ${who}.`;
                      const whose = customerId ? ` for ${who}` : '';
                      return everywhere
                        ? `No order${whose} matches "${searchText}", deleted ones included.`
                        : `No order in the list${whose} matches "${searchText}".`;
                    })()
                    : (
                      <>
                        {matchCount} {matchCount === 1 ? 'order' : 'orders'}
                        {customerId && ` for ${who}`}
                        {query && <> {matchCount === 1 ? 'matches' : 'match'} "{searchText}"</>}:{' '}
                        {matchTabs.map((part, i) => (
                          <Fragment key={part.tab}>
                            {i > 0 && ', '}
                            {tabLink(part.tab, `${part.count} ${part.tab}`)}
                          </Fragment>
                        ))}
                        .
                      </>
                    )}
                  {visibleDeleted.length > 0 && (() => {
                    const one = visibleDeleted.length === 1;
                    const link = tabLink('deleted', `${visibleDeleted.length} deleted ${one ? 'order' : 'orders'}`);
                    // A chosen customer alone has no verb to answer: "There is 1 deleted order."
                    if (!query) return <>{' '}There {one ? 'is' : 'are'}{matchCount > 0 ? ' also' : ''} {link}.</>;
                    return (
                      <>
                        {' '}
                        {link}
                        {' '}
                        {matchCount === 0 ? (one ? 'does' : 'do') : (one ? 'matches too' : 'match too')}.
                      </>
                    );
                  })()}
                </p>
                {hiddenByCustomer > 0 && (
                  <p className="text-sm text-muted-foreground" data-testid="text-other-customers-match">
                    {hiddenByCustomer} {hiddenByCustomer === 1 ? "order of another customer matches" : "orders of other customers match"} "{searchText}".{' '}
                    <button
                      type="button"
                      className="underline underline-offset-2 hover:text-foreground"
                      onClick={() => chooseCustomer(null)}
                      data-testid="button-show-all-customers"
                    >
                      Show all customers
                    </button>
                  </p>
                )}
                {isAdmin && <DeletedInvoiceNotice matches={deletedInvoiceMatches} onShow={showDeleted} />}
                {deletedUnread && (
                  deletedLoading ? (
                    <p className="text-sm text-muted-foreground" data-testid="text-deleted-search-loading">
                      Still loading the deleted orders, so they aren't counted here yet.
                    </p>
                  ) : (
                    <DeletedOrdersUnread
                      text="The deleted orders couldn't be loaded, so they aren't covered here. An order that isn't in the list may have been deleted."
                      retrying={deletedFetching}
                      onRetry={() => refetchDeleted()}
                      testId="text-deleted-search-unread"
                    />
                  )
                )}
              </div>
            )}
          </div>
          <Tabs
            value={shownTab}
            onValueChange={showTab}
            data-testid="tabs-wholesale-orders"
          >
            <TabsList className="mb-6">
              <TabsTrigger value="pending" data-testid="tab-pending">
                Pending
                {orderCounts.pending > 0 && (
                  <Badge variant="secondary" className="ml-2">
                    {orderCounts.pending}
                  </Badge>
                )}
              </TabsTrigger>
              <TabsTrigger value="packaged" data-testid="tab-packaged">
                Packaged
                {orderCounts.packaged > 0 && (
                  <Badge variant="secondary" className="ml-2">
                    {orderCounts.packaged}
                  </Badge>
                )}
              </TabsTrigger>
              <TabsTrigger value="delivered" data-testid="tab-delivered">
                Delivered
                {orderCounts.delivered > 0 && (
                  <Badge variant="secondary" className="ml-2">
                    {orderCounts.delivered}
                  </Badge>
                )}
              </TabsTrigger>
              {/* Every order whatever its status, newest first (owner, 2026-12-21). */}
              <TabsTrigger value="all" data-testid="tab-all">
                All
                {orderCounts.all > 0 && (
                  <Badge variant="secondary" className="ml-2">
                    {orderCounts.all}
                  </Badge>
                )}
              </TabsTrigger>
              {/* Deleted orders: an admin's to see and put back. */}
              {isAdmin && (
                <TabsTrigger value="deleted" data-testid="tab-deleted">
                  Deleted
                  {visibleDeleted.length > 0 && (
                    <Badge variant="outline" className="ml-2">
                      {visibleDeleted.length}
                    </Badge>
                  )}
                  {/* Not a count of none: the list has not been read. */}
                  {deletedFailed && (
                    <Badge variant="outline" className="ml-2" aria-label="not loaded">
                      ?
                    </Badge>
                  )}
                </TabsTrigger>
              )}
            </TabsList>

            <TabsContent value="pending">
              {renderOrdersTable('pending')}
            </TabsContent>

            <TabsContent value="packaged">
              {renderOrdersTable('packaged')}
            </TabsContent>

            <TabsContent value="delivered">
              {renderOrdersTable('delivered')}
            </TabsContent>

            <TabsContent value="all">
              {renderOrdersTable('all')}
            </TabsContent>

            {isAdmin && (
              <TabsContent value="deleted">
                {deletedUnread ? (
                  <Card>
                    <CardContent className="py-12">
                      {deletedLoading ? (
                        <div className="flex items-center justify-center gap-2" data-testid="text-deleted-loading">
                          <Loader2 className="w-5 h-5 animate-spin" />
                          <span className="text-muted-foreground">Loading deleted orders...</span>
                        </div>
                      ) : (
                        <DeletedOrdersUnread
                          text="The deleted orders couldn't be loaded. This is not an empty list: there may be deleted orders."
                          retrying={deletedFetching}
                          onRetry={() => refetchDeleted()}
                          testId="text-deleted-unread"
                          centered
                        />
                      )}
                    </CardContent>
                  </Card>
                ) : (
                <DeletedOrdersPanel
                  orders={visibleDeleted}
                  total={deletedOrders.length}
                  emptyText={customerId
                    ? (query ? `No deleted orders for ${who} match "${searchText}".` : `No deleted orders for ${who}.`)
                    : undefined}
                  deleterRecorded={deletedData?.deleterRecorded ?? true}
                  statusLabel={getStatusLabel}
                  openOrder={openDeleted}
                  // The order is back in the list: go to the tab it came back on.
                  onPutBack={(result) => {
                    setOpenDeleted(null);
                    if (['pending', 'packaged', 'delivered'].includes(result.comesBack.status)) showTab(result.comesBack.status);
                  }}
                />
                )}
              </TabsContent>
            )}
          </Tabs>
          </>
        )}
      </div>

      <Dialog open={!!selectedOrderId} onOpenChange={(open) => !open && handleCloseDialog()}>
        <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <div className="flex items-center justify-between gap-4">
              <div>
                <DialogTitle>{isEditMode ? 'Edit Order' : 'Order Details'}</DialogTitle>
                <DialogDescription>
                  Invoice: {selectedOrder?.invoiceNumber}
                </DialogDescription>
              </div>
              {/* Delete lives in the footer, far from the X — top-right had it one
                  slip away from "close" (owner, 2026-09-01). */}
              {!isEditMode && isAdmin && selectedOrder?.status !== 'delivered' && (
                <Button
                  variant="outline"
                  size="sm"
                  className="mr-6"
                  onClick={initializeEditMode}
                  data-testid="button-edit-order"
                >
                  <Pencil className="w-4 h-4 mr-2" />
                  Edit Order
                </Button>
              )}
            </div>
          </DialogHeader>
          
          {selectedOrder && selectedCustomer && (
            <div className="space-y-6">
              <div>
                <h3 className="font-semibold mb-2">Customer Information</h3>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div><strong>Business:</strong> <WholesaleCustomerLink id={selectedCustomer.id}>{selectedCustomer.businessName}</WholesaleCustomerLink></div>
                  <div><strong>Contact:</strong> {orderContact?.name}</div>
                  <div data-testid="text-order-contact-email"><strong>Email:</strong> {orderContact?.email}</div>
                  <div><strong>Phone:</strong> {orderContact?.phone}</div>
                  {orderContact && orderContact.email !== selectedCustomer.email && (
                    <div className="col-span-2 text-muted-foreground" data-testid="text-account-email">
                      <strong>Account email:</strong> {selectedCustomer.email}
                    </div>
                  )}
                </div>
              </div>

              <div>
                <h3 className="font-semibold mb-2">Order Information</h3>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div><strong>Order Date:</strong> {new Date(selectedOrder.orderDate).toLocaleDateString()}</div>
                  <div><strong>Status:</strong> {getStatusLabel(selectedOrder.status)}</div>
                  {selectedOrder.deliveryDate && (
                    <div><strong>Delivery Date:</strong> {new Date(selectedOrder.deliveryDate).toLocaleDateString()}</div>
                  )}
                  <div><strong>Total:</strong> ${Number(selectedOrder.totalAmount).toFixed(2)}</div>
                  {!isEditMode && (
                    <div className="col-span-2" data-testid="text-fulfillment">
                      <strong>Fulfillment:</strong>{' '}
                      {selectedOrder.fulfillmentMethod === 'pickup'
                        ? 'Pickup at the brewery'
                        : `Delivery${selectedOrder.locationName ? ` — ${selectedOrder.locationName}` : ''}`}
                    </div>
                  )}
                </div>
                {!isEditMode && (
                  <div className="mt-3 pt-3 border-t" data-testid="section-order-details">
                    {isEditingDetails ? (
                      <div className="space-y-3">
                        <div>
                          <Label htmlFor="details-po">PO #</Label>
                          <Input
                            id="details-po"
                            value={detailsPo}
                            onChange={(e) => setDetailsPo(e.target.value)}
                            placeholder="Customer's purchase order number"
                            maxLength={50}
                            className="mt-1"
                            data-testid="input-details-po"
                          />
                        </div>
                        <div>
                          <Label htmlFor="details-notes">Notes</Label>
                          <Textarea
                            id="details-notes"
                            value={detailsNotes}
                            onChange={(e) => setDetailsNotes(e.target.value)}
                            placeholder="Anything about this order worth keeping with it"
                            className="mt-1"
                            data-testid="textarea-details-notes"
                          />
                        </div>
                        <div className="flex justify-end gap-2">
                          <Button variant="outline" size="sm" onClick={() => setIsEditingDetails(false)} data-testid="button-cancel-details">
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => selectedOrderId && updateOrderDetailsMutation.mutate({ orderId: selectedOrderId, poNumber: detailsPo, notes: detailsNotes })}
                            disabled={updateOrderDetailsMutation.isPending}
                            data-testid="button-save-details"
                          >
                            {updateOrderDetailsMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                            Save
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1 text-sm">
                          <div>
                            <strong>PO #:</strong>{' '}
                            {selectedOrder.poNumber
                              ? <span data-testid="text-po-number">{selectedOrder.poNumber}</span>
                              : <span className="text-muted-foreground" data-testid="text-po-number">none yet</span>}
                          </div>
                          <div>
                            <strong>Notes:</strong>{' '}
                            {selectedOrder.notes
                              ? <span className="italic whitespace-pre-line" data-testid="text-order-notes">{selectedOrder.notes}</span>
                              : <span className="text-muted-foreground" data-testid="text-order-notes">none</span>}
                          </div>
                        </div>
                        {isAdmin && (
                          <Button variant="outline" size="sm" onClick={openDetailsEditor} data-testid="button-edit-details">
                            <Pencil className="w-3.5 h-3.5 mr-1.5" />
                            {selectedOrder.poNumber || selectedOrder.notes ? 'Edit' : 'Add PO # or notes'}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {isEditMode ? (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <h3 className="font-semibold">Fulfillment</h3>
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        type="button"
                        variant={editFulfillment === 'delivery' ? 'default' : 'outline'}
                        onClick={() => setEditFulfillment('delivery')}
                        data-testid="button-edit-method-delivery"
                      >
                        Delivery
                      </Button>
                      <Button
                        type="button"
                        variant={editFulfillment === 'pickup' ? 'default' : 'outline'}
                        onClick={() => setEditFulfillment('pickup')}
                        data-testid="button-edit-method-pickup"
                      >
                        Pickup
                      </Button>
                    </div>
                    {editFulfillment === 'pickup' ? (
                      <p className="text-xs text-muted-foreground">
                        Collected at the brewery — this order comes off the delivery report and route.
                      </p>
                    ) : (
                      <div>
                        <Label className="text-xs text-muted-foreground">Delivery location</Label>
                        <Select value={editLocationId} onValueChange={setEditLocationId}>
                          <SelectTrigger data-testid="select-edit-location">
                            <SelectValue placeholder="Choose a location" />
                          </SelectTrigger>
                          <SelectContent>
                            {/* Active stores only — plus the order's current one even if it has
                                since been retired, so the picker can show what's set. */}
                            {customerLocations
                              .filter((loc) => loc.isActive || loc.id === selectedOrder.locationId)
                              .map((loc) => (
                                <SelectItem key={loc.id} value={loc.id}>
                                  {locationLabel(loc)}{loc.isActive ? '' : ' (inactive)'}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                        {customerLocations.filter((loc) => loc.isActive).length === 0 && (
                          <p className="text-xs text-muted-foreground mt-1">This customer has no locations on file — add one under Customers, or set the order to pickup.</p>
                        )}
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <h3 className="font-semibold">Order Items</h3>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleAddItem}
                        data-testid="button-add-item"
                      >
                        <Plus className="w-4 h-4 mr-2" />
                        Add Item
                      </Button>
                    </div>
                    <div className="space-y-3">
                      {editItems.map((item, index) => (
                        <div key={index} className="flex items-center gap-2 p-3 border rounded-md">
                          <div className="flex-1">
                            <Label className="text-xs text-muted-foreground">Unit Type</Label>
                            <Select
                              value={item.unitTypeId}
                              onValueChange={(value) => handleItemChange(index, 'unitTypeId', value)}
                            >
                              <SelectTrigger data-testid={`select-unit-type-${index}`}>
                                <SelectValue placeholder="Select unit type" />
                              </SelectTrigger>
                              <SelectContent>
                                {/* A unit switched off on Wholesale Units can't be added, but a line
                                    that already has it keeps showing it (bottles, 2026-12-04). */}
                                {unitTypes.filter((ut) => ut.isActive !== false || ut.id === item.unitTypeId).map((ut) => (
                                  <SelectItem key={ut.id} value={ut.id}>
                                    {ut.name}{ut.isActive === false ? " (no longer sold)" : ""}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="flex-1">
                            <Label className="text-xs text-muted-foreground">Flavor</Label>
                            <Select
                              value={item.flavorId}
                              onValueChange={(value) => handleItemChange(index, 'flavorId', value)}
                            >
                              <SelectTrigger data-testid={`select-flavor-${index}`}>
                                <SelectValue placeholder="Select flavor" />
                              </SelectTrigger>
                              <SelectContent>
                                {flavors.map((f) => (
                                  <SelectItem key={f.id} value={f.id}>
                                    {f.name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="w-20">
                            <Label className="text-xs text-muted-foreground">Qty</Label>
                            <Input
                              type="number"
                              min="1"
                              value={item.quantity}
                              onChange={(e) => handleItemChange(index, 'quantity', e.target.value)}
                              data-testid={`input-quantity-${index}`}
                            />
                          </div>
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => handleRemoveItem(index)}
                            disabled={editItems.length <= 1}
                            data-testid={`button-remove-item-${index}`}
                            className="mt-5"
                          >
                            <Trash2 className="w-4 h-4 text-destructive" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div>
                    <Label htmlFor="edit-po">PO #</Label>
                    <Input
                      id="edit-po"
                      value={editPoNumber}
                      onChange={(e) => setEditPoNumber(e.target.value)}
                      placeholder="Customer's purchase order number"
                      className="mt-1"
                      data-testid="input-edit-po"
                    />
                  </div>

                  <div>
                    <Label htmlFor="edit-notes">Notes</Label>
                    <Textarea
                      id="edit-notes"
                      value={editNotes}
                      onChange={(e) => setEditNotes(e.target.value)}
                      placeholder="Add any notes about this order..."
                      className="mt-1"
                      data-testid="textarea-notes"
                    />
                  </div>
                </div>
              ) : (
                <div>
                  <h3 className="font-semibold mb-2">Order Items</h3>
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
                      {orderItems.map((item) => {
                        const subtotal = Number(item.unitPrice) * item.quantity;
                        const unitType = unitTypes.find(ut => ut.id === item.unitTypeId);
                        const flavor = flavors.find(f => f.id === item.flavorId);
                        const itemName = `${flavor?.name || 'Unknown Flavor'} - ${unitType?.name || 'Unknown Unit Type'}`;
                        
                        return (
                          <TableRow key={item.id}>
                            <TableCell>{itemName}</TableCell>
                            <TableCell className="text-right">{item.quantity}</TableCell>
                            <TableCell className="text-right">${Number(item.unitPrice).toFixed(2)}</TableCell>
                            <TableCell className="text-right">${subtotal.toFixed(2)}</TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}

          {!isEditMode && isAdmin && (
            <div className="flex justify-start pt-2 border-t">
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive hover:bg-destructive/10"
                    data-testid="button-delete-order"
                  >
                    <Trash2 className="w-4 h-4 mr-2" />
                    Delete order
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete Order</AlertDialogTitle>
                    <AlertDialogDescription>
                      Delete this order ({selectedOrder?.invoiceNumber})? It leaves every list, and any stock it took goes back.
                      It is kept on the Deleted tab, where it can be put back.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel data-testid="button-cancel-delete">Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => selectedOrderId && deleteOrderMutation.mutate(selectedOrderId)}
                      className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                      data-testid="button-confirm-delete"
                    >
                      {deleteOrderMutation.isPending ? (
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                      ) : null}
                      Delete
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          )}

          {isEditMode && (
            <DialogFooter className="gap-2">
              <Button
                variant="outline"
                onClick={() => setIsEditMode(false)}
                data-testid="button-cancel-edit"
              >
                Cancel
              </Button>
              <Button
                onClick={handleSaveOrder}
                disabled={updateOrderMutation.isPending}
                data-testid="button-save-order"
              >
                {updateOrderMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Save Changes
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </StaffLayout>
  );
}
