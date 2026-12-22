import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Subscription, Product, RetailOrder } from "@shared/schema";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PaymentMethodsOnFile } from "@/pages/account";
import { Package, Repeat, Plus, Trash2, X, CreditCard, ShoppingCart, Mail, SkipForward, PauseCircle, PlayCircle } from "lucide-react";
import { format, startOfWeek } from "date-fns";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";
import { reloadCart } from "@/lib/cart-refresh";
import { flavorOptionLabel } from "@/lib/flavor-display";
import { useToast } from "@/hooks/use-toast";
import { useBillingPortal } from "@/hooks/use-billing-portal";
import { ToastAction } from "@/components/ui/toast";
import { useLocation } from "wouter";
import { PickupInfo } from "@/components/pickup-info";
import { frequencyLabel, FREQUENCY_OPTIONS } from "@shared/subscription-frequency";
import { RETAIL_DELIVERY, dayInWords, deliveryAddressFull, retailScheduledDay } from "@shared/retail-delivery";

type SubscriptionItem = {
  id: string;
  subscriptionId: string;
  productId: string;
  quantity: number;
  product?: Product;
};

type SubscriptionWithItems = Subscription & {
  items: SubscriptionItem[];
};

// One line of a past order, from either item table (see /api/my-orders).
type OrderLine = {
  id: string;
  productName: string;
  flavorName: string | null; // chosen on a multi-flavor product
  notes: string | null; // a split case's "Split: 6 A / 6 B"
  quantity: number;
  unitPrice: string;
};

type OrderWithDetails = {
  order: RetailOrder;
  lines: OrderLine[];
};

// Going to Stripe and back is a full page load, so the tab the customer left
// from is kept for the trip and read back when the page opens again.
type AccountTab = "orders" | "subscriptions";
const RETURN_TAB_KEY = "my-account-return-tab";
const asTab = (value: string | null): AccountTab | null =>
  value === "orders" || value === "subscriptions" ? value : null;
// A link can ask for a tab: the failed-payment email opens on the subscription.
const linkedTab = () => asTab(new URLSearchParams(window.location.search).get("tab"));
function returnTab(): AccountTab | null {
  try {
    return asTab(sessionStorage.getItem(RETURN_TAB_KEY));
  } catch {
    return null; // storage can be blocked; the page then opens on its usual tab
  }
}
function forgetReturnTab() {
  try {
    sessionStorage.removeItem(RETURN_TAB_KEY);
  } catch {
    // nothing was kept
  }
}

export default function MyAccount() {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const [selectedWeeksDelay, setSelectedWeeksDelay] = useState<Record<string, number>>({});
  const [selectedFrequency, setSelectedFrequency] = useState<Record<string, string>>({});
  const [addProductDialog, setAddProductDialog] = useState<{ open: boolean; subscriptionId: string | null }>({ 
    open: false, 
    subscriptionId: null 
  });
  const [cancelDialog, setCancelDialog] = useState<{ open: boolean; subscriptionId: string | null }>({ 
    open: false, 
    subscriptionId: null 
  });
  const [selectedNewProduct, setSelectedNewProduct] = useState<string>("");
  const [selectedNewQuantity, setSelectedNewQuantity] = useState<number>(1);
  const [selectedNewFlavor, setSelectedNewFlavor] = useState<string>("");
  // Split cases live under the MIXED choice: picking Mixed asks "a little of
  // everything, or just two flavors?". A/B are the pick-2 flavors.
  const [newPickTwo, setNewPickTwo] = useState(false);
  const [newPickA, setNewPickA] = useState<string>("");
  const [newPickB, setNewPickB] = useState<string>("");

  // Orders and subscriptions change server-side (webhooks, staff actions), so
  // refetch on every visit — the app-wide staleTime: Infinity would otherwise
  // show a stale list until a hard reload.
  const { data: subscriptions, isLoading: subscriptionsLoading } = useQuery<SubscriptionWithItems[]>({
    queryKey: ["/api/my-subscriptions"],
    staleTime: 0,
    refetchOnMount: "always",
  });

  const { data: orders, isLoading: ordersLoading } = useQuery<OrderWithDetails[]>({
    queryKey: ["/api/my-orders"],
    staleTime: 0,
    refetchOnMount: "always",
  });

  const { data: products } = useQuery<Product[]>({
    queryKey: ["/api/products"],
  });

  const { data: retailProducts } = useQuery<any[]>({
    queryKey: ["/api/retail-products"],
  });

  const updateSubscriptionMutation = useMutation({
    mutationFn: async ({ subscriptionId, updates }: { subscriptionId: string; updates: any }) => {
      return await apiRequest("PATCH", `/api/my-subscriptions/${subscriptionId}`, updates);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      toast({
        title: "Subscription updated",
        description: "Your subscription has been updated successfully",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to update subscription",
        variant: "destructive",
      });
    },
  });

  const addItemMutation = useMutation({
    mutationFn: async ({ subscriptionId, productId, quantity }: { subscriptionId: string; productId: string; quantity: number }) => {
      return await apiRequest("POST", `/api/my-subscriptions/${subscriptionId}/items`, { productId, quantity });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      setAddProductDialog({ open: false, subscriptionId: null });
      setSelectedNewProduct("");
      setSelectedNewQuantity(1);
      toast({
        title: "Product added",
        description: "Product added to your subscription",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to add product",
        variant: "destructive",
      });
    },
  });

  const addRetailItemMutation = useMutation({
    mutationFn: async ({ subscriptionId, retailProductId, selectedFlavorId, splitFlavorId, quantity }: {
      subscriptionId: string;
      retailProductId: string;
      selectedFlavorId?: string | null;
      splitFlavorId?: string | null;
      quantity: number;
    }) => {
      return await apiRequest("POST", `/api/retail-subscriptions/${subscriptionId}/items`, {
        retailProductId,
        selectedFlavorId: selectedFlavorId || null,
        splitFlavorId: splitFlavorId || null,
        quantity
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      setAddProductDialog({ open: false, subscriptionId: null });
      setSelectedNewProduct("");
      setSelectedNewQuantity(1);
      setSelectedNewFlavor("");
      setNewPickTwo(false);
      setNewPickA("");
      setNewPickB("");
      toast({
        title: "Product added",
        description: "Product added to your subscription",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to add product",
        variant: "destructive",
      });
    },
  });

  const removeItemMutation = useMutation({
    mutationFn: async ({ subscriptionId, itemId }: { subscriptionId: string; itemId: string }) => {
      return await apiRequest("DELETE", `/api/my-subscriptions/${subscriptionId}/items/${itemId}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      toast({
        title: "Product removed",
        description: "Product removed from your subscription",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to remove product",
        variant: "destructive",
      });
    },
  });

  /**
   * Lifecycle actions (pause / resume / skip / reactivate). One mutation covers all
   * four since they share a shape; the toast explains what actually changed, because
   * previously every action produced the same generic "updated successfully".
   */
  const retryChargeMutation = useMutation({
    mutationFn: async (subscriptionId: string) => apiRequest("POST", `/api/my-subscriptions/${subscriptionId}/retry-charge`),
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/my-orders"] });
      toast({ title: "Payment retried", description: res.message });
    },
    onError: (e: unknown) => toast({ title: "Payment didn't go through", description: apiErrorMessage(e, "Please try again."), variant: "destructive" }),
  });

  const lifecycleMutation = useMutation({
    mutationFn: async ({ subscriptionId, action }: { subscriptionId: string; action: 'pause' | 'resume' | 'skip' | 'reactivate' }) => {
      return await apiRequest("POST", `/api/my-subscriptions/${subscriptionId}/${action}`);
    },
    onSuccess: (updated: any, { action }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      const nextPickup = updated?.nextDeliveryDate
        ? format(new Date(updated.nextDeliveryDate), "MMMM d")
        : null;
      const messages: Record<string, { title: string; description: string }> = {
        pause: {
          title: "Subscription paused",
          description: "You won't be charged again until you resume. Nothing else changes.",
        },
        resume: {
          title: "Subscription resumed",
          description: nextPickup ? `Your next pickup is ${nextPickup}.` : "Your subscription is active again.",
        },
        skip: {
          title: "Pickup skipped",
          description: nextPickup ? `You won't be charged for this cycle. Next pickup: ${nextPickup}.` : "Your next pickup was skipped.",
        },
        reactivate: {
          title: "Subscription reactivated",
          description: nextPickup ? `Welcome back — your next pickup is ${nextPickup}.` : "Your subscription is active again.",
        },
      };
      toast(messages[action]);
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't update subscription",
        description: error?.message?.replace(/^\d+:\s*/, "") || "Please try again.",
        variant: "destructive",
      });
    },
  });

  const cancelSubscriptionMutation = useMutation({
    mutationFn: async (subscriptionId: string) => {
      return await apiRequest("DELETE", `/api/my-subscriptions/${subscriptionId}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      setCancelDialog({ open: false, subscriptionId: null });
      toast({
        title: "Subscription cancelled",
        description: "Your subscription has been cancelled",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to cancel subscription",
        variant: "destructive",
      });
    },
  });

  const billingPortal = useBillingPortal();
  const [tab, setTab] = useState<AccountTab>(() => linkedTab() ?? returnTab() ?? "orders");
  // Read once: a later visit opens on the usual tab again. "pageshow" also covers
  // Back from Stripe, which can bring this page back without loading it.
  useEffect(() => {
    forgetReturnTab();
    window.addEventListener("pageshow", forgetReturnTab);
    return () => window.removeEventListener("pageshow", forgetReturnTab);
  }, []);
  const openBillingPortal = () => {
    try {
      sessionStorage.setItem(RETURN_TAB_KEY, tab);
    } catch {
      // storage can be blocked; coming back then opens on the usual tab
    }
    billingPortal.open();
  };

  const updateFlavorMutation = useMutation({
    mutationFn: async ({ subscriptionId, itemId, selectedFlavorId }: { subscriptionId: string; itemId: string; selectedFlavorId: string }) => {
      return await apiRequest("PATCH", `/api/retail-subscriptions/${subscriptionId}/items/${itemId}/flavor`, { selectedFlavorId });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      toast({
        title: "Flavor updated",
        description: "Your flavor selection has been updated",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update flavor",
        variant: "destructive",
      });
    },
  });

  const updateQuantityMutation = useMutation({
    mutationFn: async ({ subscriptionId, itemId, quantity }: { subscriptionId: string; itemId: string; quantity: number }) => {
      return await apiRequest("PATCH", `/api/retail-subscriptions/${subscriptionId}/items/${itemId}/quantity`, { quantity });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/my-subscriptions"] });
      toast({
        title: "Quantity updated",
        description: "Your subscription quantity has been updated",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update quantity",
        variant: "destructive",
      });
    },
  });

  // After a reorder, checkout only once the cart has been read fresh from the
  // server: checkout reads a cached cart as current, and a stale empty one sent
  // the customer back to the shop. If that read fails the items are still in the
  // cart, so say so and offer to read it again; the reorder itself is never
  // repeated, and the header cart reads it afresh on opening too (review,
  // 2026-09-23).
  const checkoutAfterReorder = async (message: string, leftSomethingOut: boolean): Promise<void> => {
    if (await reloadCart(queryClient)) {
      toast({
        title: "Items added to cart",
        description: message,
        // What was left out is worth reading, not just registering.
        ...(leftSomethingOut ? { duration: 8000 } : {}),
      });
      setLocation("/cart-checkout");
      return;
    }
    toast({
      title: "Items added to cart",
      description: `${message} Your cart didn't load just now.`,
      duration: 20000,
      action: (
        <ToastAction altText="Load the cart again" onClick={() => void checkoutAfterReorder(message, leftSomethingOut)} data-testid="button-reorder-retry-cart">
          Try again
        </ToastAction>
      ),
    });
  };

  const reorderMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest("POST", `/api/orders/${orderId}/reorder`);
    },
    onSuccess: async (data: any) => {
      // The server says what went in and names anything that didn't.
      const message = data?.message || "Your order items have been added to the cart.";
      const leftSomethingOut = (data?.unavailable?.length ?? 0) + (data?.pickAgain?.length ?? 0) > 0;
      await checkoutAfterReorder(message, leftSomethingOut);
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't reorder",
        // The server's own words, e.g. which items are no longer available.
        description: apiErrorMessage(error, "Failed to reorder items"),
        variant: "destructive",
      });
    },
  });

  const resendEmailMutation = useMutation({
    mutationFn: async (orderId: string) => {
      return await apiRequest("POST", `/api/orders/${orderId}/resend-email`);
    },
    onSuccess: (data: any) => {
      toast({
        title: "Email sent",
        description: data.message || "Order confirmation email has been resent",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to resend confirmation email",
        variant: "destructive",
      });
    },
  });

  const handleDelayPickup = (subscriptionId: string) => {
    const weeksToDelay = selectedWeeksDelay[subscriptionId];
    if (!weeksToDelay) {
      toast({
        title: "Error",
        description: "Please select how many weeks to delay",
        variant: "destructive",
      });
      return;
    }

    updateSubscriptionMutation.mutate({
      subscriptionId,
      updates: { 
        weeksToDelay,
      },
    });
    
    setSelectedWeeksDelay(prev => {
      const updated = { ...prev };
      delete updated[subscriptionId];
      return updated;
    });
  };

  const handleChangeFrequency = (subscriptionId: string) => {
    const newFrequency = selectedFrequency[subscriptionId];
    if (!newFrequency) {
      toast({
        title: "Error",
        description: "Please select a frequency",
        variant: "destructive",
      });
      return;
    }

    updateSubscriptionMutation.mutate({
      subscriptionId,
      updates: { subscriptionFrequency: newFrequency },
    });
    
    setSelectedFrequency(prev => {
      const updated = { ...prev };
      delete updated[subscriptionId];
      return updated;
    });
  };

  const handleMoveToNextWeek = (subscriptionId: string) => {
    updateSubscriptionMutation.mutate({
      subscriptionId,
      updates: { advanceToNextWeek: true },
    });
  };

  const handleAddProduct = () => {
    if (!selectedNewProduct || !addProductDialog.subscriptionId) {
      toast({
        title: "Error",
        description: "Please select a product",
        variant: "destructive",
      });
      return;
    }

    // Check if selected product is multi-flavor and requires flavor selection
    const selectedProduct = retailProducts?.find(p => p.id === selectedNewProduct);
    if (selectedProduct?.productType === 'multi-flavor' && !selectedNewFlavor) {
      toast({
        title: "Error",
        description: "Please select a flavor",
        variant: "destructive",
      });
      return;
    }
    // Picking Mixed on an allowSplit product with "Pick 2" on sends the two chosen
    // flavors as a split; everything else is a plain flavored case.
    const isSplitProduct = !!(selectedProduct as any)?.allowSplit;
    const chosenName = (selectedProduct as any)?.flavors?.find((f: any) => f.id === selectedNewFlavor)?.name;
    const pick2Active = isSplitProduct && chosenName === 'Mixed' && newPickTwo;
    if (pick2Active && (!newPickA || !newPickB || newPickA === newPickB)) {
      toast({
        title: "Pick two flavors",
        description: "Choose two different flavors for your case",
        variant: "destructive",
      });
      return;
    }

    addRetailItemMutation.mutate({
      subscriptionId: addProductDialog.subscriptionId,
      retailProductId: selectedNewProduct,
      selectedFlavorId: (pick2Active ? newPickA : selectedNewFlavor) || null,
      splitFlavorId: pick2Active ? newPickB : null,
      quantity: selectedNewQuantity,
    });
  };

  const handleRemoveItem = (subscriptionId: string, itemId: string, productLabel?: string) => {
    // Confirm first — this fired straight from a trash icon with no undo, permanently
    // altering a recurring order on a mis-click.
    const label = productLabel ? `"${productLabel}"` : "this product";
    if (!confirm(`Remove ${label} from your subscription?\n\nThis applies to your next pickup onward.`)) {
      return;
    }
    removeItemMutation.mutate({ subscriptionId, itemId });
  };

  const handleCancelSubscription = () => {
    if (!cancelDialog.subscriptionId) return;
    cancelSubscriptionMutation.mutate(cancelDialog.subscriptionId);
  };

  const getStatusBadgeVariant = (status: string) => {
    switch (status) {
      case 'fulfilled':
        return 'default';
      case 'ready_for_pickup':
      case 'packed':
        return 'secondary';
      case 'pending':
        return 'outline';
      case 'cancelled':
        return 'destructive';
      default:
        return 'outline';
    }
  };

  // An order we drive to the customer (owner, 2026-12-22) is never "ready for pickup".
  const getStatusLabel = (status: string, delivery = false) => {
    switch (status) {
      case 'fulfilled':
        return delivery ? 'Delivered' : 'Completed';
      case 'ready_for_pickup':
        return delivery ? 'Ready for delivery' : 'Ready for Pickup';
      case 'packed':
        return delivery ? 'Ready for delivery' : 'Packed — ships Monday';
      case 'pending':
        return 'Processing';
      case 'cancelled':
        return 'Cancelled';
      default:
        return status;
    }
  };

  // Show paused and cancelled subscriptions too. Filtering to 'active' meant a paused
  // subscription vanished entirely and the customer saw "No Active Subscriptions" —
  // with no way to resume it and no sign it still existed.
  const visibleSubscriptions = subscriptions
    ?.slice()
    .sort((a, b) => {
      const rank = (s: string) => (s === 'active' ? 0 : s === 'paused' ? 1 : 2);
      return rank(a.status) - rank(b.status);
    });

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-6xl mx-auto px-6 py-12">
        <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-4xl font-bold mb-2" style={{ fontFamily: 'var(--font-heading)' }} data-testid="heading-my-account">
              My Account
            </h1>
            <p className="text-muted-foreground">
              Manage your orders and subscriptions
            </p>
          </div>
          <Button
            onClick={openBillingPortal}
            disabled={billingPortal.opening}
            data-testid="button-manage-payment"
          >
            <CreditCard className="w-4 h-4 mr-2" />
            {billingPortal.opening ? "Opening..." : "Manage Payment Method"}
          </Button>
        </div>
        <div className="mb-6 -mt-2">
          <PaymentMethodsOnFile />
        </div>

        <Tabs value={tab} onValueChange={(value) => setTab(asTab(value) ?? "orders")} className="w-full" data-testid="tabs-my-account">
          <TabsList className="grid w-full grid-cols-2 max-w-md mb-8">
            <TabsTrigger value="orders" data-testid="tab-orders">
              <Package className="w-4 h-4 mr-2" />
              Order History
            </TabsTrigger>
            <TabsTrigger value="subscriptions" data-testid="tab-subscriptions">
              <Repeat className="w-4 h-4 mr-2" />
              Subscriptions
            </TabsTrigger>
          </TabsList>

          <TabsContent value="subscriptions" data-testid="content-subscriptions">
            {subscriptionsLoading ? (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {[1, 2].map((i) => (
                  <Card key={i}>
                    <CardHeader>
                      <div className="h-6 bg-muted rounded animate-pulse" />
                    </CardHeader>
                    <CardContent>
                      <div className="space-y-3">
                        <div className="h-4 bg-muted rounded w-3/4 animate-pulse" />
                        <div className="h-4 bg-muted rounded w-1/2 animate-pulse" />
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            ) : visibleSubscriptions && visibleSubscriptions.length > 0 ? (
              <>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {visibleSubscriptions.map((subscription) => {
                    const nextDelivery = subscription.nextDeliveryDate
                      ? new Date(subscription.nextDeliveryDate)
                      : null;
                    const isActive = subscription.status === 'active';
                    const isPaused = subscription.status === 'paused';
                    const isCancelled = subscription.status === 'cancelled';
                    const nextCharge = (subscription as any).estimatedNextCharge;
                    const nextChargeAt = (subscription as any).nextChargeAt
                      ? new Date((subscription as any).nextChargeAt)
                      : null;

                    return (
                      <Card key={subscription.id} data-testid={`card-subscription-${subscription.id}`}>
                        <CardHeader className="pb-4">
                          <div className="flex items-start justify-between gap-4">
                            <div className="flex-1">
                              <CardTitle className="text-xl mb-2">
                                Subscription
                              </CardTitle>
                              <div className="flex gap-2 flex-wrap">
                                <Badge variant="secondary">
                                  {frequencyLabel(subscription.subscriptionFrequency)}
                                </Badge>
                                <Badge
                                  className={
                                    isActive
                                      ? "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300 border-0"
                                      : isPaused
                                      ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 border-0"
                                      : "bg-muted text-muted-foreground border-0"
                                  }
                                  data-testid={`badge-status-${subscription.id}`}
                                >
                                  {isActive ? "Active" : isPaused ? "Paused" : "Cancelled"}
                                </Badge>
                              </div>
                            </div>
                            {/* Cancel moved to a labelled button at the foot of the card —
                                it used to be an unlabelled ✕ here, one tap from a
                                non-reversible action and easily mistaken for "close". */}
                          </div>
                        </CardHeader>
                        <CardContent className="space-y-6">
                          {/* Next pickup AND next charge. The amount and charge date were
                              never shown at all — a customer couldn't answer "how much am
                              I about to be charged, and when?" without waiting for their
                              statement. */}
                          {isCancelled ? (
                            <div className="rounded-md bg-muted/50 p-3 text-sm text-muted-foreground">
                              This subscription is cancelled. You won't be charged again.
                            </div>
                          ) : (
                            <div className="rounded-md bg-muted/50 p-4 space-y-3">
                              {nextDelivery && (
                                <div className="flex items-start justify-between gap-4">
                                  <div className="text-sm text-muted-foreground">
                                    {isPaused ? "Pickup was scheduled for" : "Next pickup"}
                                  </div>
                                  <div className="font-semibold text-right" data-testid={`text-next-pickup-${subscription.id}`}>
                                    {format(nextDelivery, 'EEEE, MMMM d')}
                                  </div>
                                </div>
                              )}

                              {nextCharge && (
                                <div className="flex items-start justify-between gap-4 pt-3 border-t">
                                  <div className="text-sm text-muted-foreground">
                                    {isPaused ? "Paused — no upcoming charge" : "Next charge"}
                                  </div>
                                  <div className="text-right">
                                    <div className="font-semibold tabular-nums" data-testid={`text-next-charge-${subscription.id}`}>
                                      {isPaused ? "—" : `$${nextCharge.total}`}
                                    </div>
                                    {!isPaused && nextChargeAt && (
                                      <div className="text-xs text-muted-foreground">
                                        on {format(nextChargeAt, 'MMMM d')}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              )}

                              {isActive && nextCharge && (
                                <div className="text-xs text-muted-foreground pt-1">
                                  ${nextCharge.subtotal} + ${nextCharge.taxAmount} tax. Card is charged on the
                                  Monday of your pickup week, so edits made after that apply to your following pickup.
                                </div>
                              )}
                            </div>
                          )}

                          {/* Editing controls only apply to a live subscription. They
                              used to render regardless of status, offering edits that
                              couldn't take effect. */}
                          {isActive && (<>
                          <div>
                            <div className="flex items-center justify-between mb-3">
                              <div className="text-sm font-medium">Products</div>
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setAddProductDialog({ open: true, subscriptionId: subscription.id })}
                                data-testid={`button-add-product-${subscription.id}`}
                              >
                                <Plus className="w-3 h-3 mr-1" />
                                Add Product
                              </Button>
                            </div>
                            <div className="space-y-2">
                              {subscription.items && subscription.items.length > 0 ? (
                                subscription.items.map((item: any) => {
                                  const productInfo = item.product || item.retailProduct;
                                  const flavorInfo = item.flavor;
                                  const retailProduct = retailProducts?.find(rp => rp.id === item.retailProductId);
                                  const isMultiFlavor = retailProduct?.productType === 'multi-flavor';
                                  const availableFlavors = retailProduct?.flavors || [];
                                  
                                  // For single-flavor products, get flavor from retail product
                                  const displayFlavor = flavorInfo || (retailProduct?.flavor);
                                  const displayName = productInfo?.productName || productInfo?.name || 'Product';
                                  const imageUrl = displayFlavor?.imageUrl || productInfo?.imageUrl;
                                  
                                  return (
                                    <div 
                                      key={item.id} 
                                      className="flex flex-col p-3 rounded-md bg-muted/50 gap-2"
                                      data-testid={`item-${item.id}`}
                                    >
                                      <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-3 flex-1">
                                          {imageUrl && (
                                            <div className="w-12 h-12 rounded-md overflow-hidden flex-shrink-0">
                                              <img 
                                                src={imageUrl} 
                                                alt={displayName}
                                                className="w-full h-full object-cover"
                                              />
                                            </div>
                                          )}
                                          <div className="flex-1">
                                            <div className="font-medium text-sm" data-testid={`text-product-name-${item.id}`}>
                                              {displayName}
                                            </div>
                                            {displayFlavor && (
                                              <div className="text-xs text-muted-foreground" data-testid={`text-flavor-${item.id}`}>
                                                {displayFlavor.name}
                                              </div>
                                            )}
                                          </div>
                                        </div>
                                        {subscription.items.length > 1 && (
                                          <Button
                                            variant="ghost"
                                            size="icon"
                                            onClick={() => handleRemoveItem(
                                              subscription.id,
                                              item.id,
                                              item.flavor?.name || item.retailProduct?.productName || undefined
                                            )}
                                            disabled={removeItemMutation.isPending}
                                            aria-label="Remove product from subscription"
                                            data-testid={`button-remove-item-${item.id}`}
                                          >
                                            <Trash2 className="w-4 h-4" />
                                          </Button>
                                        )}
                                      </div>
                                      
                                      <div className="flex flex-col gap-2">
                                        {/* Quantity selector */}
                                        <div className="flex items-center gap-2">
                                          <span className="text-xs text-muted-foreground">Quantity:</span>
                                          <Select
                                            value={item.quantity?.toString() || '1'}
                                            onValueChange={(value) => updateQuantityMutation.mutate({
                                              subscriptionId: subscription.id,
                                              itemId: item.id,
                                              quantity: parseInt(value)
                                            })}
                                            disabled={updateQuantityMutation.isPending}
                                          >
                                            <SelectTrigger className="h-8 text-xs w-32" data-testid={`select-quantity-${item.id}`}>
                                              <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                              {[1, 2, 3, 4, 5].map((qty) => (
                                                <SelectItem key={qty} value={qty.toString()}>
                                                  {qty} case{qty > 1 ? 's' : ''}
                                                </SelectItem>
                                              ))}
                                            </SelectContent>
                                          </Select>
                                        </div>

                                        {/* Split cases show their two flavors as text — the single-flavor
                                            dropdown doesn't apply (remove + re-add to change the pair). */}
                                        {/^Split:/.test((item as any).notes ?? '') && (
                                          <p className="text-xs text-muted-foreground" data-testid={`text-split-${item.id}`}>
                                            {(item as any).notes.replace(/^Split: /, '').replace(/6 /g, '6 × ')}
                                          </p>
                                        )}
                                        {/* Flavor selector for multi-flavor products */}
                                        {isMultiFlavor && availableFlavors.length > 0 && !/^Split:/.test((item as any).notes ?? '') && (
                                          <div className="flex items-center gap-2">
                                            <span className="text-xs text-muted-foreground">Flavor:</span>
                                            <Select
                                              value={item.selectedFlavorId || ''}
                                              onValueChange={(value) => updateFlavorMutation.mutate({
                                                subscriptionId: subscription.id,
                                                itemId: item.id,
                                                selectedFlavorId: value
                                              })}
                                              disabled={updateFlavorMutation.isPending}
                                            >
                                              <SelectTrigger className="h-8 text-xs flex-1" data-testid={`select-flavor-${item.id}`}>
                                                <SelectValue placeholder="Select flavor" />
                                              </SelectTrigger>
                                              <SelectContent>
                                                {availableFlavors.map((flavor: any) => (
                                                  <SelectItem key={flavor.id} value={flavor.id}>
                                                    {flavor.name}
                                                  </SelectItem>
                                                ))}
                                              </SelectContent>
                                            </Select>
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })
                              ) : (
                                <div className="text-sm text-muted-foreground text-center py-4">
                                  No products in this subscription
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="space-y-4">
                            <div>
                              <div className="text-sm font-medium mb-3">Change Frequency</div>
                              <div className="flex gap-2">
                                <Select
                                  value={selectedFrequency[subscription.id] || subscription.subscriptionFrequency || ""}
                                  onValueChange={(value) => setSelectedFrequency(prev => ({ ...prev, [subscription.id]: value }))}
                                >
                                  <SelectTrigger 
                                    className="flex-1"
                                    data-testid={`select-frequency-${subscription.id}`}
                                  >
                                    <SelectValue placeholder="Select frequency" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {FREQUENCY_OPTIONS.map((opt) => (
                                      <SelectItem
                                        key={opt.value}
                                        value={opt.value}
                                        data-testid={`option-frequency-${opt.value}`}
                                      >
                                        {opt.label}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                                <Button 
                                  onClick={() => handleChangeFrequency(subscription.id)}
                                  disabled={
                                    !selectedFrequency[subscription.id] || 
                                    selectedFrequency[subscription.id] === subscription.subscriptionFrequency ||
                                    updateSubscriptionMutation.isPending
                                  }
                                  data-testid={`button-change-frequency-${subscription.id}`}
                                >
                                  Update
                                </Button>
                              </div>
                            </div>
                            
                            <div>
                              <div className="text-sm font-medium mb-3">Delay Next Pickup</div>
                              <div className="flex gap-2">
                                <Select
                                  value={selectedWeeksDelay[subscription.id]?.toString() || ""}
                                  onValueChange={(value) => setSelectedWeeksDelay(prev => ({ ...prev, [subscription.id]: parseInt(value) }))}
                                >
                                  <SelectTrigger 
                                    className="flex-1"
                                    data-testid={`select-delay-weeks-${subscription.id}`}
                                  >
                                    <SelectValue placeholder="Select weeks to delay" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="1" data-testid="option-delay-1">1 week</SelectItem>
                                    <SelectItem value="2" data-testid="option-delay-2">2 weeks</SelectItem>
                                    <SelectItem value="3" data-testid="option-delay-3">3 weeks</SelectItem>
                                    <SelectItem value="4" data-testid="option-delay-4">4 weeks</SelectItem>
                                  </SelectContent>
                                </Select>
                                <Button 
                                  onClick={() => handleDelayPickup(subscription.id)}
                                  disabled={!selectedWeeksDelay[subscription.id] || updateSubscriptionMutation.isPending}
                                  data-testid={`button-delay-${subscription.id}`}
                                >
                                  Update
                                </Button>
                              </div>
                            </div>

                            <div>
                              <div className="text-sm font-medium mb-3">Move Pickup Earlier</div>
                              <div className="text-xs text-muted-foreground mb-2">
                                Available Monday through Thursday only
                              </div>
                              <Button
                                className="w-full"
                                variant="outline"
                                onClick={() => handleMoveToNextWeek(subscription.id)}
                                disabled={updateSubscriptionMutation.isPending}
                                data-testid={`button-move-to-next-week-${subscription.id}`}
                              >
                                Move to Next Week
                              </Button>
                            </div>
                          </div>
                          </>)}

                          {/* Lifecycle actions. Skip and Pause sit next to Cancel on
                              purpose — a customer who just wants a break shouldn't have
                              to cancel to get one. */}
                          <div className="pt-4 border-t flex flex-wrap gap-2">
                            {['retrying', 'payment_failed', 'awaiting_auth'].includes((subscription as any).billingStatus) && (
                              <Button
                                size="sm"
                                onClick={() => retryChargeMutation.mutate(subscription.id)}
                                disabled={retryChargeMutation.isPending}
                                data-testid={`button-retry-charge-${subscription.id}`}
                              >
                                <CreditCard className="w-4 h-4 mr-2" />
                                {retryChargeMutation.isPending ? "Charging…" : "Try payment again"}
                              </Button>
                            )}
                            {isActive && (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => lifecycleMutation.mutate({ subscriptionId: subscription.id, action: 'skip' })}
                                  disabled={lifecycleMutation.isPending}
                                  data-testid={`button-skip-${subscription.id}`}
                                >
                                  <SkipForward className="w-4 h-4 mr-2" />
                                  Skip next pickup
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => lifecycleMutation.mutate({ subscriptionId: subscription.id, action: 'pause' })}
                                  disabled={lifecycleMutation.isPending}
                                  data-testid={`button-pause-${subscription.id}`}
                                >
                                  <PauseCircle className="w-4 h-4 mr-2" />
                                  Pause
                                </Button>
                              </>
                            )}

                            {isPaused && (
                              <Button
                                size="sm"
                                onClick={() => lifecycleMutation.mutate({ subscriptionId: subscription.id, action: 'resume' })}
                                disabled={lifecycleMutation.isPending}
                                data-testid={`button-resume-${subscription.id}`}
                              >
                                <PlayCircle className="w-4 h-4 mr-2" />
                                Resume subscription
                              </Button>
                            )}

                            {isCancelled && (
                              <Button
                                size="sm"
                                onClick={() => lifecycleMutation.mutate({ subscriptionId: subscription.id, action: 'reactivate' })}
                                disabled={lifecycleMutation.isPending}
                                data-testid={`button-reactivate-${subscription.id}`}
                              >
                                <Repeat className="w-4 h-4 mr-2" />
                                Reactivate
                              </Button>
                            )}

                            {!isCancelled && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="text-destructive hover:text-destructive ml-auto"
                                onClick={() => setCancelDialog({ open: true, subscriptionId: subscription.id })}
                                data-testid={`button-cancel-${subscription.id}`}
                              >
                                Cancel subscription
                              </Button>
                            )}
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
                {/* Only relevant if something is actually going to be picked up */}
                {visibleSubscriptions.some((s) => s.status === 'active') && (
                  <div className="mt-8">
                    <h2 className="text-2xl font-bold mb-4">Pickup Information</h2>
                    <PickupInfo />
                  </div>
                )}
              </>
            ) : (
              <Card>
                <CardContent className="py-20 text-center">
                  <h3 className="text-2xl font-semibold mb-2">No Active Subscriptions</h3>
                  <p className="text-muted-foreground mb-6">
                    You don't have any active subscriptions yet
                  </p>
                  <Button asChild data-testid="button-browse-products">
                    <a href="/shop">Browse Products</a>
                  </Button>
                </CardContent>
              </Card>
            )}
          </TabsContent>

          <TabsContent value="orders" data-testid="content-orders">
            {ordersLoading ? (
              <div className="space-y-4">
                {[1, 2, 3].map((i) => (
                  <Card key={i}>
                    <CardContent className="p-6">
                      <div className="animate-pulse space-y-3">
                        <div className="h-4 bg-muted rounded w-1/4"></div>
                        <div className="h-4 bg-muted rounded w-1/2"></div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            ) : orders && orders.length > 0 ? (
              <div className="space-y-4">
                {orders.map(({ order, lines }) => (
                  <Card key={order.id} data-testid={`card-order-${order.id}`}>
                    <CardHeader>
                      <div className="flex items-start justify-between gap-4 flex-wrap">
                        <div>
                          <CardTitle className="text-lg" data-testid={`text-order-number-${order.id}`}>
                            Order #{order.orderNumber}
                          </CardTitle>
                          <div className="flex items-center gap-2 mt-2 text-sm text-muted-foreground">
                            <span data-testid={`text-order-date-${order.id}`}>
                              {format(new Date(order.orderDate), 'MMMM d, yyyy')}
                            </span>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <Badge variant={getStatusBadgeVariant(order.status)} data-testid={`badge-status-${order.id}`}>
                            {getStatusLabel(order.status, order.fulfillmentMethod === RETAIL_DELIVERY)}
                          </Badge>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => resendEmailMutation.mutate(order.id)}
                            disabled={resendEmailMutation.isPending}
                            data-testid={`button-resend-email-${order.id}`}
                          >
                            <Mail className="h-4 w-4 mr-1" />
                            Resend Email
                          </Button>
                          {order.status !== 'cancelled' && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => reorderMutation.mutate(order.id)}
                              disabled={reorderMutation.isPending}
                              data-testid={`button-reorder-${order.id}`}
                            >
                              <ShoppingCart className="w-4 h-4 mr-2" />
                              Reorder
                            </Button>
                          )}
                        </div>
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div className="space-y-2">
                        {lines.map((line) => {
                          // A split case shows its two flavors, worded as on the
                          // subscription card; another multi-flavor line, its flavor.
                          const detail = line.notes
                            ? line.notes.replace(/^Split: /, '').replace(/6 /g, '6 × ')
                            : line.flavorName;
                          return (
                            <div
                              key={line.id}
                              className="flex items-center justify-between py-2 border-b last:border-b-0"
                              data-testid={`item-${line.id}`}
                            >
                              <div className="flex items-center gap-3">
                                <div>
                                  <p className="font-medium" data-testid={`text-product-name-${line.id}`}>
                                    {line.productName}
                                  </p>
                                  {detail && (
                                    <p className="text-sm text-muted-foreground" data-testid={`text-item-flavor-${line.id}`}>
                                      {detail}
                                    </p>
                                  )}
                                  <p className="text-sm text-muted-foreground">
                                    Quantity: {line.quantity}
                                  </p>
                                </div>
                              </div>
                              <p className="font-medium" data-testid={`text-item-price-${line.id}`}>
                                ${(Number(line.unitPrice) * line.quantity).toFixed(2)}
                              </p>
                            </div>
                          );
                        })}
                      </div>

                      <div className="border-t pt-4 space-y-2">
                        <div className="flex justify-between text-sm">
                          <span className="text-muted-foreground">Subtotal</span>
                          <span data-testid={`text-subtotal-${order.id}`}>
                            ${Number(order.subtotal).toFixed(2)}
                          </span>
                        </div>
                        {Number(order.discountAmount || 0) > 0 && (
                          <div className="flex justify-between text-sm">
                            <span className="text-muted-foreground">Discount{order.couponCode ? ` (${order.couponCode})` : ''}</span>
                            <span data-testid={`text-discount-${order.id}`}>
                              -${Number(order.discountAmount).toFixed(2)}
                            </span>
                          </div>
                        )}
                        {Number(order.shippingAmount || 0) > 0 && (
                          <div className="flex justify-between text-sm">
                            <span className="text-muted-foreground">Shipping &amp; handling</span>
                            <span>${Number(order.shippingAmount).toFixed(2)}</span>
                          </div>
                        )}
                        {Number(order.taxAmount) > 0 && (
                          <div className="flex justify-between text-sm">
                            <span className="text-muted-foreground">Sales Tax</span>
                            <span data-testid={`text-tax-${order.id}`}>
                              ${Number(order.taxAmount).toFixed(2)}
                            </span>
                          </div>
                        )}
                        {Number(order.depositAmount || 0) > 0 && (
                          <div className="flex justify-between text-sm">
                            <span className="text-muted-foreground">Refundable keg deposit</span>
                            <span>${Number(order.depositAmount).toFixed(2)}</span>
                          </div>
                        )}
                        <div className="flex justify-between font-semibold text-lg border-t pt-2">
                          <span>Total</span>
                          <span data-testid={`text-total-${order.id}`}>
                            ${Number(order.totalAmount).toFixed(2)}
                          </span>
                        </div>
                      </div>

                      {order.fulfillmentMethod === RETAIL_DELIVERY ? (
                        <div className="bg-muted/50 p-3 rounded-md" data-testid={`block-delivery-${order.id}`}>
                          <p className="text-sm font-medium">Delivery</p>
                          {retailScheduledDay(order.pickupDate) && (
                            <p className="text-sm text-muted-foreground" data-testid={`text-delivery-date-${order.id}`}>
                              {dayInWords(retailScheduledDay(order.pickupDate)!, 'EEEE, MMMM d, yyyy')}
                            </p>
                          )}
                          <p className="text-sm text-muted-foreground" data-testid={`text-delivery-address-${order.id}`}>
                            {deliveryAddressFull({ address1: order.shipAddress1 ?? "", address2: order.shipAddress2, city: order.shipCity ?? "", state: order.shipState ?? "", zip: order.shipZip ?? "" })}
                          </p>
                        </div>
                      ) : order.pickupDate && (
                        <div className="bg-muted/50 p-3 rounded-md">
                          <p className="text-sm font-medium">Pickup Date</p>
                          <p className="text-sm text-muted-foreground" data-testid={`text-pickup-date-${order.id}`}>
                            {format(new Date(order.pickupDate), 'EEEE, MMMM d, yyyy')}
                          </p>
                        </div>
                      )}

                      {order.isSubscriptionOrder && (
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                          <Badge variant="outline" data-testid={`badge-subscription-order-${order.id}`}>
                            Subscription Order
                          </Badge>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ))}
              </div>
            ) : (
              <Card>
                <CardContent className="p-12 text-center">
                  <h3 className="text-lg font-semibold mb-2" data-testid="text-no-orders">No orders yet</h3>
                  <p className="text-muted-foreground mb-4">
                    You haven't placed any orders yet. Start shopping to see your orders here.
                  </p>
                  <Button asChild data-testid="button-start-shopping">
                    <a href="/shop">Start Shopping</a>
                  </Button>
                </CardContent>
              </Card>
            )}
          </TabsContent>
        </Tabs>
      </div>

      <Dialog open={addProductDialog.open} onOpenChange={(open) => {
        if (!open) {
          setAddProductDialog({ open: false, subscriptionId: null });
          setSelectedNewProduct("");
          setSelectedNewQuantity(1);
          setSelectedNewFlavor("");
          setNewPickTwo(false);
          setNewPickA("");
          setNewPickB("");
        }
      }}>
        <DialogContent data-testid="dialog-add-product">
          <DialogHeader>
            <DialogTitle>Add Product to Subscription</DialogTitle>
            <DialogDescription>
              Select a product and quantity to add to your subscription
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div>
              <label className="text-sm font-medium mb-2 block">Product</label>
              <Select 
                value={selectedNewProduct} 
                onValueChange={(value) => {
                  setSelectedNewProduct(value);
                  setSelectedNewFlavor(""); // Reset flavor when product changes
                  setNewPickTwo(false);
                  setNewPickA("");
                  setNewPickB("");
                }}
              >
                <SelectTrigger data-testid="select-new-product">
                  <SelectValue placeholder="Select a product" />
                </SelectTrigger>
                <SelectContent>
                  {retailProducts?.map((product) => (
                    <SelectItem key={product.id} value={product.id} data-testid={`option-new-product-${product.id}`}>
                      {product.productName || product.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            
            {/* Show flavor selector for multi-flavor products */}
            {selectedNewProduct && retailProducts?.find(p => p.id === selectedNewProduct)?.productType === 'multi-flavor' && (
              <div>
                <label className="text-sm font-medium mb-2 block">Flavor</label>
                <Select value={selectedNewFlavor} onValueChange={setSelectedNewFlavor}>
                  <SelectTrigger data-testid="select-new-flavor">
                    <SelectValue placeholder="Select a flavor" />
                  </SelectTrigger>
                  <SelectContent>
                    {retailProducts?.find(p => p.id === selectedNewProduct)?.flavors?.map((flavor: any) => (
                      <SelectItem key={flavor.id} value={flavor.id} data-testid={`option-new-flavor-${flavor.id}`}>
                        {flavorOptionLabel(flavor.name)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {/* Picking Mixed on an allowSplit product offers the choice: the full
                assortment, or pick 2 flavors (6 of each). */}
            {selectedNewProduct && !!(retailProducts?.find(p => p.id === selectedNewProduct) as any)?.allowSplit
              && (retailProducts?.find(p => p.id === selectedNewProduct) as any)?.flavors?.find((f: any) => f.id === selectedNewFlavor)?.name === 'Mixed' && (
              <div>
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={newPickTwo ? "outline" : "secondary"}
                    onClick={() => setNewPickTwo(false)}
                    data-testid="button-new-mixed-all"
                  >
                    A little of everything
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={newPickTwo ? "secondary" : "outline"}
                    onClick={() => setNewPickTwo(true)}
                    data-testid="button-new-mixed-pick2"
                  >
                    Pick 2 flavors
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  {newPickTwo ? "6 of each flavor you pick." : "2 of each flavor."}
                </p>
                {newPickTwo && (
                  <div className="grid grid-cols-2 gap-2 mt-2">
                    <Select value={newPickA} onValueChange={setNewPickA}>
                      <SelectTrigger data-testid="select-new-pick2-a">
                        <SelectValue placeholder="First flavor" />
                      </SelectTrigger>
                      <SelectContent>
                        {retailProducts?.find(p => p.id === selectedNewProduct)?.flavors?.filter((f: any) => f.name !== 'Mixed' && f.id !== newPickB).map((flavor: any) => (
                          <SelectItem key={flavor.id} value={flavor.id}>{flavor.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Select value={newPickB} onValueChange={setNewPickB}>
                      <SelectTrigger data-testid="select-new-pick2-b">
                        <SelectValue placeholder="Second flavor" />
                      </SelectTrigger>
                      <SelectContent>
                        {retailProducts?.find(p => p.id === selectedNewProduct)?.flavors?.filter((f: any) => f.name !== 'Mixed' && f.id !== newPickA).map((flavor: any) => (
                          <SelectItem key={flavor.id} value={flavor.id}>{flavor.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            )}
            
            <div>
              <label className="text-sm font-medium mb-2 block">Quantity</label>
              <Select 
                value={selectedNewQuantity.toString()} 
                onValueChange={(value) => setSelectedNewQuantity(parseInt(value))}
              >
                <SelectTrigger data-testid="select-new-quantity">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[1, 2, 3, 4, 5].map((qty) => (
                    <SelectItem key={qty} value={qty.toString()} data-testid={`option-quantity-${qty}`}>
                      {qty} case{qty > 1 ? 's' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => {
                setAddProductDialog({ open: false, subscriptionId: null });
                setSelectedNewProduct("");
                setSelectedNewQuantity(1);
                setSelectedNewFlavor("");
              }}
              data-testid="button-cancel-add"
            >
              Cancel
            </Button>
            <Button 
              onClick={handleAddProduct}
              disabled={!selectedNewProduct || addRetailItemMutation.isPending}
              data-testid="button-confirm-add"
            >
              Add Product
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={cancelDialog.open} onOpenChange={(open) => {
        if (!open) setCancelDialog({ open: false, subscriptionId: null });
      }}>
        <DialogContent data-testid="dialog-cancel-subscription">
          <DialogHeader>
            <DialogTitle>Cancel subscription?</DialogTitle>
            <DialogDescription>
              You won't be charged again, and no further pickups will be prepared.
            </DialogDescription>
          </DialogHeader>

          {/* Offer the lighter-touch options before the destructive one. Both were
              already available two inches away on the card but never mentioned here,
              so "I need a break this month" looked like it required cancelling. */}
          <div className="space-y-2 py-2">
            <div className="text-sm font-medium">Just need a break?</div>
            <div className="grid gap-2">
              <Button
                variant="outline"
                className="justify-start"
                disabled={lifecycleMutation.isPending}
                onClick={() => {
                  if (cancelDialog.subscriptionId) {
                    lifecycleMutation.mutate({ subscriptionId: cancelDialog.subscriptionId, action: 'skip' });
                    setCancelDialog({ open: false, subscriptionId: null });
                  }
                }}
                data-testid="button-cancel-dialog-skip"
              >
                <SkipForward className="w-4 h-4 mr-2" />
                Skip just the next pickup
              </Button>
              <Button
                variant="outline"
                className="justify-start"
                disabled={lifecycleMutation.isPending}
                onClick={() => {
                  if (cancelDialog.subscriptionId) {
                    lifecycleMutation.mutate({ subscriptionId: cancelDialog.subscriptionId, action: 'pause' });
                    setCancelDialog({ open: false, subscriptionId: null });
                  }
                }}
                data-testid="button-cancel-dialog-pause"
              >
                <PauseCircle className="w-4 h-4 mr-2" />
                Pause indefinitely — resume whenever
              </Button>
            </div>
            <p className="text-xs text-muted-foreground pt-1">
              You can reactivate a cancelled subscription later, as long as your saved
              payment method is still on file.
            </p>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setCancelDialog({ open: false, subscriptionId: null })}
              data-testid="button-cancel-dialog-no"
            >
              Never mind
            </Button>
            <Button
              variant="destructive"
              onClick={handleCancelSubscription}
              disabled={cancelSubscriptionMutation.isPending}
              data-testid="button-cancel-dialog-yes"
            >
              {cancelSubscriptionMutation.isPending ? "Cancelling..." : "Cancel subscription"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
