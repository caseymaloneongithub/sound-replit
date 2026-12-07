import { useState, useEffect, useRef } from "react";
import { useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { useStripe, Elements, PaymentElement, useElements } from '@stripe/react-stripe-js';
import { loadStripe, Stripe } from '@stripe/stripe-js';
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ArrowLeft, Loader2, LogIn, Store, Truck } from "lucide-react";
import { frequencyLabel } from "@shared/subscription-frequency";
import { formatShipDate } from "@shared/shipping-policy";
import { normalizeCouponCode } from "@shared/retail-coupons";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useUnifiedCart } from "@/hooks/use-unified-cart";
import { useAuth } from "@/hooks/use-auth";
import { Form } from "@/components/ui/form";
import { AddressAutofillFields } from "@/components/address-autofill";

const STRIPE_PUBLIC_KEY = import.meta.env.VITE_STRIPE_PUBLIC_KEY;
const stripePromise: Promise<Stripe | null> = STRIPE_PUBLIC_KEY 
  ? loadStripe(STRIPE_PUBLIC_KEY)
  : Promise.resolve(null);

const customerSchema = z.object({
  customerName: z.string().min(2, "Name must be at least 2 characters"),
  customerEmail: z.string().email("Invalid email address"),
  customerPhone: z.string().min(10, "Phone number must be at least 10 digits"),
  address: z.string().min(5, "Please enter your street address"),
  city: z.string().min(2, "Please enter your city"),
  state: z.string().min(2, "Please enter your state"),
  zipCode: z.string().min(5, "Please enter a valid ZIP code"),
  // Pickup at the brewery, or ship (owner, 2026-10-05: cans only, cold-packed,
  // Mondays). When shipping, the address above is the shipping address.
  fulfillmentMethod: z.enum(['pickup', 'ship']).default('pickup'),
  address2: z.string().optional(),
  password: z.string().optional(),
  confirmPassword: z.string().optional(),
  flavorNotes: z.string().optional(),
}).superRefine((data, ctx) => {
  // If password is provided, validate it
  if (data.password || data.confirmPassword) {
    if (!data.password || data.password.length < 6) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Password must be at least 6 characters",
        path: ["password"],
      });
    }
    if (!data.confirmPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Please confirm your password",
        path: ["confirmPassword"],
      });
    }
    if (data.password && data.confirmPassword && data.password !== data.confirmPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Passwords must match",
        path: ["confirmPassword"],
      });
    }
  }
});

type CustomerForm = z.infer<typeof customerSchema>;

interface CartItemWithProduct {
  id: string;
  productId: string;
  quantity: number;
  isSubscription: boolean;
  subscriptionFrequency?: string | null;
  product: {
    id: string;
    name: string;
    retailPrice: string;
    imageUrl: string;
  };
}

interface ShippingSummary {
  amount: number;
  carrier: string | null;
  service: string | null;
  estimatedDays: number | null;
  shipDate: string;
  shipDateLabel: string;
  boxes: Array<{ name: string; cans: number }>;
  stub: boolean;
}

interface PaymentIntentResponse {
  clientSecret: string;
  // The checkout attempt that created the intent (see CartCheckout); it rides
  // along to customer-info so the server can tie the two together.
  attemptId?: string;
  subtotal: number;
  // The Subscribe & Save discount, subscriptions only.
  discountAmount?: number;
  // A coupon code the server applied (owner, 2026-12-07): off the products, before tax.
  couponCode?: string | null;
  couponLabel?: string | null;
  couponDiscount?: number;
  // A subscription's charge after the first, which a code for the first order never touches.
  recurringTotal?: number;
  recurringTaxAmount?: number;
  taxAmount: number;
  depositAmount: number;
  total: number;
  // Shipping (owner, 2026-10-05). Pickup orders carry 0 / null.
  shippingAmount?: number;
  fulfillmentMethod?: 'pickup' | 'ship';
  shipping?: ShippingSummary | null;
}

interface ShippingOptions {
  enabled: boolean;
  shippable: boolean;
  reason: string | null;
  cans: number;
  nextShipDate: string;
  nextShipDateLabel: string;
  maxTransitDays: number;
}

type QuotePreview =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; shipping: ShippingSummary; taxAmount: number }
  | { status: 'error'; message: string };

/** The server refused the coupon code (and changed nothing): its errors carry code "coupon_invalid". */
const isCouponRefusal = (error: unknown) => /"code"\s*:\s*"coupon_invalid"/.test(String((error as any)?.message ?? ''));

function CheckoutForm({ paymentInfo, isSubscription, shippingOptions, onTotals }: {
  paymentInfo: PaymentIntentResponse;
  isSubscription: boolean;
  shippingOptions: ShippingOptions | undefined;
  onTotals: (totals: Partial<PaymentIntentResponse>) => void;
}) {
  // Flavor preferences only apply when a mixed/variety pack is in the order.
  const stripe = useStripe();
  const elements = useElements();
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [customerInfo, setCustomerInfo] = useState<CustomerForm | null>(null);
  const [step, setStep] = useState<'info' | 'payment'>('info');
  const [emailExists, setEmailExists] = useState(false);
  const [checkingEmail, setCheckingEmail] = useState(false);
  const [quote, setQuote] = useState<QuotePreview>({ status: 'idle' });
  // A coupon code (owner, 2026-12-07): the box shows only while a code is live for this kind
  // of checkout, a one-time order or a new subscription's first order. `couponCode` is the
  // code the server last priced the order with.
  const [couponCode, setCouponCode] = useState<string | null>(null);
  const [couponDraft, setCouponDraft] = useState("");
  const [couponError, setCouponError] = useState<string | null>(null);
  const [couponBusy, setCouponBusy] = useState(false);
  const { data: couponsOn } = useQuery<{ available: boolean; subscription?: boolean }>({
    queryKey: ["/api/checkout/coupons-available"],
    queryFn: () => apiRequest("GET", "/api/checkout/coupons-available"),
    staleTime: 60_000,
  });
  const offerCoupon = !!couponCode || (isSubscription ? !!couponsOn?.subscription : !!couponsOn?.available);

  const isLoggedIn = !!user;
  const canShip = !isSubscription && !!shippingOptions?.shippable;

  const form = useForm<CustomerForm>({
    resolver: zodResolver(customerSchema),
    defaultValues: {
      customerName: "",
      customerEmail: "",
      customerPhone: "",
      address: "",
      city: "",
      state: "",
      zipCode: "",
      fulfillmentMethod: "pickup",
      address2: "",
      password: "",
      confirmPassword: "",
      flavorNotes: "",
    },
  });

  const customerEmail = form.watch("customerEmail");
  const fulfillment = form.watch("fulfillmentMethod");
  const watchedAddress = form.watch(["customerName", "address", "address2", "city", "state", "zipCode"]);

  // Live shipping preview: once the address is complete, ask the server what the
  // boxes will cost to this address (debounced; the server caches the quote so the
  // authoritative call at "Continue to Payment" agrees with what was shown).
  useEffect(() => {
    if (fulfillment !== 'ship' || !canShip) { setQuote({ status: 'idle' }); return; }
    const [name, address1, address2, city, state, zip] = watchedAddress;
    if (!address1 || address1.length < 4 || !city || !state || !/^\d{5}(-\d{4})?$/.test(zip ?? '')) { setQuote({ status: 'idle' }); return; }
    let cancelled = false;
    setQuote({ status: 'loading' });
    const timer = setTimeout(() => {
      apiRequest("POST", "/api/checkout/shipping-quote", { shipTo: { name: name || 'Customer', address1, address2, city, state, zip } })
        .then((r) => { if (!cancelled) setQuote({ status: 'ok', shipping: r.shipping, taxAmount: r.taxAmount }); })
        .catch((err) => { if (!cancelled) setQuote({ status: 'error', message: err?.message || "Couldn't get a shipping rate." }); });
    }, 600);
    return () => { cancelled = true; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fulfillment, canShip, ...watchedAddress]);

  // Pre-fill form with user data if logged in
  useEffect(() => {
    if (user) {
      const fullName = user.firstName && user.lastName 
        ? `${user.firstName} ${user.lastName}`
        : user.username;
      
      form.setValue("customerName", fullName);
      form.setValue("customerEmail", user.email || "");
      form.setValue("customerPhone", user.phoneNumber || "");
      form.setValue("address", user.address || "");
      form.setValue("city", user.city || "");
      form.setValue("state", user.state || "");
      form.setValue("zipCode", user.zipCode || "");
    }
  }, [user, form]);

  const checkEmail = async (email: string) => {
    // Skip email check if user is logged in
    if (isLoggedIn) {
      return;
    }

    if (!email || !email.includes('@')) {
      setEmailExists(false);
      return;
    }

    setCheckingEmail(true);
    try {
      const response = await apiRequest("POST", "/api/check-email", { email });
      setEmailExists(response.exists);
    } catch (error) {
      console.error("Error checking email:", error);
      setEmailExists(false);
    } finally {
      setCheckingEmail(false);
    }
  };

  // Prices the one-time order on the server: the details, pickup or shipping, and the
  // coupon code. The intent's amount and the snapshot the webhook checks both come from
  // here, so the figures shown are the ones charged.
  const priceCheckout = async (data: CustomerForm, code: string | null) => {
    const paymentIntentId = paymentInfo.clientSecret.split('_secret_')[0];
    const shipping = data.fulfillmentMethod === 'ship' && canShip;
    const result = await apiRequest("POST", "/api/checkout/customer-info", {
      customerName: data.customerName,
      customerEmail: data.customerEmail,
      customerPhone: data.customerPhone,
      paymentIntentId,
      attemptId: paymentInfo.attemptId,
      flavorNotes: data.flavorNotes,
      fulfillmentMethod: shipping ? 'ship' : 'pickup',
      shipTo: shipping ? {
        name: data.customerName,
        address1: data.address,
        address2: data.address2 || null,
        city: data.city,
        state: data.state,
        zip: data.zipCode,
        phone: data.customerPhone,
      } : undefined,
      couponCode: code,
    });
    if (result?.totals) {
      onTotals(result.totals);
      // The Payment Element was mounted against the old amount; wallets read it.
      try { await elements?.fetchUpdates(); } catch { /* card fields don't need it */ }
    }
  };

  // A subscription's first charge with a code, as the server works it out; nothing is saved
  // or charged until the customer pays. Taking the code off puts the regular figures back.
  const priceFirstOrder = async (code: string | null, email: string) => {
    if (!code) {
      onTotals({
        couponCode: null, couponLabel: null, couponDiscount: 0,
        ...(paymentInfo.recurringTotal !== undefined ? { total: paymentInfo.recurringTotal } : {}),
        ...(paymentInfo.recurringTaxAmount !== undefined ? { taxAmount: paymentInfo.recurringTaxAmount } : {}),
      });
      return;
    }
    const r = await apiRequest("POST", "/api/checkout/subscription-coupon", { code, email });
    onTotals({ couponCode: r.couponCode, couponLabel: r.couponLabel, couponDiscount: r.couponDiscount, taxAmount: r.taxAmount, total: r.total });
  };

  // Apply a code, or take it off with null. A refused code changes nothing on the server.
  const changeCoupon = async (typed: string | null) => {
    if (!customerInfo) return;
    const code = typed ? normalizeCouponCode(typed) : null;
    setCouponBusy(true);
    setCouponError(null);
    try {
      if (isSubscription) await priceFirstOrder(code, customerInfo.customerEmail);
      else await priceCheckout(customerInfo, code);
      setCouponCode(code);
      if (code) setCouponDraft("");
    } catch (error) {
      setCouponError(apiErrorMessage(error, code ? "That code can't be used." : "Couldn't take the code off. Please try again."));
    } finally {
      setCouponBusy(false);
    }
  };

  const handleCustomerInfo = async (data: CustomerForm) => {
    try {
      // Account holders: checkout is also where the saved billing address gets edited,
      // so persist it to the profile. Best-effort — never blocks the purchase.
      if (isLoggedIn) {
        apiRequest("PATCH", "/api/update-profile", {
          address: data.address,
          city: data.city,
          state: data.state,
          zipCode: data.zipCode,
        })
          .then(() => queryClient.invalidateQueries({ queryKey: ["/api/user"] }))
          .catch(() => {});
      }

      // For subscriptions, we don't need to store customer info upfront
      if (isSubscription) {
        setCustomerInfo(data);
        setStep('payment');
        return;
      }

      // For one-time purchases, store customer info with payment intent. Shipping
      // is quoted, any coupon code applied and the intent re-priced server-side
      // here; the returned totals replace the pickup figures shown so far.
      try {
        await priceCheckout(data, couponCode);
      } catch (error) {
        // A code that worked a moment ago and doesn't now (it ended or ran out, or the
        // details changed): the order goes on without it, and the customer is told.
        if (!couponCode || !isCouponRefusal(error)) throw error;
        const why = apiErrorMessage(error, "That code can't be used.");
        setCouponCode(null);
        setCouponError(why);
        await priceCheckout(data, null);
        toast({ title: "Coupon code taken off", description: why });
      }

      setCustomerInfo(data);
      setStep('payment');
    } catch (error: any) {
      toast({
        title: "Error",
        description: error.message || "Failed to save customer information",
        variant: "destructive",
      });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!stripe || !elements || !customerInfo) {
      return;
    }

    setIsProcessing(true);

    try {
      // Handle subscription checkout
      if (isSubscription) {
        // Deferred-intent flow: the Payment Element (mode: 'setup') validates on
        // submit, then hands us a reusable payment method — card or wallet — that
        // the subscription charges off-session.
        const { error: submitError } = await elements.submit();
        if (submitError) {
          setIsProcessing(false);
          return;
        }

        const { error: pmError, paymentMethod } = await stripe.createPaymentMethod({ elements });

        if (pmError) {
          toast({
            title: "Payment Method Error",
            description: pmError.message,
            variant: "destructive",
          });
          setIsProcessing(false);
          return;
        }

        // Create subscription via API
        const result = await apiRequest("POST", "/api/checkout/create-subscription", {
          customerName: customerInfo.customerName,
          customerEmail: customerInfo.customerEmail,
          customerPhone: customerInfo.customerPhone,
          address: customerInfo.address,
          city: customerInfo.city,
          state: customerInfo.state,
          zipCode: customerInfo.zipCode,
          paymentMethodId: paymentMethod.id,
          ...(customerInfo.password && !isLoggedIn && { password: customerInfo.password }), // Only send password for non-logged-in users
          flavorNotes: customerInfo.flavorNotes,
          // A code for the first order; the server checks it again before anything is made or charged.
          couponCode,
        });

        // Clear cart and redirect to success page
        await queryClient.invalidateQueries({ queryKey: ["/api/cart"] });
        await queryClient.invalidateQueries({ queryKey: ["/api/retail-cart"] });
        
        toast({
          title: "Subscription Created!",
          description: "Your subscription is now active. You'll be charged according to your schedule.",
        });
        
        setLocation('/subscriptions');
        return;
      }

      // Handle one-time purchase checkout. redirect: 'if_required' keeps card and
      // wallet payments on this page; the return_url only matters for methods that
      // bounce through a redirect (none with a card-only intent).
      const { error, paymentIntent } = await stripe.confirmPayment({
        elements,
        confirmParams: {
          return_url: `${window.location.origin}/checkout/success`,
        },
        redirect: 'if_required',
      });

      if (error) {
        toast({
          title: "Payment Failed",
          description: error.message,
          variant: "destructive",
        });
      } else if (paymentIntent?.status === 'succeeded') {
        // Create account for the customer (required for all non-logged-in users)
        if (!isLoggedIn) {
          try {
            await apiRequest("POST", "/api/checkout/create-account", {
              customerName: customerInfo.customerName,
              customerEmail: customerInfo.customerEmail,
              customerPhone: customerInfo.customerPhone,
              address: customerInfo.address,
              city: customerInfo.city,
              state: customerInfo.state,
              zipCode: customerInfo.zipCode,
              password: customerInfo.password,
              // Proof of purchase: lets the server link THIS paid order to the new
              // account without a claim-by-email (which would be spoofable).
              paymentIntentId: paymentIntent.id,
            });
            
            // Refresh user auth state
            queryClient.invalidateQueries({ queryKey: ["/api/user"] });
            
            toast({
              title: "Account Created",
              description: "Your account has been created successfully!",
            });
          } catch (accountError: any) {
            // Log but don't fail the order - they can still access their order
            console.error("Account creation failed:", accountError);
            toast({
              title: "Order Complete",
              description: "Your order was successful, but we couldn't create your account. You can create one later.",
              variant: "default",
            });
          }
        } else {
          // For logged-in users, update their address if changed
          try {
            await apiRequest("PATCH", "/api/checkout/update-address", {
              address: customerInfo.address,
              city: customerInfo.city,
              state: customerInfo.state,
              zipCode: customerInfo.zipCode,
            });
            // Refresh user data
            queryClient.invalidateQueries({ queryKey: ["/api/user"] });
          } catch (addressError) {
            // Non-critical error, just log it
            console.error("Address update failed:", addressError);
          }
        }
        
        // Clear both cart query caches
        await queryClient.invalidateQueries({ queryKey: ["/api/cart"] });
        await queryClient.invalidateQueries({ queryKey: ["/api/retail-cart"] });
        
        // Redirect to success page with payment intent ID
        setLocation(`/checkout/success?payment_intent=${paymentIntent.id}`);
      }
    } catch (err: any) {
      // A subscription code that stopped working (it ended or ran out): the server refused
      // it before making or charging anything, so the code comes off and the customer can
      // pay again at the regular price.
      if (isSubscription && couponCode && isCouponRefusal(err)) {
        const why = apiErrorMessage(err, "That code can't be used.");
        await priceFirstOrder(null, customerInfo.customerEmail);
        setCouponCode(null);
        setCouponError(why);
        toast({ title: "Coupon code taken off", description: `${why} Nothing was charged. Press Pay again to subscribe without it.`, variant: "destructive" });
        return;
      }
      toast({
        title: "Error",
        description: apiErrorMessage(err, "Something went wrong"),
        variant: "destructive",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  if (step === 'info') {
    return (
      <form onSubmit={form.handleSubmit(handleCustomerInfo)} className="space-y-6">
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="customerName">Full Name</Label>
            <Input
              id="customerName"
              {...form.register("customerName")}
             
              data-testid="input-customer-name"
            />
            {form.formState.errors.customerName && (
              <p className="text-sm text-destructive">{form.formState.errors.customerName.message}</p>
            )}
          </div>
          <div className="space-y-2">
            <Label htmlFor="customerEmail">Email</Label>
            <Input
              id="customerEmail"
              type="email"
              {...form.register("customerEmail")}
              onBlur={(e) => checkEmail(e.target.value)}
              disabled={isLoggedIn}
              data-testid="input-customer-email"
            />
            {form.formState.errors.customerEmail && (
              <p className="text-sm text-destructive">{form.formState.errors.customerEmail.message}</p>
            )}
            {!isLoggedIn && emailExists && (
              <div className="bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 rounded-md p-3 flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-amber-800 dark:text-amber-200">
                    An account with this email already exists.{' '}
                    <button
                      type="button"
                      onClick={() => setLocation('/auth?redirect=/cart-checkout')}
                      className="font-medium underline hover:no-underline"
                      data-testid="link-login"
                    >
                      Please log in instead
                    </button>
                  </p>
                </div>
              </div>
            )}
          </div>
          <div className="space-y-2">
            <Label htmlFor="customerPhone">Phone Number</Label>
            <Input
              id="customerPhone"
              type="tel"
              {...form.register("customerPhone")}
             
              data-testid="input-customer-phone"
            />
            {form.formState.errors.customerPhone && (
              <p className="text-sm text-destructive">{form.formState.errors.customerPhone.message}</p>
            )}
          </div>

          {!isSubscription && shippingOptions?.enabled && (
            <div className="border-t pt-4 mt-4" data-testid="section-fulfillment">
              <h3 className="font-medium mb-3">How would you like your order?</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => form.setValue("fulfillmentMethod", "pickup", { shouldDirty: true })}
                  className={`rounded-lg border p-4 text-left transition-colors ${fulfillment === 'pickup' ? 'border-primary bg-primary/5' : 'hover:bg-muted/50'}`}
                  data-testid="button-fulfillment-pickup"
                >
                  <div className="flex items-center gap-2 font-medium"><Store className="w-4 h-4" />Pick up in Ballard</div>
                  <p className="text-sm text-muted-foreground mt-1">Free · Mon–Thu, 9am–3pm</p>
                </button>
                <button
                  type="button"
                  disabled={!canShip}
                  onClick={() => form.setValue("fulfillmentMethod", "ship", { shouldDirty: true })}
                  className={`rounded-lg border p-4 text-left transition-colors ${fulfillment === 'ship' ? 'border-primary bg-primary/5' : 'hover:bg-muted/50'} disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:bg-transparent`}
                  data-testid="button-fulfillment-ship"
                >
                  <div className="flex items-center gap-2 font-medium"><Truck className="w-4 h-4" />Ship to me</div>
                  <p className="text-sm text-muted-foreground mt-1">
                    {canShip
                      ? `Cold-packed with ice · ships ${shippingOptions.nextShipDateLabel}`
                      : (shippingOptions.reason ?? 'Not available for this cart')}
                  </p>
                </button>
              </div>
            </div>
          )}

          <div className="border-t pt-4 mt-4">
            {/* Pickup orders collect the card's billing address; shipped orders ship to it. */}
            <h3 className="font-medium mb-4">{fulfillment === 'ship' && canShip ? 'Shipping Address' : 'Billing Address'}</h3>
            <Form {...form}>
              <AddressAutofillFields
                addressValue={form.watch("address") || ""}
                cityValue={form.watch("city") || ""}
                stateValue={form.watch("state") || ""}
                zipCodeValue={form.watch("zipCode") || ""}
                onAddressChange={(val) => form.setValue("address", val, { shouldDirty: true, shouldValidate: true })}
                onCityChange={(val) => form.setValue("city", val, { shouldDirty: true, shouldValidate: true })}
                onStateChange={(val) => form.setValue("state", val, { shouldDirty: true, shouldValidate: true })}
                onZipCodeChange={(val) => form.setValue("zipCode", val, { shouldDirty: true, shouldValidate: true })}
                addressPlaceholder="123 Main Street"
                cityPlaceholder="Seattle"
                statePlaceholder="WA"
                zipPlaceholder="98107"
                addressTestId="input-address"
                cityTestId="input-city"
                stateTestId="input-state"
                zipTestId="input-zip-code"
                addressError={form.formState.errors.address?.message}
                cityError={form.formState.errors.city?.message}
                stateError={form.formState.errors.state?.message}
                zipError={form.formState.errors.zipCode?.message}
              />
            </Form>
            {fulfillment === 'ship' && canShip && (
              <div className="mt-3 space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="address2">Apt, suite, etc. (optional)</Label>
                  <Input id="address2" {...form.register("address2")} data-testid="input-address2" />
                </div>
                <div className="rounded-md border bg-muted/40 p-3 text-sm" data-testid="text-shipping-preview">
                  {quote.status === 'idle' && <span className="text-muted-foreground">Enter your address to see the shipping cost.</span>}
                  {quote.status === 'loading' && <span className="flex items-center gap-2 text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" />Getting a rate…</span>}
                  {quote.status === 'error' && <span className="text-destructive">{quote.message}</span>}
                  {quote.status === 'ok' && (
                    <>
                      <div className="flex justify-between font-medium">
                        <span>Shipping &amp; handling</span>
                        <span>${quote.shipping.amount.toFixed(2)}</span>
                      </div>
                      <p className="text-muted-foreground mt-1">
                        {quote.shipping.boxes.map((b) => b.name).join(' + ')} · {quote.shipping.carrier} {quote.shipping.service}
                        {quote.shipping.estimatedDays != null ? ` · ${quote.shipping.estimatedDays}-day transit` : ''} · ships {quote.shipping.shipDateLabel}
                      </p>
                      <p className="text-muted-foreground mt-1">Packed cold with ice packs. Please refrigerate on arrival.</p>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* No flavor-preference prompt (owner, 2026-09-02): a mixed case is a fixed
              assortment and a split case picks its two flavors on the product page —
              there's no custom packing beyond that. */}

          {!isLoggedIn && (
            <div className="border-t pt-4 mt-4">
              <div className="flex items-center gap-2 mb-4">
                <h3 className="font-medium">Create Your Account (Required)</h3>
              </div>
              <p className="text-sm text-muted-foreground mb-4">
                An account is required to complete your purchase and track your orders.
              </p>
              
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="password">Password</Label>
                  <Input
                    id="password"
                    type="password"
                    {...form.register("password")}
                    placeholder="At least 6 characters"
                    data-testid="input-password"
                    disabled={emailExists}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="confirmPassword">Confirm Password</Label>
                  <Input
                    id="confirmPassword"
                    type="password"
                    {...form.register("confirmPassword")}
                    placeholder="Re-enter password"
                    data-testid="input-confirm-password"
                    disabled={emailExists}
                  />
                </div>
                {form.formState.errors.password && (
                  <p className="text-sm text-destructive">{form.formState.errors.password.message}</p>
                )}
                {form.formState.errors.confirmPassword && (
                  <p className="text-sm text-destructive">{form.formState.errors.confirmPassword.message}</p>
                )}
              </div>
            </div>
          )}
        </div>
        <Button
          type="submit"
          className="w-full"
          disabled={emailExists || checkingEmail || (fulfillment === 'ship' && canShip && quote.status !== 'ok')}
          data-testid="button-continue-to-payment"
        >
          {checkingEmail ? "Checking email..." : fulfillment === 'ship' && canShip && quote.status === 'loading' ? "Getting shipping rate..." : "Continue to Payment"}
        </Button>
      </form>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="space-y-4">
        <div className="p-4 bg-muted rounded-lg">
          <p className="text-sm font-medium mb-1">Customer Information</p>
          <p className="text-sm text-muted-foreground">{customerInfo?.customerName}</p>
          <p className="text-sm text-muted-foreground">{customerInfo?.customerEmail}</p>
          {paymentInfo.fulfillmentMethod === 'ship' && customerInfo ? (
            <p className="text-sm text-muted-foreground mt-1" data-testid="text-ship-to">
              Ships {paymentInfo.shipping?.shipDateLabel ?? 'Monday'} to {customerInfo.address}{customerInfo.address2 ? `, ${customerInfo.address2}` : ''}, {customerInfo.city}, {customerInfo.state} {customerInfo.zipCode}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground mt-1">Pickup at our Ballard facility</p>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="p-0 h-auto mt-2"
            onClick={() => setStep('info')}
            data-testid="button-edit-info"
          >
            Edit Information
          </Button>
        </div>
        {offerCoupon && (
          <div className="space-y-2" data-testid="section-coupon">
            <Label htmlFor="couponCode">Coupon code</Label>
            {couponCode ? (
              <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
                <span>
                  <span className="font-medium" data-testid="text-coupon-applied">{couponCode}</span>
                  {paymentInfo.couponLabel ? <span className="text-muted-foreground"> · {paymentInfo.couponLabel}</span> : null}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-auto p-0"
                  disabled={couponBusy || isProcessing}
                  onClick={() => changeCoupon(null)}
                  data-testid="button-remove-coupon"
                >
                  {couponBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Remove"}
                </Button>
              </div>
            ) : (
              <div className="flex gap-2">
                <Input
                  id="couponCode"
                  value={couponDraft}
                  onChange={(e) => { setCouponDraft(e.target.value); setCouponError(null); }}
                  onKeyDown={(e) => {
                    // Enter here applies the code; it must not submit the payment form.
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (couponDraft.trim() && !couponBusy) changeCoupon(couponDraft.trim());
                    }
                  }}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  data-testid="input-coupon-code"
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={!couponDraft.trim() || couponBusy || isProcessing}
                  onClick={() => changeCoupon(couponDraft.trim())}
                  data-testid="button-apply-coupon"
                >
                  {couponBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Apply"}
                </Button>
              </div>
            )}
            {couponError && <p className="text-sm text-destructive" data-testid="text-coupon-error">{couponError}</p>}
          </div>
        )}
        <div className="space-y-2">
          <label className="text-sm font-medium">Payment</label>
          {/* Payment Element renders Apple Pay / Google Pay above the card fields on
              devices that can actually complete them (wallet enabled in the Stripe
              dashboard + domain registered); everyone else just sees the card form. */}
          <PaymentElement
            options={{
              // Link injects a "Bank" row here while it's enabled in the Stripe
              // dashboard — this stripe-js version has no client-side off switch
              // (the old CardElement's disableLink has no Payment Element
              // equivalent). Turn Link off in Dashboard → Payment methods to
              // keep this to card + Apple Pay + Google Pay.
              wallets: { applePay: 'auto', googlePay: 'auto' },
              defaultValues: {
                billingDetails: {
                  name: customerInfo?.customerName,
                  email: customerInfo?.customerEmail,
                  phone: customerInfo?.customerPhone,
                  address: {
                    line1: customerInfo?.address,
                    city: customerInfo?.city,
                    state: customerInfo?.state,
                    postal_code: customerInfo?.zipCode,
                    country: 'US',
                  },
                },
              },
            }}
          />
        </div>
      </div>
      <Button 
        type="submit" 
        className="w-full" 
        disabled={!stripe || isProcessing || couponBusy}
        data-testid="button-complete-purchase"
      >
        {isProcessing ? 'Processing...' : `Pay $${paymentInfo.total.toFixed(2)}`}
      </Button>
    </form>
  );
}

export default function CartCheckout() {
  const [clientSecret, setClientSecret] = useState("");
  // Whether this checkout has asked for its PaymentIntent (see the effect below).
  const intentRequested = useRef(false);
  // This checkout attempt, one id per load of the page. It rides on every
  // PaymentIntent the page creates and on the customer details, so the server can
  // tie a paid intent to this checkout even if the details named a sibling intent.
  const [attemptId] = useState(() =>
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  );
  const [paymentInfo, setPaymentInfo] = useState<PaymentIntentResponse | null>(null);
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const { user, isLoading: isAuthLoading } = useAuth();

  const { items: unifiedCart, isLoading, totalCount } = useUnifiedCart();
  // Whether this cart can ship at all (feature on, no kegs, no subscription).
  // Keyed on the cart's CONTENTS, not its count (reviewer, 2026-10-06): swapping a
  // keg for a case keeps the count and must not reuse the pickup-only answer.
  const cartSignature = unifiedCart
    .map((c: any) => `${c.type}:${c.item.retailProductId ?? c.item.productId}x${c.item.quantity}${c.item.isSubscription ? 's' : ''}`)
    .sort()
    .join('|');
  const { data: shippingOptions } = useQuery<ShippingOptions>({
    queryKey: ["/api/checkout/shipping-options", cartSignature],
    queryFn: () => apiRequest("GET", "/api/checkout/shipping-options"),
    enabled: totalCount > 0,
    staleTime: 0,
  });
  
  // Check if cart contains subscription items
  const hasSubscriptions = unifiedCart.some(cartItem => {
    if (cartItem.type === 'retail_v2') {
      return cartItem.item.isSubscription;
    }
    return false;
  });

  useEffect(() => {
    if (isLoading) return;

    if (totalCount === 0) {
      toast({
        title: "Cart is empty",
        description: "Add items to your cart before checking out",
      });
      setLocation('/shop');
      return;
    }

    if (!STRIPE_PUBLIC_KEY) {
      return;
    }

    // For subscriptions, we don't need a payment intent upfront
    // We'll create the payment method when the form is submitted
    if (hasSubscriptions) {
      // Only calculate if we don't have payment info yet
      if (paymentInfo) return;
      
      // Calculate totals from cart for display purposes
      let originalSubtotal = 0;
      let discountAmount = 0;
      
      const subtotal = unifiedCart.reduce((sum, item) => {
        if (item.type === 'retail_v2') {
          const originalPrice = parseFloat(item.item.retailProduct.price);
          originalSubtotal += originalPrice * item.item.quantity;
          
          let price = originalPrice;
          if (item.item.isSubscription && item.item.retailProduct.subscriptionDiscount) {
            const discount = parseFloat(item.item.retailProduct.subscriptionDiscount.toString());
            const itemDiscount = (originalPrice * item.item.quantity * discount) / 100;
            discountAmount += itemDiscount;
            price = price * (1 - discount / 100);
          }
          return sum + (price * item.item.quantity);
        }
        return sum;
      }, 0);
      
      const TAX_RATE = 0.1035;
      const taxAmount = subtotal * TAX_RATE;
      const total = subtotal + taxAmount;
      
      setPaymentInfo({
        clientSecret: '', // Not needed for subscriptions
        subtotal: originalSubtotal, // Show original price
        discountAmount, // Show discount separately
        taxAmount,
        depositAmount: 0, // No deposits for subscriptions
        total,
        // Every charge after the first: a code for the first order never changes these.
        recurringTotal: total,
        recurringTaxAmount: taxAmount,
      });
      return;
    }

    // For one-time purchases, create payment intent (only if we don't have one already)
    if (paymentInfo) return;
    // ONE intent per checkout. This effect re-runs on every render until paymentInfo
    // lands (the cart array it depends on is rebuilt each render), and each run used
    // to create another PaymentIntent. Stripe's form stays bound to the FIRST client
    // secret it was mounted with while the page recorded the LAST one, so the
    // customer paid an intent the checkout snapshot didn't name and no order was
    // created (Kester Limner, 2026-10-16). The ref survives re-runs; it resets on
    // failure so a retry is still possible.
    if (intentRequested.current) return;
    intentRequested.current = true;
    
    apiRequest("POST", "/api/create-cart-payment-intent", { attemptId })
      .then((data) => {
        if (!data.clientSecret) {
          throw new Error(data.message || "No client secret received");
        }
        setClientSecret(data.clientSecret);
        setPaymentInfo({
          clientSecret: data.clientSecret,
          attemptId,
          subtotal: data.subtotal,
          taxAmount: data.taxAmount,
          depositAmount: data.depositAmount || 0,
          total: data.total,
          shippingAmount: 0,
          fulfillmentMethod: 'pickup',
          shipping: null,
        });
      })
      .catch((error) => {
        intentRequested.current = false;
        toast({
          title: "Can't check out yet",
          description: apiErrorMessage(error, "Failed to initialize checkout"),
          variant: "destructive",
        });
        // A cart the server refused (409: too many bottle cases, an item gone) is fixed in the cart.
        setLocation(String(error?.message ?? '').startsWith('409') ? '/cart' : '/shop');
      });
  }, [totalCount, isLoading, setLocation, toast, hasSubscriptions, unifiedCart, paymentInfo]);

  if (isLoading || isAuthLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  // Require authentication for subscriptions
  if (hasSubscriptions && !user) {
    return (
      <div className="min-h-screen bg-background py-12 px-6">
        <div className="max-w-2xl mx-auto">
          <Button
            variant="ghost"
            className="mb-6 gap-2"
            onClick={() => setLocation('/shop')}
            data-testid="button-back-to-shop"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to Shop
          </Button>
          
          <Card>
            <CardHeader>
              <CardTitle className="text-2xl">Account Required for Subscriptions</CardTitle>
              <CardDescription>
                To manage your subscription and keep your pickups on schedule, please create an account or sign in.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="bg-muted p-4 rounded-lg space-y-2">
                <h3 className="font-medium">Why create an account?</h3>
                <ul className="space-y-1 text-sm text-muted-foreground">
                  <li>• Manage your subscription preferences and pickup schedule</li>
                  <li>• View order history and upcoming pickups</li>
                  <li>• Update payment methods and contact information</li>
                  <li>• Pause, modify, or cancel subscriptions anytime</li>
                </ul>
              </div>
              
              <div className="grid gap-3 pt-2">
                <Button 
                  className="w-full gap-2" 
                  onClick={() => setLocation('/auth?redirect=/cart-checkout')}
                  data-testid="button-login"
                >
                  <LogIn className="w-4 h-4" />
                  Sign In or Create Account
                </Button>
              </div>
              
              <p className="text-xs text-center text-muted-foreground pt-2">
                Your cart will be saved when you return
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (!STRIPE_PUBLIC_KEY) {
    return (
      <div className="min-h-screen bg-background py-12 px-6">
        <div className="max-w-2xl mx-auto">
          <Card className="border-destructive">
            <CardHeader>
              <CardTitle className="text-destructive">Payment System Not Configured</CardTitle>
              <CardDescription>
                Payment processing is currently unavailable. Please contact support.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button onClick={() => setLocation('/shop')} variant="outline" className="w-full">
                Back to Shop
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  // For one-time purchases, wait for clientSecret. For subscriptions, clientSecret is not needed.
  if (!paymentInfo || (!hasSubscriptions && !clientSecret)) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  // Calculate subtotal from unified cart (for display only, server calculates actual)
  const subtotal = unifiedCart.reduce((sum, cartItem) => {
    try {
      if (cartItem.type === 'legacy') {
        const priceStr = cartItem.item.product?.retailPrice;
        if (!priceStr) return sum;
        const pricePerCase = parseFloat(priceStr);
        if (!isFinite(pricePerCase) || pricePerCase < 0) return sum;
        return sum + (pricePerCase * cartItem.item.quantity);
      } else {
        const priceStr = cartItem.item.retailProduct?.price;
        if (!priceStr) return sum;
        const pricePerUnit = parseFloat(priceStr);
        if (!isFinite(pricePerUnit) || pricePerUnit < 0) return sum;
        return sum + (pricePerUnit * cartItem.item.quantity);
      }
    } catch (e) {
      console.error("Error calculating cart item price:", e, cartItem);
      return sum;
    }
  }, 0);

  return (
    <div className="min-h-screen bg-background py-12 px-6">
      <div className="max-w-5xl mx-auto">
        <Button
          variant="ghost"
          className="mb-6 gap-2"
          onClick={() => setLocation('/shop')}
          data-testid="button-back-to-shop"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Shop
        </Button>

        <div className="grid lg:grid-cols-2 gap-8">
          {/* Order Summary */}
          <Card>
            <CardHeader>
              <CardTitle className="text-2xl">Order Summary</CardTitle>
              <CardDescription>
                {totalCount} {totalCount === 1 ? 'item' : 'items'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {unifiedCart.map((cartItem) => {
                if (cartItem.type === 'legacy') {
                  const item = cartItem.item;
                  const price = item.product.retailPrice ? parseFloat(item.product.retailPrice) : 0;
                  const validPrice = Number.isFinite(price) && price >= 0 ? price : 0;
                  const itemTotal = validPrice * item.quantity;
                  
                  return (
                    <div key={item.id} className="flex gap-4" data-testid={`summary-item-${item.id}`}>
                      <img
                        src={item.product.imageUrl}
                        alt={item.product.name}
                        className="w-16 h-16 object-cover rounded"
                      />
                      <div className="flex-1 min-w-0">
                        <h4 className="font-medium truncate">{item.product.name}</h4>
                        <p className="text-sm text-muted-foreground">
                          {item.quantity} {item.quantity === 1 ? 'case' : 'cases'} × ${validPrice.toFixed(2)}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="font-semibold">
                          ${itemTotal.toFixed(2)}
                        </p>
                      </div>
                    </div>
                  );
                } else {
                  const item = cartItem.item;
                  const price = item.retailProduct.price ? parseFloat(item.retailProduct.price) : 0;
                  const validPrice = Number.isFinite(price) && price >= 0 ? price : 0;
                  const itemTotal = validPrice * item.quantity;
                  
                  // For multi-flavor products, find the selected flavor from the flavors array
                  const displayFlavor = item.retailProduct.productType === 'multi-flavor' && item.selectedFlavorId
                    ? item.retailProduct.flavors.find(f => f.id === item.selectedFlavorId)
                    : item.retailProduct.flavor;
                  // Split cases carry a second flavor — name both, like the cart does.
                  const splitFlavor = (item as any).splitFlavorId
                    ? item.retailProduct.flavors.find(f => f.id === (item as any).splitFlavorId)
                    : null;
                  const flavorLabel = displayFlavor && splitFlavor
                    ? `${displayFlavor.name} / ${splitFlavor.name}`
                    : displayFlavor?.name;

                  const productName = flavorLabel
                    ? `${flavorLabel} ${item.retailProduct.unitDescription}`
                    : item.retailProduct.unitDescription;
                  
                  return (
                    <div key={item.id} className="flex gap-4" data-testid={`summary-item-${item.id}`}>
                      <div className="w-16 h-16 overflow-hidden rounded">
                        {displayFlavor?.primaryImageUrl ? (
                          <img
                            src={displayFlavor.primaryImageUrl}
                            alt={productName}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full bg-muted flex items-center justify-center text-xs text-muted-foreground">
                            No image
                          </div>
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <h4 className="font-medium truncate">{productName}</h4>
                        <p className="text-sm text-muted-foreground">
                          {item.quantity} × ${validPrice.toFixed(2)}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="font-semibold">
                          ${itemTotal.toFixed(2)}
                        </p>
                      </div>
                    </div>
                  );
                }
              })}

              <div className="border-t pt-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Subtotal</span>
                  <span data-testid="text-summary-subtotal">${paymentInfo.subtotal.toFixed(2)}</span>
                </div>
                {(paymentInfo.discountAmount ?? 0) > 0 && (
                  <div className="flex justify-between text-sm text-green-600 dark:text-green-500">
                    <span>Subscription Discount</span>
                    <span data-testid="text-summary-discount">-${(paymentInfo.discountAmount ?? 0).toFixed(2)}</span>
                  </div>
                )}
                {(paymentInfo.couponDiscount ?? 0) > 0 && (
                  <div className="flex justify-between text-sm text-green-600 dark:text-green-500">
                    <span>Discount{paymentInfo.couponCode ? ` (${paymentInfo.couponCode})` : ''}</span>
                    <span data-testid="text-summary-coupon">-${(paymentInfo.couponDiscount ?? 0).toFixed(2)}</span>
                  </div>
                )}
                {paymentInfo.fulfillmentMethod === 'ship' && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Shipping &amp; handling{paymentInfo.shipping ? ` · ships ${paymentInfo.shipping.shipDateLabel}` : ''}</span>
                    <span data-testid="text-summary-shipping">${(paymentInfo.shippingAmount ?? 0).toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{paymentInfo.fulfillmentMethod === 'ship' ? 'Sales Tax' : 'Sales Tax (10.35%)'}</span>
                  <span data-testid="text-summary-tax">${paymentInfo.taxAmount.toFixed(2)}</span>
                </div>
                {paymentInfo.depositAmount > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Refundable Keg Deposit</span>
                    <span data-testid="text-summary-deposit">${paymentInfo.depositAmount.toFixed(2)}</span>
                  </div>
                )}
                {paymentInfo.fulfillmentMethod !== 'ship' && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Pickup at our Ballard facility</span>
                    <span>Free</span>
                  </div>
                )}
                <div className="flex justify-between text-lg font-bold pt-2 border-t">
                  <span>{hasSubscriptions ? "Total today" : "Total"}</span>
                  <span data-testid="text-summary-total">${paymentInfo.total.toFixed(2)}</span>
                </div>
              </div>

              {/* You're authorising a RECURRING charge — the summary previously showed
                  only a one-off total and never stated the cadence, so customers
                  approved a subscription without seeing how often it repeats. */}
              {hasSubscriptions && (
                <div className="mt-4 rounded-md border border-primary/30 bg-primary/5 p-4 space-y-2">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    This is a recurring subscription
                  </div>
                  <ul className="text-sm text-muted-foreground space-y-1">
                    {Array.from(
                      new Set(
                        unifiedCart
                          .filter((c: any) => c.item?.isSubscription)
                          .map((c: any) => c.item.subscriptionFrequency)
                          .filter(Boolean)
                      )
                    ).map((freq: any) => (
                      <li key={freq}>
                        • You'll be charged <strong className="text-foreground">${(paymentInfo.recurringTotal ?? paymentInfo.total).toFixed(2)}</strong>{" "}
                        <strong className="text-foreground">{frequencyLabel(freq).toLowerCase()}</strong> until you cancel.
                        {(paymentInfo.couponDiscount ?? 0) > 0 ? " The code only takes money off today's order." : ""}
                      </li>
                    ))}
                    <li>• Your card is charged on the Monday of each pickup week.</li>
                    <li>• Skip a pickup, pause, change flavours or cancel anytime from your account.</li>
                  </ul>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Payment Form */}
          <Card>
            <CardHeader>
              <CardTitle className="text-2xl">Payment</CardTitle>
              <CardDescription>
                Enter your information and payment details
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Elements
                stripe={stripePromise}
                options={{
                  // One-time purchases confirm the payment intent created at page load.
                  // Subscriptions have no intent yet: deferred 'setup' mode collects a
                  // reusable payment method that createPaymentMethod({ elements }) reads.
                  // paymentMethodTypes pins setup mode to card — Apple/Google Pay ride
                  // on card, but Klarna/Cash App/ACH can't back off-session
                  // subscription billing. One-time intents are card-only server-side.
                  ...(hasSubscriptions
                    ? { mode: 'setup' as const, currency: 'usd', paymentMethodCreation: 'manual' as const, paymentMethodTypes: ['card'] }
                    : { clientSecret }),
                  loader: 'never',
                  appearance: {
                    variables: {
                      colorPrimary: '#0F172A',
                    }
                  }
                }}
              >
                <CheckoutForm
                  paymentInfo={paymentInfo}
                  isSubscription={hasSubscriptions}
                  shippingOptions={shippingOptions}
                  onTotals={(t) => setPaymentInfo((prev) => (prev ? { ...prev, ...t } : prev))}
                />
              </Elements>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
