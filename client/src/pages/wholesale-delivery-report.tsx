import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { WholesaleOrder, WholesaleCustomer, WholesaleOrderItem, Product, WholesaleUnitType, Flavor } from "@shared/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CalendarIcon, Printer } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { DeliveriesTabs, useSharedDeliveryDate } from "@/components/staff/deliveries-tabs";
import { format, startOfWeek, endOfWeek, addDays } from "date-fns";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest } from "@/lib/queryClient";
import { RetailCustomerLink, WholesaleCustomerLink } from "@/components/customers/customer-link";
import { dayInWords, deliveryAddressFull, type RetailDelivery } from "@shared/retail-delivery";

type ReportView = "daily" | "weekly";

export default function WholesaleDeliveryReport() {
  const { user } = useAuth();
  const [reportView, setReportView] = useState<ReportView>("daily");
  const [selectedDate, setSelectedDate] = useSharedDeliveryDate();
  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';

  // Calculate date range based on view
  // For weekly: use half-open range [Monday 00:00, next Monday 00:00) to avoid timezone issues
  const startDate = reportView === "weekly" 
    ? startOfWeek(selectedDate, { weekStartsOn: 1 }) // Monday at 00:00:00 local
    : selectedDate;
  const endDate = reportView === "weekly"
    ? addDays(startOfWeek(selectedDate, { weekStartsOn: 1 }), 7) // Next Monday at 00:00:00 local (exclusive upper bound)
    : selectedDate;

  const { data: orders = [], isLoading: ordersLoading } = useQuery<WholesaleOrder[]>({
    queryKey: ["/api/wholesale/delivery-report", reportView, startDate.toISOString(), endDate.toISOString()],
    queryFn: async () => {
      const url = reportView === "daily"
        ? `/api/wholesale/delivery-report?date=${selectedDate.toISOString()}`
        : `/api/wholesale/delivery-report?startDate=${startDate.toISOString()}&endDate=${endDate.toISOString()}`;
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error('Failed to fetch delivery report');
      }
      return response.json();
    },
    // The app default is staleTime: Infinity — delivery dates edited on the orders
    // page never showed here until a full reload, so the report claimed yesterday's
    // schedule. Keep the day's list live.
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });
  
  // Retail orders put on a delivery day (owner, 2026-12-22) are on the day's run too.
  // Asked by calendar day, the day as the screen shows it; a week is Monday to Sunday.
  const retailFrom = format(startDate, "yyyy-MM-dd");
  const retailTo = format(endDate, "yyyy-MM-dd");
  const { data: retailDeliveries = [] } = useQuery<RetailDelivery[]>({
    queryKey: reportView === "daily"
      ? ["/api/delivery/retail", retailFrom]
      : ["/api/delivery/retail-range", retailFrom, retailTo],
    queryFn: async () => apiRequest("GET", reportView === "daily"
      ? `/api/delivery/retail/${retailFrom}`
      : `/api/delivery/retail-range?from=${retailFrom}&to=${retailTo}`),
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });

  const { data: customers = [] } = useQuery<WholesaleCustomer[]>({
    queryKey: ["/api/wholesale/customers"],
  });

  const { data: products = [] } = useQuery<Product[]>({
    queryKey: ["/api/products"],
  });

  // Switched-off units too, so an order placed before a unit was retired still names it.
  const { data: unitTypes = [] } = useQuery<WholesaleUnitType[]>({
    queryKey: ["/api/wholesale-unit-types", "includeInactive"],
    queryFn: async () => apiRequest("GET", "/api/wholesale-unit-types?includeInactive=true"),
  });

  const { data: flavors = [] } = useQuery<Flavor[]>({
    queryKey: ["/api/flavors"],
  });

  const { data: allOrderItems = [] } = useQuery<WholesaleOrderItem[]>({
    queryKey: ["/api/wholesale/all-order-items"],
    queryFn: async () => {
      const items: WholesaleOrderItem[] = [];
      for (const order of orders) {
        const response = await fetch(`/api/wholesale/orders/${order.id}/items`);
        if (response.ok) {
          const orderItems = await response.json();
          items.push(...orderItems);
        }
      }
      return items;
    },
    enabled: orders.length > 0,
  });

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'pending': return 'secondary';
      case 'delivered': return 'default';
      default: return 'secondary';
    }
  };

  const handlePrint = () => {
    window.print();
  };

  const totalAmount = orders.reduce((sum, order) => sum + Number(order.totalAmount), 0);
  const totalOrders = orders.length;

  const reportTitle = reportView === "daily" ? "Daily Delivery Report" : "Weekly Delivery Report";
  // For display: show actual week end (Sunday) not the exclusive bound (next Monday)
  const displayEndDate = reportView === "weekly" ? addDays(endDate, -1) : endDate;
  const dateRangeText = reportView === "daily" 
    ? format(selectedDate, "PPP")
    : `${format(startDate, "MMM d")} - ${format(displayEndDate, "MMM d, yyyy")}`;
  const detailDateText = reportView === "daily"
    ? format(selectedDate, "MMMM d, yyyy")
    : `week of ${format(startDate, "MMMM d, yyyy")} (${format(startDate, "MMM d")} - ${format(displayEndDate, "MMM d")})`;

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12">
        <DeliveriesTabs />
        <div className="flex items-center justify-between mb-8 print:hidden">
          <div>
            <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: 'var(--font-heading)' }}>
              {reportTitle}
            </h1>
            <p className="text-muted-foreground">
              View and print wholesale delivery schedules
            </p>
          </div>
          <div className="flex items-center gap-4">
                <Tabs value={reportView} onValueChange={(value) => setReportView(value as ReportView)}>
                  <TabsList>
                    <TabsTrigger value="daily" data-testid="tab-daily">Daily</TabsTrigger>
                    <TabsTrigger value="weekly" data-testid="tab-weekly">Weekly</TabsTrigger>
                  </TabsList>
                </Tabs>

                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      className="justify-start text-left font-normal"
                      data-testid="button-select-date"
                    >
                      <CalendarIcon className="mr-2 h-4 w-4" />
                      {dateRangeText}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0">
                    <Calendar
                      mode="single"
                      selected={selectedDate}
                      onSelect={(date) => date && setSelectedDate(date)}
                      initialFocus
                    />
                  </PopoverContent>
                </Popover>

                <Button
                  variant="outline"
                  onClick={handlePrint}
                  data-testid="button-print"
                >
                  <Printer className="mr-2 h-4 w-4" />
                  Print Report
                </Button>
          </div>
        </div>

        <div className="space-y-6">
          <div className="hidden print:block mb-6">
                <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: 'var(--font-heading)' }}>
                  {reportTitle}
                </h1>
                <p className="text-lg text-muted-foreground">
                  {reportView === "daily" ? format(selectedDate, "PPPP") : dateRangeText}
                </p>
              </div>

              <div className={`grid gap-4 ${isAdmin ? 'md:grid-cols-3 print:grid-cols-3' : 'md:grid-cols-2 print:grid-cols-2'}`}>
                <Card>
                  <CardHeader className="space-y-0 pb-2">
                    <CardTitle className="text-sm font-medium">Total Orders</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold" data-testid="text-total-orders">{totalOrders}</div>
                    {retailDeliveries.length > 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="text-total-retail">
                        Wholesale. {retailDeliveries.length === 1 ? "1 retail order is" : `${retailDeliveries.length} retail orders are`} listed below.
                      </p>
                    )}
                  </CardContent>
                </Card>
                
                {isAdmin && (
                  <Card>
                    <CardHeader className="space-y-0 pb-2">
                      <CardTitle className="text-sm font-medium">Total Value</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold" data-testid="text-total-value">
                        ${totalAmount.toFixed(2)}
                      </div>
                    </CardContent>
                  </Card>
                )}

                <Card>
                  <CardHeader className="space-y-0 pb-2">
                    <CardTitle className="text-sm font-medium">Unique Customers</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold" data-testid="text-unique-customers">
                      {new Set(orders.map(o => o.customerId)).size}
                    </div>
                  </CardContent>
                </Card>
              </div>

              <Card>
                <CardHeader>
                  <CardTitle style={{ fontFamily: 'var(--font-heading)' }}>
                    Scheduled Deliveries
                  </CardTitle>
                  <CardDescription>
                    {reportView === "daily" 
                      ? `Orders scheduled for delivery on ${detailDateText}`
                      : `Orders scheduled for delivery during the ${detailDateText}`
                    }
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {ordersLoading ? (
                    <div className="space-y-3">
                      {[1, 2, 3].map((i) => (
                        <div key={i} className="h-24 bg-muted rounded-lg animate-pulse" />
                      ))}
                    </div>
                  ) : orders.length > 0 ? (
                    <div className="space-y-4">
                      {orders.map((order) => {
                        const customer = customers.find(c => c.id === order.customerId);
                        const orderItems = allOrderItems.filter(item => item.orderId === order.id);
                        
                        return (
                          <div 
                            key={order.id} 
                            className="border rounded-lg p-4 space-y-3 print:break-inside-avoid"
                            data-testid={`delivery-${order.id}`}
                          >
                            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                              <div className="flex-1">
                                <div className="flex items-center gap-3 mb-2">
                                  <h3 className="font-semibold text-lg">
                                    <WholesaleCustomerLink id={customer?.id}>{customer?.businessName || 'Unknown Customer'}</WholesaleCustomerLink>
                                    {(order as any).location?.locationName && (order as any).location.locationName !== 'Main Location' && (
                                      <span className="font-normal text-muted-foreground"> — {(order as any).location.locationName}</span>
                                    )}
                                  </h3>
                                  <Badge variant={getStatusColor(order.status)} className="capitalize">
                                    {order.status}
                                  </Badge>
                                </div>
                                {/* The store's own details when a location exists; account fields otherwise. */}
                                <div className="text-sm text-muted-foreground space-y-1">
                                  <p>Contact: {(order as any).location?.contactName || customer?.contactName}</p>
                                  <p>Phone: {(order as any).location?.contactPhone || customer?.phone}</p>
                                  <p>Address: {(order as any).location
                                    ? `${(order as any).location.address}, ${(order as any).location.city}`
                                    : customer?.address}</p>
                                  {order.notes && (
                                    <p className="italic mt-2">Notes: {order.notes}</p>
                                  )}
                                </div>
                              </div>
                              {/* Order and line amounts are admin-and-up like the Total Value
                                  card (owner, 2026-09-30): staff and drivers get the items. */}
                              {isAdmin && (
                                <div className="text-right">
                                  <p className="text-sm text-muted-foreground">Order Total</p>
                                  <p className="text-2xl font-bold">
                                    ${Number(order.totalAmount).toFixed(2)}
                                  </p>
                                </div>
                              )}
                            </div>

                            {orderItems.length > 0 && (
                              <div className="mt-3 pt-3 border-t">
                                <p className="text-sm font-medium mb-2">Items:</p>
                                <div className="space-y-2">
                                  {orderItems.map((item) => {
                                    let productName = 'Unknown Product';
                                    
                                    // New system: use unitTypeId and flavorId
                                    if (item.unitTypeId && item.flavorId) {
                                      const unitType = unitTypes.find(u => u.id === item.unitTypeId);
                                      const flavor = flavors.find(f => f.id === item.flavorId);
                                      if (unitType && flavor) {
                                        productName = `${flavor.name} (${unitType.name})`;
                                      } else if (unitType) {
                                        productName = unitType.name;
                                      } else if (flavor) {
                                        productName = flavor.name;
                                      }
                                    } 
                                    // Legacy system: use productId
                                    else if (item.productId) {
                                      const product = products.find(p => p.id === item.productId);
                                      if (product) {
                                        productName = product.name;
                                      }
                                    }
                                    
                                    return (
                                      <div 
                                        key={item.id}
                                        className="flex items-center justify-between text-sm"
                                      >
                                        <span>
                                          {productName} × {item.quantity}
                                        </span>
                                        {isAdmin && (
                                          <span className="font-medium">
                                            ${(Number(item.unitPrice) * item.quantity).toFixed(2)}
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-center py-12">
                      <p className="text-muted-foreground">
                        {retailDeliveries.length > 0 ? "No wholesale deliveries scheduled for this date" : "No deliveries scheduled for this date"}
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>

              {/* Only when there are some, so the report is as it was on every other day. */}
              {retailDeliveries.length > 0 && (
                <Card data-testid="card-report-retail">
                  <CardHeader>
                    <CardTitle style={{ fontFamily: 'var(--font-heading)' }}>
                      Retail Orders
                    </CardTitle>
                    <CardDescription>
                      {reportView === "daily"
                        ? `Retail orders driven to the customer on ${detailDateText}`
                        : `Retail orders driven to the customer during the ${detailDateText}`
                      }
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <div className="space-y-4">
                      {retailDeliveries.map((d) => (
                        <div
                          key={d.id}
                          className="border rounded-lg p-4 space-y-3 print:break-inside-avoid"
                          data-testid={`report-retail-${d.id}`}
                        >
                          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                            <div className="flex-1">
                              <div className="flex flex-wrap items-center gap-3 mb-2">
                                <h3 className="font-semibold text-lg">
                                  <RetailCustomerLink userId={d.userId} email={d.customerEmail}>{d.customerName}</RetailCustomerLink>
                                  <span className="font-normal text-muted-foreground"> · #{d.orderNumber}</span>
                                </h3>
                                <Badge variant={d.delivered ? 'default' : 'secondary'}>
                                  {d.delivered ? 'Delivered' : 'To deliver'}
                                </Badge>
                                {/* What the driver collects is a handling note, shown to everyone. */}
                                <Badge variant="outline">{d.due > 0 ? `$${d.due.toFixed(2)} due` : 'Paid'}</Badge>
                              </div>
                              <div className="text-sm text-muted-foreground space-y-1">
                                {reportView === "weekly" && <p>Day: {dayInWords(d.day, "EEEE, MMM d")}</p>}
                                {d.customerPhone && <p>Phone: {d.customerPhone}</p>}
                                <p>Address: {deliveryAddressFull(d)}</p>
                                {d.notes && <p className="italic mt-2">Driver notes: {d.notes}</p>}
                                {d.orderNotes && <p className="italic">Order notes: {d.orderNotes}</p>}
                              </div>
                            </div>
                            {isAdmin && (
                              <div className="text-right">
                                <p className="text-sm text-muted-foreground">Order Total</p>
                                <p className="text-2xl font-bold">
                                  ${d.total.toFixed(2)}
                                </p>
                              </div>
                            )}
                          </div>
                          {d.lines.length > 0 && (
                            <div className="mt-3 pt-3 border-t">
                              <p className="text-sm font-medium mb-2">Items:</p>
                              <div className="space-y-2">
                                {d.lines.map((line, i) => (
                                  <div key={i} className="text-sm">{line.label} × {line.quantity}</div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </CardContent>
                </Card>
              )}
        </div>
      </div>
    </StaffLayout>
  );
}
