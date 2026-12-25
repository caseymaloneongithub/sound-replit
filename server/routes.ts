import express, { type Express } from "express";
import { formatPhoneNumber } from "../shared/phone";
import { createServer, type Server } from "http";
import crypto from "crypto";
import Stripe from "stripe";
import { Configuration, PlaidApi, PlaidEnvironments, Products, CountryCode } from "plaid";
import { storage, RetailStatusChangeRefused, RetailCancelRefused, RetailOrderBeingCancelled, RetailOrderRefundUnconfirmed, WholesaleStatusChangeRefused, type RetailOrderAsHeld, type WholesaleOrderAsHeld } from "./storage";
import { insertWholesaleCustomerSchema, insertWholesaleLocationSchema, insertWholesaleOrderSchema, insertProductSchema, insertWholesalePricingSchema, insertProductTypeSchema, retailOrders, retailCheckoutSessions, products, retailOrderItems, retailOrderItemsV2, inventoryAdjustments, updateProfileSchema, users, insertFlavorSchema, insertRetailProductSchema, insertWholesaleUnitTypeSchema, insertMaterialSchema, insertSupplierSchema, insertProcessSchema, insertProductionSchema, insertMaterialOrderSchema, retailProducts, retailProductFlavors, retailSubscriptions, retailSubscriptionItems, retailCartItems, flavors, insertAccountingCategorySchema, insertAccountingTransactionSchema, siteSettings, wholesaleOrderItems, wholesaleUnitTypes, deliveryRoutes, deliveryRouteStops } from "@shared/schema";
import { eq, sql, and, or, asc, desc, isNull, inArray, gte, lt, ne } from "drizzle-orm";
import { db } from "./db";
import type { PoolClient } from "@neondatabase/serverless";
import { createPool } from "./db-pool";
import { toZonedTime, fromZonedTime, formatInTimeZone } from "date-fns-tz";
import { addDays, addHours, parseISO, format, differenceInCalendarDays } from "date-fns";
import { setupAuth, isAuthenticated } from "./auth";
import { z } from "zod";
import { sendEmailVerificationCode, sendContactFormNotification, sendWholesaleInvoiceEmail, sendWholesaleInvoicePaidNotification, sendWholesaleOrderConfirmation, sendWholesaleOrderAdminNotification, sendRetailOrderAdminNotification, sendRetailWelcomeEmail, retailWelcomeEmailsEnabled, sendStaffInviteEmail, sendSubscriberMigrationEmail, sendWholesaleWelcomeEmail, sendWholesalePaymentReceipt, sendWholesalePaymentFailedNotification, generateDeliveryPacketPDF, buildWholesaleInvoiceEmail, buildWholesaleOrderConfirmationEmail } from "./email";
import { getCasePriceCents, CASE_SIZE } from "@shared/pricing";
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";
import { isS3Configured, buildObjectKey, getPublicUrl, putObject } from "./s3-storage";
import { wholesaleOrderRecipients, splitEmails, sameRecipients } from "./wholesale-recipients";
import { recordEvent, listEvents, countEvents, countOpenAlerts, acknowledgeEvent, buildDigest } from "./ops-events";
import {
  ShippingError, shippingProviderStatus, getShippingSettings, saveShippingSettings, getAllBoxes, getActiveBoxes,
  summarizeCans, quoteShipping, validateShipTo, calculateShippedOrderTax, commitStripeTaxTransaction,
  purchaseLabelsForOrder, contentsForOrders, buildLabelsPdf, buildStickersCsv, handleTrackingUpdate, receiptShippingFor, completeLabels,
} from "./shipping";
import { nextShipDate, formatShipDate, type ShippingQuote, type ShippingLabel } from "@shared/shipping-policy";
import { insertShippingBoxSchema, shippingBoxes } from "@shared/schema";
import { registerClaimRoutes, getPendingClaim, holdPendingOrder, createLinkRequest } from "./claim-flow";
import { registerProfitabilityRoutes } from "./profitability";
import { registerTankMapRoutes } from "./tank-map";
import { registerFloorTaskRoutes } from "./floor-tasks";
import { registerProductionPlanRoutes } from "./production-plan";
import { registerRetailCouponRoutes, applyCoupon, CouponError, receiptDiscountFor, type AppliedCoupon } from "./retail-coupons";
import { couponDiscountCents, couponEligibleCents, firstSubscriptionCharge, MIN_CARD_CHARGE_CENTS, type CouponLine } from "@shared/retail-coupons";
import { registerDriveExportRoutes } from "./drive-export";
import { registerKegDepositRoutes, countHeldDeposits, handedBackOutsideStripe } from "./keg-deposits";
import { registerCancelledOrderMoneyRoutes, notRefundedByOrder, notRefundedOnOrder, nothingLeftToRefund, refundedInStripeOnOverpaid, refundUnconfirmedAmong } from "./cancelled-order-money";
import { holdCancellationMoney } from "./cancel-money-lock";
import { registerDeletedWholesaleOrderRoutes, deleteWholesaleOrder } from "./wholesale-deleted-orders";
import { registerCustomerHistoryRoutes } from "./customer-history";
import { registerRetailDeliveryRoutes, retailDeliveriesForDay, retailDeliveriesByIds, retailDeliveryDayBounds, retailShelfDemand, withoutDeliveryRecord, receiptDeliveryFor } from "./retail-deliveries";
import { servedPageBuild } from "./page-build";
import { RETAIL_DELIVERY, dayInWords, deliveryAddressFull, retailScheduledDay } from "@shared/retail-delivery";
import { breweryToday } from "@shared/material-health";
import { dueDayInWords } from "@shared/invoice-due";
import { CHECK_REFUND } from "@shared/refund-wording";
import {
  frequencyToDays,
  frequencyToStripeInterval,
  frequencyLabel,
  subscriptionFrequencySchema,
} from "@shared/subscription-frequency";
import { getObjectAclPolicy } from "./objectAcl";
import { createStripeCustomer } from "./stripeCustomer";
// frequencyToDays deliberately NOT imported from pickup-policy: the single source of
// truth for frequency conversion is @shared/subscription-frequency (imported above).
import { normalizeToAllowedPickupDay, isAllowedPickupDay, PICKUP_POLICY, getBillingDateForPickup, getPacificWeekRange, nextPickupDateFromScheduled, addPickupDays, pickupDayFromYMD } from "@shared/pickup-policy";
import { geocodeAddress, optimizeDeliveryRoute, getFacilityLocation, getRouteDirections, RouteOptimizationError } from "./mapbox-service";
import { geocodeForEdit, geocodeLeadForEdit, refreshLeadPin, refreshLocationPin } from "./location-geocode";
import { checkMaterialStockAlerts } from "./material-alerts";
import { COUNT_CLOCK_SLACK_MS, COUNT_MAX_AGE_DAYS, breweryWhen } from "@shared/material-count";
import { cardsOnFile, chargeStaffOrder, checkStaffCharge, closeStaffChargeNotCharged, staffChargesReady, unsettledChargeFor } from "./staff-order-charge";
import { LEAD_TYPES, LEAD_ZIP_RE, leadZipFrom, type LeadType } from "@shared/schema";
import { weekMondayOf, DROP_IN_TOUCH_POINT_SUBJECT } from "@shared/lead-visits";
import { getBaseUrl } from "./app-url";
import { wholesalePayLink, payLinkSignatureMatches, wholesaleInvoiceLink, invoiceLinkSignatureMatches } from "./wholesale-pay-link";
import { insertDeliveryStopSchema, wholesaleLocations as wholesaleLocationsTable, cartItems as legacyCartItemsTable, wholesaleOrders as wholesaleOrdersTable } from "@shared/schema";

// Neon's driver, or node-postgres for a local DATABASE_URL (db-pool.ts); the
// Neon driver alone turned a localhost URL into a websocket to localhost.
const pool = createPool("routes");

/**
 * Public base URL, used for Stripe success/cancel redirects and emailed links.
 *
 * This was derived from REPLIT_DOMAINS, which is unset now the app runs off Replit —
 * so every production redirect would have pointed at http://localhost:5000. Set APP_URL
 * in production; REPLIT_DOMAINS is kept only so a Replit deploy keeps working.
 */
/**
 * A customer order that failed validation (bad item, missing address, under minimum…).
 * Carries the HTTP status + body the route used to send directly, so the same order code
 * can run from the route AND from claim approval (placing an order that was held).
 */
class OrderValidationError extends Error {
  constructor(public status: number, public body: any) {
    super(body?.message || "Invalid order");
  }
}


const stripe = process.env.STRIPE_SECRET_KEY 
  ? new Stripe(process.env.STRIPE_SECRET_KEY, {
      apiVersion: "2025-10-29.clover",
    })
  : null;

// Plaid client configuration for accounting integration
const plaidConfiguration = (process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET)
  ? new Configuration({
      basePath: PlaidEnvironments[process.env.PLAID_ENV || 'sandbox'],
      baseOptions: {
        headers: {
          'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID,
          'PLAID-SECRET': process.env.PLAID_SECRET,
        },
      },
    })
  : null;

const plaidClient = plaidConfiguration ? new PlaidApi(plaidConfiguration) : null;

async function getProductPricing(productId: string): Promise<{ retailPrice: string; wholesalePrice: string } | null> {
  const product = await storage.getProduct(productId);
  if (!product) return null;
  
  // Get the product type to access pricing
  const productTypes = await storage.getProductTypes();
  const productType = productTypes.find(pt => pt.id === product.productTypeId);
  if (!productType) return null;
  
  return {
    retailPrice: productType.retailPrice,
    wholesalePrice: productType.wholesalePrice,
  };
}

// Email-code rate limiting lives in ./rate-limit so auth.ts shares the same buckets.
import { checkEmailCodeRateLimit, MAX_CODE_ATTEMPTS, checkSubmissionRateLimit, isHoneypotTripped } from "./rate-limit";

// Changes when the server (re)starts — i.e. on every deploy. Long-lived pages
// like the orders-board tablet compare it across refetches and reload themselves
// when it moves, so nobody has to hard-refresh after a deploy.
const SERVER_BOOT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Order/subscription-item fields for a retail cart line that may be a split case.
 * A split files under the 'Mixed' flavor — untracked stock and the MX board column,
 * exactly like mixed cases — and the packing note names the two chosen flavors,
 * half the case of each (6+6 on a case of 12). Non-split lines pass through.
 */
async function splitItemFields(
  selectedFlavorId: string | null,
  splitFlavorId: string | null
): Promise<{ selectedFlavorId: string | null; notes: string | null }> {
  if (!splitFlavorId || !selectedFlavorId) return { selectedFlavorId, notes: null };
  const all = await storage.getFlavors();
  const a = all.find(f => f.id === selectedFlavorId)?.name ?? 'flavor 1';
  const b = all.find(f => f.id === splitFlavorId)?.name ?? 'flavor 2';
  // Mixed is its own fixed assortment; half-Mixed splits don't exist.
  if (a === 'Mixed' || b === 'Mixed') {
    throw new Error('A split case cannot include Mixed — pick two regular flavors');
  }
  const mixed = all.find(f => f.name === 'Mixed');
  return { selectedFlavorId: mixed?.id ?? selectedFlavorId, notes: `Split: 6 ${a} / 6 ${b}` };
}

/**
 * A packing note as bottle counts per flavor: a custom Mixed case the way staff
 * type it on a subscription item ("6 Bonfire, 6 Mist", "6 × HUM / 6 Mist"), or
 * the body of a split case's note after "Split:" ("6 Bonfire / 6 Mist", see
 * splitItemFields). Gives [{ count: 6, flavor: "Bonfire" }, { count: 6, flavor:
 * "Mist" }]. Null when any part isn't "<count> <flavor>" (free-text instructions).
 */
function parseMixNote(note: string | null | undefined): Array<{ count: number; flavor: string }> | null {
  const parts = (note ?? '').split(/\s*(?:,|\/|\+|&|\band\b)\s*/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const counts: Array<{ count: number; flavor: string }> = [];
  for (const part of parts) {
    const m = /^(\d+)\s*[x×]?\s+(.+)$/i.exec(part);
    if (!m) return null;
    counts.push({ count: Number(m[1]), flavor: m[2].trim() });
  }
  return counts;
}

/**
 * A retail order's lines as its receipt lists them, for sending the receipt again
 * (customer or staff). Legacy item-table lines go by their product's name. Current
 * lines go by flavor and unit: the flavor chosen, else the product's own (a
 * multi-flavor product has none, so joining on that alone dropped every case and
 * keg line); a split case by the pair in its note, "6 Bonfire / 6 Mist"; a line
 * with no flavor at all by its product's name.
 */
async function retailReceiptLines(orderId: string): Promise<Array<{ productName: string; quantity: number; unitPrice: string }>> {
  const legacy = await db
    .select({
      productName: products.name,
      quantity: retailOrderItems.quantity,
      unitPrice: retailOrderItems.unitPrice,
    })
    .from(retailOrderItems)
    .innerJoin(products, eq(products.id, retailOrderItems.productId))
    .where(eq(retailOrderItems.orderId, orderId));

  const current = await db
    .select({
      quantity: retailOrderItemsV2.quantity,
      unitPrice: retailOrderItemsV2.unitPrice,
      notes: retailOrderItemsV2.notes,
      productName: retailProducts.productName,
      unitDescription: retailProducts.unitDescription,
      flavorName: flavors.name,
    })
    .from(retailOrderItemsV2)
    .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
    .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
    .where(eq(retailOrderItemsV2.orderId, orderId));

  return [
    ...legacy,
    ...current.map((i) => {
      const flavorLabel = /^Split: /.test(i.notes ?? '')
        ? i.notes!.replace(/^Split: /, '')
        : (i.flavorName ?? i.productName);
      return {
        productName: flavorLabel ? `${flavorLabel} - ${i.unitDescription}` : i.unitDescription,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
      };
    }),
  ];
}

// Paid-but-no-order alerts already sent this process, keyed by payment intent —
// Stripe redelivers failing events many times; one email per incident is enough.
const notifiedOrderFailures = new Set<string>();

/**
 * Bottle sell-through, wholesale side (cans launch 2026-09-11): bottles are being
 * retired, so bottle-case unit flavors whose finished-goods stock is gone are
 * marked soldOut for the ORDER FORMS to hide. Bottles only — cans may be ordered
 * ahead of stock on purpose (the board warns instead), and kegs oversell by design.
 */
async function markSoldOutBottleFlavors<T extends { container?: string | null; flavors?: any[] }>(unitTypes: T[]): Promise<T[]> {
  const stockRows = await db
    .select({ flavorId: products.flavorId, stock: products.stockQuantity })
    .from(products)
    .where(eq(products.container, 'bottle-case'));
  const byFlavor = new Map(stockRows.filter(r => r.flavorId).map(r => [r.flavorId as string, r.stock]));
  return unitTypes.map((ut: any) =>
    ut.container === 'bottle-case' && Array.isArray(ut.flavors)
      ? {
          ...ut,
          flavors: ut.flavors.map((f: any) =>
            byFlavor.has(f.id) ? { ...f, soldOut: (byFlavor.get(f.id) ?? 0) <= 0 } : f
          ),
        }
      : ut
  );
}

// ---- Per-payment-intent serialisation (reviewer, 2026-10-06) ------------------
// Checkout customer-info re-prices an intent and saves its snapshot; the Stripe
// webhook reads that snapshot. Both wait on THIS in-process lock — never on a
// row or advisory lock held across Stripe/Shippo calls: holding a pooled
// connection while calling out, and querying the pool again from inside the
// same transaction, can exhaust the pool and stall every request. Railway runs
// one process, so an in-process lock is complete.
const intentLocks = new Map<string, Promise<void>>();
async function acquireIntentLock(key: string): Promise<() => void> {
  const prev = intentLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const chained = prev.then(() => mine);
  intentLocks.set(key, chained);
  await prev;
  return () => {
    release();
    if (intentLocks.get(key) === chained) intentLocks.delete(key);
  };
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Brand imagery served at runtime (owner, 2026-09-09): the can-lineup renders live
  // in attached_assets/cans and are referenced by URL, not bundler imports, so a
  // missing file can never break the build. ONLY the cans subfolder is exposed —
  // attached_assets itself holds internal screenshots.
  // maxAge 0 + ETag: browsers revalidate on every load (cheap 304s), so replacing
  // or removing a render shows up immediately instead of after a day of cache.
  app.use("/brand-assets/cans", express.static("attached_assets/cans", { maxAge: 0, etag: true }));

  // Auth middleware - sets up /api/register, /api/login, /api/logout, /api/user
  await setupAuth(app);

  // Admin middleware - checks if user is an admin
  const isAdmin = async (req: any, res: any, next: any) => {
    try {
      const effectiveUser = req.originalUser || req.user;
      
      if (!effectiveUser) {
        return res.status(401).json({ message: "Unauthorized - please log in" });
      }
      
      if (!['admin', 'super_admin'].includes(effectiveUser.role)) {
        return res.status(403).json({ message: "Forbidden: Admin access required" });
      }
      
      next();
    } catch (error: any) {
      console.error("Error verifying admin status:", error);
      res.status(500).json({ message: "Error verifying admin status" });
    }
  };

  // Super admin middleware - checks if user is a super admin
  const isSuperAdmin = async (req: any, res: any, next: any) => {
    try {
      const effectiveUser = req.originalUser || req.user;
      
      if (!effectiveUser) {
        return res.status(401).json({ message: "Unauthorized - please log in" });
      }
      
      if (effectiveUser.role !== 'super_admin') {
        return res.status(403).json({ message: "Forbidden: Super admin access required" });
      }
      
      next();
    } catch (error: any) {
      console.error("Error verifying super admin status:", error);
      res.status(500).json({ message: "Error verifying super admin status" });
    }
  };

  // Staff or admin middleware - checks if user is staff, admin, or super admin
  const isStaffOrAdmin = async (req: any, res: any, next: any) => {
    try {
      const effectiveUser = req.originalUser || req.user;
      
      if (!effectiveUser) {
        return res.status(401).json({ message: "Unauthorized - please log in" });
      }
      
      if (!['staff', 'admin', 'super_admin'].includes(effectiveUser.role)) {
        return res.status(403).json({ message: "Forbidden: Staff or admin access required" });
      }
      
      next();
    } catch (error: any) {
      console.error("Error verifying staff/admin status:", error);
      res.status(500).json({ message: "Error verifying staff/admin status" });
    }
  };

  // What a staff login may do, and nothing more (owner, 2026-12-10): "Staff should really
  // only be able to check off tasks on the tank map and mark orders ready and fulfilled",
  // then "They should be able to update stock on the orders board. Also, they should be
  // able to do the inventory check and mark orders delivered", and "Also to make routes
  // and assign delivery days to wholesale orders." isStaffOrAdmin now guards only the tank
  // map and its checklist, the orders board and its shelf counts, the materials count,
  // Driver Mode, delivery routes, the wholesale order list (read, and a delivery day set),
  // and the two order status changes, where a staff login may only move an order forward.
  //
  // Four pages came back on 2026-12-14 (owner: "Add the following pages for staff: Retail >
  // Orders, Inventory > Materials, Inventory > Purchase Orders, Inventory > Productions"):
  //  - Materials, Purchase Orders and Productions work for a staff login as they did before
  //    the lockdown, so their routes are isStaffOrAdmin again, with the supplier and recipe
  //    lists those pages read. Managing suppliers and recipes stays isAdmin.
  //  - Retail Orders: the list, its counts, the keg deposits list and emailing a receipt.
  //    Nothing there that moves money or changes what an order is worth: refunds,
  //    cancelling, returning a deposit, an order's items and buying labels stay isAdmin.
  // The same day a wholesale invoice came back to read and print (owner: "Let's allow staff
  // to view and print wholesale invoices"): only its GET, by isStaffOrOwningWholesaleCustomer.
  // And the tank map's vessels (owner: "let's let staff modify what is in the tanks and
  // fridge on tank map"): filling one, correcting, moving and emptying what it holds, kegs
  // to sale stock, removing a mistaken entry and an empty tank's status are isStaffOrAdmin
  // again (server/tank-map.ts). Adding a task, a batch's readings and a vessel's name, size
  // and cleaning day stay isAdmin.
  // Every other staff page and action is isAdmin. An admin impersonating keeps an admin's
  // reach.
  const isStaffLogin = (req: any) => (req.originalUser || req.user)?.role === 'staff';

  // Wholesale customer middleware - checks if user is a wholesale customer or super admin
  const isWholesaleCustomer = async (req: any, res: any, next: any) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized - please log in" });
      }
      
      // Allow wholesale customers and super admins (for testing/viewing purposes)
      if (req.user.role !== 'wholesale_customer' && req.user.role !== 'super_admin') {
        return res.status(403).json({ message: "Forbidden: Wholesale customer access required" });
      }
      
      next();
    } catch (error: any) {
      console.error("Error verifying wholesale customer status:", error);
      res.status(500).json({ message: "Error verifying wholesale customer status" });
    }
  };

  /**
   * Allows an admin, or the wholesale customer who actually owns the order named by
   * `:id`. Invoice viewing and paying were staff-only, so a customer clicking "Pay Now"
   * on their own invoice got Access Denied — they could see an amount owed but had no
   * way to look at or settle it. Staff logins lost both on 2026-12-10 (owner: no money
   * for staff); reading an invoice came back for them on 2026-12-14, through
   * isStaffOrOwningWholesaleCustomer below. Paying one is still guarded here.
   */
  const isAdminOrOwningWholesaleCustomer = async (req: any, res: any, next: any) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized - please log in" });
      }
      if (['admin', 'super_admin'].includes(req.user.role)) {
        return next();
      }
      if (req.user.role !== 'wholesale_customer') {
        return res.status(403).json({ message: "Forbidden" });
      }

      const customer = await storage.getWholesaleCustomerByUserId(req.user.id);
      const order = customer ? await storage.getWholesaleOrder(req.params.id) : undefined;
      // Same 404-for-not-yours response either way, so this can't be used to probe
      // which order ids exist.
      if (!customer || !order || order.customerId !== customer.id) {
        return res.status(404).json({ message: "Order not found" });
      }

      next();
    } catch (error: any) {
      console.error("Error verifying wholesale order ownership:", error);
      res.status(500).json({ message: "Error verifying access" });
    }
  };

  /**
   * Reading one invoice: a staff login as well (owner, 2026-12-14: "Let's allow staff to
   * view and print wholesale invoices"), besides an admin and the customer who owns the
   * order. Only the read uses this. What changes an invoice or collects on it (its lines,
   * adjustments, due date, sending it, marking it paid, paying it) stays isAdmin, or the
   * guard above for paying.
   */
  const isStaffOrOwningWholesaleCustomer = async (req: any, res: any, next: any) => {
    if (req.user?.role === 'staff') return next();
    return isAdminOrOwningWholesaleCustomer(req, res, next);
  };

  /**
   * Wholesale application — the public front door for a retailer who wants to carry us.
   *
   * Deliberately creates a LEAD, never an account: accounts stay staff-created, so this
   * page adds no account-spam surface. Previously an interested retailer had no path at
   * all (the login page only rejected them), and contact-form inquiries were emailed but
   * never recorded, so they had to be retyped into the CRM by hand or were simply lost.
   */
  app.post("/api/wholesale/apply", async (req, res) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`wholesale-apply:${ip}`, 5, 60 * 60 * 1000)) {
        return res.status(429).json({ message: "Too many applications from this connection. Please try again later." });
      }
      // Silently accept-and-drop, so a bot can't tell it was filtered. Same three
      // screens as the contact form (see spam-filter.ts): the honeypot, a
      // submission faster than a person could fill the form (or with no open
      // time — a direct POST), and bulk-pitch wording in the free-text fields.
      const { spamScore, submittedTooFast, SPAM_THRESHOLD } = await import('./spam-filter');
      const pretendReceived = (why: string) => {
        console.warn(`[WHOLESALE APPLY] dropped likely spam (${why}) from ${String(req.body?.email ?? '?')} @ ${ip}: ${String(req.body?.businessName ?? '').slice(0, 60)}`);
        void recordEvent({ severity: 'info', kind: 'apply.spam_dropped', message: `Wholesale application dropped as spam (${why}) from ${String(req.body?.email ?? '?')} — ${String(req.body?.businessName ?? '').slice(0, 60)}`, detail: { businessName: req.body?.businessName, contactName: req.body?.contactName, email: req.body?.email, reason: why } });
        return res.json({ success: true, message: "Application received" });
      };
      if (isHoneypotTripped(req.body)) return pretendReceived("honeypot");
      if (submittedTooFast(req.body?.formElapsedMs)) return pretendReceived("too fast / no form");

      const applicationSchema = z.object({
        businessName: z.string().min(2, "Business name is required"),
        contactName: z.string().min(2, "Contact name is required"),
        email: z.string().email("Please enter a valid email"),
        phone: z.string().min(7, "Phone number is required"),
        // Required — enforced here too, not just in the browser, since the endpoint is
        // public and a form can be bypassed. Without an address a lead can't be quoted,
        // routed, or geocoded.
        address: z.string().min(1, "Street address is required"),
        city: z.string().min(1, "City is required"),
        state: z.string().min(1, "State is required"),
        zipCode: z.string().min(1, "ZIP code is required"),
        // "Tell us about your business" (owner, 2026-10-14). The old field name is
        // still accepted so a form loaded before the deploy submits fine.
        about: z.string().optional(),
        deliveryInstructions: z.string().optional(),
      });

      const data = applicationSchema.parse(req.body);
      const about = (data.about ?? data.deliveryInstructions ?? '').trim();
      // Only the free-text field is scored — a business NAME is not a pitch
      // ("Seo's Cafe" is a café; reviewer, 2026-09-15).
      const verdict = spamScore(about, { name: data.contactName, email: data.email, company: data.businessName });
      if (verdict.score >= SPAM_THRESHOLD) return pretendReceived(`score ${verdict.score}: ${verdict.reasons.join(', ')}`);

      // The leads table has no columns for most of the application specifics, so they're
      // kept as readable notes rather than being dropped on the floor.
      const notes = [
        "— Wholesale application from the website —",
        `Address: ${data.address}, ${data.city}, ${data.state} ${data.zipCode}`,
        about && `\nAbout the business:\n${about}`,
      ].filter(Boolean).join("\n");

      const lead = await storage.createLead({
        businessName: data.businessName,
        contactName: data.contactName,
        email: data.email,
        phone: data.phone,
        // Every web application starts at the same priority — there's no longer a signal
        // on the form to rank them by, and staff triage from the CRM anyway.
        priorityLevel: "medium",
        status: "new",
        notes,
        // The ZIP has its own field too, so the leads sheet sorts and searches by it
        // (review, 2026-09-29). One that doesn't read as a ZIP stays in the notes only.
        zipCode: leadZipFrom(data.zipCode),
      });

      // Notify staff, but never fail the applicant's submission because email is down —
      // the lead is already safely recorded.
      try {
        // Applications go to admins and super-admins only (owner, 2026-09-02) —
        // account setup is their call, not general staff's.
        const staffEmails = await storage.getNotificationEmails();
        if (staffEmails.length > 0) {
          await sendContactFormNotification({
            staffEmails,
            contactName: data.contactName,
            contactEmail: data.email,
            contactPhone: data.phone,
            contactCompany: data.businessName,
            message: `NEW WHOLESALE APPLICATION\n\n${notes}`,
          });
        }
      } catch (emailError: any) {
        console.error("[WHOLESALE APPLY] Lead saved but staff email failed:", emailError.message);
      }

      console.log(`[WHOLESALE APPLY] New lead ${lead.id} from ${data.businessName}`);
      res.json({ success: true, message: "Application received" });
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid form data", errors: error.errors });
      }
      console.error("Error processing wholesale application:", error);
      res.status(500).json({ message: "Error submitting application" });
    }
  });

  /**
   * Identical reply whether or not the address belongs to a wholesale customer. Anything
   * more specific tells a stranger which businesses we supply.
   */
  const GENERIC_CODE_SENT_MESSAGE =
    "If that email is on a wholesale account, we've sent a sign-in link and code to it.";

  /**
   * Hold the response until `startedAt + FLOOR`, so the found and not-found paths take the
   * same observable time. Identical wording alone isn't enough: the found path writes a
   * verification row and the miss path does no I/O at all, which measured ~250ms apart —
   * enough to distinguish them and re-open the enumeration the wording closes.
   */
  const LOGIN_RESPONSE_FLOOR_MS = 300;
  async function padLoginResponse(startedAt: number) {
    const remaining = LOGIN_RESPONSE_FLOOR_MS - (Date.now() - startedAt);
    if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));
  }

  /**
   * Resolve (or create) the user row backing a wholesale customer, and make sure
   * `wholesale_customers.user_id` points at it. Shared by the code and magic-link paths so
   * the two can't drift.
   */
  /**
   * The user row for an email that verified a login link but is not on any wholesale
   * account yet — the start of the claim flow. Reuses an existing customer-side user row;
   * a brand-new email gets a passwordless wholesale_customer user with no account attached.
   */
  async function resolveClaimantUser(email: string) {
    const existing = await storage.getUserByEmail(email);
    if (existing) {
      if (!['user', 'wholesale_customer'].includes(existing.role)) {
        throw new Error("Staff accounts can't sign in through the wholesale form");
      }
      return existing;
    }
    const username = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '_') + '-' + crypto.randomUUID().slice(0, 8);
    const created = await storage.createUser({ username, email });
    return (await storage.updateUserRole(created.id, 'wholesale_customer')) || created;
  }

  async function resolveWholesaleUser(wholesaleCustomer: any, loginEmail?: string) {
    // One user PER EMAIL, not per customer. Each authorized contact is their own login,
    // so orders record who placed them and confirmations go to that person (owner
    // decision 2026-08-23). Legacy accounts had one shared user carrying the primary
    // email — the primary still matches it by email below, and every other contact gets
    // their own row the first time they sign in after this change.
    const email = String(loginEmail || wholesaleCustomer.email).trim();
    const isPrimary = email.toLowerCase() === String(wholesaleCustomer.email).trim().toLowerCase();

    // A user row may already exist for this email (legacy shared user, bulk import, a
    // retail account). Adopt it instead of creating a second one — createUser would
    // violate users_email_unique and 500, which is exactly what locked every imported
    // customer out of the site.
    let user = await storage.getUserByEmail(email);
    if (user) {
      if (!['user', 'wholesale_customer'].includes(user.role)) {
        // Never convert a staff login. send-email-code refuses these up front; a stale
        // link could still get here.
        throw new Error("Staff accounts can't sign in through the wholesale form");
      }
      if (user.role !== 'wholesale_customer' || user.wholesaleCustomerId !== wholesaleCustomer.id) {
        // The verification row bound this email to this customer, so a stale link to some
        // other customer (email reassigned) is corrected here.
        await db.execute(sql`UPDATE users SET role = 'wholesale_customer', wholesale_customer_id = ${wholesaleCustomer.id} WHERE id = ${user.id}`);
        user = (await storage.getUser(user.id)) || user;
        console.log(`[WHOLESALE AUTH] Linked existing user ${user.id} (${email}) to wholesale customer ${wholesaleCustomer.id}`);
      }
    } else {
      const username = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '_') + '-' + wholesaleCustomer.id.substring(0, 8);
      user = await storage.createUser({
        username,
        email,
        firstName: isPrimary ? wholesaleCustomer.contactName.split(' ')[0] : undefined,
        lastName: isPrimary ? (wholesaleCustomer.contactName.split(' ').slice(1).join(' ') || undefined) : undefined,
      });
      await db.execute(sql`UPDATE users SET role = 'wholesale_customer', wholesale_customer_id = ${wholesaleCustomer.id} WHERE id = ${user.id}`);
      user = (await storage.getUser(user.id)) || user;
      console.log(`[WHOLESALE AUTH] Created user account ${user.id} (${email}) for wholesale customer ${wholesaleCustomer.id}`);
    }

    // Keep the legacy pointer for the primary email so old lookups still resolve.
    if (isPrimary && !wholesaleCustomer.userId) {
      await storage.updateWholesaleCustomer(wholesaleCustomer.id, { userId: user.id });
    }

    return user;
  }

  /**
   * Build the Stripe Checkout session a wholesale customer uses to pay an invoice.
   *
   * ONE builder for every wholesale payment link — the "Pay by bank transfer" button and
   * the link in the emailed invoice. They used to be two separate `sessions.create` calls,
   * and when the button was switched to ACH the emailed link stayed on cards, quietly
   * leaving a way to pay by card. Anything about how wholesale pays belongs here.
   */
  /** Stripe customer per wholesale business, created on first use, so Checkout can
   *  remember their bank/card between invoices. Self-heals stale ids. */
  async function ensureWholesaleStripeCustomer(customer: any, forceNew = false): Promise<string> {
    if (customer.stripeCustomerId && !forceNew) return customer.stripeCustomerId;
    // Stripe's customer email is ONE address; the account email may list several.
    const created = await stripe!.customers.create({
      name: customer.businessName,
      email: splitEmails(customer.email)[0],
      metadata: { wholesaleCustomerId: customer.id, type: 'wholesale' },
    });
    await storage.updateWholesaleCustomer(customer.id, { stripeCustomerId: created.id } as any);
    customer.stripeCustomerId = created.id;
    return created.id;
  }

  /** A second checkout refused because the invoice's payment is already in:
   *  settled, or a bank debit still processing (review, 2026-10-07). */
  class WholesalePaymentBlocked extends Error {
    constructor(public readonly reason: 'paid' | 'processing') {
      super(reason === 'paid'
        ? "This invoice has already been paid"
        : "A bank payment for this invoice is already processing. It can take up to 5 business days to clear.");
      this.name = 'WholesalePaymentBlocked';
    }
  }

  /**
   * `returnTo` is where Stripe sends the customer afterwards. The default is the
   * logged-in customer's invoice page; a payment started from an emailed link or
   * a shared invoice link returns to the shared page instead, since whoever is
   * paying may have no login.
   */
  async function createWholesaleCheckoutSession(order: any, customer: any, items: any[], returnTo?: { successUrl: string; cancelUrl: string }) {
    if (!stripe) throw new Error("Stripe is not configured");
    const baseUrl = getBaseUrl();
    const successUrl = returnTo?.successUrl ?? `${baseUrl}/wholesale-customer/invoice/${order.id}/payment-success?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = returnTo?.cancelUrl ?? `${baseUrl}/wholesale-customer/invoice/${order.id}`;

    // ONE line for the full invoice total, not per-item lines. Invoices can carry signed
    // adjustments (pallet fees, damage credits) and Stripe line items cannot be negative,
    // so itemizing would either drop credits or drift from totalAmount. The itemized view
    // lives on the invoice page; the charge must simply equal the invoice.
    const lineItems = [{
      price_data: {
        currency: 'usd',
        product_data: { name: `Invoice ${order.invoiceNumber} — Puget Sound Kombucha Co.` },
        unit_amount: Math.round(parseFloat(order.totalAmount) * 100),
      },
      quantity: 1,
    }];
    void items; // itemization intentionally not sent to Stripe

    const paymentMetadata = {
      orderId: order.id,
      invoiceNumber: order.invoiceNumber,
      type: 'wholesale_invoice_payment',
    };

    // Each method is an independent per-customer switch. ACH is ASYNCHRONOUS —
    // authorised here, funds settle days later via payment_intent.succeeded (see
    // settleWholesaleInvoice); card settles instantly and checkout.session.completed
    // marks it paid on the spot. Callers must not create a session when both are off.
    const paymentMethodTypes = [
      ...(customer.allowOnlinePayment !== false ? ['us_bank_account' as const] : []),
      ...(customer.allowCardPayment !== false ? ['card' as const] : []),
    ];

    const buildParams = (stripeCustomerId: string): Stripe.Checkout.SessionCreateParams => ({
      mode: 'payment',
      payment_method_types: paymentMethodTypes,
      ...(customer.allowOnlinePayment !== false ? {
        payment_method_options: {
          us_bank_account: { verification_method: 'automatic' },
        },
      } : {}),
      line_items: lineItems,
      // Attach the business's Stripe customer and let Checkout SAVE the payment
      // method: next invoice, Stripe re-offers "Bank ····1234" one-click instead of
      // a fresh bank login every time.
      customer: stripeCustomerId,
      saved_payment_method_options: { payment_method_save: 'enabled' },
      metadata: paymentMetadata,
      // Repeated on the PaymentIntent: settlement events fire against the intent, not the
      // session, and would otherwise have no way to identify the order.
      payment_intent_data: {
        metadata: paymentMetadata,
        description: `Invoice ${order.invoiceNumber} — ${customer.businessName}`,
      },
      success_url: successUrl,
      cancel_url: cancelUrl,
    });

    const createSession = async () => {
      try {
        return await stripe.checkout.sessions.create(buildParams(await ensureWholesaleStripeCustomer(customer)));
      } catch (e: any) {
        // Stale reference (deleted in Stripe, or from another mode) — mint fresh, retry.
        if (e?.code !== 'resource_missing') throw e;
        console.warn(`[WHOLESALE PAY] Stale Stripe customer for ${customer.businessName} — recreating`);
        return await stripe.checkout.sessions.create(buildParams(await ensureWholesaleStripeCustomer(customer, true)));
      }
    };

    // ONE open session per invoice (review, 2026-10-07): a second click on the
    // emailed link, or the Pay button, gets the session that's already open
    // rather than a second one that could be paid as well. The check and the
    // replacement run under a per-invoice lock — in process, like the retail
    // checkout's — with no database connection held across the Stripe calls: a
    // first-time customer's Stripe record is saved through storage on its own
    // connection, and a transaction here starved the pool for it (review).
    const release = await acquireIntentLock(`wholesale-pay:${order.id}`);
    try {
      const [current] = await db
        .select({ sessionId: wholesaleOrdersTable.checkoutSessionId })
        .from(wholesaleOrdersTable)
        .where(eq(wholesaleOrdersTable.id, order.id));
      if (current?.sessionId) {
        // An uncertain lookup must not mint a second session beside one that may
        // still be payable: this click fails and can simply be tried again.
        const existing = await stripe.checkout.sessions.retrieve(current.sessionId).catch((e: any) => {
          if (e?.code === 'resource_missing') return null; // gone at Stripe (other mode, deleted): replace it
          throw new Error(`Couldn't check the invoice's open payment session: ${e?.message ?? e}`);
        });
        if (existing?.status === 'open') {
          // Still open, and still right: the amount and the ways to pay the invoice
          // has NOW — an invoice edited to $150, or an account switched to ACH only,
          // must not keep a $100 card session — with time left to pay it.
          const sameTerms = existing.amount_total === lineItems[0].price_data.unit_amount
            && (existing.payment_method_types ?? []).slice().sort().join(',') === paymentMethodTypes.slice().sort().join(',');
          // ...and comes back to where THIS click started: a session opened from the
          // customer portal returns there, one opened from a shared link or an email
          // returns to the shared page, which needs no login (review, 2026-10-29).
          // A session pointed elsewhere is replaced like one with a stale amount.
          const sameReturn = existing.success_url === successUrl && existing.cancel_url === cancelUrl;
          const timeLeft = (existing.expires_at ?? 0) * 1000 - Date.now() > 5 * 60 * 1000;
          if (sameTerms && sameReturn && timeLeft && existing.url) return existing;
          // Outdated or nearly out of time: closed at Stripe BEFORE its replacement
          // exists, so the customer can never hold two payable sessions.
          await stripe.checkout.sessions.expire(current.sessionId);
        } else if (existing?.status === 'complete') {
          // Completed at Stripe before its webhook reached the invoice (review,
          // 2026-10-07): bring the invoice up to date the way the webhook would,
          // then refuse a second checkout. Only a payment that failed outright
          // frees the invoice for a fresh session.
          const intentId = typeof existing.payment_intent === 'string' ? existing.payment_intent : existing.payment_intent?.id;
          if (existing.payment_status === 'paid') {
            await settleWholesaleInvoice(order.id, intentId);
            throw new WholesalePaymentBlocked('paid');
          }
          const intent = intentId ? await stripe.paymentIntents.retrieve(intentId) : null;
          const failed = !!intent && (intent.status === 'canceled' || intent.status === 'requires_payment_method');
          if (!failed) {
            // A completed session with no intent to check: refuse rather than guess.
            if (!intentId) throw new WholesalePaymentBlocked('processing');
            // Recorded only where the invoice says nothing about THIS attempt: a
            // failure the webhook stamped for this intent while Stripe was being
            // read stays, and wins; one left by an earlier attempt is superseded,
            // as this attempt's own completion webhook would supersede it
            // (reviews, 2026-10-07).
            await db
              .update(wholesaleOrdersTable)
              .set({ paymentInitiatedAt: new Date(), paymentFailedAt: null, stripePaymentIntentId: intentId })
              .where(and(
                eq(wholesaleOrdersTable.id, order.id),
                isNull(wholesaleOrdersTable.paymentInitiatedAt),
                or(
                  isNull(wholesaleOrdersTable.paymentFailedAt),
                  sql`${wholesaleOrdersTable.stripePaymentIntentId} IS DISTINCT FROM ${intentId}`,
                ),
              ));
            const [latest] = await db
              .select({ failedAt: wholesaleOrdersTable.paymentFailedAt, intent: wholesaleOrdersTable.stripePaymentIntentId })
              .from(wholesaleOrdersTable)
              .where(eq(wholesaleOrdersTable.id, order.id));
            // Only this attempt's own failure frees the invoice; anything else —
            // processing, or a failure that was an earlier attempt's — refuses.
            const thisAttemptFailed = !!latest?.failedAt && latest.intent === intentId;
            if (!thisAttemptFailed) throw new WholesalePaymentBlocked('processing');
          }
        }
      }
      const created = await createSession();
      await db.update(wholesaleOrdersTable).set({ checkoutSessionId: created.id }).where(eq(wholesaleOrdersTable.id, order.id));
      return created;
    } finally {
      release();
    }
  }

  /**
   * Once an invoice is settled — online or by a check marked paid — a Checkout
   * session still open for it must not stay payable for the rest of its day.
   * Best effort: a session that already completed can't be expired, and that's fine.
   */
  async function expireWholesaleCheckoutSession(orderId: string): Promise<void> {
    if (!stripe) return;
    try {
      const [row] = await db
        .select({ sessionId: wholesaleOrdersTable.checkoutSessionId })
        .from(wholesaleOrdersTable)
        .where(eq(wholesaleOrdersTable.id, orderId));
      if (!row?.sessionId) return;
      const session = await stripe.checkout.sessions.retrieve(row.sessionId);
      if (session.status === 'open') await stripe.checkout.sessions.expire(row.sessionId);
    } catch (e: any) {
      console.warn(`[WHOLESALE PAY] Couldn't expire the open checkout session for order ${orderId}: ${e?.message ?? e}`);
    }
  }

  /**
   * Where the payment link in an emailed invoice lands (see wholesale-pay-link.ts
   * for why it isn't a Stripe URL): every click mints a fresh Checkout session and
   * sends the customer on, after checking the invoice is still payable. The link
   * is good for a year from the invoice (owner, 2026-10-07: "those should never
   * expire, or maybe something like after a year").
   */
  const PAY_LINK_DAYS = 365;

  app.get("/pay/:orderId/:signature", async (req, res) => {
    const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
    // The customer followed a link in an email, so a plain page beats an error code.
    const page = (status: number, title: string, body: string) =>
      res.status(status).type('html').send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<title>${escape(title)} — Puget Sound Kombucha Co.</title>` +
        `<style>body{font-family:Arial,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1.5rem;color:#1d292f;line-height:1.5}h1{font-size:1.4rem}a{color:#ad5c29}</style></head>` +
        `<body><h1>${escape(title)}</h1><p>${escape(body)}</p><p>Questions? <a href="mailto:orders@soundkombucha.com">orders@soundkombucha.com</a> · (206) 789-5219</p></body></html>`,
      );
    try {
      const { orderId, signature } = req.params;
      if (!payLinkSignatureMatches(orderId, signature)) {
        return page(404, "This payment link isn't valid", "Check the link in your invoice email, or ask us for a fresh invoice.");
      }
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`pay-link:${ip}`, 30, 60 * 60 * 1000)) {
        return page(429, "Too many tries", "Please wait a few minutes and open the link again.");
      }
      const details = await storage.getWholesaleOrderWithDetails(orderId);
      if (!details) {
        return page(404, "This payment link isn't valid", "Check the link in your invoice email, or ask us for a fresh invoice.");
      }
      const { order, customer, items } = details;
      const invoice = `Invoice ${order.invoiceNumber}`;
      if (order.paidAt) return page(200, `${invoice} is paid`, "Thank you — there's nothing more to do.");
      if (order.paymentInitiatedAt && !order.paymentFailedAt) {
        return page(200, `${invoice} is processing`, "A bank payment for this invoice is already on its way. Bank transfers take 4–5 business days to clear.");
      }
      if (!customer.allowOnlinePayment && !customer.allowCardPayment) {
        return page(200, invoice, "Online payment isn't set up for your account. Please mail a check to Puget Sound Kombucha Co., 1008 W Sherri Dr, Gilbert, AZ 85233, or get in touch.");
      }
      if (Date.now() - new Date(order.orderDate).getTime() > PAY_LINK_DAYS * 24 * 60 * 60 * 1000) {
        return page(410, "This payment link has expired", `It was good for a year from the invoice. Ask us for a fresh invoice for ${order.invoiceNumber}.`);
      }
      if (!stripe) return page(503, "Online payment is unavailable right now", "Please try again in a little while, or mail a check.");
      // Back to the shared invoice page afterwards, which needs no login.
      const invoiceLink = wholesaleInvoiceLink(orderId);
      let session;
      try {
        session = await createWholesaleCheckoutSession(order, customer, items, {
          successUrl: `${invoiceLink}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: invoiceLink,
        });
      } catch (e) {
        // Paid or processing at Stripe already, found while checking the open session.
        if (e instanceof WholesalePaymentBlocked) {
          return e.reason === 'paid'
            ? page(200, `${invoice} is paid`, "Thank you — there's nothing more to do.")
            : page(200, `${invoice} is processing`, "A bank payment for this invoice is already on its way. Bank transfers take 4–5 business days to clear.");
        }
        throw e;
      }
      if (!session.url) throw new Error("Stripe returned no checkout URL");
      res.redirect(303, session.url);
    } catch (error: any) {
      console.error("[WHOLESALE PAY] Pay link failed:", error);
      page(500, "Something went wrong", "We couldn't open the payment page. Please try again in a few minutes.");
    }
  });

  /** What a shared invoice link shows: the printed invoice and nothing else about the account. */
  const publicInvoice = (
    details: NonNullable<Awaited<ReturnType<typeof storage.getWholesaleOrderWithDetails>>>,
    adjustments: Array<{ id: string; label: string; amount: string }>,
  ) => {
    const { order, customer, items } = details;
    const open = !order.paidAt && !(order.paymentInitiatedAt && !order.paymentFailedAt);
    const mayPayOnline = !!(customer.allowOnlinePayment || customer.allowCardPayment);
    return {
      order: {
        id: order.id,
        invoiceNumber: order.invoiceNumber,
        poNumber: order.poNumber ?? null,
        orderDate: order.orderDate,
        deliveryDate: order.deliveryDate,
        dueDate: order.dueDate,
        paidAt: order.paidAt,
        paymentInitiatedAt: order.paymentInitiatedAt,
        paymentFailedAt: order.paymentFailedAt,
        totalAmount: order.totalAmount,
        notes: order.notes,
        location: order.location
          ? {
              locationName: order.location.locationName,
              address: order.location.address,
              city: order.location.city,
              state: order.location.state,
              zipCode: order.location.zipCode,
              contactName: order.location.contactName,
              contactPhone: order.location.contactPhone,
            }
          : undefined,
      },
      customer: { businessName: customer.businessName, contactName: customer.contactName, phone: customer.phone },
      items: items.map((i) => ({ id: i.id, quantity: i.quantity, unitPrice: i.unitPrice, product: i.product })),
      adjustments: adjustments.map((a) => ({ id: a.id, label: a.label, amount: a.amount })),
      // The same pay link the emails carry; null once paid or while a debit is in flight.
      paymentUrl: open && mayPayOnline ? wholesalePayLink(order.id) : null,
    };
  };

  /**
   * The invoice behind a shared link (owner, 2026-10-29: "be able to send a link
   * to a customer to an invoice"). No login: the signature in the URL is the key,
   * as it is for the pay link. A bad signature and an unknown order answer alike,
   * so the route can't be used to probe which order ids exist.
   */
  app.get("/api/invoice-link/:orderId/:signature", async (req, res) => {
    try {
      const { orderId, signature } = req.params;
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`invoice-link:${ip}`, 60, 60 * 60 * 1000)) {
        return res.status(429).json({ message: "Too many tries. Please wait a few minutes and open the link again." });
      }
      const notValid = () => res.status(404).json({ message: "This invoice link isn't valid" });
      if (!invoiceLinkSignatureMatches(orderId, signature)) return notValid();
      const details = await storage.getWholesaleOrderWithDetails(orderId);
      if (!details || details.order.deletedAt) return notValid();
      const adjustments = await storage.getWholesaleOrderAdjustments(orderId);
      res.json(publicInvoice(details, adjustments));
    } catch (error: any) {
      console.error("[INVOICE LINK] Failed:", error);
      res.status(500).json({ message: "We couldn't load this invoice. Please try again in a few minutes." });
    }
  });

  /**
   * Mark a wholesale invoice as SETTLED and send the receipts.
   *
   * Only call this when the money has actually arrived. With ACH that means
   * `payment_intent.succeeded`, NOT `checkout.session.completed` — the customer authorises
   * the debit at checkout and the funds land ~4-5 business days later, and the debit can
   * still be returned in between. Marking paid at authorisation would show invoices
   * settled that may never fund.
   *
   * Idempotent: a no-op if the order is already paid, so a replayed webhook can't send a
   * second receipt.
   */
  /** Payment receipt to the same inbox(es) the invoice went to (see
   *  wholesale-recipients.ts). Called on online settlement AND staff mark-paid.
   *  Reports what it did: a pickup order for a multi-location customer that
   *  was never addressed has nobody to send to, and the caller must say so
   *  rather than claim a receipt went out. */
  async function sendWholesaleReceiptForOrder(orderId: string, paidAt: Date): Promise<{ sent: boolean; to: string[]; reason?: string }> {
    const details = await storage.getWholesaleOrderWithDetails(orderId);
    if (!details) return { sent: false, to: [], reason: "order not found" };
    const { order, customer, items } = details;
    const resolved = await wholesaleOrderRecipients(customer.id, order.locationId, order.contactEmail, order.contactEmailChosen);
    const recipients = resolved.to;
    if (!recipients.length) {
      console.log(`[RECEIPT] ${order.invoiceNumber}: not sent — ${resolved.label}`);
      void recordEvent({ severity: 'warn', kind: 'wholesale.receipt_skipped', message: `Receipt for ${order.invoiceNumber} (${customer.businessName}) not sent — ${resolved.label}`, detail: { problem: resolved.problem }, ref: { type: 'wholesale_order', id: order.id } });
      return { sent: false, to: [], reason: resolved.problem ?? resolved.label };
    }
    const locName = order.location?.locationName;
    try {
      await sendWholesalePaymentReceipt({
        poNumber: (order as any).poNumber ?? null,
        customerEmail: recipients,
        businessName: locName && locName !== 'Main Location' ? `${customer.businessName} — ${locName}` : customer.businessName,
        contactName: order.location?.contactName || customer.contactName || customer.businessName,
        invoiceNumber: order.invoiceNumber,
        amount: Number(order.totalAmount),
        paidAt,
        items: items.map((item: any) => ({
          productName: item.product.flavor ? `${item.product.name} - ${item.product.flavor}` : item.product.name,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        })),
      });
    } catch (e: any) {
      // Recorded HERE so both callers — Stripe settlement and staff mark-paid —
      // raise the same alert; the caller still decides what to tell the screen.
      void recordEvent({ severity: 'alert', kind: 'wholesale.receipt_failed', message: `Receipt email for ${order.invoiceNumber} (${customer.businessName}) failed: ${e?.message ?? 'unknown error'}`, detail: { to: recipients }, ref: { type: 'wholesale_order', id: order.id } });
      throw e;
    }
    return { sent: true, to: recipients };
  }

  async function settleWholesaleInvoice(orderId: string, paymentIntentId?: string) {
    // A deleted order is read too (review, 2026-12-21). The money has arrived whether or
    // not the order still stands, and a deleted order can be put back: read the usual way
    // it was "unknown", the payment was dropped, and an order put back later stood as
    // unpaid, or as a bank payment still on its way, for good.
    const [order] = await db.select().from(wholesaleOrdersTable).where(eq(wholesaleOrdersTable.id, orderId));
    if (!order) {
      console.error(`[WEBHOOK] Settlement for unknown wholesale order ${orderId}`);
      return;
    }
    if (order.paidAt) {
      console.log(`[WEBHOOK] Wholesale invoice ${order.invoiceNumber} already settled — ignoring duplicate`);
      return;
    }

    const paidAt = new Date();
    const settled = {
      paidAt,
      paymentFailedAt: null,
      ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    };
    // On a deleted order the payment is written without touching updated_at, as deleting
    // an order and putting it back leave it alone: the Orders Board reads it as the time
    // a delivered order with no delivery date was delivered, and being paid delivered
    // nothing (server/wholesale-deleted-orders.ts). What was written says whether the
    // order is deleted NOW, which is what decides the rest.
    // (The column stamps itself on every update unless it is given a value, so it is
    // given its own.)
    const [written] = order.deletedAt
      ? await db.update(wholesaleOrdersTable).set({ ...settled, updatedAt: sql`${wholesaleOrdersTable.updatedAt}` }).where(eq(wholesaleOrdersTable.id, orderId)).returning()
      : [await storage.updateWholesaleOrder(orderId, settled)];
    const deletedAt = written ? written.deletedAt : order.deletedAt;
    console.log(`[WEBHOOK] ✅ Wholesale invoice ${order.invoiceNumber} settled (funds received)`);
    void expireWholesaleCheckoutSession(orderId);

    // Paid while deleted: the payment is on the order's row, and that is all that is done
    // by itself. Whether the sale stands (put the order back) or the money goes back (a
    // refund) is a person's call, so it is an alert, and the customer is sent no receipt
    // for an invoice that no longer stands.
    if (deletedAt) {
      const payer = await storage.getWholesaleCustomer(order.customerId).catch(() => undefined);
      console.error(`[WEBHOOK] 🚨 Payment arrived for DELETED wholesale invoice ${order.invoiceNumber}`);
      await recordEvent({
        severity: 'alert',
        kind: 'wholesale.paid_while_deleted',
        message: `A payment of $${Number(order.totalAmount).toFixed(2)} arrived for ${order.invoiceNumber}${payer ? ` (${payer.businessName})` : ''}, an order that was deleted on ${breweryToday(deletedAt)}. The payment is recorded on the deleted order. To keep the sale, put the order back under Wholesale Orders, Deleted. Otherwise refund the payment in Stripe. No receipt was emailed to the customer.`,
        detail: { orderId, invoiceNumber: order.invoiceNumber, amount: Number(order.totalAmount), paymentIntentId: paymentIntentId ?? null },
        ref: { type: 'wholesale_order', id: orderId },
      });
      return;
    }

    // Receipt to the customer (owner reversal 2026-08-31 of the 2026-08-19 no-receipt
    // policy): now that locations bill their own AP inboxes, settlement sends a receipt
    // to the same address(es) the invoice went to.
    sendWholesaleReceiptForOrder(orderId, paidAt).catch((e) =>
      console.error('[WEBHOOK] Failed to send payment receipt:', e.message));

    const customer = await storage.getWholesaleCustomer(order.customerId);

    try {
      const adminEmails = await storage.getNotificationEmails();

      if (adminEmails.length > 0 && customer) {
        const paidLoc = order.locationId ? await storage.getWholesaleLocation(order.locationId) : null;
        await sendWholesaleInvoicePaidNotification({
          adminEmails,
          businessName: paidLoc?.locationName && paidLoc.locationName !== 'Main Location'
            ? `${customer.businessName} — ${paidLoc.locationName}`
            : customer.businessName,
          invoiceNumber: order.invoiceNumber,
          amount: Number(order.totalAmount),
          paidAt,
        });
      }
    } catch (emailError) {
      console.error('[WEBHOOK] Failed to send admin notification for invoice payment:', emailError);
    }
  }

  // Contact form submission
  app.post("/api/contact", async (req, res) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`contact:${ip}`, 5, 60 * 60 * 1000)) {
        return res.status(429).json({ message: "Too many messages from this connection. Please try again later." });
      }
      // Bots get a cheerful "sent" and nothing else happens (owner, 2026-09-15:
      // bulk pitches were reaching every staff inbox). Three screens: the
      // honeypot field, a submission faster than a person could type, and the
      // wording of the message itself (see spam-filter.ts).
      const { spamScore, submittedTooFast, SPAM_THRESHOLD } = await import('./spam-filter');
      const pretendSent = (why: string) => {
        const snippet = String(req.body?.message ?? '').slice(0, 100).replace(/\s+/g, ' ');
        console.warn(`[CONTACT] dropped likely spam (${why}) from ${String(req.body?.email ?? '?')} @ ${ip}: ${snippet}`);
        void recordEvent({ severity: 'info', kind: 'contact.spam_dropped', message: `Contact message dropped as spam (${why}) from ${String(req.body?.email ?? '?')}`, detail: { name: req.body?.name, email: req.body?.email, company: req.body?.company, snippet, reason: why } });
        return res.json({ success: true, message: "Your message has been sent successfully" });
      };
      if (isHoneypotTripped(req.body)) return pretendSent("honeypot");
      if (submittedTooFast(req.body?.formElapsedMs)) return pretendSent("too fast / no form");

      const contactFormSchema = z.object({
        name: z.string().min(2, "Name must be at least 2 characters"),
        email: z.string().email("Please enter a valid email"),
        phone: z.string().optional(),
        company: z.string().optional(),
        message: z.string().min(10, "Message must be at least 10 characters"),
      });

      const validatedData = contactFormSchema.parse(req.body);
      const verdict = spamScore(validatedData.message, validatedData);
      if (verdict.score >= SPAM_THRESHOLD) return pretendSent(`score ${verdict.score}: ${verdict.reasons.join(', ')}`);

      // Admins and super admins hear about contact messages. The staff role used
      // to as well; staff get no email but password resets now (owner, 2026-10-29).
      const staffEmails = await storage.getNotificationEmails();

      if (staffEmails.length > 0) {
        await sendContactFormNotification({
          staffEmails,
          contactName: validatedData.name,
          contactEmail: validatedData.email,
          contactPhone: validatedData.phone,
          contactCompany: validatedData.company,
          message: validatedData.message,
        });
      }

      // A business enquiry is a sales lead, so record it instead of leaving it to live
      // only in an inbox. Never block the sender on this.
      if (validatedData.company) {
        try {
          await storage.createLead({
            businessName: validatedData.company,
            contactName: validatedData.name,
            email: validatedData.email,
            phone: validatedData.phone,
            priorityLevel: "medium",
            status: "new",
            notes: `— Contact form enquiry —\n\n${validatedData.message}`,
          });
        } catch (leadError: any) {
          console.error("[CONTACT] Message sent but lead was not recorded:", leadError.message);
        }
      }

      res.json({
        success: true,
        message: "Your message has been sent successfully"
      });
    } catch (error: any) {
      console.error("Error processing contact form:", error);
      
      if (error instanceof z.ZodError) {
        return res.status(400).json({ 
          message: "Invalid form data", 
          errors: error.errors 
        });
      }
      
      res.status(500).json({ 
        message: "Error processing contact form: " + error.message 
      });
    }
  });

  // Check if email already has an account.
  // Retail checkout uses this to offer sign-in instead of duplicate signup, so it stays —
  // but it answers for ANY address, which makes it a customer-list harvester if left
  // unmetered. The per-IP cap keeps the legitimate one-at-a-time use working while making
  // bulk enumeration impractical.
  app.post("/api/check-email", async (req, res) => {
    try {
      const { email } = req.body;

      if (!email) {
        return res.status(400).json({ message: "Email is required" });
      }

      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`check-email:${ip}`, 20, 60 * 60 * 1000)) {
        return res.status(429).json({ message: "Too many requests. Please try again later." });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.status(400).json({ message: "Invalid email address" });
      }

      // Check if user exists with this email
      const user = await storage.getUserByEmail(email);
      
      res.json({ exists: !!user });
    } catch (error: any) {
      console.error("Error checking email:", error);
      res.status(500).json({ message: "Error checking email: " + error.message });
    }
  });

  // Email verification routes
  app.post("/api/send-email-verification-code", async (req, res) => {
    try {
      const { email } = req.body;
      
      if (!email) {
        return res.status(400).json({ message: "Email is required" });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.status(400).json({ message: "Invalid email address" });
      }

      // Check if user exists with this email
      const user = await storage.getUserByEmailOrUsername(email);
      if (!user) {
        return res.status(400).json({ message: "No account found with this email" });
      }

      // Generate 6-digit code
      const code = Math.floor(100000 + Math.random() * 900000).toString();
      
      // Store code in database with 5-minute expiration
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      await storage.createEmailVerificationCode({
        email,
        code,
        expiresAt,
        verified: false,
        purpose: 'login'
      });

      // Try to send email, but don't fail if it doesn't work (e.g., in test environment)
      try {
        await sendEmailVerificationCode({ email, code });
        console.log(`[EMAIL] Verification code sent to ${email}`);
      } catch (emailError: any) {
        console.warn(`[EMAIL] Failed to send verification email to ${email}:`, emailError.message);
        console.log(`[EMAIL] Verification code for ${email} stored in database: ${code}`);
      }

      res.json({ message: "Verification code sent to your email" });
    } catch (error: any) {
      console.error("Error sending email verification code:", error);
      res.status(500).json({ message: "Error sending verification code: " + error.message });
    }
  });

  app.post("/api/verify-email-code", async (req, res) => {
    try {
      const { email, code } = req.body;
      
      if (!email || !code) {
        return res.status(400).json({ message: "Email and code are required" });
      }

      // Get latest verification code for this email
      const verificationCode = await storage.getLatestEmailVerificationCode(email);
      
      if (!verificationCode) {
        return res.status(400).json({ message: "No verification code found" });
      }

      // Check if code is expired
      if (new Date() > verificationCode.expiresAt) {
        return res.status(400).json({ message: "Verification code has expired" });
      }

      // Cap wrong guesses. The send rate limit caps how many codes get emailed, not how
      // many times each is guessed — without this a live 6-digit code can be brute-forced
      // inside its 5-minute window. Mirrors the retail 2FA check in auth.ts.
      if ((verificationCode.attempts ?? 0) >= MAX_CODE_ATTEMPTS) {
        return res.status(429).json({ message: "Too many incorrect attempts. Please request a new code." });
      }

      // Check if code matches
      if (verificationCode.code !== code) {
        // Increment attempts
        await storage.incrementEmailVerificationAttempts(verificationCode.id);
        return res.status(400).json({ message: "Invalid verification code" });
      }

      // Check if already verified
      if (verificationCode.verified) {
        return res.status(400).json({ message: "Verification code already used" });
      }

      // Mark as verified
      await storage.markEmailVerificationCodeAsVerified(verificationCode.id);

      // Get user to log them in
      const user = await storage.getUserByEmailOrUsername(email);
      if (!user) {
        return res.status(400).json({ message: "User not found" });
      }

      // Log the user in
      req.login(user, (err) => {
        if (err) {
          console.error("Login error:", err);
          return res.status(500).json({ message: "Error logging in" });
        }
        res.json({ message: "Email verified and logged in successfully", user });
      });
    } catch (error: any) {
      console.error("Error verifying email code:", error);
      res.status(500).json({ message: "Error verifying code: " + error.message });
    }
  });

  // Wholesale-specific email authentication
  app.post("/api/wholesale/send-email-code", async (req, res) => {
    const startedAt = Date.now();
    try {
      const { email, claimCustomerId, claimLocationId } = req.body;

      if (!email) {
        return res.status(400).json({ message: "Email is required" });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.status(400).json({ message: "Invalid email address" });
      }

      // Rate limit: max 5 requests per email per 15 minutes...
      if (!checkEmailCodeRateLimit(email)) {
        return res.status(429).json({ message: GENERIC_CODE_SENT_MESSAGE });
      }
      // ...and per IP, because the per-email limit does nothing against someone probing a
      // thousand DIFFERENT addresses to work out who our customers are.
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`wholesale-code:${ip}`, 20, 60 * 60 * 1000)) {
        return res.status(429).json({ message: GENERIC_CODE_SENT_MESSAGE });
      }

      // ENUMERATION: the response is identical whether or not the account exists — it used
      // to say "No wholesale account found with this email", which let anyone confirm which
      // businesses we supply, one address at a time.
      //
      // Deliberately NOT awaited. Wording alone isn't enough: looking the customer up and
      // writing a verification row takes real time that the not-found path doesn't spend,
      // and that difference was measurable (~250ms) — enough to answer the question the
      // wording refuses to. Doing all of it after the response means the reply's timing
      // carries no information. The customer is going to their inbox either way, so a
      // couple of hundred milliseconds of background work costs them nothing.
      void (async () => {
        try {
          const wholesaleCustomer = await storage.getWholesaleCustomerByAnyEmail(email);
          // Sign-in exists only to expose account data (order history, invoices), and
          // ordering itself needs no sign-in at all — so links go to KNOWN billing
          // contacts only (owner decision 2026-08-27). Unknown emails get the same
          // generic reply and no link; staff add new contacts on the customer.
          if (!wholesaleCustomer) {
            console.log(`[WHOLESALE AUTH] Sign-in requested for unknown email (generic reply sent, no link)`);
            return;
          }

          const code = Math.floor(100000 + Math.random() * 900000).toString();
          // Magic-link token: 32 random bytes, so it is not guessable the way 6 digits are.
          const loginToken = crypto.randomBytes(32).toString("hex");

          // SECURITY: bind the code to the customer id, so a code can't be replayed against
          // a different account if an email address is ever reassigned.
          await storage.createEmailVerificationCode({
            email,
            code,
            loginToken,
            expiresAt: new Date(Date.now() + 15 * 60 * 1000),
            verified: false,
            purpose: 'login',
            wholesaleCustomerId: wholesaleCustomer.id,
            // The picked delivery location rides along and is preselected on the order
            // page after redemption — validated against the bound customer here.
            claimLocationId: null,
          });

          const magicLink = `${getBaseUrl()}/wholesale/login?token=${loginToken}`;

          try {
            await sendEmailVerificationCode({ email, code, magicLink, expiresMinutes: 15 });
            console.log(`[WHOLESALE AUTH] Login email sent to ${email} for ${wholesaleCustomer ? `customer ${wholesaleCustomer.id}` : 'a new contact (claim flow)'}`);
          } catch (emailError: any) {
            console.warn(`[WHOLESALE AUTH] Failed to send login email to ${email}:`, emailError.message);
            console.log(`[WHOLESALE AUTH] Code for ${email} (${wholesaleCustomer ? `customer ${wholesaleCustomer.id}` : 'new contact'}): ${code}`);
            console.log(`[WHOLESALE AUTH] Magic link: ${magicLink}`);
          }
        } catch (bgError: any) {
          console.error("[WHOLESALE AUTH] Background login-email work failed:", bgError.message);
        }
      })();

      // Small constant floor so the reply doesn't vary with how fast the request was parsed.
      await padLoginResponse(startedAt);
      res.json({ message: GENERIC_CODE_SENT_MESSAGE });
    } catch (error: any) {
      // Even a server-side failure must not distinguish the two cases, so this returns the
      // same padded generic reply and logs the detail instead.
      console.error("Error sending wholesale email verification code:", error);
      await padLoginResponse(startedAt);
      res.json({ message: GENERIC_CODE_SENT_MESSAGE });
    }
  });

  /**
   * Redeem a magic link. The token carries its own entropy, so unlike the code path this
   * takes no email — there is nothing here to probe for account existence.
   */
  app.post("/api/wholesale/verify-magic-link", async (req, res) => {
    try {
      const { token } = req.body;
      if (!token || typeof token !== "string") {
        return res.status(400).json({ message: "Invalid sign-in link" });
      }

      // Guessing a 32-byte token is infeasible, but cap attempts anyway so this can't be
      // used as an unmetered lookup endpoint.
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`wholesale-magic:${ip}`, 30, 60 * 60 * 1000)) {
        return res.status(429).json({ message: "Too many attempts. Please try again later." });
      }

      const verificationCode = await storage.getEmailVerificationCodeByToken(token);
      // One deliberately vague message for missing/used/expired, so a stale link in an
      // inbox reveals nothing about whether the account exists.
      const invalid = { message: "This sign-in link is no longer valid. Please request a new one." };

      if (!verificationCode || verificationCode.verified) {
        return res.status(400).json(invalid);
      }
      if (new Date() > verificationCode.expiresAt) {
        return res.status(400).json(invalid);
      }

      // A row with no customer is a new contact starting the claim flow ("which store are
      // you ordering for?"); a row with one is an ordinary sign-in.
      let wholesaleCustomer: any = null;
      if (verificationCode.wholesaleCustomerId) {
        wholesaleCustomer = await storage.getWholesaleCustomer(verificationCode.wholesaleCustomerId);
        if (!wholesaleCustomer) {
          return res.status(400).json(invalid);
        }
      }

      // Single use: consuming the link also retires the 6-digit code on the same row.
      await storage.markEmailVerificationCodeAsVerified(verificationCode.id);

      let user;
      if (verificationCode.purpose === 'claim-login' && wholesaleCustomer) {
        // Store-first flow: the visitor picked their store before verifying the email.
        // Joining goes through the same self-join path as the claim page — join record,
        // email added to the store's contacts, staff feed entry.
        const claimant = await resolveClaimantUser(verificationCode.email);
        await createLinkRequest({ id: claimant.id, email: verificationCode.email }, wholesaleCustomer);
        user = (await storage.getUser(claimant.id)) || claimant;
      } else {
        user = wholesaleCustomer
          ? await resolveWholesaleUser(wholesaleCustomer, verificationCode.email)
          : await resolveClaimantUser(verificationCode.email);
      }

      req.login(user, (err) => {
        if (err) {
          console.error("Wholesale magic-link login error:", err);
          return res.status(500).json({ message: "Error logging in" });
        }
        console.log(`[WHOLESALE AUTH] User ${user.id} logged in via magic link ${wholesaleCustomer ? `for customer ${wholesaleCustomer.id}` : '(claim flow)'}`);
        res.json({
          message: "Signed in successfully",
          user,
          needsClaim: !wholesaleCustomer && verificationCode.purpose !== 'claim-login',
          preferredLocationId: (verificationCode as any).claimLocationId ?? null,
        });
      });
    } catch (error: any) {
      console.error("Error verifying wholesale magic link:", error);
      res.status(500).json({ message: "Error signing in" });
    }
  });

  app.post("/api/wholesale/verify-email-code", async (req, res) => {
    try {
      const { email, code } = req.body;
      
      if (!email || !code) {
        return res.status(400).json({ message: "Email and code are required" });
      }

      // ENUMERATION: every failure below returns this one string. Distinct messages —
      // "no account found", "code expired", "already used" — each confirm that an account
      // exists for the address, which is exactly what the generic send response prevents.
      // The specifics go to the server log, not to the caller.
      const invalidCode = { message: "Invalid or expired verification code" };

      // May be null: a new contact verifying an email before claiming a store.
      const wholesaleCustomer = await storage.getWholesaleCustomerByAnyEmail(email);

      // Get latest verification code for this email
      const verificationCode = await storage.getLatestEmailVerificationCode(email);

      if (!verificationCode) {
        return res.status(400).json(invalidCode);
      }

      // SECURITY: Verify the code is bound to the correct wholesale customer
      // This prevents code reuse if emails are reassigned between customers
      const isClaimLogin = verificationCode.purpose === 'claim-login';
      if (!isClaimLogin && (verificationCode.wholesaleCustomerId ?? null) !== (wholesaleCustomer?.id ?? null)) {
        console.error(`[WHOLESALE AUTH] Code mismatch: code bound to ${verificationCode.wholesaleCustomerId}, but email ${email} belongs to ${wholesaleCustomer?.id ?? 'no account'}`);
        return res.status(400).json(invalidCode);
      }

      if (new Date() > verificationCode.expiresAt) {
        return res.status(400).json(invalidCode);
      }

      // Cap wrong guesses. The send rate limit caps how many codes get emailed, not how
      // many times each is guessed — without this a live 6-digit code can be brute-forced
      // inside its window. Mirrors the retail 2FA check in auth.ts.
      if ((verificationCode.attempts ?? 0) >= MAX_CODE_ATTEMPTS) {
        return res.status(429).json({ message: "Too many incorrect attempts. Please request a new code." });
      }

      // Check if code matches
      if (verificationCode.code !== code) {
        await storage.incrementEmailVerificationAttempts(verificationCode.id);
        return res.status(400).json(invalidCode);
      }

      if (verificationCode.verified) {
        return res.status(400).json(invalidCode);
      }

      // Mark as verified
      await storage.markEmailVerificationCodeAsVerified(verificationCode.id);

      let user;
      if (isClaimLogin && verificationCode.wholesaleCustomerId) {
        const claimCustomer = await storage.getWholesaleCustomer(verificationCode.wholesaleCustomerId);
        if (!claimCustomer) return res.status(400).json(invalidCode);
        const claimant = await resolveClaimantUser(email);
        await createLinkRequest({ id: claimant.id, email }, claimCustomer);
        user = (await storage.getUser(claimant.id)) || claimant;
      } else {
        user = wholesaleCustomer
          ? await resolveWholesaleUser(wholesaleCustomer, email)
          : await resolveClaimantUser(email);
      }

      // Log the user in
      req.login(user, (err) => {
        if (err) {
          console.error("Wholesale login error:", err);
          return res.status(500).json({ message: "Error logging in" });
        }
        console.log(`[WHOLESALE AUTH] User ${user.id} logged in via email ${email} ${wholesaleCustomer ? `for customer ${wholesaleCustomer.id}` : '(claim flow)'}`);
        res.json({
          message: "Email verified and logged in successfully",
          user,
          needsClaim: !wholesaleCustomer && !isClaimLogin,
          preferredLocationId: (verificationCode as any).claimLocationId ?? null,
        });
      });
    } catch (error: any) {
      console.error("Error verifying wholesale email code:", error);
      res.status(500).json({ message: "Error verifying code: " + error.message });
    }
  });

  // Update user profile
  app.patch("/api/update-profile", isAuthenticated, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Validate request body
      const validationResult = updateProfileSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({ 
          message: "Validation failed", 
          errors: validationResult.error.errors 
        });
      }

      const updates = validationResult.data;
      if (updates.phoneNumber) updates.phoneNumber = formatPhoneNumber(updates.phoneNumber);

      // Check if email is already taken by another user
      if (updates.email && updates.email !== user.email) {
        const existingUser = await db
          .select()
          .from(users)
          .where(eq(users.email, updates.email))
          .limit(1);
        
        if (existingUser.length > 0 && existingUser[0].id !== user.id) {
          return res.status(400).json({ message: "Email is already in use" });
        }
      }

      // Update user profile
      const [updatedUser] = await db
        .update(users)
        .set({
          ...updates,
          updatedAt: new Date(),
        })
        .where(eq(users.id, user.id))
        .returning();

      // Remove sensitive fields before returning
      const { password, ...userWithoutPassword } = updatedUser;

      res.json({ 
        message: "Profile updated successfully", 
        user: userWithoutPassword 
      });
    } catch (error: any) {
      console.error("Error updating profile:", error);
      res.status(500).json({ message: "Error updating profile: " + error.message });
    }
  });

  // Data Export - GDPR/Privacy compliance
  app.get("/api/my-data/export", isAuthenticated, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      // Collect all user data
      const exportData: any = {
        exportedAt: new Date().toISOString(),
        userData: {
          id: user.id,
          username: user.username,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          phoneNumber: user.phoneNumber,
          role: user.role,
          createdAt: user.createdAt,
        },
        orders: [],
        subscriptions: [],
      };

      // Get retail orders (exclude soft-deleted)
      const orders = await db
        .select()
        .from(retailOrders)
        .where(and(eq(retailOrders.userId, user.id), isNull(retailOrders.deletedAt)));
      
      exportData.orders = orders.map(order => ({
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        subtotal: order.subtotal,
        couponCode: order.couponCode,
        discountAmount: order.discountAmount,
        taxAmount: order.taxAmount,
        totalAmount: order.totalAmount,
        pickupDate: order.pickupDate,
        orderDate: order.orderDate,
      }));

      // Get retail subscriptions
      const subs = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.userId, user.id));
      
      exportData.subscriptions = subs.map(sub => ({
        id: sub.id,
        status: sub.status,
        subscriptionFrequency: sub.subscriptionFrequency,
        scheduledPickupDate: sub.scheduledPickupDate,
        scheduledPickupTime: sub.scheduledPickupTime,
      }));

      res.json({
        message: "Data export generated successfully",
        data: exportData
      });
    } catch (error: any) {
      console.error("Error exporting user data:", error);
      res.status(500).json({ message: "Error exporting data: " + error.message });
    }
  });

  // Account Deletion Request - GDPR/Privacy compliance
  app.delete("/api/my-account", isAuthenticated, async (req, res) => {
    try {
      const user = req.user;
      if (!user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const { confirmDeletion } = req.body;
      
      if (confirmDeletion !== true) {
        return res.status(400).json({ 
          message: "Please confirm account deletion by setting confirmDeletion to true" 
        });
      }

      const stripeFailures: string[] = [];
      
      // Cancel active subscriptions (both local and Stripe)
      const activeSubs = await db
        .select()
        .from(retailSubscriptions)
        .where(and(
          eq(retailSubscriptions.userId, user.id),
          eq(retailSubscriptions.status, 'active')
        ));

      for (const sub of activeSubs) {
        // Cancel Stripe subscription if exists
        let stripeCancelled = false;
        if (stripe && sub.stripeSubscriptionId) {
          try {
            await stripe.subscriptions.cancel(sub.stripeSubscriptionId);
            console.log(`[ACCOUNT DELETION] Cancelled Stripe subscription ${sub.stripeSubscriptionId}`);
            stripeCancelled = true;
          } catch (stripeError: any) {
            console.error(`[ACCOUNT DELETION] Error cancelling Stripe subscription:`, stripeError.message);
            stripeFailures.push(sub.stripeSubscriptionId);
          }
        }
        
        // Update subscription status and clear Stripe IDs if successfully cancelled
        await db
          .update(retailSubscriptions)
          .set({ 
            status: 'cancelled',
            cancelledAt: new Date(),
            ...(stripeCancelled ? { 
              stripeSubscriptionId: null,
              stripeCheckoutSessionId: null
            } : {})
          })
          .where(eq(retailSubscriptions.id, sub.id));
      }

      // Anonymize PII (GDPR right to be forgotten) — one transaction, so a failure
      // can't leave the account half-anonymized. customer_phone columns are NOT
      // NULL: writing null here made deletion fail for anyone with purchase
      // history, after their subscriptions were already cancelled.
      const anonClient = await pool.connect();
      try {
        await anonClient.query('BEGIN');
        await anonClient.query(
          `UPDATE retail_subscriptions SET customer_name = 'DELETED', customer_email = 'deleted@deleted.local', customer_phone = '' WHERE user_id = $1`,
          [user.id]
        );
        await anonClient.query(
          `UPDATE retail_orders SET customer_name = 'DELETED', customer_email = 'deleted@deleted.local', customer_phone = '',
             delivery_address = NULL, delivery_city = NULL, delivery_state = NULL, delivery_zip_code = NULL
           WHERE user_id = $1`,
          [user.id]
        );
        await anonClient.query(
          `UPDATE users SET username = $2, email = NULL, first_name = NULL, last_name = NULL, phone_number = NULL,
             address = NULL, city = NULL, state = NULL, zip_code = NULL, stripe_customer_id = NULL,
             password = 'DELETED', deleted_at = now(), updated_at = now()
           WHERE id = $1`,
          [user.id, `deleted_${user.id.slice(0, 8)}`]
        );
        await anonClient.query('COMMIT');
      } catch (anonError) {
        await anonClient.query('ROLLBACK');
        throw anonError;
      } finally {
        anonClient.release();
      }

      // Log the user out
      req.logout((err) => {
        if (err) {
          console.error("Error logging out during account deletion:", err);
        }
      });

      // Report any Stripe failures (but don't block deletion - GDPR right to be forgotten takes precedence)
      if (stripeFailures.length > 0) {
        console.warn(`[ACCOUNT DELETION] Some Stripe subscriptions could not be cancelled: ${stripeFailures.join(', ')}`);
      }

      res.json({ 
        message: "Account deleted successfully. Your personal data has been removed.",
        ...(stripeFailures.length > 0 ? { 
          warning: "Some payment subscriptions may need manual cancellation. Please contact support if you see any unexpected charges." 
        } : {})
      });
    } catch (error: any) {
      console.error("Error deleting account:", error);
      res.status(500).json({ message: "Error deleting account: " + error.message });
    }
  });

  // Wholesale customer registration
  app.post("/api/register-wholesale", async (req, res) => {
    try {
      const { phoneNumber, username, password, businessName, contactName, email, phone, address } = req.body;

      if (!phoneNumber || !username || !password || !businessName || !contactName || !email || !phone || !address) {
        return res.status(400).json({ message: "All fields are required" });
      }

      // Check if phone number has been verified
      const verificationCode = await storage.getLatestVerificationCode(phoneNumber);
      
      if (!verificationCode || !verificationCode.verified) {
        return res.status(400).json({ message: "Phone number not verified" });
      }

      // Check if username already exists
      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) {
        return res.status(400).json({ message: "Username already taken" });
      }

      // Check if email already exists in wholesale customers
      const existingCustomer = await storage.getWholesaleCustomerByEmail(email);
      if (existingCustomer) {
        return res.status(400).json({ message: "Email already registered as wholesale customer" });
      }

      // Import hashPassword function from auth
      const { hashPassword } = await import('./auth');
      
      // Create user with wholesale_customer role
      const user = await storage.createUser({
        username,
        password: await hashPassword(password),
        phoneNumber,
        email,
      });

      // Update user role to wholesale_customer
      await storage.updateUserRole(user.id, 'wholesale_customer');

      // Create wholesale customer record linked to user
      await storage.createWholesaleCustomer({
        userId: user.id,
        businessName,
        contactName,
        email,
        phone,
      });

      // Create Stripe customer (non-blocking - log errors but don't fail registration)
      createStripeCustomer({
        userId: user.id,
        email: user.email,
        phoneNumber: user.phoneNumber,
        firstName: contactName.split(' ')[0],
        lastName: contactName.split(' ').slice(1).join(' ') || undefined,
        username: user.username,
      }).catch(error => {
        console.error("[Wholesale Registration] Failed to create Stripe customer:", error);
      });

      res.status(201).json({ message: "Wholesale account created successfully" });
    } catch (error: any) {
      console.error("Wholesale registration error:", error);
      res.status(500).json({ message: "Registration failed: " + error.message });
    }
  });

  // Wholesale customer endpoints - for customers to view their own information and orders
  app.get("/api/wholesale-customer", isAuthenticated, isWholesaleCustomer, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Not authenticated" });
      }
      
      // Get wholesale customer record for authenticated user
      const customer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!customer) {
        // Still waiting for staff to confirm them on a store: enough of the store to build
        // an order against (name + id), nothing else about the account.
        const pending = await getPendingClaim(req.user.id);
        if (pending) {
          return res.json({
            id: pending.customer.id,
            businessName: pending.customer.businessName,
            contactName: '',
            email: req.user.email,
            emails: [],
            phone: '',
            allowOnlinePayment: false,
            linkStatus: 'pending',
          });
        }
        return res.status(404).json({ message: "Wholesale customer record not found" });
      }

      res.json(customer);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching customer info: " + error.message });
    }
  });

  app.get("/api/wholesale-customer/orders", isAuthenticated, isWholesaleCustomer, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Not authenticated" });
      }
      
      // Get wholesale customer record for authenticated user
      const customer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!customer) {
        // Pending contacts see no history until they're approved.
        if (await getPendingClaim(req.user.id)) return res.json([]);
        return res.status(404).json({ message: "Wholesale customer record not found" });
      }

      // Get orders for this customer only
      const orders = await storage.getWholesaleOrdersByCustomerId(customer.id);
      res.json(orders);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching orders: " + error.message });
    }
  });

  app.get("/api/wholesale-customer/orders/:id", isAuthenticated, isWholesaleCustomer, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Not authenticated" });
      }
      
      // Get wholesale customer record for authenticated user
      const customer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!customer) {
        return res.status(404).json({ message: "Wholesale customer record not found" });
      }

      // Get order details
      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      // Verify this order belongs to the authenticated customer
      if (order.customerId !== customer.id) {
        return res.status(403).json({ message: "Access denied to this order" });
      }

      // Get order with items
      const orderDetails = await storage.getWholesaleOrderWithDetails(req.params.id);
      res.json(orderDetails);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching order: " + error.message });
    }
  });

  app.get("/api/wholesale/customer/pricing", isAuthenticated, isWholesaleCustomer, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Not authenticated" });
      }
      
      // Get wholesale customer record for authenticated user
      const customer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!customer) {
        // Pending contacts build against list prices; the held order is re-priced with the
        // store's own pricing when it is actually placed on approval.
        if (await getPendingClaim(req.user.id)) return res.json([]);
        return res.status(404).json({ message: "Wholesale customer record not found" });
      }

      // Get custom pricing for this customer. This must be the unit-type-keyed
      // wholesale_customer_pricing table — it briefly served the legacy
      // product-type-keyed table, whose rows never matched the client's
      // unitTypeId lookup, so every signed-in customer silently saw list prices.
      const pricing = await storage.getWholesaleCustomerPricing(customer.id);
      res.json(pricing);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching pricing: " + error.message });
    }
  });

  /**
   * Place an order for a wholesale customer: validate items, price them (custom pricing
   * falls back to list), enforce the minimum, mint an invoice number, write the rows, and
   * fire the confirmation emails. Throws OrderValidationError for anything the caller did
   * wrong. Shared by the customer-portal route and by claim approval, which places the
   * order a new contact built while they were waiting.
   */
  async function placeCustomerOrder(
    customer: { id: string; email: string; businessName: string; contactName: string },
    body: any,
    opts: { placedByUserId: string | null }
  ) {
      const { items, notes, locationId } = body;
      const poNumber = typeof body.poNumber === 'string' && body.poNumber.trim()
        ? body.poNumber.trim().slice(0, 50)
        : undefined;
      // An address typed on the GUEST form is an explicit choice for this order
      // and is stored on it. Signed-in portal orders get no such override — the
      // portal form used to prefill this with the login email, which quietly
      // bypassed the recipient rule (reviewer, 2026-09-14).
      const contactEmail =
        !opts.placedByUserId && typeof body.contactEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.contactEmail.trim())
          ? body.contactEmail.trim()
          : null;

      // Pickup orders are collected at the brewery, so they carry no delivery location.
      // Anything else is a delivery and MUST name one — otherwise the order is scheduled
      // with nowhere to take it, which is how orders used to slip through addressless.
      const fulfillmentMethod = body.fulfillmentMethod === 'pickup' ? 'pickup' : 'delivery';
      const effectiveLocationId = fulfillmentMethod === 'pickup' ? null : locationId;

      if (fulfillmentMethod === 'delivery') {
        if (!effectiveLocationId) {
          throw new OrderValidationError(400, { message: "Choose a delivery address, or select pickup." });
        }
        const location = await storage.getWholesaleLocation(effectiveLocationId);
        if (!location) {
          throw new OrderValidationError(400, { message: "Invalid location ID" });
        }
        if (location.customerId !== customer.id) {
          throw new OrderValidationError(403, { message: "Location does not belong to this customer" });
        }
      }


      if (!items || !Array.isArray(items) || items.length === 0) {
        throw new OrderValidationError(400, { message: "Order must contain at least one item" });
      }

      // Calculate prices for items and total
      let totalAmount = 0;
      const validatedItems = [];

      for (const item of items) {
        // Whole units only — the quantity column is an integer, and a fractional
        // value would otherwise surface as a 500 at insert time.
        if (!item.unitTypeId || !item.flavorId || !Number.isInteger(Number(item.quantity)) || item.quantity <= 0) {
          throw new OrderValidationError(400, { message: "Invalid item data: unitTypeId, flavorId, and a whole-number quantity are required" });
        }

        const unitType = await storage.getWholesaleUnitType(item.unitTypeId);
        if (!unitType) {
          throw new OrderValidationError(400, { message: `Unit type ${item.unitTypeId} not found` });
        }
        // A unit switched off on Wholesale Units is off the order forms, and a stale
        // form or a reorder can't bring it back (owner, 2026-12-04: "We want to remove
        // bottles from wholesale").
        if (unitType.isActive === false) {
          throw new OrderValidationError(409, { message: `${unitType.name} is no longer available.` });
        }

        // Verify flavor exists
        const allFlavors = await storage.getFlavors();
        const flavor = allFlavors.find(f => f.id === item.flavorId);
        if (!flavor) {
          // Active flavors only; a switched-off one is named, not shown as an id.
          const retired = await storage.getFlavor(item.flavorId);
          throw new OrderValidationError(400, { message: retired ? `${retired.name} is no longer available.` : `Flavor ${item.flavorId} not found` });
        }

        // Bottle sell-through (cans launch): bottles are being retired, so a
        // sold-out bottle flavor can't be ordered even by a stale open form.
        // Bottles ONLY — cans may be ordered ahead of stock (the board warns),
        // and kegs oversell by design. No finished-goods row = not gated.
        if ((unitType as any).container === 'bottle-case') {
          const [stockRow] = await db
            .select({ stock: products.stockQuantity })
            .from(products)
            .where(and(eq(products.container, 'bottle-case'), eq(products.flavorId, item.flavorId)));
          if (stockRow && stockRow.stock <= 0) {
            throw new OrderValidationError(409, { message: `${flavor.name} is sold out in bottles.` });
          }
        }

        // Location override -> customer override -> list price.
        const unitPrice = await storage.resolveWholesaleUnitPrice(customer.id, effectiveLocationId ?? null, item.unitTypeId);
        const lineTotal = unitPrice * item.quantity;
        totalAmount += lineTotal;

        validatedItems.push({
          unitTypeId: item.unitTypeId,
          flavorId: item.flavorId,
          quantity: item.quantity,
          unitPrice: unitPrice.toFixed(2),
        });
      }

      // Check minimum order amount
      const minOrderResult = await db.select().from(siteSettings).where(eq(siteSettings.key, 'wholesale_minimum_order'));
      const minOrderAmount = minOrderResult[0] ? parseFloat(minOrderResult[0].value) : 0;
      
      if (minOrderAmount > 0 && totalAmount < minOrderAmount) {
        // No dollar total in the message: this error also reaches the no-login guest
        // flow, and the total is computed at the store's own (private) rates.
        throw new OrderValidationError(400, {
          message: `This order doesn't meet the $${minOrderAmount.toFixed(2)} minimum — please add more items.`,
          minimumOrderAmount: minOrderAmount,
        });
      }

      // Generate invoice number (same INV-YYYY-#### format as admin-created orders)
      const invoiceNumber = await storage.generateNextInvoiceNumber();

      // Create order for the logged-in customer with default 30-day due date
      const orderDate = new Date();
      const dueDate = new Date(orderDate.getTime() + 30 * 24 * 60 * 60 * 1000);
      
      const orderData = {
        customerId: customer.id,
        placedByUserId: opts.placedByUserId ?? undefined,
        invoiceNumber,
        totalAmount: totalAmount.toFixed(2),
        notes: notes || undefined,
        locationId: effectiveLocationId || undefined,
        fulfillmentMethod,
        dueDate,
        contactEmail: contactEmail || undefined,
        // A guest-typed address is a deliberate choice; nothing else sets this.
        contactEmailChosen: !!contactEmail,
        poNumber,
      };

      const createdOrder = await storage.createWholesaleOrder(orderData);
      
      for (const item of validatedItems) {
        await storage.createWholesaleOrderItem({
          orderId: createdOrder.id,
          unitTypeId: item.unitTypeId,
          flavorId: item.flavorId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        });
      }

      // Build items list with product names for emails
      const emailItems = await Promise.all(validatedItems.map(async (item) => {
        const unitType = await storage.getWholesaleUnitType(item.unitTypeId);
        const flavor = item.flavorId ? await storage.getFlavor(item.flavorId) : null;
        const productName = flavor 
          ? `${unitType?.name || 'Item'} - ${flavor.name}`
          : unitType?.name || 'Item';
        return {
          productName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        };
      }));

      // Multi-location stores: emails name the store, not just the chain
      // ("Evergreens — Thomas & Boren"), so everyone knows which site ordered.
      const emailLocation = createdOrder.locationId ? await storage.getWholesaleLocation(createdOrder.locationId) : null;

      // Recipients follow the one rule (wholesale-recipients.ts): an address
      // given for this order (guest form), else the store's inbox for a
      // multi-location customer, else the account email. Nothing is appended
      // automatically — not the portal login who placed it (reviewer,
      // 2026-09-14; supersedes the 2026-08-23 "whoever placed it" routing).
      const { to: confirmationEmail, label: recipientLabel } = await wholesaleOrderRecipients(customer.id, createdOrder.locationId, createdOrder.contactEmail, createdOrder.contactEmailChosen);
      console.log(`[ORDER] ${createdOrder.invoiceNumber} confirmation -> ${recipientLabel}: ${confirmationEmail.join(', ') || '(nobody — no address on file)'}`);
      const emailBusinessName = emailLocation?.locationName && emailLocation.locationName !== 'Main Location'
        ? `${customer.businessName} — ${emailLocation.locationName}`
        : customer.businessName;

      // Send emails in the background (don't block the response). No recipient
      // = no email, never a fallback address; staff can send one from the order.
      if (confirmationEmail.length > 0) sendWholesaleOrderConfirmation({
        customerEmail: confirmationEmail,
        businessName: emailBusinessName,
        contactName: (emailLocation as any)?.contactName || customer.contactName,
        // From the CREATED row, not the pre-generated variable — a number
        // collision regenerates it during insert, and the email must match.
        invoiceNumber: createdOrder.invoiceNumber,
        orderDate,
        deliveryDate: createdOrder.deliveryDate ? new Date(createdOrder.deliveryDate) : null,
        dueDate,
        totalAmount,
        items: emailItems,
        notes: notes || null,
        location: emailLocation ? {
          locationName: emailLocation.locationName,
          address: emailLocation.address,
          city: emailLocation.city,
          state: emailLocation.state,
          zipCode: emailLocation.zipCode,
        } : null,
      }).catch(emailError => {
        console.error('[ORDER] Failed to send customer confirmation:', emailError);
      });

      storage.getNotificationEmails().then(async (adminEmails) => {
        if (adminEmails.length > 0) {
          await sendWholesaleOrderAdminNotification({
            adminEmails,
            businessName: emailBusinessName,
            contactName: customer.contactName,
            invoiceNumber: createdOrder.invoiceNumber,
            orderDate,
            deliveryDate: createdOrder.deliveryDate ? new Date(createdOrder.deliveryDate) : null,
            totalAmount,
            items: emailItems,
          });
        }
      }).catch(emailError => {
        console.error('[ORDER] Failed to send admin notification:', emailError);
      });

      return createdOrder;
  }

  // Anonymous menu for guest ordering — the same catalogue the shop shows, list prices.
  app.get("/api/wholesale/guest/unit-types", async (_req, res) => {
    try {
      const unitTypes = await markSoldOutBottleFlavors(await storage.getAllWholesaleUnitTypesWithFlavors());
      // No prices to the public endpoint (owner, 2026-09-02): the guest flow shows
      // none, and list prices would misstate any store's agreed rates.
      res.json(
        unitTypes
          .filter((ut: any) => ut.isActive !== false)
          .map(({ defaultPrice, ...rest }: any) => rest)
      );
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching unit types: " + error.message });
    }
  });

  // Guest wholesale order (owner decision 2026-08-27): no sign-in, no email verification.
  // The email is an FYI contact for the confirmation only; invoices go to the billing
  // contacts on file, and staff filter incoming orders as they arrive. Bot guards: the
  // honeypot field and per-IP rate limits; store-specific pricing is applied server-side
  // by placeCustomerOrder like any other order.
  // Pre-flight minimum check for the guest form (owner, 2026-09-11): the form
  // can't price the order client-side (store rates are private, deliberately not
  // in the anon unit-types payload), so it asks whether the items clear the
  // minimum and gets ONLY a boolean back. This exposes strictly less than the
  // accepted guest-order surface — a placed order already emails full pricing to
  // whatever mailbox the guest typed. Rate-limited per IP; fires on form edits.
  app.post("/api/wholesale/guest-order/precheck", async (req: any, res) => {
    try {
      const ip = req.ip || req.socket?.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`guest-precheck-hr:${ip}`, 60, 60 * 60 * 1000)) {
        return res.status(429).json({ message: "Too many checks from this connection." });
      }
      const customer = await storage.getWholesaleCustomer(String(req.body?.customerId || ""));
      if (!customer) {
        return res.status(400).json({ message: "Pick your store first." });
      }
      const minRow = await db.select().from(siteSettings).where(eq(siteSettings.key, 'wholesale_minimum_order'));
      const minimumOrderAmount = minRow[0] ? parseFloat(minRow[0].value) : 0;
      // Location overrides only apply to the customer's OWN locations — an
      // arbitrary locationId must not probe another store's negotiated rates.
      let locationId: string | null = typeof req.body?.locationId === 'string' ? req.body.locationId : null;
      if (locationId) {
        const location = await storage.getWholesaleLocation(locationId);
        if (!location || location.customerId !== customer.id) locationId = null;
      }
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      // The form has no line cap, so a partial sum here could block a valid
      // order whose tail lines clear the minimum. Absurdly long lists fail
      // OPEN (submit still enforces); normal ones are summed in full.
      if (items.length > 200) return res.json({ meetsMinimum: true, minimumOrderAmount });
      let total = 0;
      for (const item of items) {
        const qty = Number(item?.quantity);
        // Whole units only, in the form's own 1-99 range: fractional quantities
        // would let a binary search recover a store's negotiated rate to the
        // cent from the boolean (reviewer, 2026-09-11). Integers cap what one
        // answer reveals at "price is between minimum/(q) and minimum/(q-1)".
        if (!item?.unitTypeId || !Number.isInteger(qty) || qty <= 0 || qty > 99) continue;
        const unitPrice = await storage.resolveWholesaleUnitPrice(customer.id, locationId, String(item.unitTypeId));
        total += unitPrice * qty;
      }
      res.json({ meetsMinimum: minimumOrderAmount <= 0 || total >= minimumOrderAmount, minimumOrderAmount });
    } catch (e: any) {
      console.error("[GUEST PRECHECK] error:", e);
      res.status(500).json({ message: "Couldn't check the order" });
    }
  });

  app.post("/api/wholesale/guest-order", async (req: any, res) => {
    try {
      // Honeypot: bots fill every field. Pretend success so they don't adapt.
      if (typeof req.body?.website === "string" && req.body.website.trim() !== "") {
        console.warn("[GUEST ORDER] honeypot tripped");
        return res.json({ invoiceNumber: "INV-" + new Date().getFullYear() + "-0000" });
      }
      const ip = req.ip || req.socket?.remoteAddress || "unknown";
      if (!checkSubmissionRateLimit(`guest-order-hr:${ip}`, 5, 60 * 60 * 1000) ||
          !checkSubmissionRateLimit(`guest-order-day:${ip}`, 20, 24 * 60 * 60 * 1000)) {
        return res.status(429).json({ message: "Too many orders from this connection — give us a call and we'll take it by phone." });
      }
      // Optional: blank routes the confirmation to the contact on file (never shown
      // on this no-login form — prefilling it would publish the store's email).
      const contactEmail = typeof req.body?.contactEmail === "string" ? req.body.contactEmail.trim() : "";
      if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
        return res.status(400).json({ message: "That email address doesn't look right — fix it or leave it blank." });
      }
      const customer = await storage.getWholesaleCustomer(String(req.body?.customerId || ""));
      if (!customer) {
        return res.status(400).json({ message: "Pick your store first." });
      }
      const order = await placeCustomerOrder(customer, req.body, { placedByUserId: null });
      console.log(`[GUEST ORDER] ${order.invoiceNumber} for ${customer.businessName} (${contactEmail || "contact on file"}) from ${ip}`);
      res.status(201).json({ id: order.id, invoiceNumber: order.invoiceNumber });
    } catch (e: any) {
      if (e instanceof OrderValidationError) return res.status(e.status).json(e.body);
      console.error("[GUEST ORDER] error:", e);
      res.status(500).json({ message: "Error placing order: " + e.message });
    }
  });

  app.post("/api/wholesale/customer/orders", isAuthenticated, isWholesaleCustomer, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Not authenticated" });
      }
      
      // Get wholesale customer record for authenticated user
      const customer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!customer) {
        // A new contact waiting for staff approval on a store: hold the order on their
        // request (no order row, no invoice number, no emails). It is placed for real the
        // moment staff approve.
        const pending = await getPendingClaim(req.user.id);
        if (pending) {
          const held = await holdPendingOrder(pending.request, pending.customer, req.body);
          if (!held.ok) return res.status(held.status).json({ message: held.message });
          return res.json({ held: true, pendingOrder: held.pendingOrder });
        }
        return res.status(404).json({ message: "Wholesale customer record not found" });
      }

      try {
        const order = await placeCustomerOrder(customer, req.body, { placedByUserId: req.user.id });
        res.json(order);
      } catch (e: any) {
        if (e instanceof OrderValidationError) return res.status(e.status).json(e.body);
        throw e;
      }
    } catch (error: any) {
      console.error("Wholesale customer order creation error:", error);
      res.status(500).json({ message: "Error creating order: " + error.message });
    }
  });

  // Product routes
  app.get("/api/products", async (req: any, res) => {
    try {
      const includeInactive = req.query.includeInactive === 'true';
      
      if (includeInactive && !(req.user && (req.user.role === 'admin' || req.user.role === 'super_admin'))) {
        return res.status(403).json({ message: "Only admins can view inactive products" });
      }
      
      const products = await storage.getProducts(includeInactive);
      res.json(products);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching products: " + error.message });
    }
  });

  /** A finished product a customer can still buy: switched on, and its flavor too.
   *  Old links (/product-subscribe/:id) must not bring back what's been taken off
   *  (owner, 2026-09-23). */
  async function productIsOnOffer(product: { isActive: boolean; flavorId: string | null }): Promise<boolean> {
    if (!product.isActive) return false;
    if (!product.flavorId) return true;
    const flavor = await storage.getFlavor(product.flavorId);
    return !!flavor && flavor.isActive;
  }

  app.get("/api/products/:id", async (req, res) => {
    try {
      const product = await storage.getProduct(req.params.id);
      if (!product || !(await productIsOnOffer(product))) {
        return res.status(404).json({ message: "Product not found" });
      }
      
      // Include pricing information from product_types
      const pricing = await getProductPricing(req.params.id);
      if (!pricing) {
        return res.status(404).json({ message: "Product pricing not found" });
      }
      
      res.json({
        ...product,
        retailPrice: pricing.retailPrice,
        wholesalePrice: pricing.wholesalePrice,
      });
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching product: " + error.message });
    }
  });

  // Revenue numbers for tax filings, straight from our own orders (owner decision
  // 2026-08-29: filings use our data, not QuickBooks). Returns the three months of
  // the quarter containing ?month=YYYY-MM, bucketed by Pacific calendar month.
  // Retail gross = subtotal (tax and refundable deposits excluded); wholesale gross =
  // invoice totals (resale — no sales tax). Cancelled and soft-deleted orders excluded.
  app.get("/api/admin/filing-numbers", isAdmin, async (req, res) => {
    try {
      const m = String(req.query.month ?? "");
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) {
        return res.status(400).json({ message: "month must be YYYY-MM" });
      }
      const [year, month] = m.split("-").map(Number);
      const qStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
      const start = `${year}-${String(qStartMonth).padStart(2, "0")}-01 00:00:00`;
      const endYear = qStartMonth === 10 ? year + 1 : year;
      const endMonth = qStartMonth === 10 ? 1 : qStartMonth + 3;
      const end = `${endYear}-${String(endMonth).padStart(2, "0")}-01 00:00:00`;

      const pacific = (col: string) => `(${col} at time zone 'UTC' at time zone 'America/Los_Angeles')`;
      const retail = await pool.query(
        `select to_char(${pacific("order_date")}, 'YYYY-MM') as month,
                count(*)::int as orders,
                -- Products as sold: list price less any coupon code's discount (2026-12-07).
                coalesce(sum(subtotal - coalesce(discount_amount, 0)), 0)::text as gross,
                coalesce(sum(tax_amount), 0)::text as tax,
                coalesce(sum(deposit_amount), 0)::text as deposits
           from retail_orders
          where status <> 'cancelled' and deleted_at is null
            and ${pacific("order_date")} >= $1::timestamp and ${pacific("order_date")} < $2::timestamp
          group by 1`,
        [start, end]
      );
      // CASH BASIS (owner confirmation 2026-09-01, matching the federal filing method):
      // wholesale revenue counts in the month the money ARRIVED (paid_at), not the month
      // ordered — unpaid net-30 invoices don't count yet. Retail stays by order date:
      // customers pay at checkout, so order date ≈ cash date.
      const wholesale = await pool.query(
        `select to_char(${pacific("paid_at")}, 'YYYY-MM') as month,
                count(*)::int as orders,
                coalesce(sum(total_amount), 0)::text as gross
           from wholesale_orders
          where deleted_at is null and paid_at is not null
            and ${pacific("paid_at")} >= $1::timestamp and ${pacific("paid_at")} < $2::timestamp
          group by 1`,
        [start, end]
      );

      const months = [];
      for (let i = 0; i < 3; i++) {
        const mm = qStartMonth + i;
        const key = `${year}-${String(mm).padStart(2, "0")}`;
        const r = retail.rows.find((x) => x.month === key);
        const w = wholesale.rows.find((x) => x.month === key);
        months.push({
          month: key,
          retail: { orders: r?.orders ?? 0, gross: r?.gross ?? "0", tax: r?.tax ?? "0", deposits: r?.deposits ?? "0" },
          wholesale: { orders: w?.orders ?? 0, gross: w?.gross ?? "0" },
        });
      }
      res.json({ quarter: `${year} Q${Math.ceil(qStartMonth / 3)}`, months });
    } catch (error: any) {
      res.status(500).json({ message: "Error computing filing numbers: " + error.message });
    }
  });

  app.post("/api/products", isAdmin, async (req, res) => {
    try {
      const validatedData = insertProductSchema.parse(req.body);
      const product = await storage.createProduct(validatedData);
      res.json(product);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating product: " + error.message });
    }
  });

  app.patch("/api/products/:id", isAdmin, async (req, res) => {
    try {
      const partialProductSchema = insertProductSchema.partial();
      const validatedUpdates = partialProductSchema.parse(req.body);
      const product = await storage.updateProduct(req.params.id, validatedUpdates);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      res.json(product);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating product: " + error.message });
    }
  });

  // NEW SCHEMA - Flavor management routes
  app.get("/api/flavors", async (req: any, res) => {
    try {
      const includeInactive = req.query.includeInactive === 'true';
      
      if (includeInactive && !(req.user && (req.user.role === 'admin' || req.user.role === 'super_admin'))) {
        return res.status(403).json({ message: "Only admins can view inactive flavors" });
      }
      
      const flavors = await storage.getFlavors(includeInactive);
      res.json(flavors);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching flavors: " + error.message });
    }
  });

  app.get("/api/flavors/:id", async (req: any, res) => {
    try {
      const flavor = await storage.getFlavor(req.params.id);
      // A switched-off flavor is only visible to admins, as with the list's
      // includeInactive — an old link must not show it to anyone else.
      const elevated = !!req.user && (req.user.role === 'admin' || req.user.role === 'super_admin');
      if (!flavor || (!flavor.isActive && !elevated)) {
        return res.status(404).json({ message: "Flavor not found" });
      }
      res.json(flavor);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching flavor: " + error.message });
    }
  });

  app.post("/api/flavors", isAdmin, async (req, res) => {
    try {
      const validatedData = insertFlavorSchema.parse(req.body);
      const flavor = await storage.createFlavor(validatedData);
      res.json(flavor);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating flavor: " + error.message });
    }
  });

  app.patch("/api/flavors/:id", isAdmin, async (req, res) => {
    try {
      const partialFlavorSchema = insertFlavorSchema.partial();
      const validatedUpdates = partialFlavorSchema.parse(req.body);
      const flavor = await storage.updateFlavor(req.params.id, validatedUpdates);
      if (!flavor) {
        return res.status(404).json({ message: "Flavor not found" });
      }
      res.json(flavor);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating flavor: " + error.message });
    }
  });

  app.delete("/api/flavors/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteFlavor(req.params.id);
      res.json({ message: "Flavor deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting flavor: " + error.message });
    }
  });

  // ===== Materials inventory module =====

  // Suppliers. The list is read by the Materials and Purchase Orders pages, which a staff
  // login has (owner, 2026-12-14); adding, changing and deleting a supplier is an admin's.
  app.get("/api/suppliers", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      res.json(await storage.getSuppliers());
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching suppliers: " + error.message });
    }
  });

  app.post("/api/suppliers", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const data = insertSupplierSchema.parse(req.body);
      res.json(await storage.createSupplier(data));
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating supplier: " + error.message });
    }
  });

  app.patch("/api/suppliers/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const updates = insertSupplierSchema.partial().parse(req.body);
      const supplier = await storage.updateSupplier(req.params.id, updates);
      if (!supplier) return res.status(404).json({ message: "Supplier not found" });
      res.json(supplier);
      void checkMaterialStockAlerts(); // a lead-time change moves its materials' levels
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating supplier: " + error.message });
    }
  });

  app.delete("/api/suppliers/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const materialsDetached = await storage.deleteSupplier(req.params.id);
      res.json({ message: "Supplier deleted successfully", materialsDetached });
      void checkMaterialStockAlerts(); // its materials fall back to the default lead time
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting supplier: " + error.message });
    }
  });

  // Materials: a staff login has the page again (owner, 2026-12-14), as it was before the
  // lockdown. The list carries each material's unit cost for everyone who can open it: the
  // page shows it, and its edit form sends it back, so a list without it would save a cost
  // of zero. The owner has twice left unit costs in front of staff: 2026-09-30, asked which
  // money figures staff see, they hid two revenue totals and left "material unit costs,
  // purchase order totals"; 2026-11-18, they hid a batch's cost on Productions only.
  app.get("/api/materials", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      // Each row carries its stock level (Order now / Watch / Healthy / No recent
      // use), computed exactly as the dashboard and the stock emails compute it.
      res.json(await storage.getMaterialLevels());
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching materials: " + error.message });
    }
  });

  app.post("/api/materials", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const data = insertMaterialSchema.parse(req.body);
      res.json(await storage.createMaterial(data));
      // Every route that changes a material's stock, reorder size or active state
      // re-checks stock levels; admins are emailed when one drops to Watch or
      // Reorder (material-alerts.ts).
      void checkMaterialStockAlerts();
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating material: " + error.message });
    }
  });

  /**
   * A whole count on one screen (owner, 2026-12-03: "Add one-screen entry for a
   * materials count"; shared/material-count.ts). A count is typed in after it was taken,
   * so it carries its own time. The first route lists what was logged since that time:
   * batches, deliveries marked received, and any later count. The second records every
   * material entered in one transaction, keeping what the person chose on top of the
   * count; nothing is written if any part is refused.
   */
  const countTime = (raw: unknown): Date | string => {
    const parsed = z.string().datetime({ offset: true }).safeParse(raw);
    if (!parsed.success) return "The count needs a date and a time.";
    const at = new Date(parsed.data);
    const now = Date.now();
    if (at.getTime() > now + COUNT_CLOCK_SLACK_MS) return "The count's time is in the future.";
    if (at.getTime() < now - COUNT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000) {
      return `A count from more than ${COUNT_MAX_AGE_DAYS} days ago can't be entered here.`;
    }
    return at;
  };

  app.get("/api/materials/count-entry/movements", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const since = countTime(req.query.since);
      if (typeof since === "string") return res.status(400).json({ message: since });
      res.json(await storage.getMaterialMovementsSince(since));
    } catch (error: any) {
      res.status(500).json({ message: "Error reading what was logged since the count: " + error.message });
    }
  });

  app.post("/api/materials/counts", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    try {
      const schema = z.object({
        countedAt: z.unknown(),
        choices: z.record(z.string().max(120), z.boolean()).default({}),
        counts: z.array(z.object({
          materialId: z.string().min(1).max(64),
          // A number as typed, never coerced: an empty box must not arrive as zero.
          counted: z.number().finite().min(0, "A count can't be negative").max(1e9),
          note: z.string().trim().max(300).nullish(),
        })).min(1, "Nothing was entered").max(500),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0].message });
      const countedAt = countTime(parsed.data.countedAt);
      if (typeof countedAt === "string") return res.status(400).json({ message: countedAt });
      const ids = parsed.data.counts.map((c) => c.materialId);
      if (new Set(ids).size !== ids.length) return res.status(400).json({ message: "A material is on this count twice" });

      const result = await storage.recordMaterialCounts(
        parsed.data.counts.map((c) => ({ materialId: c.materialId, counted: c.counted, note: c.note || null })),
        // The ledger note carries the count's time once it is well behind the clock.
        { countedAt, choices: parsed.data.choices, backdated: Date.now() - countedAt.getTime() > 60 * 60 * 1000 },
        req.user?.id ?? null,
      );
      if (!result.ok && result.reason === "not-found") {
        return res.status(404).json({ message: "A material on this count is no longer there. Reload the page; nothing was recorded." });
      }
      if (!result.ok) {
        const names = result.recounts.map((r) => r.title.slice(r.title.indexOf(":") + 1).trim());
        const one = names.length === 1;
        return res.status(409).json({
          message: `${names.join(", ")} ${one ? "has" : "have"} a count from after ${breweryWhen(countedAt)}, so nothing was recorded. ${one ? "It is" : "They are"} left out now: save again, or set the count's time later.`,
          recounts: result.recounts,
        });
      }
      res.json({ recorded: result.recorded });
      void checkMaterialStockAlerts();
    } catch (error: any) {
      // Two transactions each waiting on a row the other holds: Postgres ends one of them.
      if (error?.code === "40P01") {
        return res.status(409).json({ message: "Stock was moving while this saved, so nothing was recorded. Save again." });
      }
      res.status(500).json({ message: "Error recording the count: " + error.message });
    }
  });

  /**
   * Record a physical count or correction. THE way to change stock by hand: sets the shelf
   * number and writes a ledger row with the delta vs what the system believed, who, when,
   * why. A monthly count is a series of these; the ledger is where drift gets diagnosed.
   */
  app.post("/api/materials/:id/count", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    try {
      const schema = z.object({
        counted: z.coerce.number().min(0, "Counted quantity cannot be negative").max(1e9),
        reason: z.enum(['count', 'correction']).default('count'),
        note: z.string().trim().max(500).optional().nullable(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0].message });
      const adj = await storage.recordMaterialCount(req.params.id, parsed.data.counted, parsed.data.reason, parsed.data.note ?? null, req.user?.id ?? null);
      if (!adj) return res.status(404).json({ message: "Material not found" });
      res.json(adj);
      void checkMaterialStockAlerts();
    } catch (error: any) {
      res.status(500).json({ message: "Error recording count: " + error.message });
    }
  });

  app.get("/api/materials/:id/adjustments", isAuthenticated, isAdmin, async (req, res) => {
    try {
      res.json(await storage.getMaterialAdjustments(req.params.id));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching adjustments: " + error.message });
    }
  });

  app.patch("/api/materials/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const updates = insertMaterialSchema.partial().parse(req.body);
      // Stock is NOT editable here. Overwriting it silently is how a count drifts without
      // a trace, and a save from a form loaded minutes ago would undo any batch logged in
      // between. Stock changes go through POST /api/materials/:id/count, which records
      // the delta and computes against the live value.
      if ('stock' in updates) {
        return res.status(400).json({ message: "Stock can't be edited directly — use Record count, which keeps a ledger of the change." });
      }
      const material = await storage.updateMaterial(req.params.id, updates);
      if (!material) return res.status(404).json({ message: "Material not found" });
      res.json(material);
      void checkMaterialStockAlerts();
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating material: " + error.message });
    }
  });

  app.delete("/api/materials/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      await storage.deleteMaterial(req.params.id);
      res.json({ message: "Material deleted successfully" });
      void checkMaterialStockAlerts();
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting material: " + error.message });
    }
  });

  // Recipes (processes)
  app.get("/api/processes", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      res.json(await storage.getProcesses());
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching recipes: " + error.message });
    }
  });

  app.post("/api/processes", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const data = insertProcessSchema.parse(req.body);
      res.json(await storage.createProcess(data));
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating recipe: " + error.message });
    }
  });

  app.patch("/api/processes/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const updates = insertProcessSchema.partial().parse(req.body);
      const process = await storage.updateProcess(req.params.id, updates);
      if (!process) return res.status(404).json({ message: "Recipe not found" });
      res.json(process);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating recipe: " + error.message });
    }
  });

  app.delete("/api/processes/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      await storage.deleteProcess(req.params.id);
      res.json({ message: "Recipe deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting recipe: " + error.message });
    }
  });

  // Recipe bill-of-materials lines
  app.post("/api/processes/:id/materials", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const schema = z.object({
        materialId: z.string().min(1),
        units: z.union([z.string(), z.number()]).transform((v) => String(v)),
      });
      const { materialId, units } = schema.parse(req.body);
      res.json(await storage.addProcessMaterial({ processId: req.params.id, materialId, units }));
      // Batches logged before usage was recorded per batch count by today's recipe,
      // so recipe edits move usage — and levels.
      void checkMaterialStockAlerts();
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error adding recipe ingredient: " + error.message });
    }
  });

  app.patch("/api/process-materials/:lineId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { units } = z.object({
        units: z.union([z.string(), z.number()]).transform((v) => String(v)),
      }).parse(req.body);
      const line = await storage.updateProcessMaterial(req.params.lineId, units);
      if (!line) return res.status(404).json({ message: "Ingredient not found" });
      res.json(line);
      void checkMaterialStockAlerts();
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating recipe ingredient: " + error.message });
    }
  });

  app.delete("/api/process-materials/:lineId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      await storage.deleteProcessMaterial(req.params.lineId);
      res.json({ message: "Ingredient removed" });
      void checkMaterialStockAlerts();
    } catch (error: any) {
      res.status(500).json({ message: "Error removing recipe ingredient: " + error.message });
    }
  });

  // Productions: the batches the Tank Map recorded, each drawing down materials via its
  // recipe. There is no route to log one here any more (owner, 2026-12-02: "It should
  // all be done on the tank map page"); the tank map and its checklists create them
  // (server/tank-map.ts logProduction). This page lists them and corrects them.
  app.get("/api/productions", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 200;
      res.json(await storage.getProductions(limit));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching productions: " + error.message });
    }
  });

  // Refused, not just missing: with no route at all the request falls through to the
  // page itself and comes back 200, and a copy of the old Productions page still open on
  // a tablet would say "Production logged" over a batch that was never recorded.
  app.post("/api/productions", isAuthenticated, isStaffOrAdmin, (_req, res) => {
    res.status(410).json({ message: "Productions are recorded on the Tank Map now. Nothing was logged. Reload this page." });
  });

  // Correct a logged batch; stock follows the correction (owner, 2026-11-18; storage.updateProduction says how).
  app.patch("/api/productions/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const body = { ...req.body };
      if (typeof body.date === 'string') body.date = new Date(body.date);
      const data = insertProductionSchema.partial().parse(body);
      const updated = await storage.updateProduction(req.params.id, data);
      if (!updated) return res.status(404).json({ message: "Production not found" });
      res.json(updated);
      void checkMaterialStockAlerts(); // materials moved either way
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating production: " + error.message });
    }
  });

  app.delete("/api/productions/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      await storage.deleteProduction(req.params.id);
      res.json({ message: "Production deleted successfully" });
      void checkMaterialStockAlerts(); // the batch's materials go back on the shelf
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting production: " + error.message });
    }
  });

  // Purchase orders (delivering a line replenishes material stock)
  app.get("/api/material-orders", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      res.json(await storage.getMaterialOrders());
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching purchase orders: " + error.message });
    }
  });

  app.post("/api/material-orders", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { lines, ...orderBody } = req.body ?? {};
      if (typeof orderBody.dateOrdered === 'string') orderBody.dateOrdered = new Date(orderBody.dateOrdered);
      if (typeof orderBody.dateDelivered === 'string') orderBody.dateDelivered = new Date(orderBody.dateDelivered);
      const order = insertMaterialOrderSchema.parse(orderBody);

      const lineSchema = z.array(z.object({
        materialId: z.string().min(1),
        units: z.union([z.string(), z.number()]).transform((v) => String(v)),
      }));
      const validatedLines = lineSchema.parse(lines ?? []);

      res.json(await storage.createMaterialOrder(order, validatedLines));
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating purchase order: " + error.message });
    }
  });

  // The page's one switch per line from before receipts, for a page still open from then:
  // on receives whatever is left, off undoes every receipt on the line.
  app.patch("/api/material-orders/lines/:lineId", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const delivered = !!req.body?.delivered;
      await storage.setOrderMaterialDelivered(req.params.lineId, delivered, req.user?.id ?? null);
      res.json({ message: "Updated" });
      void checkMaterialStockAlerts(); // a delivery (or un-delivery) moves stock
    } catch (error: any) {
      res.status(500).json({ message: "Error updating delivery: " + error.message });
    }
  });

  // What arrived against a line: all that's left of it, or part (owner, 2026-12-08: "need to
  // be able to mark purchase orders partially received"). seenReceived is the total received
  // the page showed, so a second tap or a second person can't receive one delivery twice.
  app.post("/api/material-orders/lines/:lineId/receipts", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const parsed = z.object({
        units: z.coerce.number().finite(),
        seenReceived: z.coerce.number().finite().min(0),
      }).safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ message: "Enter how much came." });
      // Stock keeps 4 decimals, so the amount is taken at that.
      const units = Number(parsed.data.units.toFixed(4));
      if (!(units > 0)) return res.status(400).json({ message: "Enter how much came, more than nothing." });
      if (units >= 1e9) return res.status(400).json({ message: "That amount is too large." });
      const result = await storage.receiveOrderLine(req.params.lineId, { units, seenReceived: parsed.data.seenReceived }, req.user?.id ?? null);
      if (!result.ok) {
        if (result.reason === "not-found") return res.status(404).json({ message: "That line isn't on the order any more." });
        if (result.reason === "closed") return res.status(409).json({ message: "That line is already closed, so nothing was added." });
        return res.status(409).json({
          message: `Something was received or undone on this line since the page showed it: ${result.received.toLocaleString("en-US")} received now. Nothing was added; check the line and try again.`,
        });
      }
      res.json({ message: "Received" });
      void checkMaterialStockAlerts(); // the delivery is on the shelf
    } catch (error: any) {
      res.status(500).json({ message: "Error receiving: " + error.message });
    }
  });

  app.delete("/api/material-orders/receipts/:receiptId", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const undone = await storage.undoOrderReceipt(req.params.receiptId);
      if (!undone) return res.status(404).json({ message: "That delivery was already undone." });
      res.json({ message: "Undone" });
      void checkMaterialStockAlerts(); // it comes back off the shelf
    } catch (error: any) {
      res.status(500).json({ message: "Error undoing the delivery: " + error.message });
    }
  });

  // The rest of a line isn't coming (closedShort true), or is after all (false). Moves no stock.
  app.post("/api/material-orders/lines/:lineId/closed-short", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const parsed = z.object({ closedShort: z.boolean() }).safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ message: "Say whether the rest is coming." });
      const result = await storage.setOrderLineClosedShort(req.params.lineId, parsed.data.closedShort);
      if (!result.ok) {
        if (result.reason === "not-found") return res.status(404).json({ message: "That line isn't on the order any more." });
        return res.status(409).json({ message: "Everything on that line has been received, so there's no rest to close or reopen." });
      }
      res.json({ message: "Updated" });
      void checkMaterialStockAlerts(); // what's on order changed
    } catch (error: any) {
      res.status(500).json({ message: "Error updating the line: " + error.message });
    }
  });

  app.delete("/api/material-orders/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      await storage.deleteMaterialOrder(req.params.id);
      res.json({ message: "Purchase order deleted successfully" });
      void checkMaterialStockAlerts(); // delivered lines come back off the shelf
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting purchase order: " + error.message });
    }
  });

  // Clear a stuck/failed billing state so a subscription can charge again.
  // Without this, a subscription paused after MAX_RETRY_ATTEMPTS (or left in
  // payment_failed / awaiting_auth / disputed) had NO recovery route at all —
  // it simply stopped billing forever.
  app.post("/api/retail-subscriptions/:id/reset-billing", isAdmin, async (req, res) => {
    try {
      const { chargeNow } = req.body ?? {};

      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, req.params.id));

      if (!subscription) {
        return res.status(404).json({ message: "Subscription not found" });
      }

      const [updated] = await db
        .update(retailSubscriptions)
        .set({
          status: subscription.status === 'cancelled' ? 'cancelled' : 'active',
          billingStatus: 'active',
          retryCount: 0,
          processingLock: false,
          processingLockedAt: null,
          // Optionally make it due immediately so the next run retries it.
          ...(chargeNow ? { nextChargeAt: new Date() } : {}),
        })
        .where(eq(retailSubscriptions.id, req.params.id))
        .returning();

      console.log(`[SUBSCRIPTION] Billing state reset for ${req.params.id}${chargeNow ? ' (will charge on next run)' : ''}`);
      res.json(updated);
    } catch (error: any) {
      console.error("Error resetting subscription billing:", error);
      res.status(500).json({ message: "Error resetting billing state" });
    }
  });

  // Inventory analytics
  app.get("/api/inventory/reorder-report", isAuthenticated, isAdmin, async (req, res) => {
    try {
      // Same levels as the Materials table and the stock emails (shared/material-health.ts);
      // the usage window is fixed there so the three can't disagree.
      res.json(await storage.getReorderReport());
    } catch (error: any) {
      res.status(500).json({ message: "Error building reorder report: " + error.message });
    }
  });

  /**
   * Wholesale revenue by product for the Reports page (owner, 2026-10-22: "3 revenue
   * by product pie charts. by packaging type (case/keg), by flavor, by packing type
   * and flavor. group cases of bottles and can together for just case"). Line
   * revenue (quantity × unit price) of every wholesale order placed since `since`
   * (an ISO instant; 'all' or absent for all time) that wasn't cancelled, by the
   * line's unit type (with its container) and flavor; the page groups from there.
   * A line from before unit types, which names only a legacy product, takes that
   * product's container and flavor instead (review, 2026-10-29), so it groups
   * with the lines sold the new way rather than landing in Other.
   * Revenue is admin-and-up, like the rest of that page's money.
   */
  app.get("/api/reports/wholesale-product-revenue", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const sinceRaw = typeof req.query.since === 'string' ? req.query.since : '';
      const since = sinceRaw && sinceRaw !== 'all' ? new Date(sinceRaw) : null;
      if (since && isNaN(since.getTime())) {
        return res.status(400).json({ message: "Invalid since date" });
      }
      const result = await db.execute(sql`
        SELECT COALESCE(wut.container, p.container) AS container,
               COALESCE(wut.name, pt.name) AS unit_type,
               COALESCE(f.name, pf.name, p.name) AS flavor,
               SUM(oi.quantity * oi.unit_price)::float8 AS revenue,
               SUM(oi.quantity)::int AS units
        FROM wholesale_order_items oi
        JOIN wholesale_orders o ON o.id = oi.order_id
        LEFT JOIN wholesale_unit_types wut ON wut.id = oi.unit_type_id
        LEFT JOIN flavors f ON f.id = oi.flavor_id
        LEFT JOIN products p ON p.id = oi.product_id AND oi.unit_type_id IS NULL
        LEFT JOIN product_types pt ON pt.id = p.product_type_id
        LEFT JOIN flavors pf ON pf.id = p.flavor_id
        WHERE o.deleted_at IS NULL AND o.status <> 'cancelled'
          ${since ? sql`AND o.order_date >= ${since}` : sql``}
        GROUP BY 1, 2, 3`);
      res.json({ rows: result.rows });
    } catch (error: any) {
      res.status(500).json({ message: "Error building product revenue: " + error.message });
    }
  });

  /**
   * What Wave invoiced before the app took over invoicing, for the Reports page
   * (owner, 2026-12-03: "store this in our database for integration into sales
   * reports. We don't have the product mix, but it does have dollar amounts"). One
   * row per customer line of each stored report (scripts/import-wave-income.mjs):
   * a total for the report's date range, with no dates inside it and no products.
   * The page therefore counts a report whole in a period that holds all of it and
   * leaves it out of one that doesn't. periodEnd is the last day the invoices can
   * carry: the day Wave stopped invoicing when the report records one, else the end
   * of its range. Admin-and-up, like the rest of that page's money.
   */
  app.get("/api/reports/wave-income", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      const result = await db.execute(sql`
        SELECT period_start::text AS "periodStart", COALESCE(invoiced_through, period_end)::text AS "periodEnd",
               customer_name AS "customerName", customer_id AS "customerId", location_id AS "locationId",
               invoiced::float8 AS invoiced, paid::float8 AS paid
        FROM wave_customer_income
        ORDER BY period_start, customer_name`);
      res.json({ rows: result.rows });
    } catch (error: any) {
      res.status(500).json({ message: "Error reading Wave income: " + error.message });
    }
  });

  app.get("/api/inventory/cogs-report", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const days = req.query.days ? parseInt(req.query.days as string, 10) : 90;
      res.json(await storage.getCogsReport(days));
    } catch (error: any) {
      res.status(500).json({ message: "Error building COGS report: " + error.message });
    }
  });

  app.get("/api/inventory/dashboard", isAuthenticated, isAdmin, async (req, res) => {
    try {
      res.json(await storage.getInventoryDashboard(typeof req.query.mixPeriod === 'string' ? req.query.mixPeriod : undefined));
    } catch (error: any) {
      res.status(500).json({ message: "Error building dashboard: " + error.message });
    }
  });

  // Production limits: max producible per recipe from stock on hand + the limiting
  // ingredient. Staff-visible (not admin-only) — this answers the brewery-floor question
  // "what can we actually make today", same audience as the orders board.
  app.get("/api/inventory/finished-goods", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      // Mixed cases are assembled from single-flavor stock, so their own count is
      // meaningless and untracked for now (owner, 2026-08-31) — hidden here; the
      // number can be reset if tracking ever starts.
      // A flavor switched off on the Flavors page leaves this stock view too (owner,
      // 2026-09-23); its rows and counts stay in the database for when it returns.
      const rows = await db.execute(sql`
        SELECT p.id, p.name, p.container, p.stock_quantity AS "stockQuantity", f.name AS flavor
        FROM products p
        LEFT JOIN flavors f ON f.id = p.flavor_id
        WHERE p.is_active AND p.container IS NOT NULL AND (f.name IS NULL OR f.name <> 'Mixed')
          AND (f.id IS NULL OR f.is_active = true)
        ORDER BY p.container, f.name NULLS LAST`);
      res.json(rows.rows);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching finished goods: " + error.message });
    }
  });

  app.get("/api/inventory/limit-report", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      res.json(await storage.getInventoryLimitReport());
    } catch (error: any) {
      res.status(500).json({ message: "Error building limit report: " + error.message });
    }
  });

  /**
   * Bottle cases each flavor still has to sell (owner, 2026-12-06: "Count open orders
   * and quantity in the bottle check"; "With cans, we can produce more to catch up to
   * orders over inventory. No more bottles will be produced."). Finished-goods stock
   * drops only when an order is fulfilled, so what is left is the shelf count less
   * what open orders already hold: retail orders not yet fulfilled or cancelled,
   * wholesale ones not yet delivered or cancelled. Bottles only. A flavor with no
   * finished-goods row is not in the map (unknown is not sold out), and neither is
   * Mixed: a Mixed case is assembled from the other flavors.
   *
   * An open split case, or a Mixed case whose packing note gives its bottles ("Split: 6
   * Bonfire / 6 Mist", "6 Bonfire, 6 Mist"), holds its share of each of those flavors
   * (review, 2026-12-07: they were filed under Mixed and held nothing). A plain Mixed case
   * names no flavors, so it holds a case of the bottles left across the flavors it is made
   * from: `mixedHeld`, by the product it was ordered on ('*' for a wholesale one).
   *
   * A Mixed case is made only from switched-on flavors, and on the shop only from those its
   * product offers (review, 2026-12-07: 100 retired Evergreen cases let 50 Mixed cases
   * through with two cases of Bonfire and Mist left). `active` is the switched-on flavors
   * in `left`; `mixable` gives, for each bottle product that offers Mixed, the switched-on
   * flavors it offers besides Mixed.
   */
  type BottleStock = { left: Map<string, number>; mixedHeld: Map<string, number>; active: Set<string>; mixable: Map<string, Set<string>> };

  /** The ids of the Mixed flavor row (there is one; never renamed). */
  async function mixedFlavorIds(): Promise<Set<string>> {
    const rows = await db.select({ id: flavors.id }).from(flavors).where(eq(flavors.name, 'Mixed'));
    return new Set(rows.map((r) => r.id));
  }

  async function bottleStock(): Promise<BottleStock> {
    const stock = await db
      .select({ flavorId: products.flavorId, stock: products.stockQuantity, name: flavors.name, isActive: flavors.isActive })
      .from(products)
      .leftJoin(flavors, eq(flavors.id, products.flavorId))
      .where(eq(products.container, 'bottle-case'));
    const left = new Map<string, number>();
    const idByName = new Map<string, string>();
    const active = new Set<string>();
    for (const r of stock) {
      if (r.flavorId && r.name !== 'Mixed') {
        left.set(r.flavorId, (left.get(r.flavorId) ?? 0) + Number(r.stock ?? 0));
        if (r.name) idByName.set(r.name.toLowerCase(), r.flavorId);
        if (r.isActive) active.add(r.flavorId);
      }
    }
    if (left.size === 0) return { left, mixedHeld: new Map(), active, mixable: new Map() };
    const mixedIds = await mixedFlavorIds();
    // Each bottle product that offers Mixed, and the switched-on flavors it offers besides it.
    const offered = await db
      .select({ productId: retailProductFlavors.retailProductId, flavorId: retailProductFlavors.flavorId, isActive: flavors.isActive })
      .from(retailProductFlavors)
      .innerJoin(retailProducts, eq(retailProducts.id, retailProductFlavors.retailProductId))
      .innerJoin(flavors, eq(flavors.id, retailProductFlavors.flavorId))
      .where(eq(retailProducts.container, 'bottle-case'));
    const mixable = new Map<string, Set<string>>();
    for (const r of offered) if (mixedIds.has(r.flavorId)) mixable.set(r.productId, new Set());
    for (const r of offered) {
      if (!mixedIds.has(r.flavorId) && r.isActive) mixable.get(r.productId)?.add(r.flavorId);
    }
    const held = await db.execute(sql`
      select coalesce(i.selected_flavor_id, r.flavor_id) as flavor_id, i.quantity::int as cases, i.notes, r.id as product_id
      from retail_order_items_v2 i
        join retail_orders o on o.id = i.order_id
        join retail_products r on r.id = i.retail_product_id
      where r.container = 'bottle-case' and o.deleted_at is null and o.status not in ('fulfilled', 'cancelled')
      union all
      select i.flavor_id, i.quantity::int as cases, null as notes, null as product_id
      from wholesale_order_items i
        join wholesale_orders o on o.id = i.order_id
        join wholesale_unit_types u on u.id = i.unit_type_id
      where u.container = 'bottle-case' and o.deleted_at is null and o.status not in ('delivered', 'fulfilled', 'cancelled')`);
    const mixedHeld = new Map<string, number>();
    for (const r of held.rows as Array<{ flavor_id: string | null; cases: number; notes: string | null; product_id: string | null }>) {
      const cases = Number(r.cases ?? 0);
      if (!r.flavor_id || cases <= 0) continue;
      if (mixedIds.has(r.flavor_id)) {
        // A split or a Mixed case whose note gives its bottles holds that share of each.
        const parts = parseMixNote(String(r.notes ?? '').replace(/^\s*split:\s*/i, ''));
        const shares = parts?.map((p) => ({ id: idByName.get(p.flavor.toLowerCase()), count: p.count }));
        const total = shares?.reduce((t, s) => t + s.count, 0) ?? 0;
        if (shares && total > 0 && shares.every((s) => s.id)) {
          for (const s of shares) left.set(s.id!, left.get(s.id!)! - (cases * s.count) / total);
        } else {
          const on = r.product_id ?? '*';
          mixedHeld.set(on, (mixedHeld.get(on) ?? 0) + cases);
        }
      } else if (left.has(r.flavor_id)) {
        left.set(r.flavor_id, left.get(r.flavor_id)! - cases);
      }
    }
    return { left, mixedHeld, active, mixable };
  }

  /**
   * The flavors a plain Mixed case is made from: the switched-on ones its product offers, or
   * any switched-on flavor for a wholesale case ('*') or a product that doesn't list its
   * flavors. A retired flavor's bottles never go into one. Only flavors with a finished-goods
   * row count.
   */
  function mixedFlavorsOf(s: BottleStock, productId: string): string[] {
    return Array.from(s.mixable.get(productId) ?? s.active).filter((id) => s.active.has(id));
  }

  /** A set of flavors that can't cover what a cart asks of them; see mixedShortfall. */
  type MixedShort = { flavors: Set<string>; products: Set<string>; left: number; asked: number };

  /**
   * Whether the plain Mixed cases asked for can be made up from what's left, alongside the
   * cart's cases of single flavors (each already checked against its own flavor). Each
   * product's Mixed cases come only from the flavors it offers (review, 2026-12-07: two
   * Mixed products borrowed each other's flavors while their cases shared one count). Open
   * orders' Mixed cases come first, made up as far as what's left allows; a cart gets the rest.
   *
   * The test is the max-flow / min-cut one: for every set of Mixed demands, open and asked
   * for, what the cart asks of the set's flavors (its Mixed cases in the set and its cases of
   * those flavors) must not pass what those flavors hold beyond the open orders' share. Mixed
   * demands with the same flavors count as one, so there are only a handful of sets. Null when
   * everything fits; otherwise the set that runs shortest: its flavors, the products whose
   * Mixed cases it holds, the cases of its flavors left for a cart, and what this cart asks.
   */
  function mixedShortfall(wanted: BottleWant, s: BottleStock): MixedShort | null {
    type Demand = { cases: number; flavors: string[]; products: string[]; open: boolean };
    const byKey = new Map<string, Demand>();
    const add = (cases: number, productId: string, open: boolean) => {
      const flavorIds = mixedFlavorsOf(s, productId).sort();
      // None of its flavors has a finished-goods row to count: unknown is not sold out.
      if (cases <= 0 || flavorIds.length === 0) return;
      const key = `${open ? 'open' : 'cart'}:${flavorIds.join(',')}`;
      const d = byKey.get(key) ?? { cases: 0, flavors: flavorIds, products: [], open };
      d.cases += cases;
      d.products.push(productId);
      byKey.set(key, d);
    };
    s.mixedHeld.forEach((cases, productId) => add(cases, productId, true));
    wanted.mixed.forEach((cases, productId) => add(cases, productId, false));
    const demands = Array.from(byKey.values());

    const room = (ids: Set<string>) => Array.from(ids).reduce((t, id) => t + Math.max(0, s.left.get(id) ?? 0), 0);
    const flavorsIn = (set: Demand[]) => new Set(set.flatMap((d) => d.flavors));
    const cases = (set: Demand[]) => set.reduce((t, d) => t + d.cases, 0);
    const setsOf = (all: Demand[]) => Array.from({ length: 2 ** all.length }, (_, bits) => all.filter((_, i) => Math.floor(bits / 2 ** i) % 2 === 1));

    // How far the open orders' Mixed cases can be made up: over every set of them, the
    // others in full plus what the set's flavors hold; the least of those.
    const open = demands.filter((d) => d.open);
    const openCases = cases(open);
    const openMadeUp = Math.min(...setsOf(open).map((set) => openCases - cases(set) + room(flavorsIn(set))));

    let shortest: MixedShort | null = null;
    for (const set of setsOf(demands)) {
      const flavorIds = flavorsIn(set);
      const askedHere = set.filter((d) => !d.open);
      const asked = cases(askedHere) + Array.from(flavorIds).reduce((t, id) => t + (wanted.cases.get(id) ?? 0), 0);
      if (asked <= 0) continue;
      const left = room(flavorIds) + (openCases - cases(set.filter((d) => d.open))) - openMadeUp;
      if (asked <= left + 1e-9) continue;
      // The set furthest short; of two as short, the one with fewer flavors says more.
      const by = shortest ? asked - left - (shortest.asked - shortest.left) : 1;
      if (by > 1e-9 || (Math.abs(by) <= 1e-9 && flavorIds.size < shortest!.flavors.size)) {
        shortest = { flavors: flavorIds, products: new Set(askedHere.flatMap((d) => d.products)), left, asked };
      }
    }
    return shortest;
  }

  /** Bottle cases a cart line takes of each flavor: a split case is half a case of each. */
  function addBottleCases(into: Map<string, number>, flavorId: string | null | undefined, splitFlavorId: string | null | undefined, quantity: number) {
    if (!flavorId) return;
    const each = splitFlavorId ? quantity / 2 : quantity;
    into.set(flavorId, (into.get(flavorId) ?? 0) + each);
    if (splitFlavorId) into.set(splitFlavorId, (into.get(splitFlavorId) ?? 0) + each);
  }

  /**
   * Bottle cases a cart asks for: by flavor, and plain Mixed cases by the product they're on,
   * since each product's come out of the flavors it offers.
   */
  type BottleWant = { cases: Map<string, number>; mixed: Map<string, number> };
  const noBottles = (): BottleWant => ({ cases: new Map(), mixed: new Map() });

  /** Add a bottle line to what a cart asks for. A plain Mixed case (no split) names no flavor. */
  function addBottleLine(into: BottleWant, mixedIds: Set<string>, productId: string, flavorId: string | null | undefined, splitFlavorId: string | null | undefined, quantity: number) {
    if (flavorId && mixedIds.has(flavorId) && !splitFlavorId) into.mixed.set(productId, (into.mixed.get(productId) ?? 0) + quantity);
    else addBottleCases(into.cases, flavorId, splitFlavorId, quantity);
  }

  /** Bottle cases already in a session's cart, leaving out one line when that line is being changed. */
  async function cartBottleCases(sessionId: string, mixedIds: Set<string>, exceptLineId?: string): Promise<BottleWant> {
    const rows = await db
      .select({
        id: retailCartItems.id,
        quantity: retailCartItems.quantity,
        selectedFlavorId: retailCartItems.selectedFlavorId,
        splitFlavorId: retailCartItems.splitFlavorId,
        productId: retailProducts.id,
        productType: retailProducts.productType,
        productFlavorId: retailProducts.flavorId,
      })
      .from(retailCartItems)
      .innerJoin(retailProducts, eq(retailProducts.id, retailCartItems.retailProductId))
      .where(and(eq(retailCartItems.sessionId, sessionId), eq(retailProducts.container, 'bottle-case')));
    const want = noBottles();
    for (const r of rows) {
      if (r.id === exceptLineId) continue;
      const single = r.productType === 'single-flavor';
      addBottleLine(want, mixedIds, r.productId, single ? r.productFlavorId : r.selectedFlavorId, single ? null : r.splitFlavorId, r.quantity);
    }
    return want;
  }

  const casesWord = (n: number) => `${n} ${n === 1 ? 'case' : 'cases'}`;

  /**
   * Why the bottle cases asked for don't fit what's left, or null when they do: each
   * flavor against what's left of it, then the plain Mixed cases with every case of the
   * flavors they're made from, against the bottles left of those flavors (mixedShortfall).
   */
  async function bottleShortfall(wanted: BottleWant, stock: BottleStock, inCartAlready?: BottleWant): Promise<{ message: string; name: string } | null> {
    const { left } = stock;
    const short = Array.from(wanted.cases.entries()).filter(([id, n]) => left.has(id) && n > 0 && n > left.get(id)!);
    if (short.length > 0) {
      const [id, n] = short[0];
      const [flavor] = await db.select({ name: flavors.name }).from(flavors).where(eq(flavors.id, id));
      const name = flavor?.name ?? 'That flavor';
      const remaining = Math.max(0, Math.floor(left.get(id)!));
      if (remaining === 0) return { name, message: `${name} is sold out in bottles.` };
      const already = inCartAlready?.cases.get(id) ?? 0;
      const only = `Only ${casesWord(remaining)} of ${name} ${remaining === 1 ? 'is' : 'are'} left in bottles`;
      return { name, message: already > 0 && already < n ? `${only}, and your cart already has ${casesWord(already)}.` : `${only}.` };
    }
    // Each product's Mixed cases are made from the flavors it offers; a cart with none is
    // still held to what open orders' Mixed cases need of the flavors they're made from.
    const mixedShort = mixedShortfall(wanted, stock);
    if (!mixedShort) return null;
    const pool = Math.max(0, Math.floor(mixedShort.left + 1e-9));
    if (pool === 0) return { name: 'Mixed', message: mixedShort.products.size > 0 ? 'Mixed cases are sold out in bottles.' : 'Bottles are sold out.' };
    const count = (w: BottleWant) =>
      Array.from(mixedShort.products).reduce((t, id) => t + (w.mixed.get(id) ?? 0), 0) +
      Array.from(mixedShort.flavors).reduce((t, id) => t + (w.cases.get(id) ?? 0), 0);
    const already = inCartAlready ? count(inCartAlready) : 0;
    // Name the flavors when they're not all of them, leaving out those with none left.
    const withSome = Array.from(mixedShort.flavors).filter((id) => (left.get(id) ?? 0) > 0);
    const everyFlavor = Array.from(stock.active).every((id) => mixedShort.flavors.has(id));
    const names = everyFlavor || withSome.length === 0
      ? []
      : (await db.select({ name: flavors.name }).from(flavors).where(inArray(flavors.id, withSome))).map((f) => f.name).sort();
    const which = names.length === 0 ? 'bottles' : names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    const only = `Only ${casesWord(pool)} of ${which} ${pool === 1 ? 'is' : 'are'} left ${names.length === 0 ? 'across all flavors' : 'in bottles'}`;
    return { name: 'Mixed', message: already > 0 && already < mixedShort.asked ? `${only}, and your cart already has ${casesWord(already)}.` : `${only}.` };
  }

  // NEW SCHEMA - Retail Product management routes
  app.get("/api/retail-products", async (req: any, res) => {
    try {
      const includeInactive = req.query.includeInactive === 'true';
      
      if (includeInactive && !(req.user && (req.user.role === 'admin' || req.user.role === 'super_admin'))) {
        return res.status(403).json({ message: "Only admins can view inactive products" });
      }
      
      // A flavor switched off on the Flavors page is off the shop (owner,
      // 2026-09-23: "take Evergreen off the display for everything"): a product
      // that IS that flavor is not listed, and no picker offers it. Admins asking
      // for inactive products still see everything.
      const retailProds = (await storage.getRetailProducts(includeInactive))
        .filter((p: any) => includeInactive || !p.flavor || p.flavor.isActive !== false)
        .map((p: any) => ({
          ...p,
          flavors: Array.isArray(p.flavors) ? p.flavors.filter((f: any) => includeInactive || f.isActive !== false) : p.flavors,
        }));

      // Bottle sell-through (owner, cans launch 2026-09-11): bottles stay on sale
      // until each flavor's cases are all spoken for, then that flavor falls off
      // the shop by itself. What's left counts orders not yet fulfilled
      // (bottleStock, 2026-12-06; split and Mixed orders since 2026-12-07). Scoped to the bottle-case container
      // ONLY — cans and kegs deliberately oversell, since more can be made. A
      // flavor with no matching finished-goods row stays available: unknown is
      // not sold out.
      const bottlesNow = await bottleStock();
      const bottleStockByFlavor = bottlesNow.left;
      const enriched = retailProds.map((p: any) => {
        if (p.container !== 'bottle-case') return p;
        // Multi-flavor: mark each flavor. Single-flavor (legacy per-flavor
        // products): mark the product itself, so any straggler card also falls off.
        // Mixed is assembled from the OTHER flavors, not drawn from a "Mixed"
        // stock row (which sits at zero): it is sold out only when fewer than
        // two component flavors remain (owner, 2026-09-14: mixed/split bottle
        // cases while stock lasts).
        const inStock = (f: any) => !bottleStockByFlavor.has(f.id) || (bottleStockByFlavor.get(f.id) ?? 0) > 0;
        // Only ACTIVE flavors can go into a mixed case; a retired one with a few
        // bottles left doesn't count (reviewer, 2026-09-15).
        const componentsInStock = Array.isArray(p.flavors) ? p.flavors.filter((f: any) => f.name !== 'Mixed' && f.isActive !== false && inStock(f)).length : 0;
        // And one more Mixed case has to be possible from the switched-on flavors this product
        // offers, after open orders (review, 2026-12-07: retired flavors' bottles counted, and
        // other Mixed products' flavors).
        const noMoreMixed = () => mixedShortfall({ cases: new Map(), mixed: new Map([[p.id, 1]]) }, bottlesNow) !== null;
        const flavorsMarked = Array.isArray(p.flavors)
          ? p.flavors.map((f: any) =>
              f.name === 'Mixed'
                ? { ...f, soldOut: componentsInStock < 2 || noMoreMixed() }
                : bottleStockByFlavor.has(f.id)
                  ? { ...f, soldOut: (bottleStockByFlavor.get(f.id) ?? 0) <= 0 }
                  : f
            )
          : p.flavors;
        const ownFlavorSoldOut =
          p.flavorId && bottleStockByFlavor.has(p.flavorId)
            ? (bottleStockByFlavor.get(p.flavorId) ?? 0) <= 0
            : false;
        return { ...p, flavors: flavorsMarked, soldOut: ownFlavorSoldOut };
      });
      res.json(enriched);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching retail products: " + error.message });
    }
  });

  app.post("/api/retail-products", isAdmin, async (req, res) => {
    try {
      const validatedData = insertRetailProductSchema.parse(req.body);
      const product = await storage.createRetailProduct(validatedData);
      res.json(product);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating retail product: " + error.message });
    }
  });

  app.patch("/api/retail-products/:id", isAdmin, async (req, res) => {
    try {
      const partialProductSchema = insertRetailProductSchema.partial();
      const validatedUpdates = partialProductSchema.parse(req.body);
      const product = await storage.updateRetailProduct(req.params.id, validatedUpdates);
      if (!product) {
        return res.status(404).json({ message: "Retail product not found" });
      }
      res.json(product);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating retail product: " + error.message });
    }
  });

  app.delete("/api/retail-products/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteRetailProduct(req.params.id);
      res.json({ message: "Retail product deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting retail product: " + error.message });
    }
  });

  app.post("/api/retail-products/:id/flavors", isAdmin, async (req, res) => {
    try {
      const { flavorIds } = req.body;
      if (!Array.isArray(flavorIds)) {
        return res.status(400).json({ message: "flavorIds must be an array" });
      }
      await storage.setRetailProductFlavors(req.params.id, flavorIds);
      res.json({ message: "Product flavors updated successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error setting product flavors: " + error.message });
    }
  });

  // Customer-facing catalogue. The management route below is isStaffOrAdmin, so a real
  // wholesale customer got a 403 and the order form rendered "No unit types available" —
  // ordering was impossible for everyone except a super_admin testing it. Active only.
  app.get("/api/wholesale/customer/unit-types", isAuthenticated, isWholesaleCustomer, async (req: any, res) => {
    try {
      const unitTypes = await markSoldOutBottleFlavors(await storage.getAllWholesaleUnitTypesWithFlavors());
      res.json(unitTypes.filter((ut: any) => ut.isActive !== false));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching wholesale unit types: " + error.message });
    }
  });

  // NEW SCHEMA - Wholesale Unit Type management routes
  app.get("/api/wholesale-unit-types", isAuthenticated, isStaffOrAdmin, async (req: any, res) => {
    try {
      const includeInactive = req.query.includeInactive === 'true';
      const includeFlavors = req.query.includeFlavors === 'true';
      
      if (includeFlavors) {
        const unitTypes = await storage.getAllWholesaleUnitTypesWithFlavors();
        res.json(unitTypes);
      } else {
        const unitTypes = await storage.getWholesaleUnitTypes(includeInactive);
        res.json(unitTypes);
      }
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching wholesale unit types: " + error.message });
    }
  });

  app.post("/api/wholesale-unit-types", isAdmin, async (req, res) => {
    try {
      const { flavorIds, ...unitTypeData } = req.body;
      // The client sends the availability date as a yyyy-MM-dd string; the derived
      // schema wants a Date. Midnight PACIFIC, so "available Sep 14" means Sep 14.
      if (typeof unitTypeData.availableFrom === 'string') {
        unitTypeData.availableFrom = unitTypeData.availableFrom
          ? new Date(`${unitTypeData.availableFrom}T00:00:00-07:00`)
          : null;
      }
      const validatedData = insertWholesaleUnitTypeSchema.parse(unitTypeData);
      const unitType = await storage.createWholesaleUnitType(validatedData);
      
      // Set flavor associations if provided
      if (flavorIds && Array.isArray(flavorIds)) {
        await storage.setWholesaleUnitTypeFlavors(unitType.id, flavorIds);
      }
      
      res.json(unitType);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating wholesale unit type: " + error.message });
    }
  });

  app.patch("/api/wholesale-unit-types/:id", isAdmin, async (req, res) => {
    try {
      const { flavorIds, ...unitTypeData } = req.body;
      if (typeof unitTypeData.availableFrom === 'string') {
        unitTypeData.availableFrom = unitTypeData.availableFrom
          ? new Date(`${unitTypeData.availableFrom}T00:00:00-07:00`)
          : null;
      }
      const partialUnitTypeSchema = insertWholesaleUnitTypeSchema.partial();
      const validatedUpdates = partialUnitTypeSchema.parse(unitTypeData);
      const unitType = await storage.updateWholesaleUnitType(req.params.id, validatedUpdates);
      
      if (!unitType) {
        return res.status(404).json({ message: "Wholesale unit type not found" });
      }
      
      // Update flavor associations if provided
      if (flavorIds && Array.isArray(flavorIds)) {
        await storage.setWholesaleUnitTypeFlavors(req.params.id, flavorIds);
      }
      
      res.json(unitType);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error updating wholesale unit type: " + error.message });
    }
  });

  app.delete("/api/wholesale-unit-types/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteWholesaleUnitType(req.params.id);
      res.json({ message: "Wholesale unit type deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting wholesale unit type: " + error.message });
    }
  });

  // Wholesale Customer Pricing routes
  app.get("/api/wholesale-customer-pricing/:customerId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const pricing = await storage.getWholesaleCustomerPricing(req.params.customerId);
      res.json(pricing);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching customer pricing: " + error.message });
    }
  });

  app.post("/api/wholesale-customer-pricing", isAdmin, async (req, res) => {
    try {
      const { customerId, unitTypeId, customPrice } = req.body;
      const pricing = await storage.setWholesaleCustomerPrice({
        customerId,
        unitTypeId,
        customPrice: customPrice.toString()
      });
      res.json(pricing);
    } catch (error: any) {
      res.status(500).json({ message: "Error setting customer pricing: " + error.message });
    }
  });

  app.delete("/api/wholesale-customer-pricing/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteWholesaleCustomerPrice(req.params.id);
      res.json({ message: "Customer pricing deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting customer pricing: " + error.message });
    }
  });

  // Per-LOCATION price overrides (owner, 2026-09-09): multi-location customers can
  // pay different prices per store. Resolution: location -> customer -> list.
  // All of a customer's location overrides at once (owner, 2026-10-06): the
  // pricing dialog opens on the scope that actually holds pricing.
  app.get("/api/wholesale-location-pricing/for-customer/:customerId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      res.json(await storage.getWholesaleLocationPricingForCustomer(req.params.customerId));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching location pricing: " + error.message });
    }
  });

  app.get("/api/wholesale-location-pricing/:locationId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      res.json(await storage.getWholesaleLocationPricing(req.params.locationId));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching location pricing: " + error.message });
    }
  });

  app.post("/api/wholesale-location-pricing", isAdmin, async (req, res) => {
    try {
      const { locationId, unitTypeId, customPrice } = req.body;
      const value = Number(customPrice);
      if (!locationId || !unitTypeId || !Number.isFinite(value) || value <= 0) {
        return res.status(400).json({ message: "locationId, unitTypeId, and a positive customPrice are required" });
      }
      const row = await storage.setWholesaleLocationPrice({ locationId, unitTypeId, customPrice: value.toFixed(2) });
      res.json(row);
    } catch (error: any) {
      res.status(500).json({ message: "Error setting location pricing: " + error.message });
    }
  });

  app.delete("/api/wholesale-location-pricing/:id", isAdmin, async (req, res) => {
    try {
      await storage.deleteWholesaleLocationPrice(req.params.id);
      res.json({ message: "Location pricing deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting location pricing: " + error.message });
    }
  });

  // Product Types routes
  app.get("/api/product-types", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const productTypes = await storage.getProductTypes();
      res.json(productTypes);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching product types: " + error.message });
    }
  });

  app.post("/api/product-types", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const validated = insertProductTypeSchema.parse(req.body);
      const productType = await storage.createProductType(validated);
      res.status(201).json(productType);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating product type: " + error.message });
    }
  });

  app.patch("/api/product-types/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { wholesalePrice, retailPrice } = req.body;
      const updates: any = {};
      if (wholesalePrice !== undefined) updates.wholesalePrice = wholesalePrice.toString();
      if (retailPrice !== undefined) updates.retailPrice = retailPrice.toString();
      
      const productType = await storage.updateProductType(req.params.id, updates);
      if (!productType) {
        return res.status(404).json({ message: "Product type not found" });
      }
      res.json(productType);
    } catch (error: any) {
      res.status(500).json({ message: "Error updating product type: " + error.message });
    }
  });

  // Object storage routes
  app.post("/api/objects/upload", isAdmin, async (req, res) => {
    try {
      const objectStorageService = new ObjectStorageService();
      const uploadURL = await objectStorageService.getObjectEntityUploadURL();
      res.json({ uploadURL });
    } catch (error: any) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ message: "Error getting upload URL: " + error.message });
    }
  });

  // Public file upload URL endpoint (for flavor images, etc.)
  app.post("/api/object-storage/upload-url", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { filename, directory, contentType } = req.body;
      if (!filename) {
        return res.status(400).json({ message: "filename is required" });
      }

      // Preferred path: S3-compatible bucket (Cloudflare R2 / S3). The upload URL is a
      // SAME-ORIGIN endpoint on this server which forwards the bytes to the bucket —
      // not a presigned bucket URL. Presigned browser→bucket PUTs need a CORS policy on
      // the bucket for every origin the site runs on; without it the browser's PUT fails
      // with "Failed to fetch" and nothing lands. Same-origin needs nothing.
      if (isS3Configured()) {
        const key = buildObjectKey(filename, directory === 'public' ? 'images' : directory);
        // The PUT below stores PNG/JPEG uploads under the .webp key (it converts
        // them), so the publicUrl handed out HERE must anticipate that rename —
        // clients save this URL, and a .png URL for a .webp object 404s (the
        // broken Mist photo, 2026-09-11). The PUT renames unconditionally for
        // these types, so the two stay in lockstep.
        const willConvert = /^image\/(png|jpe?g)$/.test(String(contentType || ''));
        const publicKey = willConvert ? key.replace(/\.(png|jpe?g)$/i, '') + '.webp' : key;
        return res.json({
          uploadUrl: `/api/object-storage/upload/${key.split('/').map(encodeURIComponent).join('/')}`,
          key: publicKey,
          publicUrl: getPublicUrl(publicKey),
          storage: 's3',
        });
      }

      // Legacy fallback (Replit/GCS object storage)
      const objectStorageService = new ObjectStorageService();
      // Don't pass directory since publicPath already points to the public directory
      const uploadUrl = await objectStorageService.getPublicUploadURL(filename, directory === 'public' ? '' : directory);
      res.json({ uploadUrl, storage: 'legacy' });
    } catch (error: any) {
      console.error("Error getting public upload URL:", error);
      res.status(500).json({ message: "Error getting upload URL: " + error.message });
    }
  });

  // Receive the file bytes from the browser and write them to the bucket (see upload-url
  // above for why this is proxied). Raw body, capped at 20 MB — product photos are far
  // smaller; the cap stops this being used as an arbitrary-file dumping ground.
  app.put(
    "/api/object-storage/upload/:key(*)",
    isAuthenticated,
    isAdmin,
    express.raw({ type: () => true, limit: '20mb' }),
    async (req, res) => {
      try {
        if (!isS3Configured()) {
          return res.status(503).json({ message: "Image storage is not configured" });
        }
        const key = req.params.key;
        // Only accept keys this server would itself have minted (dir/unique-name); stops
        // overwriting arbitrary objects in the bucket.
        if (!/^[\w\-]+\/[\w.\-]+$/.test(key)) {
          return res.status(400).json({ message: "Invalid object key" });
        }
        const body = req.body as Buffer;
        if (!body || !Buffer.isBuffer(body) || body.length === 0) {
          return res.status(400).json({ message: "Empty upload" });
        }
        const contentType = req.headers['content-type'] || 'application/octet-stream';
        if (!/^image\//.test(contentType)) {
          return res.status(415).json({ message: "Only image uploads are accepted" });
        }

        // Every PNG/JPEG upload becomes WebP on the way to the bucket (owner,
        // 2026-09-10) — a phone photo shrinks ~4-8x with no visible loss, and the
        // stored URL (which the client reads from this response) is already the
        // .webp one. Also caps dimensions: nothing on the site renders wider than
        // ~2400px, so an 8MB 6000px photo needn't be stored at full size. GIFs
        // (animation) and SVGs pass through untouched, and any conversion failure
        // falls back to storing the original bytes — an odd file must never make
        // an upload fail.
        let outKey = key;
        let outBody = body;
        let outType = contentType;
        if (/^image\/(png|jpe?g)$/.test(contentType)) {
          // The .webp key rename is UNCONDITIONAL for these types — upload-url
          // already promised the .webp publicUrl, so the object must land there
          // even if conversion fails (original bytes under a .webp name still
          // serve fine: browsers go by the stored content-type, not extension).
          outKey = key.replace(/\.(png|jpe?g)$/i, '') + '.webp';
          try {
            const sharp = (await import('sharp')).default;
            const converted = await sharp(body)
              .rotate() // bake in EXIF orientation so phones' sideways photos display upright
              .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
              .webp({ quality: 85 })
              .toBuffer();
            // Always take the converted output — the guarantee is uniform format,
            // orientation, and the 2400px cap, not merely byte savings (a rare
            // tiny PNG may grow slightly; uniformity wins).
            outBody = converted;
            outType = 'image/webp';
          } catch (convError: any) {
            console.warn(`[UPLOAD] WebP conversion failed for ${key} — storing original bytes: ${convError.message}`);
          }
        }

        const { publicUrl } = await putObject(outKey, outBody, outType);
        // Uppy's S3 plugin takes the response's Location header as the file's final URL,
        // so the client gets the public CDN URL back through Uppy itself rather than
        // having to remember it across the upload.
        res.setHeader("Location", publicUrl);
        res.json({ publicUrl, key: outKey, size: outBody.length });
      } catch (error: any) {
        console.error("Error storing upload:", error);
        res.status(500).json({ message: "Error storing upload: " + error.message });
      }
    }
  );

  // Make uploaded file publicly readable
  app.post("/api/object-storage/make-public", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { fileUrl } = req.body;
      if (!fileUrl) {
        return res.status(400).json({ message: "fileUrl is required" });
      }

      // S3/R2 buckets are configured public at the bucket level, so there's no
      // per-object ACL step — this is a no-op for that backend.
      if (isS3Configured()) {
        return res.json({ success: true, skipped: 's3-bucket-public' });
      }

      const objectStorageService = new ObjectStorageService();
      await objectStorageService.makeFilePublic(fileUrl);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error making file public:", error);
      res.status(500).json({ message: "Error making file public: " + error.message });
    }
  });

  // Serve public files (like flavor images)
  app.get("/public/:filename(*)", async (req, res) => {
    const objectStorageService = new ObjectStorageService();
    try {
      const filename = req.params.filename;
      const file = await objectStorageService.getPublicFile(filename);
      
      if (!file) {
        return res.sendStatus(404);
      }
      
      // Files in product-images directory don't need ACL checking (admin-uploaded)
      if (filename.startsWith('product-images/')) {
        await objectStorageService.downloadObject(file, res, 86400);
        return;
      }
      
      // Check if file is marked as public in ACL policy
      const aclPolicy = await getObjectAclPolicy(file);
      if (!aclPolicy || aclPolicy.visibility !== 'public') {
        return res.sendStatus(403);
      }
      
      await objectStorageService.downloadObject(file, res, 86400); // Cache for 24 hours
    } catch (error: any) {
      console.error("Error serving public file:", error);
      res.sendStatus(500);
    }
  });

  app.get("/objects/:objectPath(*)", async (req, res) => {
    const objectStorageService = new ObjectStorageService();
    try {
      const objectFile = await objectStorageService.getObjectEntityFile(req.path);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error: any) {
      console.error("Error accessing object:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  app.put("/api/products/:id/photos", isAdmin, async (req: any, res) => {
    try {
      const { photoUrls } = req.body;
      
      if (!photoUrls || !Array.isArray(photoUrls)) {
        return res.status(400).json({ message: "photoUrls array is required" });
      }

      if (!req.user || !req.user.id) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const objectStorageService = new ObjectStorageService();
      const normalizedPaths: string[] = [];

      for (const url of photoUrls) {
        const normalizedPath = await objectStorageService.trySetObjectEntityAclPolicy(
          url,
          {
            owner: req.user.id,
            visibility: "public",
          }
        );
        normalizedPaths.push(normalizedPath);
      }

      if (req.params.id !== "new-product") {
        const product = await storage.updateProduct(req.params.id, {
          imageUrls: normalizedPaths
        });

        if (!product) {
          return res.status(404).json({ message: "Product not found" });
        }

        res.json(product);
      } else {
        res.json({ imageUrls: normalizedPaths });
      }
    } catch (error: any) {
      console.error("Error updating product photos:", error);
      res.status(500).json({ message: "Error updating product photos: " + error.message });
    }
  });

  // Inventory routes (staff only)
  app.post("/api/inventory/production", isAdmin, async (req: any, res) => {
    try {
      const { productId, quantity, batchNumber, productionDate, notes } = req.body;
      const effectiveUser = req.originalUser || req.user;
      
      if (!productId || !quantity) {
        return res.status(400).json({ message: "Product ID and quantity are required" });
      }
      
      if (quantity <= 0) {
        return res.status(400).json({ message: "Quantity must be positive for production" });
      }
      
      const batchMetadata = JSON.stringify({
        batchNumber: batchNumber || null,
        productionDate: productionDate || new Date().toISOString(),
      });
      
      const adjustment = await storage.createInventoryAdjustment({
        productId,
        quantity,
        reason: 'production',
        staffUserId: effectiveUser.id,
        batchMetadata,
        notes: notes || null,
      });
      
      res.json(adjustment);
    } catch (error: any) {
      console.error("Error recording production:", error);
      res.status(500).json({ message: "Error recording production: " + error.message });
    }
  });
  
  app.get("/api/inventory/adjustments", isAdmin, async (req: any, res) => {
    try {
      const { productId, reason, limit } = req.query;
      
      const filters: any = {};
      if (productId) filters.productId = productId as string;
      if (reason) filters.reason = reason as string;
      if (limit) filters.limit = parseInt(limit as string);
      
      const adjustments = await storage.getInventoryAdjustments(filters);
      res.json(adjustments);
    } catch (error: any) {
      console.error("Error fetching inventory adjustments:", error);
      res.status(500).json({ message: "Error fetching inventory adjustments: " + error.message });
    }
  });

  // Subscription plan routes
  app.get("/api/subscription-plans", async (req, res) => {
    try {
      const plans = await storage.getSubscriptionPlans();
      res.json(plans);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching plans: " + error.message });
    }
  });

  app.get("/api/subscription-plans/:id", async (req, res) => {
    try {
      const plan = await storage.getSubscriptionPlan(req.params.id);
      if (!plan) {
        return res.status(404).json({ message: "Plan not found" });
      }
      res.json(plan);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching plan: " + error.message });
    }
  });

  // Create subscription for a single product (new multi-product subscription flow)
  app.post("/api/create-product-subscription", isAuthenticated, async (req: any, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({ message: "Payment processing is not configured" });
      }

      const { productId, quantity, frequency } = req.body;

      if (!productId || !quantity || !frequency) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      const product = await storage.getProduct(productId);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      if (!(await productIsOnOffer(product))) {
        return res.status(409).json({ message: "This product is no longer available" });
      }

      const pricing = await getProductPricing(productId);
      if (!pricing) {
        return res.status(404).json({ message: "Product pricing not found" });
      }

      // Calculate subscription price (10% discount)
      const basePrice = parseFloat(pricing.retailPrice);
      const subscriptionPrice = basePrice * 0.9;
      const unitAmountCents = Math.round(subscriptionPrice * 100);

      // Map frequency to Stripe interval
      const intervalCount = frequencyToStripeInterval(frequency).interval_count;

      const baseUrl = getBaseUrl();

      const imageUrl = product.imageUrl?.startsWith('http') 
        ? product.imageUrl 
        : product.imageUrl 
          ? `${baseUrl}${product.imageUrl}` 
          : undefined;

      // Create Stripe Checkout Session for subscription
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        payment_method_types: ['card'],
        customer: req.user.stripeCustomerId || undefined,
        customer_email: req.user.stripeCustomerId ? undefined : req.user.email,
        line_items: [{
          price_data: {
            currency: 'usd',
            product_data: {
              name: `${product.name} - Case of 12`,
              description: `${frequency} subscription`,
              images: imageUrl ? [imageUrl] : [],
            },
            unit_amount: unitAmountCents,
            recurring: {
              interval: 'week',
              interval_count: intervalCount,
            },
          },
          quantity: quantity,
        }],
        success_url: `${baseUrl}/subscription-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/product-subscribe/${productId}`,
        metadata: {
          userId: req.user.id,
          productId: productId,
          frequency: frequency,
          quantity: quantity.toString(),
          type: 'product_subscription',
        },
      });

      res.json({ url: session.url, sessionId: session.id });
    } catch (error: any) {
      console.error("Product subscription error:", error);
      res.status(500).json({ message: "Error creating subscription: " + error.message });
    }
  });

  // Create Stripe checkout session for cart purchases (one-time or subscription)
  // ---- Cart lines that can no longer be bought (owner, 2026-09-23: a flavor
  // switched off on the Flavors page is off every display, carts included). A
  // retail line is off when its product is switched off, or the flavor it IS
  // (single-flavor), or a flavor chosen for it (selected or split), is switched
  // off. A legacy line is off when its finished product, or that product's
  // flavor, is. ----
  type CartLineIssue = { id: string; label: string };
  type RetailCartLineLike = { id: string; selectedFlavorId?: string | null; splitFlavorId?: string | null; quantity?: number; retailProduct?: any };
  type LegacyCartLineLike = { id: string; productId: string };

  async function unavailableRetailCartLines(items: RetailCartLineLike[]): Promise<CartLineIssue[]> {
    if (items.length === 0) return [];
    const ids = new Set<string>();
    for (const it of items) {
      for (const id of [it.retailProduct?.flavorId, it.selectedFlavorId, it.splitFlavorId]) if (id) ids.add(id);
    }
    const rows = ids.size
      ? await db.select({ id: flavors.id, name: flavors.name, isActive: flavors.isActive }).from(flavors).where(inArray(flavors.id, Array.from(ids)))
      : [];
    const byId = new Map(rows.map((f) => [f.id, f]));
    const issues: CartLineIssue[] = [];
    for (const it of items) {
      const rp = it.retailProduct;
      const offFlavor = [rp?.flavorId, it.selectedFlavorId, it.splitFlavorId]
        .map((id) => (id ? byId.get(id) : undefined))
        .find((f) => !!f && !f.isActive);
      if (!rp || rp.isActive === false || offFlavor) {
        const name = offFlavor?.name ?? rp?.productName ?? rp?.flavor?.name ?? 'An item';
        issues.push({ id: it.id, label: rp?.unitDescription ? `${name} (${rp.unitDescription})` : name });
      }
    }
    return issues;
  }

  async function unavailableLegacyCartLines(items: LegacyCartLineLike[]): Promise<CartLineIssue[]> {
    if (items.length === 0) return [];
    const rows = await db
      .select({ id: products.id, name: products.name, isActive: products.isActive, flavorActive: flavors.isActive })
      .from(products)
      .leftJoin(flavors, eq(flavors.id, products.flavorId))
      .where(inArray(products.id, Array.from(new Set(items.map((it) => it.productId)))));
    const byId = new Map(rows.map((p) => [p.id, p]));
    return items
      .filter((it) => {
        const p = byId.get(it.productId);
        return !p || !p.isActive || p.flavorActive === false;
      })
      .map((it) => ({ id: it.id, label: byId.get(it.productId)?.name ?? 'An item' }));
  }

  /**
   * Whether a retail line may go in a cart: the checks POST /api/retail-cart has
   * always made, in the same order, shared with reorders so the two can't drift.
   * On a refusal, `status` and `message` are what the cart endpoint answers;
   * `kind` says why — 'unavailable' (switched off), 'sold-out' (bottle
   * sell-through) or 'invalid' (the flavor choice doesn't fit the product) — and
   * `label` names the line for a customer.
   */
  type RetailProductForCart = NonNullable<Awaited<ReturnType<typeof storage.getRetailProduct>>>;
  type CartLineCheck =
    | { ok: true }
    | { ok: false; status: number; message: string; kind: 'unavailable' | 'sold-out' | 'invalid'; label: string };

  async function checkRetailCartLine(
    product: RetailProductForCart,
    selectedFlavorId: string | null | undefined,
    splitFlavorId: string | null | undefined,
    // Bottles: how many cases this line will hold, and the cart it goes in, so the
    // cases already there count too (`replacingLineId` = a line whose quantity is changing).
    bottles: { quantity?: number; sessionId?: string; replacingLineId?: string } = {},
  ): Promise<CartLineCheck> {
    const p = product as any;
    const name = p.productName ?? p.flavor?.name ?? 'An item';
    const label = p.unitDescription ? `${name} (${p.unitDescription})` : name;
    const invalid = (status: number, message: string): CartLineCheck => ({ ok: false, status, message, kind: 'invalid', label });

    // Multi-flavor products need a selected flavor.
    if (product.productType === 'multi-flavor' && !selectedFlavorId) {
      return invalid(400, "Please select a flavor for this variety pack");
    }

    // Only what's on offer goes in a cart (owner, 2026-09-23): the product switched
    // on, and every flavor involved — its own, the chosen one, the split — switched
    // on too. The shop hides the rest; this covers direct calls and stale pages.
    const [offLine] = await unavailableRetailCartLines([{ id: 'new', selectedFlavorId, splitFlavorId, retailProduct: product }]);
    if (offLine) {
      return { ok: false, status: 409, message: `${offLine.label} is no longer available`, kind: 'unavailable', label: offLine.label };
    }

    // Splitting is OPTIONAL on allowSplit products (owner, 2026-09-02): one flavor
    // is a normal case; a second flavor makes it half of each.
    if (splitFlavorId) {
      if (!p.allowSplit) {
        return invalid(400, "This product doesn't offer split cases");
      }
      if (!selectedFlavorId || selectedFlavorId === splitFlavorId) {
        return invalid(400, "Pick two different flavors for your split case");
      }
    }

    // Chosen flavors must actually BELONG to the product — an arbitrary flavor
    // id used to sail through into the cart (and, on bottle products, could
    // stand in for the real flavor in the sell-through check below).
    if (product.productType === 'multi-flavor') {
      const chosen = [selectedFlavorId, splitFlavorId].filter(Boolean) as string[];
      if (chosen.length > 0) {
        const memberRows = await db
          .select({ flavorId: retailProductFlavors.flavorId })
          .from(retailProductFlavors)
          .where(and(eq(retailProductFlavors.retailProductId, product.id), inArray(retailProductFlavors.flavorId, chosen)));
        const members = new Set(memberRows.map(r => r.flavorId));
        if (chosen.some(id => !members.has(id))) {
          return invalid(400, "That flavor isn't offered on this product");
        }
      }
    }

    // Bottle sell-through enforcement (cans launch): the shop hides sold-out
    // bottle flavors, but the cart endpoint is reachable directly. Same scope
    // and the SAME rule as the catalogue (/api/retail-products): bottle-case
    // only, only flavors with a finished-goods row — and a plain Mixed case is
    // judged by its components (at least two active flavors in stock), never
    // by the zero-stock "Mixed" row, so the cart can't refuse what the shop
    // offers (reviewer, 2026-09-15).
    if (p.container === 'bottle-case') {
      const productFlavors: Array<{ id: string; name: string; isActive?: boolean }> = p.flavors ?? [];
      const mixedId = productFlavors.find((f) => f.name === 'Mixed')?.id;
      const plainMixed = !!mixedId && selectedFlavorId === mixedId && !splitFlavorId;
      // Single-flavor products ALWAYS check their own fixed flavor (a
      // client-supplied selectedFlavorId must not stand in for it);
      // multi-flavor products check the chosen and split flavors.
      const flavorIdsToCheck = (product.productType === 'single-flavor'
        ? [p.flavorId]
        : plainMixed
          ? productFlavors.filter((f) => f.id !== mixedId && f.isActive !== false).map((f) => f.id)
          : [selectedFlavorId, splitFlavorId]
      ).filter(Boolean) as string[];
      // A plain Mixed case is judged even with NO components to check: zero
      // active flavors means zero in stock, which is "fewer than two".
      if (flavorIdsToCheck.length > 0 || plainMixed) {
        // What's left counts orders not yet fulfilled; the cases asked for count this
        // line's quantity and what the cart already holds (owner, 2026-12-06). A plain
        // Mixed case is held to that too (review, 2026-12-07): it needs two flavors in
        // stock, and its cases come out of the bottles left across all flavors.
        const stock = await bottleStock();
        if (plainMixed) {
          const inStock = flavorIdsToCheck.filter((id) => !stock.left.has(id) || stock.left.get(id)! > 0).length;
          if (inStock < 2) {
            return { ok: false, status: 409, message: "Mixed cases are sold out in bottles.", kind: 'sold-out', label: 'Mixed' };
          }
        }
        const mixedIds = await mixedFlavorIds();
        const inCart: BottleWant = bottles.sessionId
          ? await cartBottleCases(bottles.sessionId, mixedIds, bottles.replacingLineId)
          : noBottles();
        const wanted: BottleWant = { cases: new Map(inCart.cases), mixed: new Map(inCart.mixed) };
        const single = product.productType === 'single-flavor';
        addBottleLine(wanted, mixedIds, product.id, single ? p.flavorId : selectedFlavorId, single ? null : splitFlavorId, bottles.quantity ?? 1);
        const short = await bottleShortfall(wanted, stock, inCart);
        if (short) return { ok: false, status: 409, message: short.message, kind: 'sold-out', label: short.name };
      }
    }

    return { ok: true };
  }

  /**
   * Before any checkout prices a cart: drop the session's lines that can no longer
   * be bought. Legacy lines are never shown to the customer, so they go quietly. If
   * a line the customer could SEE went, the checkout is refused naming it, so they
   * review the new total before paying — nobody is charged for something retired.
   */
  async function pruneUnavailableCartLines<L extends LegacyCartLineLike, R extends RetailCartLineLike>(
    sessionId: string,
    legacyItems: L[],
    retailItems: R[],
  ): Promise<{ legacyItems: L[]; retailItems: R[]; refusal: string | null }> {
    const legacyOff = await unavailableLegacyCartLines(legacyItems);
    const retailOff = await unavailableRetailCartLines(retailItems);
    if (legacyOff.length > 0) {
      await db.delete(legacyCartItemsTable).where(and(
        eq(legacyCartItemsTable.sessionId, sessionId),
        inArray(legacyCartItemsTable.id, legacyOff.map((l) => l.id)),
      ));
    }
    if (retailOff.length > 0) {
      await db.delete(retailCartItems).where(and(
        eq(retailCartItems.sessionId, sessionId),
        inArray(retailCartItems.id, retailOff.map((l) => l.id)),
      ));
    }
    const legacyOffIds = new Set(legacyOff.map((l) => l.id));
    const retailOffIds = new Set(retailOff.map((l) => l.id));
    const one = retailOff.length === 1;
    const keptRetail = retailItems.filter((it) => !retailOffIds.has(it.id));

    // Bottle cases in the cart against what's left once open orders are counted
    // (owner, 2026-12-06), plain Mixed cases included (review, 2026-12-07). Refused,
    // not removed: the customer lowers the quantity.
    let bottleRefusal: string | null = null;
    const bottleLines = keptRetail.filter((it) => it.retailProduct?.container === 'bottle-case');
    if (bottleLines.length > 0) {
      const mixedIds = await mixedFlavorIds();
      const wanted = noBottles();
      for (const it of bottleLines) {
        const rp = it.retailProduct!;
        const single = rp.productType === 'single-flavor';
        addBottleLine(wanted, mixedIds, rp.id, single ? rp.flavorId : it.selectedFlavorId, single ? null : it.splitFlavorId, Number(it.quantity ?? 1));
      }
      const short = await bottleShortfall(wanted, await bottleStock());
      if (short) bottleRefusal = `${short.message} Please change your cart and check out again.`;
    }

    return {
      legacyItems: legacyItems.filter((it) => !legacyOffIds.has(it.id)),
      retailItems: keptRetail,
      refusal: retailOff.length > 0
        ? `${retailOff.map((l) => l.label).join(', ')} ${one ? 'is' : 'are'} no longer available and ${one ? 'was' : 'were'} removed from your cart. Please review your cart and check out again.`
        : bottleRefusal,
    };
  }

  app.post("/api/create-cart-checkout", async (req: any, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({ message: "Payment processing is not configured" });
      }

      const sessionId = req.sessionID || "guest";
      // Lines that can no longer be bought leave the cart before anything is priced;
      // if the customer could see one of them, they review the new total first.
      const cart = await pruneUnavailableCartLines(sessionId, await storage.getCartItems(sessionId), await storage.getRetailCart(sessionId));
      if (cart.refusal) {
        return res.status(409).json({ message: cart.refusal });
      }
      const legacyItems = cart.legacyItems;
      const retailItems = cart.retailItems;
      
      if (legacyItems.length === 0 && retailItems.length === 0) {
        return res.status(400).json({ message: "Cart is empty" });
      }

      // Check if cart has both subscription and one-time items
      const hasLegacySubscription = legacyItems.some(item => item.isSubscription);
      const hasRetailSubscription = retailItems.some(item => item.isSubscription);
      const hasOneTime = legacyItems.some(item => !item.isSubscription) || retailItems.some(item => !item.isSubscription);

      // Don't allow mixing subscription types (legacy vs retail)
      if (hasLegacySubscription && hasRetailSubscription) {
        return res.status(400).json({
          message: "Cannot mix legacy and new subscription products. Please checkout separately."
        });
      }

      if ((hasLegacySubscription || hasRetailSubscription) && hasOneTime) {
        return res.status(400).json({ 
          message: "Please checkout one-time purchases and subscriptions separately. Remove either the one-time or subscription items from your cart to continue."
        });
      }

      const hasSubscription = hasLegacySubscription || hasRetailSubscription;

      const baseUrl = getBaseUrl();

      // Create line items for both legacy and retail cart items
      const legacyLineItems = await Promise.all(
        legacyItems.map(async (item) => {
          const product = await storage.getProduct(item.productId);
          if (!product) throw new Error(`Product ${item.productId} not found`);
          
          const imageUrl = product.imageUrl.startsWith('http') 
            ? product.imageUrl 
            : `${baseUrl}${product.imageUrl}`;
          
          const casePrice = getCasePriceCents(item.isSubscription);

          if (item.isSubscription) {
            // Shared label, not a local ternary: the old copy said 'Every 4 Weeks' for
            // 6- and 8-week cadences, so the Stripe receipt described a cadence the
            // customer isn't actually on.
            const cadenceLabel = frequencyLabel(item.subscriptionFrequency);
            
            const intervalCount = frequencyToStripeInterval(item.subscriptionFrequency).interval_count;

            return {
              price_data: {
                currency: 'usd',
                product_data: {
                  name: `${product.name} - Case of 12 (${item.subscriptionFrequency})`,
                  description: `${cadenceLabel} subscription`,
                  images: imageUrl.startsWith('http') ? [imageUrl] : [],
                },
                unit_amount: casePrice,
                recurring: {
                  interval: 'week' as const,
                  interval_count: intervalCount,
                },
              },
              quantity: item.quantity,
            };
          } else {
            return {
              price_data: {
                currency: 'usd',
                product_data: {
                  name: `${product.name} - Case of 12`,
                  images: imageUrl.startsWith('http') ? [imageUrl] : [],
                },
                unit_amount: casePrice,
              },
              quantity: item.quantity,
            };
          }
        })
      );

      const retailLineItems = await Promise.all(
        retailItems.map(async (item) => {
          const retailProduct = item.retailProduct;
          // Multi-flavor products (variety packs) have a null `flavor` — resolve the
          // selected one instead, and fall back to the product's own name/image.
          const selectedFlavor =
            retailProduct.productType === 'multi-flavor' && item.selectedFlavorId
              ? retailProduct.flavors?.find((f: any) => f.id === item.selectedFlavorId) ?? null
              : retailProduct.flavor ?? null;

          const displayName = selectedFlavor?.name ?? retailProduct.productName ?? null;
          const lineName = displayName
            ? `${displayName} ${retailProduct.unitDescription}`
            : retailProduct.unitDescription;

          const rawImage = selectedFlavor?.primaryImageUrl ?? retailProduct.productImageUrl ?? null;
          const imageUrl = rawImage
            ? (rawImage.startsWith('http') ? rawImage : `${baseUrl}/public/${rawImage}`)
            : undefined;
          
          // Calculate price with subscription discount if applicable
          const basePrice = parseFloat(retailProduct.price);
          const discountPercentage = item.isSubscription ? parseFloat(retailProduct.subscriptionDiscount) : 0;
          const finalPrice = item.isSubscription && discountPercentage > 0
            ? basePrice * (1 - discountPercentage / 100)
            : basePrice;
          const casePriceCents = Math.round(finalPrice * 100);

          if (item.isSubscription) {
            // Shared label, not a local ternary: the old copy said 'Every 4 Weeks' for
            // 6- and 8-week cadences, so the Stripe receipt described a cadence the
            // customer isn't actually on.
            const cadenceLabel = frequencyLabel(item.subscriptionFrequency);
            
            const intervalCount = frequencyToStripeInterval(item.subscriptionFrequency).interval_count;

            return {
              price_data: {
                currency: 'usd',
                product_data: {
                  name: `${lineName} (${item.subscriptionFrequency})`,
                  description: `${cadenceLabel} subscription`,
                  images: imageUrl ? [imageUrl] : [],
                },
                unit_amount: casePriceCents,
                recurring: {
                  interval: 'week' as const,
                  interval_count: intervalCount,
                },
              },
              quantity: item.quantity,
            };
          } else {
            return {
              price_data: {
                currency: 'usd',
                product_data: {
                  name: lineName,
                  images: imageUrl ? [imageUrl] : [],
                },
                unit_amount: casePriceCents,
              },
              quantity: item.quantity,
            };
          }
        })
      );

      // Create deposit line items for retail products with deposits (one-time purchases only)
      const depositLineItems = retailItems
        .filter(item => !item.isSubscription && item.retailProduct.deposit && parseFloat(item.retailProduct.deposit.toString()) > 0)
        .map(item => {
          const depositAmount = Math.round(parseFloat(item.retailProduct.deposit.toString()) * 100);
          const retailProduct = item.retailProduct;
          
          // For multi-flavor products, find selected flavor name from flavors array
          let productName = retailProduct.unitDescription;
          if (retailProduct.productType === 'multi-flavor' && item.selectedFlavorId) {
            const selectedFlavor = retailProduct.flavors.find(f => f.id === item.selectedFlavorId);
            if (selectedFlavor) {
              productName = `${selectedFlavor.name} ${retailProduct.unitDescription}`;
            }
          } else if (retailProduct.productType === 'single-flavor' && retailProduct.flavor) {
            productName = `${retailProduct.flavor.name} ${retailProduct.unitDescription}`;
          }
          
          return {
            price_data: {
              currency: 'usd',
              product_data: {
                name: `Deposit: ${productName}`,
                description: 'Refundable deposit',
              },
              unit_amount: depositAmount,
            },
            quantity: item.quantity,
          };
        });

      const lineItems = [...legacyLineItems, ...retailLineItems, ...depositLineItems];

      // For subscriptions, include product info in metadata
      const metadata: Record<string, string> = {
        sessionId,
        type: hasSubscription ? 'subscription_purchase' : 'cart_purchase',
      };
      
      if (hasSubscription) {
        const legacySubItem = legacyItems.find(item => item.isSubscription);
        const retailSubItem = retailItems.find(item => item.isSubscription);
        const subItem = legacySubItem || retailSubItem;
        if (subItem) {
          if (legacySubItem) {
            metadata.productId = legacySubItem.productId;
          } else if (retailSubItem) {
            metadata.retailProductId = retailSubItem.retailProductId;
          }
          metadata.subscriptionFrequency = subItem.subscriptionFrequency || 'weekly';
        }
      }
      
      // Include userId if user is authenticated
      if (req.user && req.user.id) {
        metadata.userId = req.user.id;
      }

      // Calculate sales tax for retail orders (WA State 6.5% + Seattle City 3.85% = 10.35%)
      // Tax applies to all purchases including subscriptions
      const TAX_RATE = 0.1035; // 10.35%
      
      // Calculate subtotal from all items (including subscriptions)
      const legacyTaxable = await Promise.all(
        legacyItems
          .map(async (item) => {
            const pricing = await getProductPricing(item.productId);
            if (!pricing) return 0;
            const priceInCents = Math.round(parseFloat(pricing.retailPrice) * 100);
            return priceInCents * item.quantity;
          })
      ).then(amounts => amounts.reduce((sum, amount) => sum + amount, 0));

      const retailTaxable = retailItems
        .reduce((sum, item) => {
          // For subscriptions, apply discount if applicable
          let price = parseFloat(item.retailProduct.price);
          if (item.isSubscription && item.retailProduct.subscriptionDiscount != null) {
            const discountPercent = parseFloat(item.retailProduct.subscriptionDiscount.toString());
            if (isFinite(discountPercent) && discountPercent > 0) {
              price = price * (1 - discountPercent / 100);
            }
          }
          const priceCents = Math.round(price * 100);
          return sum + (priceCents * item.quantity);
        }, 0);

      // Calculate total deposits (one-time purchases only, not subject to tax)
      const depositTotal = retailItems
        .filter(item => !item.isSubscription && item.retailProduct.deposit)
        .reduce((sum, item) => {
          const depositAmount = Math.round(parseFloat(item.retailProduct.deposit.toString()) * 100);
          return sum + (depositAmount * item.quantity);
        }, 0);

      const taxableSubtotal = legacyTaxable + retailTaxable;
      
      if (taxableSubtotal > 0) {
        // Calculate tax amount in cents
        const taxAmount = Math.round(taxableSubtotal * TAX_RATE);
        
        // For subscriptions, determine the recurring interval from the first subscription item
        let taxLineItem: any = {
          price_data: {
            currency: 'usd',
            product_data: {
              name: 'Sales Tax (WA State 6.5% + Seattle 3.85%)',
              images: [],
            },
            unit_amount: taxAmount,
          },
          quantity: 1,
        };
        
        // If this is a subscription, make the tax recurring
        if (hasSubscription) {
          const subItem = legacyItems.find(item => item.isSubscription) || retailItems.find(item => item.isSubscription);
          if (subItem) {
            const frequency = subItem.subscriptionFrequency || 'weekly';
            const intervalCount = frequencyToStripeInterval(frequency).interval_count;

            taxLineItem.price_data.recurring = {
              interval: 'week' as const,
              interval_count: intervalCount,
            };
          }
        }
        
        lineItems.push(taxLineItem);
        
        // Store tax info in metadata for reference
        metadata.taxRate = TAX_RATE.toString();
        metadata.taxAmount = (taxAmount / 100).toFixed(2);
        metadata.taxableSubtotal = (taxableSubtotal / 100).toFixed(2);
        
        // Store deposit total if any (deposits are not taxed)
        if (depositTotal > 0) {
          metadata.depositTotal = (depositTotal / 100).toFixed(2);
        }
      }

      const session = await stripe.checkout.sessions.create({
        mode: hasSubscription ? 'subscription' : 'payment',
        payment_method_types: ['card'],
        line_items: lineItems,
        success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/shop`,
        metadata,
      });

      res.json({ url: session.url, sessionId: session.id });
    } catch (error: any) {
      console.error("Cart checkout error:", error);
      res.status(500).json({ message: "Error creating checkout: " + error.message });
    }
  });

  // Store customer info for retail checkout (called before payment)
  // Requires active session to prevent abuse
  const shipToSchema = z.object({
    name: z.string().min(2),
    address1: z.string().min(4),
    address2: z.string().optional().nullable(),
    city: z.string().min(2),
    state: z.string().min(2),
    zip: z.string().min(5),
    phone: z.string().optional().nullable(),
  });

  const customerInfoSchema = z.object({
    customerName: z.string().min(2),
    customerEmail: z.string().email(),
    customerPhone: z.string().min(10),
    paymentIntentId: z.string().optional(),
    // The checkout attempt this came from (see retailCheckoutSessions.attemptId).
    attemptId: z.string().trim().regex(/^[\w-]{1,64}$/).optional(),
    flavorNotes: z.string().optional(),
    // Shipping (owner, 2026-10-05): 'ship' needs an address; the server quotes
    // and re-prices the payment intent here, so the client's figures never count.
    fulfillmentMethod: z.enum(['pickup', 'ship']).optional(),
    shipTo: shipToSchema.optional(),
    // A coupon code the customer applied (owner, 2026-12-07). Checked and priced here,
    // like shipping: the server's figures are the ones charged.
    couponCode: z.string().trim().max(64).optional().nullable(),
  });

  /** Subtotal and deposit (cents) of the ONE-TIME lines in a session's cart — the
   *  same arithmetic the payment-intent route uses, so a re-price agrees with it. */
  async function oneTimeCartCents(sessionId: string): Promise<{ subtotalCents: number; depositCents: number; legacyItems: any[]; retailItems: any[]; lines: CouponLine[] }> {
    const legacyItems = await storage.getCartItems(sessionId);
    const retailItems = await storage.getRetailCart(sessionId);
    let subtotalCents = 0;
    let depositCents = 0;
    // Each line's product and cost, for a coupon code that names products (2026-12-07).
    const lines: CouponLine[] = [];
    for (const item of legacyItems) {
      const pricing = await getProductPricing(item.productId);
      if (!pricing?.retailPrice) throw new Error(`Product ${item.productId} has no retail price`);
      const cents = Math.round(parseFloat(pricing.retailPrice) * 100) * item.quantity;
      subtotalCents += cents;
      lines.push({ productId: null, cents });
    }
    for (const item of retailItems) {
      if (!item.retailProduct?.price) throw new Error(`Retail product ${item.retailProductId} has no price`);
      let price = parseFloat(item.retailProduct.price);
      if (item.isSubscription && item.retailProduct.subscriptionDiscount != null) {
        const d = parseFloat(item.retailProduct.subscriptionDiscount.toString());
        if (isFinite(d) && d > 0) price = price * (1 - d / 100);
      }
      const cents = Math.round(price * 100) * item.quantity;
      subtotalCents += cents;
      lines.push({ productId: item.retailProductId, cents });
      if (!item.isSubscription && item.retailProduct.deposit) {
        const dep = parseFloat(item.retailProduct.deposit.toString());
        if (isFinite(dep) && dep > 0) depositCents += Math.round(dep * 100) * item.quantity;
      }
    }
    return { subtotalCents, depositCents, legacyItems, retailItems, lines };
  }

  /**
   * A subscription cart's lines at the Subscribe & Save price, as signup prices them, and its
   * delivery schedules: what a code for a new subscription's first order is checked against.
   */
  function subscriptionCartLines(retailItems: any[]) {
    const items = retailItems.filter((i: any) => i.isSubscription);
    const priced = items.map((i: any) => {
      const base = parseFloat(i.retailProduct?.price ?? '0');
      const off = i.retailProduct?.subscriptionDiscount ? Number(i.retailProduct.subscriptionDiscount) : 0;
      return { productId: i.retailProductId as string, unitPrice: base * (1 - off / 100), quantity: Number(i.quantity) };
    });
    return {
      priced,
      lines: priced.map((l): CouponLine => ({ productId: l.productId, cents: Math.round(l.unitPrice * l.quantity * 100) })),
      frequencies: new Set(items.map((i: any) => i.subscriptionFrequency || 'weekly')),
    };
  }

  /**
   * Check a code for a new subscription's first order (owner, 2026-12-07) against this cart,
   * before anything is created or charged. One subscription per checkout: a cart that starts
   * two (two delivery schedules) is refused, so one code is one order.
   */
  async function firstOrderCoupon(code: string, retailItems: any[], legacyItems: any[], email: string) {
    if (legacyItems.some((i: any) => i.isSubscription)) {
      throw new CouponError("That code can't be used on this subscription.");
    }
    const sub = subscriptionCartLines(retailItems);
    if (sub.frequencies.size > 1) {
      throw new CouponError("A code works on one subscription at a time. Please check out each delivery schedule separately.");
    }
    const coupon = await applyCoupon(code, { lines: sub.lines, email, use: 'first_subscription' });
    const charge = firstSubscriptionCharge(sub.priced, coupon, 0.1035);
    if (charge.amountInCents < MIN_CARD_CHARGE_CENTS) {
      throw new CouponError("With that code the first order comes to less than $0.50, which is too small to charge to a card.");
    }
    return { coupon, charge };
  }

  // What a code does to a new subscription's first charge, for the checkout page to show. The
  // signup prices it again when the customer pays; this changes nothing.
  app.post("/api/checkout/subscription-coupon", async (req: any, res) => {
    try {
      const body = z.object({ code: z.string().trim().min(1).max(64), email: z.string().email() }).parse(req.body ?? {});
      const sessionId = req.sessionID || "guest";
      const retailItems = await storage.getRetailCart(sessionId);
      const legacyItems = await storage.getCartItems(sessionId);
      if (!retailItems.some((i: any) => i.isSubscription)) {
        return res.status(400).json({ message: "There's no subscription in your cart.", code: 'coupon_invalid' });
      }
      const { coupon, charge } = await firstOrderCoupon(body.code, retailItems, legacyItems, body.email);
      res.json({
        couponCode: coupon.code,
        couponLabel: coupon.label,
        couponDiscount: charge.discount,
        taxAmount: Math.round(charge.taxAmount * 100) / 100,
        total: charge.amountInCents / 100,
      });
    } catch (error: any) {
      if (error instanceof CouponError) return res.status(error.status).json({ message: error.message, code: error.code });
      if (error.name === 'ZodError') return res.status(400).json({ message: "Please enter your email address and the code." });
      console.error("Error checking a subscription coupon:", error);
      res.status(500).json({ message: "Couldn't check that code. Please try again." });
    }
  });

  const shippingLinesOf = (retailItems: any[]) => retailItems.map((i: any) => ({
    quantity: i.quantity,
    retailProduct: { cansPerUnit: i.retailProduct?.cansPerUnit ?? null, canWeightOz: i.retailProduct?.canWeightOz ?? null, unitDescription: i.retailProduct?.unitDescription ?? null },
  }));

  const quoteSummary = (q: ShippingQuote) => ({
    amount: q.totalCents / 100,
    carrier: q.boxes[0]?.carrier ?? null,
    service: q.boxes[0]?.service ?? null,
    estimatedDays: q.estimatedDays,
    shipDate: q.shipDate,
    shipDateLabel: formatShipDate(q.shipDate),
    boxes: q.boxes.map((b) => ({ name: b.boxName, cans: b.cans })),
    stub: !!q.stub,
  });

  /** Can this session's cart ship at all? Drives the Pickup / Ship toggle at checkout. */
  app.get("/api/checkout/shipping-options", async (req: any, res) => {
    try {
      const settings = await getShippingSettings();
      const sessionId = req.sessionID || "guest";
      const legacyItems = await storage.getCartItems(sessionId);
      const retailItems = await storage.getRetailCart(sessionId);
      const hasSubscription = legacyItems.some((i: any) => i.isSubscription) || retailItems.some((i: any) => i.isSubscription);
      const summary = summarizeCans(shippingLinesOf(retailItems), legacyItems.length, settings);
      const shipDate = nextShipDate(new Date(), settings.shipWeekday);
      res.json({
        enabled: settings.enabled,
        shippable: settings.enabled && summary.shippable && !hasSubscription,
        reason: !settings.enabled ? null : hasSubscription ? 'Subscriptions are pickup for now.' : summary.reason,
        cans: summary.cans,
        nextShipDate: shipDate.toISOString(),
        nextShipDateLabel: formatShipDate(shipDate),
        maxTransitDays: settings.maxTransitDays,
        excludedStates: settings.excludedStates,
      });
    } catch (error: any) {
      res.status(500).json({ message: "Error checking shipping options: " + error.message });
    }
  });

  /** Live preview while the address is typed. No side effects; cached with the real quote. */
  app.post("/api/checkout/shipping-quote", async (req: any, res) => {
    try {
      // Preview only needs the address; the name is stand-in until the real submit.
      const raw = shipToSchema.partial().extend({ name: z.string().optional() }).parse(req.body?.shipTo ?? req.body);
      const to = validateShipTo({ ...raw, name: raw.name && raw.name.trim().length >= 2 ? raw.name : 'Customer' });
      const sessionId = req.sessionID || "guest";
      const settings = await getShippingSettings();
      const { subtotalCents, legacyItems, retailItems } = await oneTimeCartCents(sessionId);
      const quote = await quoteShipping({ retailLines: shippingLinesOf(retailItems), legacyLineCount: legacyItems.length, to, email: req.body?.email ?? null, settings });
      const tax = await calculateShippedOrderTax(stripe, { subtotalCents, shippingCents: quote.totalCents, to, settings });
      res.json({ shipping: quoteSummary(quote), taxAmount: tax.taxCents / 100, taxRateBps: tax.rateBps });
    } catch (error: any) {
      if (error instanceof ShippingError) return res.status(error.status).json({ message: error.message, code: error.code });
      if (error.name === 'ZodError') return res.status(400).json({ message: "Please complete the shipping address.", code: 'address_incomplete' });
      console.error("Shipping quote error:", error);
      res.status(500).json({ message: "Couldn't get a shipping rate right now: " + error.message });
    }
  });

  app.post("/api/checkout/customer-info", async (req: any, res) => {
    try {
      // Require session (logged in or guest) for CSRF protection
      if (!req.sessionID) {
        return res.status(401).json({ message: "Session required" });
      }

      const validated = customerInfoSchema.parse(req.body);
      const sessionId = req.sessionID;

      if (validated.paymentIntentId && !validated.paymentIntentId.startsWith('pi_')) {
        return res.status(400).json({ message: "Invalid payment intent ID" });
      }
      const fulfillmentMethod = validated.fulfillmentMethod === 'ship' ? 'ship' : 'pickup';
      if (fulfillmentMethod === 'ship' && !validated.shipTo) {
        return res.status(400).json({ message: "Please enter a shipping address.", code: 'address_incomplete' });
      }
      if (validated.paymentIntentId && !stripe) {
        return res.status(503).json({ message: "Payment processing is not configured" });
      }

      // Everything below runs under the per-intent in-process lock (reviewer,
      // 2026-10-06): two submits for the same intent serialise — the second sees
      // the first's Stripe amount and snapshot — and the webhook takes the same
      // lock before reading the snapshot, so it can never read one that disagrees
      // with the amount Stripe holds. No database connection is held while Stripe
      // or the carrier are called; only the final snapshot write is a (short)
      // transaction. The intent is retrieved INSIDE the lock, and one that can't
      // be retrieved and verified ends the request without touching anything.
      const releaseIntent = validated.paymentIntentId ? await acquireIntentLock(validated.paymentIntentId) : () => {};
      let totals: Record<string, unknown> | null = null;
      try {
      totals = await (async () => {

        let taxMode = 'exclusive';
        let taxRateBps = 1035; // Default 10.35%
        let taxAmountCents = 0;
        const isTaxExempt = false;
        let paymentIntent: Stripe.PaymentIntent | null = null;

        if (validated.paymentIntentId && stripe) {
          try {
            paymentIntent = await stripe.paymentIntents.retrieve(validated.paymentIntentId);
          } catch (error: any) {
            console.error("Error fetching payment intent for checkout:", error?.message ?? error);
            throw new ShippingError(503, "We couldn't verify your payment session just now. Please try again in a moment.", 'intent_unavailable');
          }

          // 🔒 The intent must be THIS checkout's cart purchase: this route re-prices
          // it and replaces its snapshot, so a guessed or leaked id must reach
          // neither. The intent carries the session that created it; a signed-in
          // customer may also continue it from a regenerated session.
          const ownsIntent = paymentIntent.metadata?.type === 'cart_purchase'
            && (paymentIntent.metadata.sessionId === sessionId
              || (!!req.user?.id && paymentIntent.metadata.userId === req.user.id));
          if (!ownsIntent) {
            throw new ShippingError(403, "That payment doesn't belong to this checkout. Please reload the page and try again.", 'intent_mismatch');
          }
          // A payment that has gone through (or is going through) is what the webhook
          // checks its snapshot against, so neither may change now (review, 2026-12-07:
          // resubmitting the details after paying wrote a snapshot without the code, and the
          // paid order was then refused). Only an intent still waiting for payment is repriced.
          if (!['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(paymentIntent.status)) {
            throw paymentIntent.status === 'canceled'
              ? new ShippingError(409, "This checkout has expired. Please reload the page to start again.", 'intent_settled')
              : new ShippingError(409, "This payment has already gone through, so the order can't be changed here. Your receipt is on its way; contact us to change anything.", 'intent_settled');
          }

          if (paymentIntent.metadata.taxRate) {
            taxRateBps = Math.round(parseFloat(paymentIntent.metadata.taxRate) * 10000);
          }
          if (paymentIntent.metadata.taxAmount) {
            taxAmountCents = Math.round(parseFloat(paymentIntent.metadata.taxAmount) * 100);
          }
        }

        // --- Fulfillment (owner, 2026-10-05) ----------------------------------
        // Ship: quote the boxes, tax by destination (Stripe Tax), and raise the
        // intent to subtotal + deposit + shipping + tax. Pickup: make sure the
        // intent is back at pickup pricing in case Ship was chosen then undone.
        let shipTo: ReturnType<typeof validateShipTo> | null = null;
        let shippingQuote: ShippingQuote | null = null;
        let shippingCents = 0;
        let shipDate: Date | null = null;
        let taxCalculationId: string | null = null;
        let computed: Record<string, unknown> | null = null;
        let coupon: AppliedCoupon | null = null;

        if (paymentIntent && stripe && paymentIntent.status !== 'succeeded') {
          const cart = await oneTimeCartCents(sessionId);
          // A coupon code (owner, 2026-12-07) comes off the products, and tax is charged
          // on what's left. Keg deposits and shipping are never discounted. A code that
          // can't be used ends the request here, before Stripe or the snapshot is touched.
          coupon = validated.couponCode
            ? await applyCoupon(validated.couponCode, { lines: cart.lines, email: validated.customerEmail, use: 'one_time' })
            : null;
          const discountCents = coupon?.discountCents ?? 0;
          const productsCents = cart.subtotalCents - discountCents;
          const couponMeta = { couponCode: coupon?.code ?? '', discountAmount: (discountCents / 100).toFixed(2) };
          const tooSmall = (amount: number) => {
            if (coupon && amount < MIN_CARD_CHARGE_CENTS) {
              throw new CouponError("With that code the order comes to less than $0.50, which is too small to charge to a card.");
            }
          };
          const couponTotals = { couponCode: coupon?.code ?? null, couponLabel: coupon?.label ?? null, couponDiscount: discountCents / 100 };
          if (fulfillmentMethod === 'ship') {
            shipTo = validateShipTo(validated.shipTo!);
            const settings = await getShippingSettings();
            shippingQuote = await quoteShipping({ retailLines: shippingLinesOf(cart.retailItems), legacyLineCount: cart.legacyItems.length, to: shipTo, email: validated.customerEmail, settings });
            shippingCents = shippingQuote.totalCents;
            shipDate = new Date(shippingQuote.shipDate);
            const tax = await calculateShippedOrderTax(stripe, { subtotalCents: productsCents, shippingCents, to: shipTo, settings });
            taxAmountCents = tax.taxCents;
            taxRateBps = tax.rateBps;
            taxCalculationId = tax.calculationId;
            const amount = productsCents + cart.depositCents + shippingCents + taxAmountCents;
            tooSmall(amount);
            paymentIntent = await stripe.paymentIntents.update(paymentIntent.id, {
              amount,
              metadata: {
                ...paymentIntent.metadata,
                fulfillment: 'ship',
                shippingAmount: (shippingCents / 100).toFixed(2),
                taxAmount: (taxAmountCents / 100).toFixed(2),
                taxRate: (taxRateBps / 10000).toString(),
                taxSource: tax.source,
                shipTo: `${shipTo.city}, ${shipTo.state} ${shipTo.zip}`,
                ...couponMeta,
              },
            });
            computed = {
              subtotal: cart.subtotalCents / 100, ...couponTotals, depositAmount: cart.depositCents / 100,
              shippingAmount: shippingCents / 100, taxAmount: taxAmountCents / 100, taxRateBps,
              total: amount / 100, fulfillmentMethod, shipping: quoteSummary(shippingQuote),
            };
          } else {
            const TAX_RATE = 0.1035;
            const pickupTax = Math.round(productsCents * TAX_RATE);
            const amount = productsCents + cart.depositCents + pickupTax;
            taxAmountCents = pickupTax;
            taxRateBps = Math.round(TAX_RATE * 10000);
            tooSmall(amount);
            if (paymentIntent.amount !== amount || paymentIntent.metadata.fulfillment === 'ship'
              || (paymentIntent.metadata.couponCode ?? '') !== couponMeta.couponCode) {
              paymentIntent = await stripe.paymentIntents.update(paymentIntent.id, {
                amount,
                metadata: { ...paymentIntent.metadata, fulfillment: 'pickup', shippingAmount: '0.00', taxAmount: (pickupTax / 100).toFixed(2), taxRate: TAX_RATE.toString(), taxSource: 'flat', shipTo: '', ...couponMeta },
              });
            }
            computed = {
              subtotal: cart.subtotalCents / 100, ...couponTotals, depositAmount: cart.depositCents / 100,
              shippingAmount: 0, taxAmount: pickupTax / 100, taxRateBps, total: amount / 100, fulfillmentMethod, shipping: null,
            };
          }
        } else if (fulfillmentMethod === 'ship') {
          throw new ShippingError(400, "Shipping needs a live payment to price. Please reload the checkout.", 'intent_unavailable');
        }

        // One snapshot per intent, updated IN PLACE under the lock: "Edit
        // Information" re-submits, and the webhook must find the LATEST (a stale
        // ship row under a pickup re-price would mis-verify the amount). A failed
        // write leaves the previous snapshot standing.
        const snapshot = {
          sessionId,
          paymentIntentId: validated.paymentIntentId || null,
          attemptId: validated.attemptId ?? null,
          customerName: validated.customerName,
          customerEmail: validated.customerEmail,
          customerPhone: formatPhoneNumber(validated.customerPhone),
          userId: req.user?.id || null,
          taxMode,
          taxRateBps,
          taxAmountCents,
          isTaxExempt,
          notes: validated.flavorNotes || null,
          fulfillmentMethod,
          shipName: shipTo?.name ?? null,
          shipAddress1: shipTo?.address1 ?? null,
          shipAddress2: shipTo?.address2 ?? null,
          shipCity: shipTo?.city ?? null,
          shipState: shipTo?.state ?? null,
          shipZip: shipTo?.zip ?? null,
          shipPhone: shipTo?.phone ? formatPhoneNumber(shipTo.phone) : null,
          shippingCents,
          shippingQuote: shippingQuote as any,
          shipDate,
          stripeTaxCalculationId: taxCalculationId,
          couponId: coupon?.id ?? null,
          couponCode: coupon?.code ?? null,
          couponKind: coupon?.kind ?? null,
          couponValue: coupon ? coupon.value.toFixed(2) : null,
          couponProductIds: coupon?.productIds ?? null,
          discountCents: coupon?.discountCents ?? 0,
        };
        // The write alone is a transaction: a row lock on the intent's snapshot,
        // held for milliseconds.
        await db.transaction(async (tx) => {
          if (validated.paymentIntentId) {
            const existing = await tx
              .select({ id: retailCheckoutSessions.id })
              .from(retailCheckoutSessions)
              .where(eq(retailCheckoutSessions.paymentIntentId, validated.paymentIntentId))
              .for('update');
            if (existing.length > 0) {
              await tx.update(retailCheckoutSessions).set(snapshot).where(eq(retailCheckoutSessions.id, existing[0].id));
              if (existing.length > 1) {
                await tx.delete(retailCheckoutSessions).where(inArray(retailCheckoutSessions.id, existing.slice(1).map((r) => r.id)));
              }
              return;
            }
          }
          await tx.insert(retailCheckoutSessions).values(snapshot);
        });
        return computed;
      })();
      } finally {
        releaseIntent();
      }

      res.json({ success: true, totals });
    } catch (error: any) {
      if (error instanceof ShippingError) return res.status(error.status).json({ message: error.message, code: error.code });
      if (error instanceof CouponError) return res.status(error.status).json({ message: error.message, code: error.code });
      if (error.name === 'ZodError') return res.status(400).json({ message: "Please check your details and try again." });
      console.error("Error storing customer info:", error);
      res.status(500).json({ message: "Error storing customer info: " + error.message });
    }
  });

  // Create account during checkout (after successful payment)
  const createAccountSchema = z.object({
    customerName: z.string().min(2),
    customerEmail: z.string().email(),
    customerPhone: z.string().min(10),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    zipCode: z.string().optional(),
    password: z.string().min(6),
    // The payment intent the caller just paid — possession of this unguessable id
    // is the ownership proof for claiming that order (see below).
    paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9]+$/).optional(),
  });

  app.post("/api/checkout/create-account", async (req: any, res) => {
    try {
      const validated = createAccountSchema.parse(req.body);
      
      // Import hashPassword function
      const { hashPassword } = await import('./auth');
      
      // Check if user already exists with this email or phone
      const existingEmailUser = await storage.getUserByEmail(validated.customerEmail);
      if (existingEmailUser) {
        return res.status(400).json({ message: "An account with this email already exists" });
      }
      
      const existingPhoneUser = await storage.getUserByPhoneNumber(validated.customerPhone);
      if (existingPhoneUser) {
        return res.status(400).json({ message: "An account with this phone number already exists" });
      }
      
      // Split name into first and last name
      const nameParts = validated.customerName.trim().split(' ');
      const firstName = nameParts[0];
      const lastName = nameParts.slice(1).join(' ') || firstName;
      
      // Generate username from email
      const username = validated.customerEmail.split('@')[0];
      
      // Check if username exists, if so add a number
      let finalUsername = username;
      let counter = 1;
      while (await storage.getUserByUsername(finalUsername)) {
        finalUsername = `${username}${counter}`;
        counter++;
      }
      
      // Create user directly in database to set role and isAdmin
      const result = await db.insert(users).values({
        username: finalUsername,
        email: validated.customerEmail,
        phoneNumber: validated.customerPhone,
        firstName,
        lastName,
        address: validated.address || null,
        city: validated.city || null,
        state: validated.state || null,
        zipCode: validated.zipCode || null,
        password: await hashPassword(validated.password),
        role: 'user',
        isAdmin: false,
      }).returning();
      
      const user = result[0];
      
      // Create Stripe customer (non-blocking)
      createStripeCustomer({
        userId: user.id,
        email: user.email,
        phoneNumber: user.phoneNumber,
        firstName: user.firstName,
        lastName: user.lastName,
        username: user.username,
      }).catch(error => {
        console.error("[Checkout Account Creation] Failed to create Stripe customer:", error);
      });
      
      // Log the user in. req.login regenerates the session (fixation protection),
      // which used to orphan the cart — the payment webhook then saw an empty cart
      // and never built the order (Julia Parker's keg, 2026-09-05).
      const oldSessionId = req.sessionID;
      await new Promise((resolve, reject) => {
        req.login(user, (err: any) => {
          if (err) return reject(err);
          resolve(undefined);
        });
      });
      await storage.migrateCartToSession(oldSessionId, req.sessionID);

      // Claim ONLY the order this account is being created for, proven by
      // possession of its payment-intent id (unguessable, known only to the payer).
      // A blanket claim-by-email here would let anyone who knows a guest's email
      // mint the account for it and inherit their order history — the endpoint is
      // unauthenticated and the email unverified.
      if (validated.paymentIntentId) {
        await db.update(retailOrders)
          .set({ userId: user.id })
          .where(and(
            eq(retailOrders.stripePaymentIntentId, validated.paymentIntentId),
            eq(retailOrders.customerEmail, validated.customerEmail),
            isNull(retailOrders.userId),
            isNull(retailOrders.deletedAt),
          ));
        // The webhook may not have built the order yet — stamp the checkout
        // snapshot too, so whichever side wins the race links the order: the
        // UPDATE above catches an existing order, the snapshot's user_id covers
        // one created later.
        await db.update(retailCheckoutSessions)
          .set({ userId: user.id })
          .where(and(
            eq(retailCheckoutSessions.paymentIntentId, validated.paymentIntentId),
            eq(retailCheckoutSessions.customerEmail, validated.customerEmail),
            isNull(retailCheckoutSessions.userId),
          ));
      }

      res.json({ success: true, user: { id: user.id, username: user.username, email: user.email } });
    } catch (error: any) {
      console.error("Error creating checkout account:", error);
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Invalid input: " + error.message });
      }
      res.status(500).json({ message: "Error creating account: " + error.message });
    }
  });

  // Update user address during checkout (for logged-in users)
  const updateAddressSchema = z.object({
    address: z.string().min(1),
    city: z.string().min(1),
    state: z.string().min(1),
    zipCode: z.string().min(1),
  });

  app.patch("/api/checkout/update-address", isAuthenticated, async (req: any, res) => {
    try {
      const validated = updateAddressSchema.parse(req.body);
      const userId = req.user.id;

      // Update user address
      await db.update(users)
        .set({
          address: validated.address,
          city: validated.city,
          state: validated.state,
          zipCode: validated.zipCode,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId));

      // Refresh the user session with updated data
      const updatedUser = await storage.getUser(userId);
      if (updatedUser) {
        req.user = updatedUser;
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error updating address:", error);
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Please provide complete address information" });
      }
      res.status(500).json({ message: "Error updating address: " + error.message });
    }
  });

  // Create subscription with embedded payment method collection
  const createSubscriptionSchema = z.object({
    customerName: z.string().min(2),
    customerEmail: z.string().email(),
    customerPhone: z.string().min(10),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    zipCode: z.string().optional(),
    paymentMethodId: z.string(), // Stripe payment method ID from frontend
    password: z.string().min(6).optional(), // For new account creation
    // A code for the new subscription's first order (owner, 2026-12-07).
    couponCode: z.string().trim().max(64).optional().nullable(),
  });

  app.post("/api/checkout/create-subscription", async (req: any, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({ message: "Payment processing is not configured" });
      }

      const validated = createSubscriptionSchema.parse(req.body);
      const sessionId = req.sessionID || "guest";
      const userId = req.user?.id;

      // Get cart items
      // Lines that can no longer be bought leave the cart before anything is priced;
      // if the customer could see one of them, they review the new total first.
      const cart = await pruneUnavailableCartLines(sessionId, await storage.getCartItems(sessionId), await storage.getRetailCart(sessionId));
      if (cart.refusal) {
        return res.status(409).json({ message: cart.refusal });
      }
      const legacyItems = cart.legacyItems;
      const retailItems = cart.retailItems;
      
      if (legacyItems.length === 0 && retailItems.length === 0) {
        return res.status(400).json({ message: "Cart is empty" });
      }

      // Verify cart contains only subscriptions
      const hasLegacySubscription = legacyItems.some(item => item.isSubscription);
      const hasRetailSubscription = retailItems.some(item => item.isSubscription);
      const hasOneTime = legacyItems.some(item => !item.isSubscription) || retailItems.some(item => !item.isSubscription);

      if (hasOneTime) {
        return res.status(400).json({ 
          message: "This checkout is for subscriptions only" 
        });
      }

      if (!hasLegacySubscription && !hasRetailSubscription) {
        return res.status(400).json({
          message: "Cart must contain subscription items"
        });
      }

      // A code for the first order (owner, 2026-12-07) is checked here, before an account,
      // a Stripe customer or a charge exists: a refused code changes nothing.
      const firstOrder = validated.couponCode
        ? await firstOrderCoupon(validated.couponCode, retailItems, legacyItems, validated.customerEmail)
        : null;
      const firstCoupon = firstOrder?.coupon ?? null;

      // Get or create user
      let user = req.user;
      
      if (!user) {
        // Create account if password provided
        if (!validated.password) {
          return res.status(400).json({ message: "Please create an account or log in to subscribe" });
        }

        const { hashPassword } = await import('./auth');
        
        // Check if user exists
        const existingUser = await storage.getUserByEmail(validated.customerEmail);
        if (existingUser) {
          return res.status(400).json({ message: "An account with this email already exists. Please log in." });
        }

        // Create user
        const nameParts = validated.customerName.trim().split(' ');
        const firstName = nameParts[0];
        const lastName = nameParts.slice(1).join(' ') || firstName;
        const username = validated.customerEmail.split('@')[0];

        let finalUsername = username;
        let counter = 1;
        while (await storage.getUserByUsername(finalUsername)) {
          finalUsername = `${username}${counter}`;
          counter++;
        }

        const result = await db.insert(users).values({
          username: finalUsername,
          email: validated.customerEmail,
          phoneNumber: validated.customerPhone,
          firstName,
          lastName,
          address: validated.address || null,
          city: validated.city || null,
          state: validated.state || null,
          zipCode: validated.zipCode || null,
          password: await hashPassword(validated.password),
          role: 'user',
          isAdmin: false,
        }).returning();

        user = result[0];

        // Log the user in — and carry the cart across the session regeneration
        // (same orphaned-cart failure as create-account; Julia Parker, 2026-09-05).
        const oldSessionId = req.sessionID;
        await new Promise((resolve, reject) => {
          req.login(user, (err: any) => {
            if (err) return reject(err);
            resolve(undefined);
          });
        });
        await storage.migrateCartToSession(oldSessionId, req.sessionID);
        // (No blanket order claim here — an unverified email must not inherit
        // guest history. The subscription's own orders carry this user id already.)
      } else {
        // For logged-in users, update their address if provided
        if (validated.address || validated.city || validated.state || validated.zipCode) {
          await db.update(users)
            .set({
              address: validated.address || user.address,
              city: validated.city || user.city,
              state: validated.state || user.state,
              zipCode: validated.zipCode || user.zipCode,
              updatedAt: new Date(),
            })
            .where(eq(users.id, user.id));
        }
      }

      // Create or get Stripe customer and create subscriptions atomically
      try {
        // Create or get Stripe customer
        let stripeCustomer;
        const existingUser = await storage.getUser(user.id);
        
        if (existingUser?.stripeCustomerId) {
          try {
            stripeCustomer = await stripe.customers.retrieve(existingUser.stripeCustomerId);
            // retrieve() returns rather than throws for deleted customers
            if ((stripeCustomer as any)?.deleted) stripeCustomer = undefined;
          } catch (e: any) {
            // Stale id from the test-mode era — fall through and mint a fresh one
            if (e?.code !== 'resource_missing') throw e;
            console.warn(`[CHECKOUT] Stale Stripe customer ${existingUser.stripeCustomerId} for user ${user.id} — recreating`);
          }
        }
        if (!stripeCustomer) {
          stripeCustomer = await stripe.customers.create({
            email: validated.customerEmail,
            name: validated.customerName,
            phone: validated.customerPhone,
            metadata: { userId: user.id },
          });

          // Update user with Stripe customer ID
          await storage.updateUserStripeId(user.id, stripeCustomer.id);
        }

        // Attach payment method to customer
        await stripe.paymentMethods.attach(validated.paymentMethodId, {
          customer: stripeCustomer.id,
        });

        // Set as default payment method
        await stripe.customers.update(stripeCustomer.id, {
          invoice_settings: {
            default_payment_method: validated.paymentMethodId,
          },
        });

        // Create subscription records and bill immediately for first order.
        // ONE subscription per FREQUENCY (owner, 2026-09-02): a four-case weekly cart
        // used to mint four subscriptions and four charges — now it's one subscription
        // holding all four items and one charge. A cart mixing frequencies still splits,
        // because a subscription has exactly one billing clock.
        const subscriptionItems = retailItems.filter(i => i.isSubscription);
        const createdSubscriptions: any[] = [];

        const byFrequency = new Map<string, typeof subscriptionItems>();
        for (const item of subscriptionItems) {
          const freq = item.subscriptionFrequency || 'weekly';
          byFrequency.set(freq, [...(byFrequency.get(freq) ?? []), item]);
        }

        // Duplicate-submit guard: an advisory lock serializes concurrent requests
        // for the same user, and inside the lock a same-frequency subscription
        // created in the last few minutes means THIS request is the duplicate — a
        // double-click, a retried request after a lost response, a reloaded tab.
        // Each duplicate used to mint its own subscription and its own idempotency
        // key, so both charges went through.
        const lockClient = await pool.connect();
        await lockClient.query('SELECT pg_advisory_lock(hashtext($1))', [`subcheckout:${user.id}`]);
        try {
        const recentSubs = await db
          .select({ id: retailSubscriptions.id, subscriptionFrequency: retailSubscriptions.subscriptionFrequency, startDate: retailSubscriptions.startDate })
          .from(retailSubscriptions)
          .where(and(
            eq(retailSubscriptions.userId, user.id),
            eq(retailSubscriptions.status, 'active'),
            gte(retailSubscriptions.startDate, new Date(Date.now() - 5 * 60_000)),
          ));
        const recentByFreq = new Set(recentSubs.map(s => s.subscriptionFrequency));

        // Uncertain first charges parked by a previous attempt (timeout after the
        // charge may or may not have landed). A retry reconciles them HERE with
        // the ORIGINAL idempotency key: Stripe replays the outcome if the charge
        // succeeded, or attempts it fresh if it never processed — either way,
        // exactly one charge.
        // NO age cutoff: an unresolved attempt blocks new same-frequency
        // checkouts until it is reconciled, however old — a next-day checkout
        // must not mint a second subscription while the first payment's fate is
        // unknown. Age changes HOW we reconcile (see the Stripe lookup below),
        // never whether we do.
        const uncertainSubs = await db
          .select()
          .from(retailSubscriptions)
          .where(and(
            eq(retailSubscriptions.userId, user.id),
            eq(retailSubscriptions.status, 'pending'),
            eq(retailSubscriptions.billingStatus, 'first_charge_uncertain'),
          ));

        for (const [frequency, groupItems] of Array.from(byFrequency.entries())) {
          const uncertain = uncertainSubs.find(s => s.subscriptionFrequency === frequency);
          if (uncertain) {
            console.warn(`[SUBSCRIPTION] Reconciling uncertain first charge for ${uncertain.id}`);
            // Beyond the idempotency key's ~24h lifetime a "retry" charges FRESH,
            // and Stripe documents search indexing delays — so past this window
            // only a POSITIVE search result may proceed; neither an empty result
            // nor a search failure can prove another charge is safe.
            const withinKeyLifetime = (Date.now() - new Date(uncertain.startDate as any).getTime()) <= 23 * 60 * 60 * 1000;
            const refuseStale = () => {
              const e: any = new Error("This subscription has an earlier payment attempt we couldn't verify. No charge has been made now — please contact us and we'll sort it out.");
              e.preservePaymentMethod = true;
              // Manual review needs a human: alert staff once per process.
              if (!notifiedOrderFailures.has(`sub:${uncertain.id}`)) {
                notifiedOrderFailures.add(`sub:${uncertain.id}`);
                import('./email').then(({ sendStaffPaymentFailureNotification }) =>
                  sendStaffPaymentFailureNotification({
                    customerEmail: uncertain.customerEmail || '(unknown)',
                    customerName: `UNRESOLVED SIGNUP — subscription ${uncertain.id}`,
                    subscriptionItems: [{ productName: 'First-charge attempt older than the idempotency window; customer blocked pending manual reconciliation', quantity: 1 }],
                    amount: 0,
                    errorMessage: `Check Stripe for a charge with metadata retailSubscriptionId=${uncertain.id}; activate or remove the parked subscription accordingly.`,
                  })
                ).catch(() => notifiedOrderFailures.delete(`sub:${uncertain.id}`));
              }
              return e;
            };

            // FIRST ask Stripe whether the original charge actually happened —
            // authoritative at any age (idempotency keys expire after 24h, so
            // replaying an old key would charge FRESH; and if the stored card
            // was lost, a found charge still recovers without one). A succeeded
            // intent means finalize + activate, never a new charge.
            try {
              const existing = await stripe.paymentIntents.search({
                query: `metadata['retailSubscriptionId']:'${uncertain.id}' AND status:'succeeded'`,
              });
              if (existing.data.length > 0) {
                console.warn(`[SUBSCRIPTION] Found the original succeeded charge ${existing.data[0].id} — finalizing, no new charge`);
                await db.update(retailSubscriptions)
                  .set({ status: 'active', billingStatus: 'active' })
                  .where(eq(retailSubscriptions.id, uncertain.id));
                const { finalizeRetailSubscriptionCharge } = await import('./billing-cron');
                await finalizeRetailSubscriptionCharge(existing.data[0].id);
                for (const item of groupItems) {
                  await db.delete(retailCartItems).where(eq(retailCartItems.id, item.id));
                }
                createdSubscriptions.push(uncertain);
                continue;
              }
            } catch (searchError: any) {
              if (!withinKeyLifetime) throw refuseStale();
              console.warn(`[SUBSCRIPTION] Stripe search failed (${searchError?.message}) — falling back to idempotent retry`);
            }
            // The age guard applies to EVERY fallback creation: an empty search
            // result past the key window is indistinguishable from indexing lag.
            if (!withinKeyLifetime) throw refuseStale();
            // Amount MUST match the original request (same key + different params
            // is a Stripe idempotency error), so recompute from the parked
            // subscription's own locked items — not from today's cart.
            const parkedItems = await db
              .select({ retailProductId: retailSubscriptionItems.retailProductId, quantity: retailSubscriptionItems.quantity, unitPriceAtSignup: retailSubscriptionItems.unitPriceAtSignup })
              .from(retailSubscriptionItems)
              .where(eq(retailSubscriptionItems.subscriptionId, uncertain.id));
            // Priced as the first attempt was, its code for the first order included (2026-12-07).
            const parkedCoupon = uncertain.firstCouponId && uncertain.firstCouponKind
              ? { code: uncertain.firstCouponCode ?? '', kind: uncertain.firstCouponKind, value: Number(uncertain.firstCouponValue ?? 0), productIds: uncertain.firstCouponProductIds ?? null }
              : null;
            const parkedCharge = firstSubscriptionCharge(
              parkedItems.map((it) => ({ productId: it.retailProductId, unitPrice: parseFloat(it.unitPriceAtSignup ?? '0'), quantity: it.quantity })),
              parkedCoupon,
              0.1035,
            );
            const rSubtotal = parkedCharge.subtotal;
            const rTax = parkedCharge.taxAmount;
            const rTotal = parkedCharge.totalAmount;
            const parkedCouponMeta: Record<string, string> = parkedCoupon
              ? { couponCode: parkedCoupon.code, discountAmount: parkedCharge.discount.toFixed(2) }
              : {};
            try {
              const reconciled = await stripe.paymentIntents.create({
                amount: parkedCharge.amountInCents,
                currency: 'usd',
                customer: uncertain.stripeCustomerId!,
                payment_method: uncertain.stripePaymentMethodId!,
                off_session: true,
                confirm: true,
                metadata: {
                  retailSubscriptionId: uncertain.id,
                  type: 'retail_subscription_first_order',
                  subtotal: rSubtotal.toFixed(2),
                  taxAmount: rTax.toFixed(2),
                  totalAmount: rTotal.toFixed(2),
                  ...parkedCouponMeta,
                },
              }, { idempotencyKey: `retailsub_first_${uncertain.id}` });
              if (reconciled.status === 'succeeded' || reconciled.status === 'processing') {
                await db.update(retailSubscriptions)
                  .set({ status: 'active', billingStatus: reconciled.status === 'succeeded' ? 'active' : 'awaiting_confirmation' })
                  .where(eq(retailSubscriptions.id, uncertain.id));
                if (reconciled.status === 'succeeded') {
                  const { finalizeRetailSubscriptionCharge } = await import('./billing-cron');
                  await finalizeRetailSubscriptionCharge(reconciled.id);
                }
                for (const item of groupItems) {
                  await db.delete(retailCartItems).where(eq(retailCartItems.id, item.id));
                }
                createdSubscriptions.push(uncertain);
                continue;
              }
              throw new Error(`Payment came back ${reconciled.status}`);
            } catch (reconcileError: any) {
              if (reconcileError?.type === 'StripeCardError') {
                // NOW a definitive decline — safe to clean up (and to detach).
                await db.delete(retailSubscriptionItems).where(eq(retailSubscriptionItems.subscriptionId, uncertain.id));
                await db.delete(retailSubscriptions).where(eq(retailSubscriptions.id, uncertain.id));
                console.warn(`[SUBSCRIPTION] Reconcile confirmed decline — removed ${uncertain.id}`);
              } else {
                // Still unresolved (another timeout, refusal, etc.): the parked
                // subscription lives on, so its card must too — a second failure
                // used to reach the outer catch unflagged and detach it.
                reconcileError.preservePaymentMethod = true;
              }
              throw reconcileError;
            }
          }
          if (recentByFreq.has(frequency)) {
            console.warn(`[SUBSCRIPTION] Duplicate ${frequency} checkout for user ${user.id} within 5 min — skipping create+charge`);
            const dup = recentSubs.find(s => s.subscriptionFrequency === frequency);
            if (dup) createdSubscriptions.push(dup);
            continue;
          }
          // Price every line in the group
          const TAX_RATE = 0.1035;
          const pricedLines: Array<{ item: (typeof groupItems)[number]; unitPrice: number }> = [];
          let subtotal = 0;
          for (const item of groupItems) {
            const [retailProduct] = await db
              .select()
              .from(retailProducts)
              .where(eq(retailProducts.id, item.retailProductId));
            if (!retailProduct) {
              throw new Error(`Retail product ${item.retailProductId} not found`);
            }
            const basePrice = parseFloat(retailProduct.price);
            const discount = retailProduct.subscriptionDiscount ? Number(retailProduct.subscriptionDiscount) : 0;
            const unitPrice = basePrice * (1 - discount / 100);
            pricedLines.push({ item, unitPrice });
            subtotal += unitPrice * item.quantity;
          }
          // The first charge, less a code for the first order when one was given (owner,
          // 2026-12-07). Without a code this is the same arithmetic as before.
          const firstCharge = firstSubscriptionCharge(
            pricedLines.map(({ item, unitPrice }) => ({ productId: item.retailProductId, unitPrice, quantity: item.quantity })),
            firstCoupon,
            TAX_RATE,
          );
          const { taxAmount, totalAmount, amountInCents } = firstCharge;
          const firstCouponMeta: Record<string, string> = firstCoupon
            ? { couponCode: firstCoupon.code, discountAmount: firstCharge.discount.toFixed(2) }
            : {};

          // Calculate next charge date (for 2nd order) — advance from now for initial setup
          const normalizedNextPickupDate = normalizeToAllowedPickupDay(
            addDays(new Date(), frequencyToDays(frequency))
          );
          // Billing happens on Monday of the pickup week
          const nextBillingDate = getBillingDateForPickup(normalizedNextPickupDate);

          // Create the subscription with future next charge date
          const [subscription] = await db
            .insert(retailSubscriptions)
            .values({
              userId: user.id,
              customerName: validated.customerName,
              customerEmail: validated.customerEmail,
              customerPhone: formatPhoneNumber(validated.customerPhone),
              subscriptionFrequency: frequency,
              nextChargeAt: nextBillingDate, // Billing on Monday of pickup week
              nextDeliveryDate: normalizedNextPickupDate,
              status: 'active',
              billingType: 'local_managed',
              billingStatus: 'active',
              stripeCustomerId: stripeCustomer.id,
              stripePaymentMethodId: validated.paymentMethodId,
              processingLock: false,
              retryCount: 0,
              // The code the first order is charged with: a retried signup prices with
              // it, and the first order records it. Renewals never read it.
              firstCouponId: firstCoupon?.id ?? null,
              firstCouponCode: firstCoupon?.code ?? null,
              firstCouponKind: firstCoupon?.kind ?? null,
              firstCouponValue: firstCoupon ? firstCoupon.value.toFixed(2) : null,
              firstCouponProductIds: firstCoupon?.productIds ?? null,
            })
            .returning();

          // Add every line as an item on the ONE subscription. Split cases resolve to
          // Mixed + a packing note, which renewals copy onto each order.
          for (const { item, unitPrice } of pricedLines) {
            const itemFields = await splitItemFields(item.selectedFlavorId, (item as any).splitFlavorId ?? null);
            // Consolidates identical lines (storage-level invariant).
            await storage.addRetailSubscriptionItem({
              subscriptionId: subscription.id,
              retailProductId: item.retailProductId,
              selectedFlavorId: itemFields.selectedFlavorId,
              quantity: item.quantity,
              notes: itemFields.notes,
              // Lock in the agreed price so later catalogue edits don't silently
              // re-price this customer's renewals.
              unitPriceAtSignup: unitPrice.toFixed(2),
            });
          }

          // Charge immediately for first order.
          // Keyed on the subscription id so a double-submitted checkout (or a retry
          // after a lost response) cannot charge the customer twice.
          //
          // If this charge FAILS (declined card throws), the just-created
          // subscription must not survive as 'active': it would satisfy the
          // duplicate guard above — so a retry would "succeed" with no charge and
          // no order — and the billing cron would happily charge it at its next
          // cycle despite signup never completing. Remove the row and its items,
          // then rethrow so the customer sees the failure.
          let paymentIntent;
          let recoveredByWebhook = false;
          try {
            paymentIntent = await stripe.paymentIntents.create({
              amount: amountInCents,
              currency: 'usd',
              customer: stripeCustomer.id,
              payment_method: validated.paymentMethodId,
              off_session: true,
              confirm: true,
              metadata: {
                retailSubscriptionId: subscription.id,
                type: 'retail_subscription_first_order',
                subtotal: subtotal.toFixed(2),
                taxAmount: taxAmount.toFixed(2),
                totalAmount: totalAmount.toFixed(2),
                ...firstCouponMeta,
              },
            }, { idempotencyKey: `retailsub_first_${subscription.id}` });
          } catch (chargeError: any) {
            // A StripeCardError is a DEFINITIVE decline — Stripe processed and
            // refused, no money moved: remove the unpaid subscription. Anything
            // else (timeout, 5xx, connection reset) is AMBIGUOUS: the charge may
            // have succeeded and we lost the reply. Deleting the row then would
            // orphan a real payment (its webhook couldn't finalize) AND let a
            // retried checkout mint a new subscription id — a NEW idempotency
            // key, so a second real charge. Park it instead: non-billable
            // (status 'pending' fails both the cron's and the duplicate guard's
            // status='active' filters), reconciled by the retry path below with
            // the ORIGINAL idempotency key, or by the webhook if the charge won.
            if (chargeError?.type === 'StripeCardError') {
              await db.delete(retailSubscriptionItems).where(eq(retailSubscriptionItems.subscriptionId, subscription.id));
              await db.delete(retailSubscriptions).where(eq(retailSubscriptions.id, subscription.id));
              console.warn(`[SUBSCRIPTION] First charge declined — removed unpaid subscription ${subscription.id}`);
              throw chargeError;
            }
            // The webhook may have raced us — but webhook ACTIVITY is not webhook
            // SUCCESS: the payment_failed handler also stamps
            // last_payment_intent_id, so that field alone must never be read as
            // "finalized". Recovery requires proof: an existing PAID ORDER for
            // the stamped intent, or Stripe confirming the intent succeeded (in
            // which case finalize runs now, idempotently).
            let confirmedPaid = false;
            const [fresh] = await db.select().from(retailSubscriptions).where(eq(retailSubscriptions.id, subscription.id));
            if (fresh?.lastPaymentIntentId) {
              const [paidOrder] = await db
                .select({ id: retailOrders.id })
                .from(retailOrders)
                .where(eq(retailOrders.stripePaymentIntentId, fresh.lastPaymentIntentId))
                .limit(1);
              if (paidOrder) {
                confirmedPaid = true;
              } else {
                try {
                  const pi = await stripe.paymentIntents.retrieve(fresh.lastPaymentIntentId);
                  if (pi.status === 'succeeded' && pi.metadata?.retailSubscriptionId === subscription.id) {
                    const { finalizeRetailSubscriptionCharge } = await import('./billing-cron');
                    confirmedPaid = await finalizeRetailSubscriptionCharge(pi.id);
                  }
                } catch (verifyError: any) {
                  console.warn(`[SUBSCRIPTION] Could not verify ${fresh.lastPaymentIntentId} during recovery: ${verifyError?.message}`);
                }
              }
            }
            if (!confirmedPaid) {
              // The verification above is a READ — the webhook can finalize in
              // the gap before we write. The park must therefore decide UNDER
              // the subscription's row lock, and the paid-order check must be
              // its own statement AFTER the lock is held: under READ COMMITTED,
              // a single conditional UPDATE that waits on the finalizer's lock
              // re-checks only the locked row's new version — its NOT-EXISTS
              // subquery keeps the statement's pre-wait snapshot and misses the
              // order the finalizer committed. Lock first (any finalizer that
              // held it has committed; later ones queue behind us and their
              // early-return repair heals a park they lose to), then a fresh
              // statement sees the committed order, then decide before commit.
              const parkOutcome = await db.transaction(async (tx) => {
                const [locked] = await tx
                  .select({ lastPaymentIntentId: retailSubscriptions.lastPaymentIntentId })
                  .from(retailSubscriptions)
                  .where(eq(retailSubscriptions.id, subscription.id))
                  .for('update');
                if (!locked) return 'missing' as const;
                if (locked.lastPaymentIntentId) {
                  const [paidOrder] = await tx
                    .select({ id: retailOrders.id })
                    .from(retailOrders)
                    .where(and(
                      eq(retailOrders.stripePaymentIntentId, locked.lastPaymentIntentId),
                      isNull(retailOrders.deletedAt),
                    ))
                    .limit(1);
                  if (paidOrder) return 'paid' as const;
                }
                await tx.update(retailSubscriptions)
                  .set({ status: 'pending', billingStatus: 'first_charge_uncertain' })
                  .where(eq(retailSubscriptions.id, subscription.id));
                return 'parked' as const;
              });
              if (parkOutcome === 'paid') {
                console.warn(`[SUBSCRIPTION] Finalization won the race for ${subscription.id} — payment proven, not parking`);
                confirmedPaid = true;
              } else if (parkOutcome === 'missing') {
                // The row is gone — nothing to park, nothing referencing the
                // payment method. Surface the original failure.
                console.error(`[SUBSCRIPTION] Subscription ${subscription.id} vanished during ambiguous-charge recovery`);
                throw chargeError;
              }
            }
            if (confirmedPaid) {
              await db.update(retailSubscriptions)
                .set({ status: 'active', billingStatus: 'active' })
                .where(eq(retailSubscriptions.id, subscription.id));
              console.warn(`[SUBSCRIPTION] Charge reply lost but payment VERIFIED for ${subscription.id} — treating as success`);
              recoveredByWebhook = true;
            } else {
              console.warn(`[SUBSCRIPTION] First charge AMBIGUOUS for ${subscription.id} (${chargeError?.type ?? 'unknown'}) — parked pending reconcile`);
              // The parked subscription's stored payment method IS the recovery
              // path — the outer catch must not detach it.
              chargeError.preservePaymentMethod = true;
              throw chargeError;
            }
          }

          // Create the first order through the SAME finalizer the webhook uses — it is
          // idempotent on the payment intent, so whichever of this call and the
          // payment_intent.succeeded webhook runs second is a no-op. The old inline
          // insert here raced the webhook for the next order number and could lose,
          // failing checkout AFTER the charge — the customer saw an error, retried,
          // and got charged twice (Kirk, 2026-08-31).
          if (recoveredByWebhook) {
            // Order and activation already handled by the webhook's finalize.
          } else if (paymentIntent!.status === 'succeeded') {
            const { finalizeRetailSubscriptionCharge } = await import('./billing-cron');
            const finalized = await finalizeRetailSubscriptionCharge(paymentIntent!.id);
            if (finalized) {
              console.log(`[SUBSCRIPTION] ✅ First order finalized for subscription ${subscription.id}`);
            } else {
              console.error(`[SUBSCRIPTION] ⚠️ First-order finalize incomplete for ${paymentIntent!.id} — the payment_intent.succeeded webhook will finish it`);
            }
          } else if (paymentIntent!.status === 'processing') {
            // Genuinely pending (e.g. delayed settlement) — the succeeded webhook
            // finalizes the first order when it lands. The subscription stays.
            console.warn(`[SUBSCRIPTION] First charge processing for ${subscription.id} — webhook will finalize`);
          } else {
            // requires_action and friends: this off-session flow can't complete a
            // challenge, so treat it like a decline — same cleanup as the throw
            // path, or the active-but-unpaid row poisons the duplicate guard.
            await db.delete(retailSubscriptionItems).where(eq(retailSubscriptionItems.subscriptionId, subscription.id));
            await db.delete(retailSubscriptions).where(eq(retailSubscriptions.id, subscription.id));
            throw new Error(`Your card requires additional verification we can't complete here — please try a different card.`);
          }

          // Clear the group's lines from the cart
          for (const { item } of pricedLines) {
            await db.delete(retailCartItems).where(eq(retailCartItems.id, item.id));
          }

          createdSubscriptions.push(subscription);
        }
        } finally {
          await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', [`subcheckout:${user.id}`]);
          lockClient.release();
        }

        res.json({
          success: true,
          subscriptions: createdSubscriptions,
        });
      } catch (transactionError: any) {
        console.error("Subscription creation failed:", transactionError);

        // If the transaction failed after the payment method was attached,
        // detach it — UNLESS a parked (uncertain) subscription still references
        // it: that stored method is the reconcile path's only way to retry the
        // charge, and a detached method can never be reused. The flag covers
        // the paths that know they parked; the DB lookup is the backstop for
        // any failure path that didn't set it.
        let preservePm = !!transactionError?.preservePaymentMethod;
        if (!preservePm) {
          try {
            // ANY live subscription on this card keeps it attached — not only a
            // parked one. A second checkout a minute after a successful signup
            // (same card, already attached) failed here and detached the card
            // the first, active subscription was billing; six weeks on, its
            // renewal failed with "detached from a Customer … may not be used
            // again" (owner, 2026-10-12, Kirk Miller).
            const refs = await db
              .select({ id: retailSubscriptions.id })
              .from(retailSubscriptions)
              .where(and(
                eq(retailSubscriptions.stripePaymentMethodId, validated.paymentMethodId),
                ne(retailSubscriptions.status, 'cancelled'),
              ))
              .limit(1);
            preservePm = refs.length > 0;
          } catch {
            // If we can't check, err on the side of keeping the card.
            preservePm = true;
          }
        }
        if (preservePm) {
          console.warn("[SUBSCRIPTION] Keeping payment method attached — an unresolved attempt references it");
        } else {
          try {
            await stripe.paymentMethods.detach(validated.paymentMethodId);
          } catch (detachError) {
            console.error("Failed to detach payment method after error:", detachError);
          }
        }

        throw transactionError;
      }
    } catch (error: any) {
      if (error instanceof CouponError) return res.status(error.status).json({ message: error.message, code: error.code });
      console.error("Error creating subscription:", error);
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: "Invalid input: " + error.message });
      }
      res.status(500).json({ message: "Error creating subscription: " + error.message });
    }
  });

  // Create Stripe Payment Intent for embedded cart checkout (supports both old and new cart)
  app.post("/api/create-cart-payment-intent", async (req: any, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({ message: "Payment processing is not configured" });
      }

      const sessionId = req.sessionID || "guest";
      // Lines that can no longer be bought leave the cart before anything is priced;
      // if the customer could see one of them, they review the new total first.
      const cart = await pruneUnavailableCartLines(sessionId, await storage.getCartItems(sessionId), await storage.getRetailCart(sessionId));
      if (cart.refusal) {
        return res.status(409).json({ message: cart.refusal });
      }
      const legacyItems = cart.legacyItems;
      const retailItems = cart.retailItems;
      
      if (legacyItems.length === 0 && retailItems.length === 0) {
        return res.status(400).json({ message: "Cart is empty" });
      }

      // Check if cart has both subscription and one-time items
      const hasLegacySubscription = legacyItems.some(item => item.isSubscription);
      const hasRetailSubscription = retailItems.some(item => item.isSubscription);
      const hasOneTime = legacyItems.some(item => !item.isSubscription) || retailItems.some(item => !item.isSubscription);

      // Don't allow mixing subscription types (legacy vs retail v2)
      if (hasLegacySubscription && hasRetailSubscription) {
        return res.status(400).json({
          message: "Cannot mix legacy and new subscription products. Please checkout separately."
        });
      }

      if ((hasLegacySubscription || hasRetailSubscription) && hasOneTime) {
        return res.status(400).json({ 
          message: "Please checkout one-time purchases and subscriptions separately. Remove either the one-time or subscription items from your cart to continue."
        });
      }

      // Payment Intents only work for one-time payments, not subscriptions
      if (hasLegacySubscription || hasRetailSubscription) {
        return res.status(400).json({
          message: "Subscriptions require a different checkout flow. Please use the subscription checkout page."
        });
      }

      // Calculate total amount in cents using actual product prices
      let subtotalCents = 0;
      let depositAmountCents = 0; // Deposits are charged but NOT taxed
      
      // Add legacy cart items
      for (const item of legacyItems) {
        const pricing = await getProductPricing(item.productId);
        if (!pricing) throw new Error(`Product pricing ${item.productId} not found`);
        if (!pricing.retailPrice) throw new Error(`Product ${item.productId} has no retail price`);
        
        const priceInDollars = parseFloat(pricing.retailPrice);
        if (!isFinite(priceInDollars) || priceInDollars < 0) {
          throw new Error(`Invalid price for product ${item.productId}: ${pricing.retailPrice}`);
        }
        
        const priceInCents = Math.round(priceInDollars * 100);
        subtotalCents += priceInCents * item.quantity;
      }
      
      // Add retail v2 cart items (price is in dollars, convert to cents)
      // Apply subscription discount if item is a subscription
      for (const item of retailItems) {
        if (!item.retailProduct) throw new Error(`Cart item ${item.id} missing retail product data`);
        if (!item.retailProduct.price) throw new Error(`Retail product ${item.retailProductId} has no price`);
        
        let priceInDollars = parseFloat(item.retailProduct.price);
        if (!isFinite(priceInDollars) || priceInDollars < 0) {
          throw new Error(`Invalid price for retail product ${item.retailProductId}: ${item.retailProduct.price}`);
        }
        
        // Apply subscription discount if this is a subscription item
        if (item.isSubscription && item.retailProduct.subscriptionDiscount != null) {
          const discountPercent = parseFloat(item.retailProduct.subscriptionDiscount.toString());
          if (isFinite(discountPercent) && discountPercent > 0) {
            priceInDollars = priceInDollars * (1 - discountPercent / 100);
          }
        }
        
        const priceInCents = Math.round(priceInDollars * 100);
        subtotalCents += priceInCents * item.quantity;
        
        // Add deposits (only for ONE-TIME purchases, not subscriptions, and not taxed)
        if (!item.isSubscription && item.retailProduct.deposit) {
          const depositInDollars = parseFloat(item.retailProduct.deposit.toString());
          if (isFinite(depositInDollars) && depositInDollars > 0) {
            const depositInCents = Math.round(depositInDollars * 100);
            depositAmountCents += depositInCents * item.quantity;
          }
        }
      }

      // Calculate sales tax (WA State 6.5% + Seattle City 3.85% = 10.35%)
      // Tax is applied to subtotal ONLY, not to deposits
      const TAX_RATE = 0.1035;
      const taxAmountCents = Math.round(subtotalCents * TAX_RATE);
      const totalAmountCents = subtotalCents + taxAmountCents + depositAmountCents;

      // The checkout attempt asking (one load of the checkout page): the webhook
      // can match a paid intent to the snapshot that attempt wrote, should the
      // snapshot name a sibling intent (see retailCheckoutSessions.attemptId).
      const attemptId = typeof req.body?.attemptId === 'string' && /^[\w-]{1,64}$/.test(req.body.attemptId)
        ? req.body.attemptId
        : null;
      // Create payment intent
      const paymentIntent = await stripe.paymentIntents.create({
        amount: totalAmountCents,
        currency: 'usd',
        payment_method_types: ['card'],
        payment_method_options: {
          card: {
            request_three_d_secure: 'automatic',
          },
        },
        metadata: {
          sessionId,
          ...(attemptId ? { attemptId } : {}),
          type: 'cart_purchase',
          userId: req.user?.id || 'guest',
          subtotal: (subtotalCents / 100).toFixed(2),
          taxRate: TAX_RATE.toString(),
          taxAmount: (taxAmountCents / 100).toFixed(2),
          depositAmount: (depositAmountCents / 100).toFixed(2),
          hasLegacyItems: legacyItems.length > 0 ? 'true' : 'false',
          hasRetailV2Items: retailItems.length > 0 ? 'true' : 'false',
        },
      });

      res.json({ 
        clientSecret: paymentIntent.client_secret,
        subtotal: subtotalCents / 100,
        taxAmount: taxAmountCents / 100,
        depositAmount: depositAmountCents / 100,
        total: totalAmountCents / 100,
      });
    } catch (error: any) {
      console.error("Cart payment intent error:", error);
      res.status(500).json({ message: "Error creating payment intent: " + error.message });
    }
  });

  // Create Stripe checkout session for subscriptions
  const createCheckoutSchema = z.object({
    planId: z.string().uuid(),
    customerEmail: z.string().email(),
    customerName: z.string().min(1),
  });

  app.post("/api/create-checkout-session", async (req, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({ message: "Payment processing is not configured. Please contact support." });
      }

      const validated = createCheckoutSchema.parse(req.body);
      const plan = await storage.getSubscriptionPlan(validated.planId);
      
      if (!plan) {
        return res.status(404).json({ message: "Plan not found" });
      }

      if (!plan.stripePriceId) {
        return res.status(400).json({ message: "This plan is not available for online purchase" });
      }

      const baseUrl = getBaseUrl();

      const successUrl = `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`;
      const cancelUrl = `${baseUrl}/shop`;

      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        payment_method_types: ['card'],
        line_items: [
          {
            price: plan.stripePriceId,
            quantity: 1,
          },
        ],
        customer_email: validated.customerEmail,
        metadata: {
          planId: plan.id,
          customerName: validated.customerName,
        },
        success_url: successUrl,
        cancel_url: cancelUrl,
      });

      res.json({ url: session.url, sessionId: session.id });
    } catch (error: any) {
      console.error("Stripe checkout error:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid request data", errors: error.errors });
      }
      res.status(500).json({ message: "Error creating checkout session: " + error.message });
    }
  });

  // Stripe webhook handler with mandatory signature verification
  app.post("/api/webhooks/stripe", async (req: any, res) => {
    try {
      if (!stripe) {
        return res.status(503).send("Stripe not configured");
      }

      const sig = req.headers['stripe-signature'];
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

      if (!webhookSecret) {
        console.error("STRIPE_WEBHOOK_SECRET not configured");
        return res.status(400).send("Webhook secret not configured");
      }

      if (!sig) {
        console.error("Missing Stripe-Signature header");
        return res.status(400).send("Missing signature header");
      }

      let event: Stripe.Event;

      try {
        event = stripe.webhooks.constructEvent(
          req.rawBody as Buffer,
          sig,
          webhookSecret
        );
      } catch (err: any) {
        console.error(`Webhook signature verification failed: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
      }

      // So a handler failure's Site Event says which event it was.
      req.stripeEventType = event.type;

      switch (event.type) {
        case 'checkout.session.completed': {
          const session = event.data.object as Stripe.Checkout.Session;
          
          // Handle cart purchases
          if (session.metadata?.type === 'cart_purchase') {
            const sessionId = session.metadata.sessionId;
            if (sessionId) {
              await storage.clearCart(sessionId);
              console.log(`Cleared cart for session ${sessionId} after successful payment`);
            }
            break;
          }
          
          // Handle retail subscription purchases
          if (session.metadata?.type === 'subscription_purchase' && session.metadata?.retailProductId && session.subscription) {
            // Check for existing retail subscription with this session ID (idempotency)
            const existing = await storage.getRetailSubscriptionBySessionId(session.id);
            if (existing) {
              console.log(`[WEBHOOK] Retail subscription already exists for session ${session.id}, skipping`);
              break;
            }
            
            const stripeSubscription = await stripe.subscriptions.retrieve(session.subscription as string);
            
            // Get customer details
            const customer = session.customer_details;
            if (!customer?.email) {
              console.error("[WEBHOOK] No customer email in session");
              break;
            }
            
            // Calculate next pickup date
            const frequency = session.metadata.subscriptionFrequency || 'weekly';
            const nextPickupDate = normalizeToAllowedPickupDay(
              addDays(new Date(), frequencyToDays(frequency))
            );
            
            // Create retail subscription record
            const retailSubscriptionData: any = {
              customerName: customer.name || 'Unknown',
              customerEmail: customer.email,
              customerPhone: customer.phone || '',
              stripeCheckoutSessionId: session.id,
              stripeSubscriptionId: stripeSubscription.id,
              stripeCustomerId: stripeSubscription.customer as string,
              billingType: 'stripe_managed',
              billingStatus: 'active',
              subscriptionFrequency: frequency as 'weekly' | 'bi-weekly' | 'every-4-weeks',
              nextDeliveryDate: nextPickupDate,
            };
            
            if (session.metadata?.userId) {
              retailSubscriptionData.userId = session.metadata.userId;
            }
            
            const newRetailSubscription = await storage.createRetailSubscription(retailSubscriptionData);
            
            // Add subscription items from cart
            const retailCartItems = await storage.getRetailCart(session.metadata.sessionId);
            const subscriptionItems = retailCartItems.filter(item => item.isSubscription);
            
            for (const item of subscriptionItems) {
              // Keep the chosen flavor (it used to be dropped on this path), and
              // resolve split cases to Mixed + a packing note.
              const itemFields = await splitItemFields(item.selectedFlavorId ?? null, (item as any).splitFlavorId ?? null);
              await storage.addRetailSubscriptionItem({
                subscriptionId: newRetailSubscription.id,
                retailProductId: item.retailProductId,
                selectedFlavorId: itemFields.selectedFlavorId,
                notes: itemFields.notes,
                quantity: item.quantity,
              });
            }
            
            // Clear cart
            if (session.metadata.sessionId) {
              await storage.clearRetailCart(session.metadata.sessionId);
            }
            
            console.log(`[WEBHOOK] ✅ Created Stripe-managed retail subscription ${newRetailSubscription.id} for Stripe subscription ${stripeSubscription.id}`);
            break;
          }
          
          // Handle wholesale invoice payments
          if (session.metadata?.type === 'wholesale_invoice_payment' && session.metadata?.orderId) {
            const orderId = session.metadata.orderId;
            const paymentIntentId = session.payment_intent as string | undefined;

            // ACH: this event means "debit authorised", not "money received". Stripe
            // reports payment_status 'unpaid' while the transfer is in flight, and
            // settlement arrives later as payment_intent.succeeded. Record the attempt and
            // wait. Anything that IS instant reports 'paid' and settles right here.
            if (session.payment_status === 'paid') {
              await settleWholesaleInvoice(orderId, paymentIntentId);
            } else {
              await storage.updateWholesaleOrder(orderId, {
                paymentInitiatedAt: new Date(),
                paymentFailedAt: null,
                ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
              });
              console.log(`[WEBHOOK] ⏳ Wholesale invoice ${session.metadata.invoiceNumber}: bank payment authorised, awaiting settlement (status: ${session.payment_status})`);
            }
            break;
          }
          // Unconditional break: the `break` above is nested inside an `if`, so any
          // checkout.session that didn't match it used to FALL THROUGH into
          // invoice.payment_succeeded below and create a spurious duplicate order.
          break;
        }
        case 'invoice.payment_succeeded': {
          const invoice = event.data.object as any;
          
          // Only process subscription invoices (not one-time payments)
          const subscriptionId = invoice.subscription as string | null;
          if (!subscriptionId) {
            break;
          }
          
          // Skip the initial invoice (already handled by checkout.session.completed)
          if (invoice.billing_reason === 'subscription_create') {
            console.log(`[WEBHOOK] Skipping initial subscription invoice ${invoice.id}`);
            break;
          }
          
          console.log(`[WEBHOOK] Processing subscription renewal invoice ${invoice.id} for subscription ${subscriptionId}`);
          
          // Check for retail subscription
          const retailSubscription = await storage.getRetailSubscriptionByStripeId(subscriptionId);
          
          if (!retailSubscription) {
            console.error(`[WEBHOOK] No retail subscription found for Stripe ID ${subscriptionId}`);
            break;
          }
          
          // Handle retail subscription
          if (retailSubscription) {
            // Check BOTH lifecycle status and billing status. Checking only
            // billingStatus meant a cancelled or paused subscription still had
            // renewal orders auto-created from late/duplicate Stripe invoices.
            if (retailSubscription.status !== 'active' || retailSubscription.billingStatus !== 'active') {
              console.log(`[WEBHOOK] Retail subscription ${retailSubscription.id} is not active (status: ${retailSubscription.status}, billingStatus: ${retailSubscription.billingStatus}), skipping order creation`);
              break;
            }
            
            // Get retail subscription items
            const retailSubItems = await storage.getRetailSubscriptionItems(retailSubscription.id);
            
            if (retailSubItems.length === 0) {
              console.error(`[WEBHOOK] No items found for retail subscription ${retailSubscription.id}`);
              break;
            }
            
            // Create order for retail subscription
            try {
              await db.transaction(async (tx) => {
                // Check for existing order (idempotency)
                const existingOrders = await tx
                  .select({ id: retailOrders.id })
                  .from(retailOrders)
                  .where(eq(retailOrders.stripeInvoiceId, invoice.id))
                  .limit(1);
                
                if (existingOrders.length > 0) {
                  console.log(`[WEBHOOK] Order already exists for invoice ${invoice.id} - skipping creation (idempotent)`);
                  return;
                }
                
                // Generate order number
                const maxOrderResult = await tx
                  .select({ maxNumber: sql<string>`COALESCE(MAX(CAST(SUBSTRING(order_number FROM 4) AS INTEGER)), 0)` })
                  .from(retailOrders)
                  .where(sql`order_number ~ '^ORD[0-9]+$'`);
                
                const nextNumber = parseInt(maxOrderResult[0]?.maxNumber || '0') + 1;
                const orderNumber = `ORD${String(nextNumber).padStart(6, '0')}`;
                
                // Calculate total from retail subscription items
                let subtotal = 0;
                for (const item of retailSubItems) {
                  const basePrice = parseFloat(item.retailProduct.price);
                  const discountPercent = parseFloat(item.retailProduct.subscriptionDiscount || '10');
                  const discountedPrice = basePrice * (1 - discountPercent / 100);
                  subtotal += discountedPrice * item.quantity;
                }
                
                // Create retail order
                const [newOrder] = await tx.insert(retailOrders).values({
                  orderNumber,
                  userId: retailSubscription.userId,
                  customerName: retailSubscription.customerName,
                  customerEmail: retailSubscription.customerEmail,
                  customerPhone: retailSubscription.customerPhone || '',
                  status: 'pending',
                  subtotal: subtotal.toFixed(2),
                  taxAmount: '0.00',
                  totalAmount: subtotal.toFixed(2),
                  stripeInvoiceId: invoice.id,
                  isSubscriptionOrder: true,
                }).returning();
                
                // Create order items with retail products (no inventory deduction yet - retail products don't have stock tracking)
                for (const item of retailSubItems) {
                  const basePrice = parseFloat(item.retailProduct.price);
                  const discountPercent = parseFloat(item.retailProduct.subscriptionDiscount || '10');
                  const discountedPrice = basePrice * (1 - discountPercent / 100);
                  
                  // Map retail product to legacy product for order item storage
                  // This is a temporary solution until we fully migrate order items to use retail products
                  const { productId: legacyProductId } = await tx
                    .select({ productId: products.id })
                    .from(products)
                    .where(eq(products.name, `${item.retailProduct.flavor.name} ${item.retailProduct.unitType}`))
                    .limit(1)
                    .then(rows => rows[0] || { productId: item.retailProduct.id });
                  
                  await tx.insert(retailOrderItems).values({
                    orderId: newOrder.id,
                    productId: legacyProductId,
                    quantity: item.quantity,
                    unitPrice: discountedPrice.toFixed(2),
                  });
                }
                
                // Update subscription's next delivery date — advance from scheduled date to avoid drift
                const nextDate = nextPickupDateFromScheduled(
                  retailSubscription.nextDeliveryDate || new Date(),
                  retailSubscription.subscriptionFrequency
                );
                
                await tx
                  .update(retailSubscriptions)
                  .set({ nextDeliveryDate: nextDate })
                  .where(eq(retailSubscriptions.id, retailSubscription.id));
                
                console.log(`[WEBHOOK] ✅ Created retail subscription order ${orderNumber} for invoice ${invoice.id}`);
              });
            } catch (error) {
              console.error(`[WEBHOOK] Error creating retail subscription order for invoice ${invoice.id}:`, error);
              throw error;
            }
            
            break;
          }
          
          break;
        }
        case 'payment_method.attached': {
          // Staff emails for saved payment methods were retired (owner, 2026-08-31) —
          // the event stays acknowledged so Stripe doesn't record delivery failures.
          const pm = event.data.object as Stripe.PaymentMethod;
          console.log(`[WEBHOOK] Payment method attached (${pm.type}) — no notification by design`);
          break;
        }

        case 'payment_intent.succeeded': {
          const paymentIntent = event.data.object as Stripe.PaymentIntent;

          // Wholesale ACH settlement — this is the event that means the money actually
          // arrived, days after the customer authorised it at checkout.
          if (
            paymentIntent.metadata?.type === 'wholesale_invoice_payment' &&
            paymentIntent.metadata?.orderId
          ) {
            await settleWholesaleInvoice(paymentIntent.metadata.orderId, paymentIntent.id);
            break;
          }

          // Handle retail subscription payments — BOTH renewals and first orders.
          // Previously only renewals matched, so a signup charge that came back
          // `requires_action`/`processing` and later succeeded was never finalized:
          // the customer was charged and no order was ever created.
          if (
            paymentIntent.metadata?.type === 'retail_subscription_renewal' ||
            paymentIntent.metadata?.type === 'retail_subscription_first_order'
          ) {
            console.log(`[WEBHOOK] Processing successful retail subscription payment ${paymentIntent.id} (${paymentIntent.metadata.type})`);
            
            const { finalizeRetailSubscriptionCharge } = await import('./billing-cron');
            const success = await finalizeRetailSubscriptionCharge(paymentIntent.id);
            
            if (success) {
              console.log(`[WEBHOOK] ✅ Successfully finalized retail subscription charge for PaymentIntent ${paymentIntent.id}`);
            } else {
              // A paid charge with no order MUST NOT be acknowledged: throwing makes
              // this response non-2xx, so Stripe redelivers the event and finalize
              // (idempotent on the payment intent) gets another chance.
              throw new Error(`Finalize incomplete for ${paymentIntent.id} — asking Stripe to redeliver`);
            }
            break;
          }
          
          // An order staff placed and charged to the card on file. The request that
          // charged it makes the order itself; this is for the charge whose answer was
          // lost, or that succeeded while the server was down. Making the order is safe
          // to repeat, and a failure here throws, so Stripe sends the notice again.
          if (paymentIntent.metadata?.type === 'staff_retail_order') {
            const { finalizeStaffOrderCharge } = await import('./staff-order-charge');
            const attemptId = paymentIntent.metadata.attemptId;
            const order = attemptId ? await finalizeStaffOrderCharge(attemptId, paymentIntent.id) : null;
            if (!order) {
              await recordEvent({
                severity: 'alert',
                kind: 'staff-order.paid-no-order',
                message: `Payment ${paymentIntent.id} ($${(paymentIntent.amount / 100).toFixed(2)}) for an order placed by staff succeeded, but there is no record of the attempt to make the order from.`,
                detail: { paymentIntentId: paymentIntent.id, attemptId: attemptId ?? null, amount: paymentIntent.amount },
              });
            }
            break;
          }

          // Handle cart purchase payments
          if (paymentIntent.metadata?.type === 'cart_purchase') {
            const sessionId = paymentIntent.metadata.sessionId;
            // Post-transaction cart clearing must hit the cart's CURRENT session id
            // (see cartSessionId below) — default to the metadata id until the
            // checkout session row tells us better.
            let clearSessionId = sessionId;

            // Same per-intent lock as /api/checkout/customer-info (reviewer,
            // 2026-10-06): an in-flight re-price finishes — Stripe amount AND
            // snapshot — before this reads either. Taken BEFORE a connection is
            // held, so a waiting webhook never ties up the pool.
            const releaseIntent = await acquireIntentLock(paymentIntent.id);
            // Use transaction for atomic order creation. Acquiring the connection
            // is inside the lock's protection too (reviewer, 2026-10-06): a failed
            // connect must release the lock, or every retry of this payment would
            // wait on it until the process restarted.
            let client: PoolClient;
            try {
              client = await pool.connect();
            } catch (connectError) {
              releaseIntent();
              throw connectError;
            }
            try {
              await client.query('BEGIN');
              
              // Check for existing order (idempotency via unique constraint)
              const existingOrderResult = await client.query(
                'SELECT id FROM retail_orders WHERE stripe_payment_intent_id = $1 LIMIT 1',
                [paymentIntent.id]
              );
              
              if (existingOrderResult.rows.length === 0) {
                // 🔒 SECURITY: Lock checkout session to prevent race conditions
                const checkoutSessionResult = await client.query(
                  'SELECT * FROM retail_checkout_sessions WHERE payment_intent_id = $1 FOR UPDATE',
                  [paymentIntent.id]
                );
                
                let checkoutSession = checkoutSessionResult.rows[0];
                const attemptId = typeof paymentIntent.metadata?.attemptId === 'string' ? paymentIntent.metadata.attemptId : null;
                if (!checkoutSession && attemptId) {
                  // The paid intent isn't the one the snapshot names. The checkout page
                  // could create two intents for one checkout (Kester Limner, 2026-10-16):
                  // Stripe's form stayed on the first, the snapshot recorded the second,
                  // and this lookup found nothing — money taken, no order. The snapshot
                  // written by the SAME checkout attempt is this checkout: adopt it for
                  // the intent that actually paid. The browser session is no key for
                  // this — sessions span purchases, and a later checkout's snapshot
                  // carries another recipient and cart (reviewer, 2026-10-22). The
                  // amount check below still has to pass against the cart.
                  const byAttempt = await client.query(
                    `SELECT * FROM retail_checkout_sessions WHERE attempt_id = $1
                     ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
                    [attemptId]
                  );
                  checkoutSession = byAttempt.rows[0];
                  if (checkoutSession) {
                    await client.query(
                      'UPDATE retail_checkout_sessions SET payment_intent_id = $1 WHERE id = $2',
                      [paymentIntent.id, checkoutSession.id]
                    );
                    console.warn(`[WEBHOOK] Checkout snapshot ${checkoutSession.id} (attempt ${attemptId}) named ${checkoutSession.payment_intent_id}; adopting it for ${paymentIntent.id}, which is what was paid`);
                  }
                }
                if (!checkoutSession) {
                  // Nothing this intent can be tied to. Every snapshot and cart stays as
                  // it is — they are what staff repair from — and the alert names the
                  // candidates: a paid intent with no order is the worst state the shop
                  // can be in, and the server log alone let one sit unseen for six days.
                  console.error(`[WEBHOOK] No checkout session found for payment intent ${paymentIntent.id}`);
                  const candidates = sessionId
                    ? (await client.query(
                        `SELECT id, payment_intent_id, attempt_id, customer_name, customer_email, created_at
                         FROM retail_checkout_sessions WHERE session_id = $1 ORDER BY created_at DESC LIMIT 3`,
                        [sessionId]
                      )).rows
                    : [];
                  await client.query('COMMIT');
                  await recordEvent({
                    severity: 'alert',
                    kind: 'checkout.no-snapshot',
                    message: `Payment ${paymentIntent.id} ($${(paymentIntent.amount / 100).toFixed(2)}) succeeded but no checkout snapshot matches it — no order was created. Its cart and any snapshots for its session were left as they are.`,
                    detail: {
                      paymentIntentId: paymentIntent.id,
                      sessionId,
                      attemptId,
                      amount: paymentIntent.amount,
                      receiptEmail: paymentIntent.receipt_email ?? null,
                      candidateSnapshots: candidates,
                    },
                  });
                  break;
                }
                
                // (checkoutSession was resolved above: by the paid intent, or adopted by session.)

                // Read carts by the CHECKOUT SESSION's session id, not the one frozen
                // into PI metadata at intent creation: post-payment account creation
                // regenerates the session and migrateCartToSession re-keys the cart
                // and this snapshot row to the new id. The metadata id is then stale —
                // reading by it found an empty cart and the order was never created
                // whenever account creation beat the webhook (the Julia Parker race,
                // still live for fast webhooks until now).
                const cartSessionId = checkoutSession.session_id || sessionId;
                clearSessionId = cartSessionId;

                // 🔒 SECURITY: Lock cart rows to prevent concurrent modifications
                const cartItems = await storage.getCartItems(cartSessionId, client);
                const retailItems = await storage.getRetailCart(cartSessionId, client);
                
                // Cart must not be empty - fail if it is (prevents race conditions and tampering)
                if (cartItems.length === 0 && retailItems.length === 0) {
                  console.error(`[WEBHOOK] Cart is empty for session ${sessionId} - payment received but no items to fulfill`);
                  console.error(`[WEBHOOK] This may indicate a race condition or tampering attempt`);
                  throw new Error('Cart is empty - cannot verify or fulfill payment');
                }
                
                // 🔒 SECURITY: Recompute subtotal and deposit from locked cart items (don't trust client metadata)
                let recomputedSubtotalCents = 0;
                let recomputedDepositCents = 0; // Deposits are charged but NOT taxed
                // Each paid line's product and cost, for a code that names products (2026-12-07).
                const paidLines: CouponLine[] = [];

                // Add legacy cart items
                for (const item of cartItems) {
                  const pricing = await getProductPricing(item.productId);
                  if (!pricing) {
                    console.error(`[WEBHOOK] Product pricing ${item.productId} not found`);
                    throw new Error(`Product pricing not found - cannot verify payment`);
                  }
                  if (!pricing.retailPrice) {
                    console.error(`[WEBHOOK] Product ${item.productId} has no retail price`);
                    throw new Error(`Product missing price - cannot verify payment`);
                  }
                  const priceInCents = Math.round(parseFloat(pricing.retailPrice) * 100);
                  recomputedSubtotalCents += priceInCents * item.quantity;
                  paidLines.push({ productId: null, cents: priceInCents * item.quantity });
                }
                
                // Add retail v2 cart items at list price (a coupon code comes off the total below)
                for (const item of retailItems) {
                  if (!item.retailProduct) {
                    console.error(`[WEBHOOK] Cart item ${item.id} missing retail product data`);
                    throw new Error(`Cart item missing product data - cannot verify payment`);
                  }
                  if (!item.retailProduct.price) {
                    console.error(`[WEBHOOK] Retail product ${item.retailProductId} has no price`);
                    throw new Error(`Product missing price - cannot verify payment`);
                  }
                  const priceInCents = Math.round(parseFloat(item.retailProduct.price) * 100);
                  recomputedSubtotalCents += priceInCents * item.quantity;
                  paidLines.push({ productId: item.retailProductId, cents: priceInCents * item.quantity });

                  // Add deposits (only for ONE-TIME purchases, not subscriptions, and not taxed)
                  if (!item.isSubscription && item.retailProduct.deposit) {
                    const depositInDollars = parseFloat(item.retailProduct.deposit.toString());
                    if (isFinite(depositInDollars) && depositInDollars > 0) {
                      const depositInCents = Math.round(depositInDollars * 100);
                      recomputedDepositCents += depositInCents * item.quantity;
                    }
                  }
                }
                
                // 🔒 SECURITY: Use stored tax metadata from checkout session (not hardcoded rate)
                // This ensures we verify against the exact tax calculated at checkout time
                const storedTaxAmountCents = checkoutSession.tax_amount_cents || 0;
                const storedTaxRateBps = checkoutSession.tax_rate_bps || 1035;
                const isTaxExempt = checkoutSession.is_tax_exempt || false;
                const isShipped = checkoutSession.fulfillment_method === 'ship';
                const shippingCents: number = isShipped ? (checkoutSession.shipping_cents || 0) : 0;

                // A coupon code (owner, 2026-12-07), worked out again from the code's kind
                // and value as the snapshot holds them, against the cart being paid for. It
                // comes off the products before tax; deposits and shipping keep their price.
                const couponKind: string | null = checkoutSession.coupon_id ? (checkoutSession.coupon_kind ?? null) : null;
                const couponValue = couponKind ? Number(checkoutSession.coupon_value ?? 0) : 0;
                const couponProductIds: string[] | null = couponKind && Array.isArray(checkoutSession.coupon_product_ids) && checkoutSession.coupon_product_ids.length > 0
                  ? checkoutSession.coupon_product_ids
                  : null;
                const discountCents = couponKind
                  ? couponDiscountCents(couponKind, couponValue, couponEligibleCents(paidLines, couponProductIds))
                  : 0;

                // Calculate expected tax from stored rate for verification (tax on subtotal ONLY, not deposits)
                let recomputedTaxCents = 0;
                if (isShipped) {
                  // Shipped (owner, 2026-10-05): tax was computed server-side by
                  // destination (Stripe Tax) in the step that raised the intent, and
                  // stored on this row with the shipping charge — a flat rate would be
                  // wrong anywhere but Seattle, so the stored figure IS the check.
                  recomputedTaxCents = storedTaxAmountCents;
                } else if (!isTaxExempt && storedTaxRateBps > 0) {
                  const taxRate = storedTaxRateBps / 10000; // Convert basis points to decimal
                  recomputedTaxCents = Math.round((recomputedSubtotalCents - discountCents) * taxRate);
                }

                const recomputedTotalCents = recomputedSubtotalCents - discountCents + recomputedTaxCents + recomputedDepositCents + shippingCents;

                // 🔒 SECURITY: Verify Stripe amount matches recomputed total (subtotal - discount + tax + deposit + shipping)
                if (Math.abs(paymentIntent.amount - recomputedTotalCents) > 1) {
                  console.error(`[WEBHOOK] Payment amount verification FAILED!`);
                  console.error(`[WEBHOOK] Stripe charged: ${paymentIntent.amount} cents`);
                  console.error(`[WEBHOOK] Recomputed total: ${recomputedTotalCents} cents (subtotal: ${recomputedSubtotalCents}, discount: ${discountCents}, tax: ${recomputedTaxCents}, deposit: ${recomputedDepositCents})`);
                  console.error(`[WEBHOOK] Stored tax from checkout: ${storedTaxAmountCents} cents at ${storedTaxRateBps} bps, exempt: ${isTaxExempt}`);
                  console.error(`[WEBHOOK] This may indicate a tampering attempt or pricing mismatch`);
                  throw new Error('Payment amount verification failed - amount mismatch');
                }
                
                // The code may have been deleted while this customer was paying (review,
                // 2026-12-07): the order still records the code, its terms and the discount,
                // just without the link to a row that's gone, so the insert can't fail on it.
                // FOR KEY SHARE holds a code that's still there until this order commits.
                const couponRowId: string | null = couponKind && checkoutSession.coupon_id
                  && (await client.query('SELECT 1 FROM retail_coupons WHERE id = $1 FOR KEY SHARE', [checkoutSession.coupon_id])).rowCount
                  ? checkoutSession.coupon_id
                  : null;

                // Generate order number with row-level locking to prevent race conditions
                const orderNumber = await storage.generateNextOrderNumber(client);
                
                // Determine if this is a subscription order
                const isSubscriptionOrder = cartItems.some(item => item.isSubscription) || 
                                            retailItems.some(item => item.isSubscription);
                
                // Create retail order using verified amounts. A shipped order lands on
                // its Monday ship day (pickup_date doubles as the scheduled day) with
                // the destination and the frozen quote the labels will be bought from.
                const orderResult = await client.query(
                  `INSERT INTO retail_orders (
                    order_number, user_id, customer_name, customer_email, customer_phone,
                    status, subtotal, tax_amount, deposit_amount, total_amount, stripe_payment_intent_id, is_subscription_order, notes,
                    fulfillment_method, ship_name, ship_address1, ship_address2, ship_city, ship_state, ship_zip, ship_phone,
                    shipping_amount, shipping_quote, pickup_date, stripe_tax_calculation_id,
                    coupon_id, coupon_code, coupon_kind, coupon_value, discount_amount, coupon_product_ids
                  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31) RETURNING id`,
                  [
                    orderNumber,
                    checkoutSession.user_id,
                    checkoutSession.customer_name,
                    checkoutSession.customer_email,
                    checkoutSession.customer_phone,
                    'pending',
                    (recomputedSubtotalCents / 100).toFixed(2),
                    (recomputedTaxCents / 100).toFixed(2),
                    (recomputedDepositCents / 100).toFixed(2),
                    (recomputedTotalCents / 100).toFixed(2),
                    paymentIntent.id,
                    isSubscriptionOrder,
                    checkoutSession.notes || null,
                    isShipped ? 'ship' : 'pickup',
                    isShipped ? checkoutSession.ship_name : null,
                    isShipped ? checkoutSession.ship_address1 : null,
                    isShipped ? checkoutSession.ship_address2 : null,
                    isShipped ? checkoutSession.ship_city : null,
                    isShipped ? checkoutSession.ship_state : null,
                    isShipped ? checkoutSession.ship_zip : null,
                    isShipped ? checkoutSession.ship_phone : null,
                    (shippingCents / 100).toFixed(2),
                    isShipped && checkoutSession.shipping_quote ? JSON.stringify(checkoutSession.shipping_quote) : null,
                    // The quote's ISO string, not the Date pg parsed from ship_date: this
                    // table's timestamps are naive UTC (drizzle writes toISOString()), and a
                    // Date param here would be serialised in server-local time — 7 hours
                    // early, which filed the order under the PREVIOUS board week.
                    isShipped ? ((checkoutSession.shipping_quote as ShippingQuote | null)?.shipDate ?? null) : null,
                    isShipped ? (checkoutSession.stripe_tax_calculation_id ?? null) : null,
                    couponRowId,
                    couponKind ? checkoutSession.coupon_code : null,
                    couponKind,
                    couponKind ? couponValue.toFixed(2) : null,
                    (discountCents / 100).toFixed(2),
                    couponProductIds,
                  ]
                );

                const orderId = orderResult.rows[0].id;

                // Register the Stripe Tax calculation as a transaction so the sale
                // shows in Stripe's tax reports (best effort, after the order exists).
                if (isShipped && checkoutSession.stripe_tax_calculation_id) {
                  commitStripeTaxTransaction(stripe, checkoutSession.stripe_tax_calculation_id, orderNumber)
                    .then(async (txId) => { if (txId) await db.update(retailOrders).set({ stripeTaxTransactionId: txId }).where(eq(retailOrders.id, orderId)); })
                    .catch((e) => console.warn(`[WEBHOOK] tax transaction for ${orderNumber}: ${e?.message ?? e}`));
                }
                const shippingForEmail = isShipped ? {
                  amount: shippingCents / 100,
                  name: checkoutSession.ship_name ?? checkoutSession.customer_name,
                  addressLines: [
                    [checkoutSession.ship_address1, checkoutSession.ship_address2].filter(Boolean).join(', '),
                    `${checkoutSession.ship_city}, ${checkoutSession.ship_state} ${checkoutSession.ship_zip}`,
                  ],
                  shipDate: checkoutSession.ship_date ? formatShipDate(checkoutSession.ship_date) : 'Monday',
                  service: (() => { const q = checkoutSession.shipping_quote as ShippingQuote | null; const b = q?.boxes?.[0]; return b ? `${b.carrier} ${b.service}` : 'carrier'; })(),
                } : undefined;
                
                // Create legacy order items
                for (const item of cartItems) {
                  const pricing = await getProductPricing(item.productId);
                  if (pricing) {
                    await client.query(
                      'INSERT INTO retail_order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4)',
                      [orderId, item.productId, item.quantity, pricing.retailPrice]
                    );
                  }
                }
                
                // Create retail v2 order items
                for (const item of retailItems) {
                  if (!item.retailProduct) continue;
                  
                  // Calculate price with subscription discount if applicable
                  let unitPrice = parseFloat(item.retailProduct.price);
                  if (item.isSubscription && item.retailProduct.subscriptionDiscount != null) {
                    const discountPercent = parseFloat(item.retailProduct.subscriptionDiscount.toString());
                    if (isFinite(discountPercent) && discountPercent > 0) {
                      unitPrice = unitPrice * (1 - discountPercent / 100);
                    }
                  }
                  
                  // Carry the chosen flavor onto the order item (it used to be dropped
                  // here, leaving one-time variety packs flavorless on the board), and
                  // resolve split cases to Mixed + a packing note.
                  const itemFields = await splitItemFields(item.selectedFlavorId ?? null, (item as any).splitFlavorId ?? null);
                  // Deposit AS CHARGED at checkout (one-time purchases only — the
                  // session charges none on subscriptions), so a later edit never
                  // re-prices it from the catalogue.
                  const depositEach = !item.isSubscription && item.retailProduct.deposit
                    ? Number(item.retailProduct.deposit).toFixed(2)
                    : '0.00';
                  await client.query(
                    'INSERT INTO retail_order_items_v2 (order_id, retail_product_id, selected_flavor_id, quantity, unit_price, deposit_each, notes) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                    [orderId, item.retailProductId, itemFields.selectedFlavorId, item.quantity, unitPrice.toFixed(2), depositEach, itemFields.notes]
                  );
                }
                
                // Delete checkout session (mark as consumed)
                await client.query('DELETE FROM retail_checkout_sessions WHERE id = $1', [checkoutSession.id]);
                
                console.log(`[WEBHOOK] Created retail order ${orderNumber} for payment intent ${paymentIntent.id}`);
                
                // Send order confirmation email (non-blocking)
                const { sendOrderReceiptEmail } = await import('./email');
                const orderItems = [];
                
                // Collect legacy cart items for email
                for (const item of cartItems) {
                  const product = await storage.getProduct(item.productId);
                  const pricing = await getProductPricing(item.productId);
                  if (product && pricing) {
                    orderItems.push({
                      productName: product.name,
                      quantity: item.quantity,
                      unitPrice: pricing.retailPrice || '0.00',
                    });
                  }
                }
                
                // Collect retail v2 cart items for email. Multi-flavor lines resolve
                // the chosen flavor(s) — the old flavor-only guard silently dropped
                // variety packs and splits from the receipt entirely.
                for (const item of retailItems) {
                  if (!item.retailProduct) continue;
                  let unitPrice = parseFloat(item.retailProduct.price);
                  if (item.isSubscription && item.retailProduct.subscriptionDiscount != null) {
                    const discountPercent = parseFloat(item.retailProduct.subscriptionDiscount.toString());
                    if (isFinite(discountPercent) && discountPercent > 0) {
                      unitPrice = unitPrice * (1 - discountPercent / 100);
                    }
                  }
                  const flavorList: any[] = (item.retailProduct as any).flavors ?? [];
                  const chosen = item.selectedFlavorId ? flavorList.find((f: any) => f.id === item.selectedFlavorId) : null;
                  const splitPick = (item as any).splitFlavorId ? flavorList.find((f: any) => f.id === (item as any).splitFlavorId) : null;
                  const flavorLabel = splitPick && chosen
                    ? `${chosen.name} / ${splitPick.name}`
                    : chosen?.name ?? item.retailProduct.flavor?.name ?? item.retailProduct.productName;
                  const productName = flavorLabel
                    ? `${flavorLabel} - ${item.retailProduct.unitDescription}`
                    : item.retailProduct.unitDescription;
                  orderItems.push({
                    productName,
                    quantity: item.quantity,
                    unitPrice: unitPrice.toFixed(2),
                  });
                }
                
                sendOrderReceiptEmail({
                  customerEmail: checkoutSession.customer_email,
                  customerName: checkoutSession.customer_name,
                  orderNumber,
                  orderItems,
                  subtotal: recomputedSubtotalCents / 100,
                  discount: discountCents > 0 ? { code: checkoutSession.coupon_code, amount: discountCents / 100 } : undefined,
                  taxAmount: recomputedTaxCents > 0 ? recomputedTaxCents / 100 : undefined,
                  depositAmount: recomputedDepositCents > 0 ? recomputedDepositCents / 100 : undefined,
                  total: recomputedTotalCents / 100,
                  orderType: isSubscriptionOrder ? 'subscription' : 'one-time',
                  shipping: shippingForEmail,
                }).catch(emailError => {
                  console.error(`[WEBHOOK] Failed to send order receipt email for ${orderNumber}:`, emailError);
                  // Don't fail the webhook if email fails
                });
                
                // Send admin notification for retail order (non-blocking)
                storage.getNotificationEmails().then(async (adminEmails) => {
                  if (adminEmails.length > 0) {
                    await sendRetailOrderAdminNotification({
                      adminEmails,
                      customerName: checkoutSession.customer_name,
                      customerEmail: checkoutSession.customer_email,
                      orderNumber,
                      orderDate: new Date(),
                      orderItems,
                      subtotal: recomputedSubtotalCents / 100,
                      discount: discountCents > 0 ? { code: checkoutSession.coupon_code, amount: discountCents / 100 } : undefined,
                      taxAmount: recomputedTaxCents > 0 ? recomputedTaxCents / 100 : undefined,
                      depositAmount: recomputedDepositCents > 0 ? recomputedDepositCents / 100 : undefined,
                      total: recomputedTotalCents / 100,
                      orderType: isSubscriptionOrder ? 'subscription' : 'one-time',
                    });
                  }
                }).catch(emailError => {
                  console.error(`[WEBHOOK] Failed to send admin notification for ${orderNumber}:`, emailError);
                });
              } else {
                console.log(`[WEBHOOK] Order already exists for payment intent ${paymentIntent.id} - skipping creation (idempotent)`);
              }
              
              await client.query('COMMIT');
            } catch (error: any) {
              await client.query('ROLLBACK');
              console.error(`[WEBHOOK] Error creating retail order for payment intent ${paymentIntent.id}:`, error);
              // Durable recovery path for MONEY-TAKEN-NO-ORDER: Stripe will retry
              // this event, but if the failure is deterministic (cart drift, price
              // change, verification mismatch) every retry fails the same way and
              // after ~3 days the event dies silently. Tell a human once per
              // process so the payment can be reconciled by hand — the exact
              // procedure used for the Sept incidents.
              if (!notifiedOrderFailures.has(paymentIntent.id)) {
                // Claim the slot up front (concurrent redeliveries), but RELEASE it
                // if the email itself fails — otherwise a transient mail outage
                // permanently suppressed the alert while Stripe kept redelivering.
                notifiedOrderFailures.add(paymentIntent.id);
                import('./email').then(({ sendStaffPaymentFailureNotification }) =>
                  sendStaffPaymentFailureNotification({
                    customerEmail: paymentIntent.receipt_email || '(see Stripe)',
                    customerName: `PAID BUT NO ORDER — payment ${paymentIntent.id}`,
                    subscriptionItems: [{ productName: `Webhook order creation failing: ${error?.message ?? 'unknown error'}`, quantity: 1 }],
                    amount: paymentIntent.amount / 100,
                    errorMessage: `payment_intent ${paymentIntent.id} charged $${(paymentIntent.amount / 100).toFixed(2)} but order creation failed. Stripe retries for ~3 days; if this keeps failing, create the order manually from the checkout snapshot.`,
                  })
                ).catch(e => {
                  notifiedOrderFailures.delete(paymentIntent.id);
                  console.error('[WEBHOOK] Failed to send paid-no-order alert (will retry on next redelivery):', e);
                });
              }
              throw error;
            } finally {
              client.release();
              releaseIntent();
            }

            // Always clear both carts (outside transaction)
            if (clearSessionId) {
              await storage.clearCart(clearSessionId);
              await storage.clearRetailCart(clearSessionId);
              console.log(`[WEBHOOK] Cleared carts for session ${clearSessionId} after successful payment`);
            }
          }
          break;
        }

        // ---- Failure / lifecycle events ----
        // Without these, declines discovered asynchronously, chargebacks, and
        // Stripe-side cancellations never reached local state: a subscription could
        // look perfectly healthy while its payments were failing.

        case 'payment_intent.payment_failed': {
          const paymentIntent = event.data.object as Stripe.PaymentIntent;

          // A wholesale ACH debit can be returned DAYS after the customer authorised it —
          // insufficient funds, closed account, revoked mandate. Clear the "processing"
          // state so the invoice shows as unpaid again and can be retried, and tell
          // someone, because nobody is watching the checkout page by then.
          if (
            paymentIntent.metadata?.type === 'wholesale_invoice_payment' &&
            paymentIntent.metadata?.orderId
          ) {
            const failure = paymentIntent.last_payment_error?.message || 'Bank payment failed';
            const wsOrder = await storage.getWholesaleOrder(paymentIntent.metadata.orderId);
            // The failed intent is named, so a later look at the invoice can tell this
            // attempt's failure from an earlier one's (review, 2026-10-07).
            await storage.updateWholesaleOrder(paymentIntent.metadata.orderId, {
              paymentInitiatedAt: null,
              paymentFailedAt: new Date(),
              stripePaymentIntentId: paymentIntent.id,
            });
            console.error(`[WEBHOOK] 🚨 Wholesale ACH payment FAILED for invoice ${wsOrder?.invoiceNumber ?? paymentIntent.metadata.orderId}: ${failure}`);

            try {
              const adminEmails = await storage.getNotificationEmails();
              const wsCustomer = wsOrder ? await storage.getWholesaleCustomer(wsOrder.customerId) : null;
              if (adminEmails.length > 0 && wsOrder) {
                const failLoc = wsOrder.locationId ? await storage.getWholesaleLocation(wsOrder.locationId) : null;
                await sendWholesalePaymentFailedNotification({
                  adminEmails,
                  businessName: failLoc?.locationName && failLoc.locationName !== 'Main Location'
                    ? `${wsCustomer?.businessName ?? 'Wholesale customer'} — ${failLoc.locationName}`
                    : (wsCustomer?.businessName ?? 'Wholesale customer'),
                  invoiceNumber: wsOrder.invoiceNumber,
                  amount: Number(wsOrder.totalAmount),
                  reason: failure,
                });
              }
            } catch (emailError: any) {
              console.error('[WEBHOOK] Failed to notify staff of ACH failure:', emailError.message);
            }
            break;
          }

          const subId = paymentIntent.metadata?.retailSubscriptionId;
          if (!subId) break;

          const failureMessage =
            paymentIntent.last_payment_error?.message || 'Payment failed';
          console.warn(`[WEBHOOK] ⚠️ Payment failed for retail subscription ${subId}: ${failureMessage}`);

          // Record the failure WITHOUT stomping retry state: the cron already saw a
          // synchronous decline and set billingStatus back to 'active' with a retry
          // scheduled — and the retry query only selects 'active', so overwriting it
          // here silently killed every scheduled retry. Only the async states
          // (awaiting_auth / awaiting_confirmation), where the cron never saw the
          // outcome, transition to payment_failed from this event.
          await db
            .update(retailSubscriptions)
            .set({
              billingStatus: sql`CASE WHEN ${retailSubscriptions.billingStatus} IN ('awaiting_auth', 'awaiting_confirmation') THEN 'payment_failed' ELSE ${retailSubscriptions.billingStatus} END`,
              lastPaymentIntentId: paymentIntent.id,
              // Release any lock so the retry path can pick it up again.
              processingLock: false,
              processingLockedAt: null,
            })
            .where(eq(retailSubscriptions.id, subId));
          break;
        }

        case 'invoice.payment_failed': {
          const invoice = event.data.object as any;
          const stripeSubId = invoice.subscription as string | null;
          if (!stripeSubId) break;

          console.warn(`[WEBHOOK] ⚠️ Invoice payment failed for Stripe subscription ${stripeSubId}`);
          await db
            .update(retailSubscriptions)
            .set({ billingStatus: 'payment_failed' })
            .where(eq(retailSubscriptions.stripeSubscriptionId, stripeSubId));
          break;
        }

        case 'charge.dispute.created': {
          const dispute = event.data.object as any;
          const disputedPaymentIntentId = dispute.payment_intent as string | null;
          console.error(`[WEBHOOK] 🚨 CHARGEBACK opened on PaymentIntent ${disputedPaymentIntentId} (amount ${dispute.amount}, reason: ${dispute.reason})`);

          if (disputedPaymentIntentId) {
            // Flag the order so staff can see it, and pause the subscription so we
            // don't keep charging a customer who is actively disputing.
            const [disputedOrder] = await db
              .select()
              .from(retailOrders)
              .where(eq(retailOrders.stripePaymentIntentId, disputedPaymentIntentId))
              .limit(1);

            if (disputedOrder) {
              await db
                .update(retailOrders)
                .set({ notes: `${disputedOrder.notes ? disputedOrder.notes + ' | ' : ''}DISPUTED: ${dispute.reason}` })
                .where(eq(retailOrders.id, disputedOrder.id));

              if (disputedOrder.userId) {
                await db
                  .update(retailSubscriptions)
                  .set({ status: 'paused', billingStatus: 'disputed' })
                  .where(
                    and(
                      eq(retailSubscriptions.userId, disputedOrder.userId),
                      eq(retailSubscriptions.status, 'active')
                    )
                  );
                console.warn(`[WEBHOOK] Paused active subscriptions for user ${disputedOrder.userId} pending dispute resolution`);
              }
            }
          }
          break;
        }

        case 'refund.created': {
          // A refund made outside the app (the Stripe dashboard, or anything else with
          // the account's key) is recorded on its order and emailed to the customer.
          // The app's own refunds carry metadata and are skipped (server/refund-notices.ts),
          // unless Stripe has failed one already: see refund.failed below. A cancellation's
          // own refund is put on its order's record here if the cancel route hasn't done it
          // (2026-12-22, server/refund-failures.ts): nobody is emailed for that.
          const refund = event.data.object as Stripe.Refund;
          const { recordOutsideRefund } = await import('./refund-notices');
          await recordOutsideRefund(refund);
          const { followUpAppRefund } = await import('./refund-failures');
          await followUpAppRefund(refund);
          break;
        }

        // A refund made outside the app that was pending has gone through, failed or been
        // canceled (review, 2026-12-07). Needs refund.updated (and refund.failed) on the
        // webhook endpoint in Stripe.
        //
        // One of the app's own that Stripe failed or canceled after accepting it (a closed
        // card, a short Stripe balance) is followed up too (2026-12-10): the order is put
        // back as it stood, noted, and staff are alerted (server/refund-failures.ts). Each
        // of the two looks only at its own kind of refund, so both are asked.
        //
        // One of the app's own that Stripe is holding as pending on a short balance is said
        // in Site Events from there as well, and again when it goes through (2026-12-22,
        // server/refund-pending.ts).
        case 'refund.updated':
        case 'refund.failed': {
          const refund = event.data.object as Stripe.Refund;
          const { updateOutsideRefund } = await import('./refund-notices');
          await updateOutsideRefund(refund);
          const { followUpAppRefund } = await import('./refund-failures');
          await followUpAppRefund(refund);
          break;
        }

        case 'customer.subscription.deleted': {
          const stripeSub = event.data.object as any;
          console.log(`[WEBHOOK] Stripe subscription ${stripeSub.id} was cancelled at the source — syncing local state`);
          await db
            .update(retailSubscriptions)
            .set({ status: 'cancelled', cancelledAt: new Date() })
            .where(eq(retailSubscriptions.stripeSubscriptionId, stripeSub.id));
          break;
        }
      }

      res.json({ received: true });
    } catch (error: any) {
      console.error("Webhook error:", error);
      void recordEvent({ severity: 'alert', kind: 'stripe.webhook_error', message: `Stripe webhook handler failed: ${error.message}`, detail: { eventType: (req as any).stripeEventType ?? null } });
      res.status(400).send(`Webhook Error: ${error.message}`);
    }
  });

  app.get("/api/my-subscriptions", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      
      // Fetch retail subscriptions
      const retailSubs = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.userId, userId));

      if (retailSubs.length === 0) {
        return res.json([]);
      }

      const subIds = retailSubs.map(s => s.id);

      // Batch-fetch all items for all subscriptions (avoids N+1)
      const allItems = subIds.length > 0
        ? await db
            .select()
            .from(retailSubscriptionItems)
            .where(inArray(retailSubscriptionItems.subscriptionId, subIds))
        : [];

      // Batch-fetch all referenced retail products and flavors
      const productIds = Array.from(new Set(allItems.map(i => i.retailProductId)));
      const flavorIds = Array.from(new Set(allItems.map(i => i.selectedFlavorId).filter((id): id is string => !!id)));

      const allProducts = productIds.length > 0
        ? await db.select().from(retailProducts).where(inArray(retailProducts.id, productIds))
        : [];
      const allFlavors = flavorIds.length > 0
        ? await db.select().from(flavors).where(inArray(flavors.id, flavorIds))
        : [];

      const productMap = new Map(allProducts.map(p => [p.id, p]));
      const flavorMap = new Map(allFlavors.map(f => [f.id, f]));

      // Group items by subscription and enrich
      // Keep in step with billing-cron's resolveUnitPrice(): prefer the price locked
      // in at signup, fall back to the current discounted price for legacy rows.
      const SUBSCRIPTION_TAX_RATE = 0.1035;
      const unitPriceFor = (item: any, product: any): number => {
        if (item.unitPriceAtSignup != null) {
          const locked = parseFloat(String(item.unitPriceAtSignup));
          if (Number.isFinite(locked)) return locked;
        }
        if (!product) return 0;
        const base = parseFloat(product.price);
        const discount = product.subscriptionDiscount ? Number(product.subscriptionDiscount) : 0;
        return base * (1 - discount / 100);
      };

      const subscriptionsWithItems = retailSubs.map(sub => {
        const items = allItems
          .filter(item => item.subscriptionId === sub.id)
          .map(item => {
            const product = productMap.get(item.retailProductId) || null;
            const unitPrice = unitPriceFor(item, product);
            return {
              ...item,
              retailProduct: product,
              flavor: item.selectedFlavorId ? flavorMap.get(item.selectedFlavorId) || null : null,
              // Per-line price so the UI can show a breakdown instead of bare names
              unitPrice: unitPrice.toFixed(2),
              lineTotal: (unitPrice * item.quantity).toFixed(2),
            };
          });

        // What this customer will actually be charged next, computed the same way
        // billing does — so the number on screen matches the card statement.
        const subtotal = items.reduce((sum, i) => sum + parseFloat(i.lineTotal), 0);
        const taxAmount = subtotal * SUBSCRIPTION_TAX_RATE;

        return {
          ...sub,
          items,
          estimatedNextCharge: {
            subtotal: subtotal.toFixed(2),
            taxAmount: taxAmount.toFixed(2),
            total: (subtotal + taxAmount).toFixed(2),
          },
        };
      });

      res.json(subscriptionsWithItems);
    } catch (error: any) {
      console.error('[ERROR] Failed to fetch user subscriptions:', error);
      res.status(500).json({ message: "Error fetching user subscriptions: " + error.message });
    }
  });

  app.get("/api/my-orders", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const ordersWithDetails = await storage.getRetailOrdersWithDetailsByUserId(userId);
      // A delivery's notes for the driver are the brewery's, not the customer's.
      res.json(ordersWithDetails.map((o) => ({ ...o, order: withoutDeliveryRecord(o.order) })));
    } catch (error: any) {
      console.error('[ERROR] Failed to fetch user orders:', error);
      res.status(500).json({ message: "Error fetching orders: " + error.message });
    }
  });

  // Reorder (My Account): a past order's lines back in the cart as one-time
  // purchases. Orders from the current shop keep their lines in
  // retail_order_items_v2 (retail product + chosen flavor; a split case files
  // under Mixed with a "Split: 6 A / 6 B" note, see splitItemFields); the
  // legacy retail_order_items path stays for older orders. Every line goes
  // through the same checks as adding it to the cart by hand
  // (checkRetailCartLine), so nothing switched off or sold out goes back in.
  // What the cart can't take as ordered is never swapped for something else:
  // the customer is told what was left out (review, 2026-09-23).
  app.post("/api/orders/:id/reorder", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const orderId = req.params.id;
      const sessionId = req.sessionID || "guest";

      const order = await storage.getRetailOrder(orderId);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
      if (order.userId !== userId) {
        return res.status(403).json({ message: "Unauthorized" });
      }

      let itemsAdded = 0;
      // Past lines that didn't go back in, named for the customer's toast.
      const unavailable: string[] = [];
      const soldOut: string[] = [];
      const pickAgain: string[] = [];
      const productCache = new Map<string, RetailProductForCart | undefined>();
      const getProduct = async (id: string) => {
        if (!productCache.has(id)) productCache.set(id, await storage.getRetailProduct(id));
        return productCache.get(id);
      };

      type Refusal = { kind: 'unavailable' | 'sold-out' | 'invalid' | 'missing'; label: string };
      // One line into the cart if the shop would take it by hand; else why not.
      const tryAdd = async (retailProductId: string, selectedFlavorId: string | null, splitFlavorId: string | null, quantity: number): Promise<Refusal | null> => {
        const product = await getProduct(retailProductId);
        if (!product) return { kind: 'missing', label: 'An item' };
        const check = await checkRetailCartLine(product, selectedFlavorId, splitFlavorId, { quantity, sessionId });
        if (!check.ok) return { kind: check.kind, label: check.label };
        await storage.addRetailProductToCart({
          sessionId,
          retailProductId,
          selectedFlavorId,
          splitFlavorId,
          quantity,
          isSubscription: false,
          subscriptionFrequency: null,
        });
        itemsAdded++;
        return null;
      };
      // Where a refused line is named: sold-out bottles on their own (they may
      // come back); a custom mix the cart can't take as asked, under "pick the
      // flavors again"; everything else, no longer available. `name` is the line
      // as the customer knew it.
      const refuse = (r: Refusal, name?: string, invalidMeansPickAgain = false) => {
        if (r.kind === 'sold-out') soldOut.push(r.label);
        else if (r.kind === 'invalid' && invalidMeansPickAgain && name) pickAgain.push(name);
        else unavailable.push(name ?? r.label);
      };

      // Today's catalogue, for lines on products that have since been retired.
      const liveProducts = await db
        .select({
          id: retailProducts.id,
          productType: retailProducts.productType,
          flavorId: retailProducts.flavorId,
          container: retailProducts.container,
          unitDescription: retailProducts.unitDescription,
        })
        .from(retailProducts)
        .where(eq(retailProducts.isActive, true));
      const liveFlavorLinks = liveProducts.length > 0
        ? await db
            .select({ productId: retailProductFlavors.retailProductId, flavorId: retailProductFlavors.flavorId })
            .from(retailProductFlavors)
            .where(inArray(retailProductFlavors.retailProductId, liveProducts.map((p) => p.id)))
        : [];
      const sameUnit = (a: string | null | undefined, b: string | null | undefined) =>
        (a ?? '').toLowerCase().replace(/\s+/g, '') === (b ?? '').toLowerCase().replace(/\s+/g, '');
      // Today's product for a flavor in a package (container). The case
      // consolidation (2026-09-03, scripts/activate-case-product.mjs) switched the
      // per-flavor bottle products off and moved subscriptions and carts to one
      // multi-flavor product with the old product's flavor selected; order
      // history kept the old ids, so a reorder makes the same move. An active
      // single-flavor product for the flavor wins, else a multi-flavor one that
      // offers it; the unit description settles a tie; still ambiguous → null,
      // and the line is refused rather than guessed.
      const currentProductFor = (flavorId: string | null | undefined, container: string | null | undefined, unitDescription?: string | null) => {
        if (!flavorId || !container) return null;
        const pick = <T extends { unitDescription: string }>(candidates: T[]): T | null => {
          const narrowed = candidates.length > 1 ? candidates.filter((c) => sameUnit(c.unitDescription, unitDescription)) : candidates;
          return narrowed.length === 1 ? narrowed[0] : null;
        };
        const single = pick(liveProducts.filter((p) => p.productType === 'single-flavor' && p.container === container && p.flavorId === flavorId));
        if (single) return { retailProductId: single.id, selectedFlavorId: null as string | null };
        const multi = pick(liveProducts.filter((p) => p.productType === 'multi-flavor' && p.container === container
          && liveFlavorLinks.some((l) => l.productId === p.id && l.flavorId === flavorId)));
        return multi ? { retailProductId: multi.id, selectedFlavorId: flavorId as string | null } : null;
      };

      // Orders from the current shop.
      const lines = await db
        .select({
          retailProductId: retailOrderItemsV2.retailProductId,
          selectedFlavorId: retailOrderItemsV2.selectedFlavorId,
          quantity: retailOrderItemsV2.quantity,
          notes: retailOrderItemsV2.notes,
        })
        .from(retailOrderItemsV2)
        .where(eq(retailOrderItemsV2.orderId, orderId));
      if (lines.length > 0) {
        // Every flavor, switched-off ones included, so the names in a note resolve
        // (and a switched-off one is refused by name rather than lost). A name
        // matches exactly, else as the start of exactly one flavor's name (three
        // letters or more: "HUM" is Hummingbrew); between flavors sharing it, the
        // active one; still ambiguous → no match.
        const allFlavors = await db.select({ id: flavors.id, name: flavors.name, isActive: flavors.isActive }).from(flavors);
        const mixedId = allFlavors.find((f) => f.name === 'Mixed')?.id ?? null;
        const resolveFlavor = (text: string) => {
          const key = text.trim().toLowerCase();
          const exact = allFlavors.filter((f) => f.name.trim().toLowerCase() === key);
          const found = exact.length > 0 ? exact
            : key.length >= 3 ? allFlavors.filter((f) => f.name.trim().toLowerCase().startsWith(key)) : [];
          const active = found.filter((f) => f.isActive);
          const candidates = found.length > 1 && active.length > 0 ? active : found;
          return candidates.length === 1 ? candidates[0] : null;
        };
        // A custom Mixed case the cart can hold exactly: one flavor for the whole
        // case, or two flavors half and half (a split case). Anything else is not
        // restored.
        const restoreMix = (note: string): { selectedFlavorId: string; splitFlavorId: string | null } | null => {
          const parts = parseMixNote(note);
          if (!parts) return null;
          const found = parts.map((p) => resolveFlavor(p.flavor));
          if (found.some((f) => !f || f.id === mixedId)) return null;
          const [a, b] = found as Array<{ id: string }>;
          if (parts.length === 1 && parts[0].count === CASE_SIZE) return { selectedFlavorId: a.id, splitFlavorId: null };
          if (parts.length === 2 && parts[0].count === parts[1].count && parts[0].count * 2 === CASE_SIZE && a.id !== b.id) {
            return { selectedFlavorId: a.id, splitFlavorId: b.id };
          }
          return null;
        };

        for (const line of lines) {
          // A line on a retired product moves to today's product for the same
          // flavor and package, its flavor carried forward.
          let retailProductId = line.retailProductId;
          let selectedFlavorId = line.selectedFlavorId ?? null;
          const original = await getProduct(line.retailProductId) as any;
          if (original && original.isActive === false) {
            const current = currentProductFor(selectedFlavorId ?? original.flavorId, original.container, original.unitDescription);
            if (current) {
              retailProductId = current.retailProductId;
              selectedFlavorId = current.selectedFlavorId;
            }
          }
          const product = await getProduct(retailProductId) as any;
          const isMixed = !!mixedId && (selectedFlavorId ?? product?.flavorId) === mixedId;
          const note = line.notes?.trim() ?? '';

          if (/^Split:/i.test(note)) {
            // A split case goes back in as its two flavors, the way the shop takes
            // it, but only as the shop's split: half and half. The note carries the
            // counts, and staff can type others ("Split: 8 Bonfire / 4 Mist") the
            // cart can't hold; those are left for the customer to choose (review,
            // 2026-09-23), never evened out.
            const body = note.replace(/^Split:\s*/i, '');
            const parts = parseMixNote(body);
            if (!parts || parts.length !== 2 || parts[0].count !== parts[1].count || parts[0].count * 2 !== CASE_SIZE) {
              pickAgain.push(`${body} split case`);
              continue;
            }
            const [a, b] = parts.map((p) => resolveFlavor(p.flavor));
            const name = `${parts[0].flavor} / ${parts[1].flavor} split case`;
            if (!a || !b) {
              unavailable.push(name);
              continue;
            }
            // Two different regular flavors; Mixed is never half of a split.
            if (a.id === b.id || a.id === mixedId || b.id === mixedId) {
              pickAgain.push(name);
              continue;
            }
            const refused = await tryAdd(retailProductId, a.id, b.id, line.quantity);
            if (refused) refuse(refused, name);
          } else if (isMixed && note) {
            // A Mixed case whose packing note says what's in it: restored exactly
            // when the cart can hold that, otherwise left for the customer to
            // choose — never swapped for a standard Mixed case.
            const name = `Mixed case (${note})`;
            const mix = product?.productType === 'multi-flavor' ? restoreMix(note) : null;
            if (!mix) {
              pickAgain.push(name);
              continue;
            }
            const refused = await tryAdd(retailProductId, mix.selectedFlavorId, mix.splitFlavorId, line.quantity);
            if (refused) refuse(refused, name, true);
          } else {
            const refused = await tryAdd(retailProductId, selectedFlavorId, null, line.quantity);
            if (refused) refuse(refused);
          }
        }
      }

      // Older orders: retail_order_items point at finished products; each maps to
      // today's retail product for that flavor and unit.
      const legacy = await storage.getRetailOrderWithDetails(orderId);
      if (legacy && legacy.items.length > 0) {
        // ACTIVE flavors only: a flavor switched off on the Flavors page is not put
        // back in anyone's cart by a reorder (owner, 2026-09-23).
        const activeFlavors = await storage.getFlavors();
        const allProductTypes = await storage.getProductTypes();
        for (const item of legacy.items) {
          const product = item.product;
          const flavor = activeFlavors.find(f => f.name === product.name);
          const productType = allProductTypes.find(pt => pt.id === product.productTypeId);
          const retailProduct = flavor && productType
            ? await db.query.retailProducts.findFirst({
                where: and(
                  eq(retailProducts.flavorId, flavor.id),
                  eq(retailProducts.unitType, productType.unitType),
                  eq(retailProducts.isActive, true)
                )
              })
            : undefined;
          // No per-flavor product any more: today's product for its flavor and package.
          const current = retailProduct
            ? { retailProductId: retailProduct.id, selectedFlavorId: null as string | null }
            : currentProductFor(product.flavorId, product.container);
          if (!current) {
            console.warn(`[WARN] Reorder: no retail product on offer for '${product.name}', skipping`);
            unavailable.push(product.name);
            continue;
          }
          const refused = await tryAdd(current.retailProductId, current.selectedFlavorId, null, item.quantity);
          if (refused) refuse(refused, product.name);
        }
      }

      const gone = Array.from(new Set(unavailable));
      const out = Array.from(new Set(soldOut));
      const again = Array.from(new Set(pickAgain));
      const note = (gone.length > 0 ? ` No longer available: ${gone.join(', ')}.` : '')
        + (out.length > 0 ? ` Sold out in bottles: ${out.join(', ')}.` : '')
        + (again.length > 0 ? ` Pick the flavors again for: ${again.join(', ')}.` : '');
      const skipped = [...gone, ...out];
      if (itemsAdded === 0) {
        return res.status(400).json({ message: `Unable to add items to cart.${note || ' Products may no longer be available.'}`, unavailable: skipped, pickAgain: again });
      }

      res.json({ success: true, message: `${itemsAdded} item(s) added to cart.${note}`, itemsAdded, unavailable: skipped, pickAgain: again });
    } catch (error: any) {
      console.error('[ERROR] Failed to reorder:', error);
      res.status(500).json({ message: "Error reordering: " + error.message });
    }
  });

  // Update subscription (delay delivery, change product, change frequency, advance to next week)
  app.patch("/api/my-subscriptions/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      
      // Try to find retail subscription first
      const [retailSubscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));
      
      if (retailSubscription) {
        // Handle retail subscription update
        if (retailSubscription.userId !== userId) {
          return res.status(404).json({ message: "Subscription not found" });
        }
        
        const updateSchema = z.object({
          weeksToDelay: z.number().int().min(1).max(12).optional(),
          advanceToNextWeek: z.boolean().optional(),
          subscriptionFrequency: z.enum(['weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', 'every-8-weeks']).optional(),
        });
        
        const validated = updateSchema.parse(req.body);
        
        // Ensure mutually exclusive schedule changes
        if (validated.weeksToDelay && validated.advanceToNextWeek) {
          return res.status(400).json({
            message: "Cannot delay and advance pickup in the same request."
          });
        }
        
        // Validate billing state
        if (retailSubscription.status !== 'active') {
          return res.status(400).json({ 
            message: "Cannot modify a cancelled subscription." 
          });
        }
        
        if (retailSubscription.billingStatus !== 'active') {
          return res.status(400).json({ 
            message: "Cannot modify subscription while payment is in progress. Please try again later." 
          });
        }
        
        if (retailSubscription.processingLock) {
          return res.status(400).json({ 
            message: "Subscription is currently being processed. Please try again in a moment." 
          });
        }
        
        const updates: any = {};
        
        // Handle frequency change
        if (validated.subscriptionFrequency) {
          updates.subscriptionFrequency = validated.subscriptionFrequency;
        }
        
        // Handle advance to next week
        if (validated.advanceToNextWeek) {
          const BREWERY_TIMEZONE = 'America/Los_Angeles';
          const now = new Date();
          const nowPacific = toZonedTime(now, BREWERY_TIMEZONE);
          const dayOfWeek = nowPacific.getDay();
          
          if (dayOfWeek >= 5) {
            return res.status(400).json({
              message: "Cannot move pickup to next week after Thursday. Please try again next week."
            });
          }
          
          if (!retailSubscription.nextDeliveryDate) {
            return res.status(422).json({
              message: "Cannot move pickup earlier - no scheduled delivery date found."
            });
          }
          
          const currentDate = new Date(retailSubscription.nextDeliveryDate);
          
          if (isNaN(currentDate.getTime())) {
            return res.status(422).json({
              message: "Cannot move pickup earlier - invalid delivery date."
            });
          }
          
          const currentPickupDateStr = formatInTimeZone(currentDate, BREWERY_TIMEZONE, "yyyy-MM-dd");
          const todayPacific = toZonedTime(now, BREWERY_TIMEZONE);
          const nextWeekPacific = addDays(todayPacific, 7);
          const nextWeekPacificStr = formatInTimeZone(nextWeekPacific, BREWERY_TIMEZONE, "yyyy-MM-dd");
          
          if (nextWeekPacificStr >= currentPickupDateStr) {
            return res.status(400).json({
              message: `Cannot move pickup earlier - your pickup is already scheduled for ${format(currentDate, 'EEEE, MMMM d')}. This feature only works when your pickup is more than 7 days away.`
            });
          }
          
          const nextWeekUTC = fromZonedTime(`${nextWeekPacificStr}T00:00:00`, BREWERY_TIMEZONE);
          const nowPlus48Pacific = addHours(nowPacific, 48);
          const minLeadTimeUTC = fromZonedTime(nowPlus48Pacific, BREWERY_TIMEZONE);
          
          if (nextWeekUTC < minLeadTimeUTC) {
            return res.status(400).json({
              message: "Cannot move pickup to a date less than 48 hours away."
            });
          }
          
          const nextWeekDeliveryUTC = normalizeToAllowedPickupDay(nextWeekUTC);
          updates.nextDeliveryDate = nextWeekDeliveryUTC;
          // Billing happens on Monday of the pickup week
          updates.nextChargeAt = getBillingDateForPickup(nextWeekDeliveryUTC);
        }
        
        // Handle delay
        if (validated.weeksToDelay) {
          const currentDate = retailSubscription.nextDeliveryDate 
            ? new Date(retailSubscription.nextDeliveryDate)
            : new Date();
          
          const tentativeNewDate = new Date(currentDate);
          tentativeNewDate.setDate(tentativeNewDate.getDate() + (validated.weeksToDelay * 7));
          
          const newDate = normalizeToAllowedPickupDay(tentativeNewDate);
          updates.nextDeliveryDate = newDate;
          // Billing happens on Monday of the pickup week
          updates.nextChargeAt = getBillingDateForPickup(newDate);
        }
        
        // Update retail subscription
        const [updated] = await db
          .update(retailSubscriptions)
          .set(updates)
          .where(eq(retailSubscriptions.id, subscriptionId))
          .returning();
        
        return res.json(updated);
      }
    } catch (error: any) {
      console.error("Error updating subscription:", error);
      res.status(400).json({ message: "Error updating subscription: " + error.message });
    }
  });

  // ---- Customer self-service: pause / resume / skip / reactivate ----
  // These were previously staff-only or nonexistent, even though the checkout copy
  // promised "Pause, modify, or cancel anytime". Each is a separate endpoint because
  // each has different valid-state rules.

  /** Load a subscription and assert the caller owns it. */
  async function loadOwnedSubscription(subscriptionId: string, userId: string) {
    const [sub] = await db
      .select()
      .from(retailSubscriptions)
      .where(eq(retailSubscriptions.id, subscriptionId));
    if (!sub || sub.userId !== userId) return null;
    return sub;
  }

  /** Reject edits while a charge is mid-flight so we can't change what's being billed. */
  function billingInFlight(sub: any): string | null {
    if (sub.processingLock) return "Your subscription is being processed right now. Please try again in a moment.";
    if (sub.billingStatus !== 'active' && sub.billingStatus !== 'payment_failed') {
      return "Your subscription is mid-payment. Please try again shortly.";
    }
    return null;
  }

  /** Next pickup a sensible distance out, plus the billing date for that week. */
  function scheduleFrom(daysOut: number) {
    const target = new Date();
    target.setDate(target.getDate() + daysOut);
    const nextDeliveryDate = normalizeToAllowedPickupDay(target);
    return { nextDeliveryDate, nextChargeAt: getBillingDateForPickup(nextDeliveryDate) };
  }

  // "I fixed my card — charge it now." Only valid on a failed/retrying payment.
  // A fresh attempt; see chargeSubscriptionNow for what makes that double-charge-safe.
  app.post("/api/my-subscriptions/:id/retry-charge", isAuthenticated, async (req: any, res) => {
    try {
      const sub = await loadOwnedSubscription(req.params.id, req.user.id);
      if (!sub) return res.status(404).json({ message: "Subscription not found" });
      const { chargeSubscriptionNow } = await import('./billing-cron');
      const result = await chargeSubscriptionNow(sub.id);
      res.status(result.ok ? 200 : 400).json({ message: result.message });
    } catch (error: any) {
      res.status(500).json({ message: "Retry failed: " + error.message });
    }
  });

  app.post("/api/my-subscriptions/:id/pause", isAuthenticated, async (req: any, res) => {
    try {
      const sub = await loadOwnedSubscription(req.params.id, req.user.id);
      if (!sub) return res.status(404).json({ message: "Subscription not found" });
      if (sub.status !== 'active') {
        return res.status(400).json({ message: `This subscription is ${sub.status} and can't be paused.` });
      }
      const busy = billingInFlight(sub);
      if (busy) return res.status(409).json({ message: busy });

      const [updated] = await db
        .update(retailSubscriptions)
        .set({ status: 'paused' })
        .where(eq(retailSubscriptions.id, sub.id))
        .returning();

      console.log(`[SUBSCRIPTION] Customer paused ${sub.id}`);
      res.json(updated);
    } catch (error: any) {
      console.error("Error pausing subscription:", error);
      res.status(500).json({ message: "Error pausing subscription" });
    }
  });

  app.post("/api/my-subscriptions/:id/resume", isAuthenticated, async (req: any, res) => {
    try {
      const sub = await loadOwnedSubscription(req.params.id, req.user.id);
      if (!sub) return res.status(404).json({ message: "Subscription not found" });
      if (sub.status !== 'paused') {
        return res.status(400).json({ message: `Only a paused subscription can be resumed (this one is ${sub.status}).` });
      }

      // Schedule a week out so resuming never triggers a surprise same-week charge.
      const schedule = scheduleFrom(7);
      const [updated] = await db
        .update(retailSubscriptions)
        .set({ status: 'active', billingStatus: 'active', retryCount: 0, ...schedule })
        .where(eq(retailSubscriptions.id, sub.id))
        .returning();

      console.log(`[SUBSCRIPTION] Customer resumed ${sub.id}; next pickup ${schedule.nextDeliveryDate.toISOString()}`);
      res.json(updated);
    } catch (error: any) {
      console.error("Error resuming subscription:", error);
      res.status(500).json({ message: "Error resuming subscription" });
    }
  });

  /** Skip exactly one delivery — push the schedule out by a single cadence interval. */
  // One skipped delivery: the next pickup moves one cadence interval forward, and
  // the charge to the Monday of that week. The customer's Skip and the staff
  // portal's Skip next (owner, 2026-10-09) both do exactly this.
  const datesAfterSkip = (sub: { subscriptionFrequency: string; nextDeliveryDate: Date | null }) => {
    // Calendar days in Seattle, so a skip across a daylight-saving change keeps
    // its weekday (review, 2026-10-09).
    const nextDeliveryDate = addPickupDays(sub.nextDeliveryDate ? new Date(sub.nextDeliveryDate) : new Date(), frequencyToDays(sub.subscriptionFrequency));
    return { nextDeliveryDate, nextChargeAt: getBillingDateForPickup(nextDeliveryDate) };
  };
  // The skip is ONE conditional write: the "not mid-billing" test rides in the
  // WHERE, so a billing run that takes the lock between a read and this write
  // leaves the write a no-op (null) instead of moving the dates under a charge
  // the customer or staff were just told was skipped (review, 2026-10-09).
  const applySkip = async (sub: { id: string; subscriptionFrequency: string; nextDeliveryDate: Date | null; nextChargeAt: Date | null }) => {
    const { nextDeliveryDate, nextChargeAt } = datesAfterSkip(sub);
    const [updated] = await db
      .update(retailSubscriptions)
      .set({ nextDeliveryDate, nextChargeAt })
      .where(and(
        eq(retailSubscriptions.id, sub.id),
        eq(retailSubscriptions.status, 'active'),
        eq(retailSubscriptions.processingLock, false),
        inArray(retailSubscriptions.billingStatus, ['active', 'payment_failed']),
        // The dates the skip was computed from must still be the dates on file.
        // A billing run that charged and advanced the subscription in the gap —
        // lock taken and released — would otherwise be "skipped" to the very
        // dates billing just set, and nothing skipped (review, 2026-10-09).
        sub.nextDeliveryDate ? eq(retailSubscriptions.nextDeliveryDate, sub.nextDeliveryDate) : isNull(retailSubscriptions.nextDeliveryDate),
        sub.nextChargeAt ? eq(retailSubscriptions.nextChargeAt, sub.nextChargeAt) : isNull(retailSubscriptions.nextChargeAt),
      ))
      .returning();
    if (updated) return { updated, message: null };
    // Say which it was: still mid-billing, or already moved on.
    const [now] = await db
      .select({ processingLock: retailSubscriptions.processingLock, billingStatus: retailSubscriptions.billingStatus, status: retailSubscriptions.status })
      .from(retailSubscriptions)
      .where(eq(retailSubscriptions.id, sub.id));
    const busy = !!now && (now.processingLock || !['active', 'payment_failed'].includes(now.billingStatus));
    return { updated: null, message: busy ? SKIP_BUSY : SKIP_CHANGED };
  };
  const SKIP_BUSY = "This subscription is being processed right now. Please try again in a moment.";
  const SKIP_CHANGED = "This subscription's dates just changed — a charge may have gone through. Reload, check the next pickup, and skip again if it still needs it.";

  app.post("/api/my-subscriptions/:id/skip", isAuthenticated, async (req: any, res) => {
    try {
      const sub = await loadOwnedSubscription(req.params.id, req.user.id);
      if (!sub) return res.status(404).json({ message: "Subscription not found" });
      if (sub.status !== 'active') {
        return res.status(400).json({ message: `This subscription is ${sub.status} — only active subscriptions can skip a delivery.` });
      }
      const busy = billingInFlight(sub);
      if (busy) return res.status(409).json({ message: busy });

      const { updated, message } = await applySkip(sub);
      if (!updated) return res.status(409).json({ message });

      console.log(`[SUBSCRIPTION] Customer skipped one delivery on ${sub.id}; next pickup ${updated.nextDeliveryDate?.toISOString()}`);
      res.json(updated);
    } catch (error: any) {
      console.error("Error skipping delivery:", error);
      res.status(500).json({ message: "Error skipping delivery" });
    }
  });

  app.post("/api/my-subscriptions/:id/reactivate", isAuthenticated, async (req: any, res) => {
    try {
      const sub = await loadOwnedSubscription(req.params.id, req.user.id);
      if (!sub) return res.status(404).json({ message: "Subscription not found" });
      if (sub.status !== 'cancelled') {
        return res.status(400).json({ message: `This subscription is ${sub.status}, not cancelled.` });
      }
      // Reactivating charges a card, so one must still be on file.
      if (!sub.stripeCustomerId || !sub.stripePaymentMethodId) {
        return res.status(400).json({
          message: "We no longer have a saved payment method for this subscription. Please start a new subscription from the shop.",
        });
      }

      const schedule = scheduleFrom(7);
      const [updated] = await db
        .update(retailSubscriptions)
        .set({
          status: 'active',
          billingStatus: 'active',
          retryCount: 0,
          cancelledAt: null,
          processingLock: false,
          processingLockedAt: null,
          ...schedule,
        })
        .where(eq(retailSubscriptions.id, sub.id))
        .returning();

      console.log(`[SUBSCRIPTION] Customer reactivated ${sub.id}; next pickup ${schedule.nextDeliveryDate.toISOString()}`);
      res.json(updated);
    } catch (error: any) {
      console.error("Error reactivating subscription:", error);
      res.status(500).json({ message: "Error reactivating subscription" });
    }
  });

  // Cancel subscription (DELETE method)
  app.delete("/api/my-subscriptions/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));
      
      if (!subscription || subscription.userId !== userId) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      if (subscription.status === 'cancelled') {
        return res.status(400).json({ message: "Subscription is already cancelled" });
      }

      // Stop billing at the source FIRST. Previously this only flipped the local
      // status, so a `stripe_managed` subscription kept charging the customer forever
      // after the UI told them it was cancelled.
      if (stripe && subscription.stripeSubscriptionId) {
        try {
          await stripe.subscriptions.cancel(subscription.stripeSubscriptionId);
          console.log(`[SUBSCRIPTION] Cancelled Stripe subscription ${subscription.stripeSubscriptionId}`);
        } catch (stripeError: any) {
          // Do NOT mark it cancelled locally while Stripe still thinks it's active —
          // that is exactly the state that silently keeps charging people.
          console.error(`[SUBSCRIPTION] Failed to cancel Stripe subscription ${subscription.stripeSubscriptionId}:`, stripeError.message);
          return res.status(502).json({
            message: "We couldn't stop billing with our payment provider. Your subscription was NOT cancelled — please try again or contact support.",
          });
        }
      }

      const [cancelled] = await db
        .update(retailSubscriptions)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(retailSubscriptions.id, subscriptionId))
        .returning();

      res.json(cancelled);
    } catch (error: any) {
      console.error("Error cancelling subscription:", error);
      res.status(500).json({ message: "Error cancelling subscription: " + error.message });
    }
  });

  // Cancel subscription (POST method for backwards compatibility)
  app.post("/api/my-subscriptions/:id/cancel", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));
      
      if (!subscription || subscription.userId !== userId) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      if (subscription.status === 'cancelled') {
        return res.status(400).json({ message: "Subscription is already cancelled" });
      }

      // Stop billing at the source FIRST. Previously this only flipped the local
      // status, so a `stripe_managed` subscription kept charging the customer forever
      // after the UI told them it was cancelled.
      if (stripe && subscription.stripeSubscriptionId) {
        try {
          await stripe.subscriptions.cancel(subscription.stripeSubscriptionId);
          console.log(`[SUBSCRIPTION] Cancelled Stripe subscription ${subscription.stripeSubscriptionId}`);
        } catch (stripeError: any) {
          // Do NOT mark it cancelled locally while Stripe still thinks it's active —
          // that is exactly the state that silently keeps charging people.
          console.error(`[SUBSCRIPTION] Failed to cancel Stripe subscription ${subscription.stripeSubscriptionId}:`, stripeError.message);
          return res.status(502).json({
            message: "We couldn't stop billing with our payment provider. Your subscription was NOT cancelled — please try again or contact support.",
          });
        }
      }

      const [cancelled] = await db
        .update(retailSubscriptions)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(retailSubscriptions.id, subscriptionId))
        .returning();

      res.json(cancelled);
    } catch (error: any) {
      console.error("Error cancelling subscription:", error);
      res.status(500).json({ message: "Error cancelling subscription: " + error.message });
    }
  });

  // Retail subscription item management (PATCH /api/my-subscriptions/:id/items/:itemId)
  app.patch("/api/my-subscriptions/:id/items/:itemId", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      const itemId = req.params.itemId;
      
      // Verify subscription belongs to user
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));
      
      if (!subscription || subscription.userId !== userId) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      const quantitySchema = z.object({
        quantity: z.number().int().positive(),
      });
      
      const validated = quantitySchema.parse(req.body);
      
      // Update retail subscription item
      const [updated] = await db
        .update(retailSubscriptionItems)
        .set({ quantity: validated.quantity })
        .where(eq(retailSubscriptionItems.id, itemId))
        .returning();
      
      res.json(updated);
    } catch (error: any) {
      console.error("Error updating subscription item:", error);
      res.status(400).json({ message: "Error updating subscription item: " + error.message });
    }
  });

  // Delete subscription item (customer)
  app.delete("/api/my-subscriptions/:id/items/:itemId", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      const itemId = req.params.itemId;
      
      // Verify subscription belongs to user
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));
      
      if (!subscription || subscription.userId !== userId) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      // Check if this is the last item
      const items = await db
        .select()
        .from(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.subscriptionId, subscriptionId));
      
      if (items.length <= 1) {
        return res.status(400).json({ message: "Cannot delete the last item. Cancel the subscription instead." });
      }
      
      // Verify item exists and belongs to this subscription
      const [item] = await db
        .select()
        .from(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.id, itemId));
      
      if (!item || item.subscriptionId !== subscriptionId) {
        return res.status(404).json({ message: "Item not found" });
      }
      
      // Delete the item
      await db
        .delete(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.id, itemId));
      
      res.json({ success: true, message: "Item deleted successfully" });
    } catch (error: any) {
      console.error("Error deleting subscription item:", error);
      res.status(500).json({ message: "Error deleting subscription item: " + error.message });
    }
  });

  // Update retail subscription item flavor
  app.patch("/api/retail-subscriptions/:id/items/:itemId/flavor", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      const itemId = req.params.itemId;
      
      const flavorSchema = z.object({
        selectedFlavorId: z.string().uuid(),
      });
      
      const validated = flavorSchema.parse(req.body);
      
      // Verify subscription belongs to user
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));
      
      if (!subscription || subscription.userId !== userId) {
        return res.status(404).json({ message: "Subscription not found" });
      }

      // Verify the item belongs to this subscription (prevents editing another user's item)
      const [item] = await db
        .select()
        .from(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.id, itemId));

      if (!item || item.subscriptionId !== subscriptionId) {
        return res.status(404).json({ message: "Item not found" });
      }

      // A split case stores Mixed + a packing note naming its two flavors; a
      // single-flavor change here would orphan that note and mis-pack the case.
      if (/^Split:/.test((item as any).notes ?? '')) {
        return res.status(400).json({ message: "This is a split case — remove it and add it back with your two new flavors." });
      }

      // Update the flavor
      const [updated] = await db
        .update(retailSubscriptionItems)
        .set({ selectedFlavorId: validated.selectedFlavorId })
        .where(eq(retailSubscriptionItems.id, itemId))
        .returning();
      
      res.json(updated);
    } catch (error: any) {
      console.error("Error updating subscription item flavor:", error);
      res.status(400).json({ message: "Error updating flavor: " + error.message });
    }
  });

  // Update retail subscription item quantity
  app.patch("/api/retail-subscriptions/:id/items/:itemId/quantity", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      const itemId = req.params.itemId;
      
      const quantitySchema = z.object({
        quantity: z.number().int().min(1).max(5),
      });
      
      const validated = quantitySchema.parse(req.body);
      
      // Verify subscription belongs to user
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));
      
      if (!subscription || subscription.userId !== userId) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      // Verify item belongs to this subscription
      const [item] = await db
        .select()
        .from(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.id, itemId));
      
      if (!item || item.subscriptionId !== subscriptionId) {
        return res.status(404).json({ message: "Subscription item not found" });
      }
      
      // Update the quantity
      const [updated] = await db
        .update(retailSubscriptionItems)
        .set({ quantity: validated.quantity })
        .where(eq(retailSubscriptionItems.id, itemId))
        .returning();
      
      res.json(updated);
    } catch (error: any) {
      console.error("Error updating subscription item quantity:", error);
      res.status(400).json({ message: "Error updating quantity: " + error.message });
    }
  });

  // Add product to retail subscription
  app.post("/api/retail-subscriptions/:id/items", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.id;
      const subscriptionId = req.params.id;
      
      const itemSchema = z.object({
        retailProductId: z.string().uuid(),
        selectedFlavorId: z.string().uuid().optional().nullable(),
        // Second flavor for split-case products: half the case of each.
        splitFlavorId: z.string().uuid().optional().nullable(),
        quantity: z.number().int().min(1).max(5).default(1),
      });

      const validated = itemSchema.parse(req.body);

      // Verify subscription belongs to user
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, subscriptionId));

      if (!subscription || subscription.userId !== userId) {
        return res.status(404).json({ message: "Subscription not found" });
      }

      // Verify retail product exists
      const [retailProduct] = await db
        .select()
        .from(retailProducts)
        .where(eq(retailProducts.id, validated.retailProductId));

      if (!retailProduct) {
        return res.status(404).json({ message: "Product not found" });
      }

      // For multi-flavor products, require selectedFlavorId
      if (retailProduct.productType === 'multi-flavor' && !validated.selectedFlavorId) {
        return res.status(400).json({ message: "Flavor selection required for multi-flavor products" });
      }

      // Splitting is optional: one flavor is a normal case, two make it half of each.
      if (validated.splitFlavorId) {
        if (!(retailProduct as any).allowSplit) {
          return res.status(400).json({ message: "This product doesn't offer split cases" });
        }
        if (!validated.selectedFlavorId || validated.selectedFlavorId === validated.splitFlavorId) {
          return res.status(400).json({ message: "Pick two different flavors for your split case" });
        }
      }

      // Splits resolve to Mixed + a packing note, same as checkout, so renewals
      // land on the board as 0.5 under each chosen flavor.
      const itemFields = await splitItemFields(validated.selectedFlavorId || null, validated.splitFlavorId || null);

      // Create the subscription item (consolidates into an identical existing line).
      const newItem = await storage.addRetailSubscriptionItem({
        subscriptionId,
        retailProductId: validated.retailProductId,
        selectedFlavorId: itemFields.selectedFlavorId,
        notes: itemFields.notes,
        quantity: validated.quantity,
      });

      res.json(newItem);
    } catch (error: any) {
      console.error("Error adding product to retail subscription:", error);
      res.status(400).json({ message: "Error adding product: " + error.message });
    }
  });

  // Create Stripe billing portal session for payment method updates
  // What's on file, so the account page can show "Visa ···· 4242" instead of
  // leaving people wondering whether the portal actually saved anything.
  app.get("/api/my-payment-methods", isAuthenticated, async (req: any, res) => {
    try {
      if (!stripe) return res.json({ methods: [] });
      const user = await storage.getUser(req.user.id);
      if (!user?.stripeCustomerId) return res.json({ methods: [] });
      let defaultPm: string | null = null;
      try {
        const cust: any = await stripe.customers.retrieve(user.stripeCustomerId);
        defaultPm = typeof cust?.invoice_settings?.default_payment_method === 'string'
          ? cust.invoice_settings.default_payment_method
          : cust?.invoice_settings?.default_payment_method?.id ?? null;
      } catch (e: any) {
        if (e?.code === 'resource_missing') return res.json({ methods: [] });
        throw e;
      }
      const pms = await stripe.paymentMethods.list({ customer: user.stripeCustomerId, limit: 10 });
      // Cards saved through the portal often arrive as type 'link' (Stripe's wallet
      // wrapping the card) — count those as saved methods too, or people who just
      // added a card get told they have none.
      const methods = pms.data
        .filter((pm) => pm.card || pm.us_bank_account || pm.link)
        .map((pm) => ({
          id: pm.id,
          kind: pm.card ? 'card' : pm.us_bank_account ? 'bank' : 'link',
          label: pm.card
            ? `${pm.card.brand.charAt(0).toUpperCase() + pm.card.brand.slice(1)} ···· ${pm.card.last4}`
            : pm.us_bank_account
              ? `${pm.us_bank_account.bank_name ?? 'Bank'} ···· ${pm.us_bank_account.last4}`
              : `Link${pm.link?.email ? ` (${pm.link.email})` : ''}`,
          expires: pm.card ? `${pm.card.exp_month}/${pm.card.exp_year}` : null,
          isDefault: pm.id === defaultPm,
        }));
      res.json({ methods });
    } catch (e: any) {
      res.status(500).json({ message: "Couldn't load payment methods: " + e.message });
    }
  });

  app.post("/api/create-billing-portal", isAuthenticated, async (req: any, res) => {
    try {
      if (!stripe) {
        return res.status(500).json({ message: "Stripe is not configured" });
      }

      const userId = req.user.id;
      const user = await storage.getUser(userId);

      if (!user) {
        return res.status(400).json({ message: "User not found" });
      }

      // Migrated accounts start with NO Stripe record (clean-slate migration off
      // Shopify's duplicate-ridden account) — create one on first visit so the
      // portal can take their card instead of telling them to contact support.
      let portalCustomerId = user.stripeCustomerId;
      if (!portalCustomerId) {
        portalCustomerId = await createStripeCustomer({
          userId: user.id,
          email: user.email,
          phoneNumber: user.phoneNumber,
          firstName: user.firstName ?? undefined,
          lastName: user.lastName ?? undefined,
        });
        if (!portalCustomerId) {
          return res.status(500).json({ message: "Couldn't set up billing for this account — try again or contact us." });
        }
      }

      // Create billing portal session. A stored customer id can be stale — minted
      // under the old test keys or the pre-migration Stripe account — in which case
      // live Stripe answers "No such customer": mint a fresh one and retry, exactly
      // like the id had never existed. createStripeCustomer persists the new id.
      const makePortalSession = (customerId: string) => stripe!.billingPortal.sessions.create({
        customer: customerId,
        // /my-subscriptions only redirects to /my-account — send them straight there
        return_url: `${getBaseUrl()}/my-account` // Origin is client-supplied and proxies may strip it,
      });
      let session;
      try {
        session = await makePortalSession(portalCustomerId);
      } catch (portalError: any) {
        if (portalError?.code !== 'resource_missing') throw portalError;
        console.warn(`[BILLING PORTAL] Stale Stripe customer ${portalCustomerId} for ${user.email} — recreating`);
        const freshId = await createStripeCustomer({
          userId: user.id,
          email: user.email,
          phoneNumber: user.phoneNumber,
          firstName: user.firstName ?? undefined,
          lastName: user.lastName ?? undefined,
        });
        if (!freshId) {
          return res.status(500).json({ message: "Couldn't set up billing for this account — try again or contact us." });
        }
        session = await makePortalSession(freshId);
      }

      res.json({ url: session.url });
    } catch (error: any) {
      console.error("[BILLING PORTAL] Error creating session:", error);
      res.status(500).json({ message: "Failed to create billing portal session: " + error.message });
    }
  });

  // Site settings routes (admin-only)
  app.get("/api/settings/wholesale-minimum-order", async (req, res) => {
    try {
      const result = await db.select().from(siteSettings).where(eq(siteSettings.key, 'wholesale_minimum_order'));
      const setting = result[0];
      res.json({ value: setting ? parseFloat(setting.value) : 0 });
    } catch (error: any) {
      console.error("Error fetching wholesale minimum order setting:", error);
      res.status(500).json({ message: "Error fetching setting: " + error.message });
    }
  });

  app.patch("/api/settings/wholesale-minimum-order", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { value } = req.body;
      if (typeof value !== 'number' || value < 0) {
        return res.status(400).json({ message: "Value must be a non-negative number" });
      }

      await db.insert(siteSettings)
        .values({ key: 'wholesale_minimum_order', value: value.toString(), updatedAt: new Date() })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: value.toString(), updatedAt: new Date() }
        });

      res.json({ success: true, value });
    } catch (error: any) {
      console.error("Error updating wholesale minimum order setting:", error);
      res.status(500).json({ message: "Error updating setting: " + error.message });
    }
  });

  // Wholesale customer routes (admin-only access)
  app.get("/api/wholesale/customers", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const customers = await storage.getWholesaleCustomers();
      res.json(customers);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching customers: " + error.message });
    }
  });

  // Every store's name with its customer, for the customer filter on Wholesale Orders and
  // Invoices. The filter took a customer's stores from the orders in the list, so a store
  // nobody had ordered for yet found no one (review, 2026-12-22). Names only; stores no
  // longer in use are here too, since their old orders are still in those lists. "Main
  // Location" is what a single-store customer's one store is called, so it finds nobody.
  app.get("/api/wholesale/customer-stores", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      const rows = await db
        .select({ customerId: wholesaleLocationsTable.customerId, name: wholesaleLocationsTable.locationName })
        .from(wholesaleLocationsTable)
        .orderBy(wholesaleLocationsTable.locationName);
      const stores = rows
        .map((r) => ({ customerId: r.customerId, name: r.name.trim() }))
        .filter((r) => r.name && r.name.toLowerCase() !== "main location");
      res.json({ stores });
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching store names: " + error.message });
    }
  });

  // ============================================================
  // Email campaigns (owner, 2026-09-11): admin composes a branded
  // broadcast to hand-picked retail or wholesale customers.
  // ============================================================

  // Validation, sanitizing, opt-out enforcement, persistence, and the
  // resumable background send all live in server/campaigns.ts.
  app.get("/api/admin/email-campaign/status", isAdmin, async (_req, res) => {
    try {
      const { getLatestCampaignStatus } = await import('./campaigns');
      res.json(await getLatestCampaignStatus());
    } catch (error: any) {
      res.status(500).json({ message: "Error reading campaign status: " + error.message });
    }
  });

  app.post("/api/admin/email-campaign", isAdmin, async (req, res) => {
    try {
      const { startCampaign } = await import('./campaigns');
      // scheduledFor: ISO string from the admin page's datetime picker (browser
      // local time -> UTC), or absent for "send now".
      const rawWhen = typeof req.body?.scheduledFor === 'string' ? req.body.scheduledFor : '';
      const scheduledFor = rawWhen ? new Date(rawWhen) : null;
      if (scheduledFor && Number.isNaN(scheduledFor.getTime())) {
        return res.status(400).json({ message: "That send time isn't valid" });
      }
      const result = await startCampaign({
        subject: typeof req.body?.subject === 'string' ? req.body.subject : '',
        audience: req.body?.audience === 'wholesale' ? 'wholesale' : 'retail',
        bodyHtml: typeof req.body?.bodyHtml === 'string' ? req.body.bodyHtml : '',
        recipients: Array.isArray(req.body?.recipients) ? req.body.recipients : [],
        createdBy: req.user?.id ?? null,
        scheduledFor,
      });
      console.log(`[CAMPAIGN] ${req.user?.email ?? 'admin'} ${scheduledFor ? 'scheduled' : 'started'} ${result.id}`);
      res.json(result);
    } catch (error: any) {
      const status = typeof error?.status === 'number' ? error.status : 500;
      res.status(status).json({ message: status === 500 ? "Error starting campaign: " + error.message : error.message });
    }
  });

  app.get("/api/admin/email-campaign/scheduled", isAdmin, async (_req, res) => {
    try {
      const { listScheduledCampaigns } = await import('./campaigns');
      res.json(await listScheduledCampaigns());
    } catch (error: any) {
      res.status(500).json({ message: "Error listing scheduled campaigns: " + error.message });
    }
  });

  app.delete("/api/admin/email-campaign/:id", isAdmin, async (req, res) => {
    try {
      const { cancelScheduledCampaign } = await import('./campaigns');
      const cancelled = await cancelScheduledCampaign(String(req.params.id));
      if (!cancelled) return res.status(409).json({ message: "That campaign has already started (or was already cancelled)." });
      console.log(`[CAMPAIGN] ${req.user?.email ?? 'admin'} cancelled scheduled campaign ${req.params.id}`);
      res.json({ cancelled: true });
    } catch (error: any) {
      res.status(500).json({ message: "Error cancelling campaign: " + error.message });
    }
  });

  app.get("/api/admin/marketing-opt-outs", isAdmin, async (_req, res) => {
    try {
      const { listOptOuts } = await import('./campaigns');
      res.json(await listOptOuts());
    } catch (error: any) {
      res.status(500).json({ message: "Error reading opt-outs: " + error.message });
    }
  });

  app.post("/api/admin/marketing-opt-outs", isAdmin, async (req, res) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: "Enter a valid email" });
      const { addOptOut } = await import('./campaigns');
      const stored = await addOptOut(email, req.user?.id ?? null, typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 200) : null);
      res.status(201).json({ email: stored });
    } catch (error: any) {
      res.status(500).json({ message: "Error saving opt-out: " + error.message });
    }
  });

  app.delete("/api/admin/marketing-opt-outs/:email", isAdmin, async (req, res) => {
    try {
      const { removeOptOut } = await import('./campaigns');
      await removeOptOut(decodeURIComponent(req.params.email));
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: "Error removing opt-out: " + error.message });
    }
  });

  // Wholesale campaign audience is BY LOCATION (owner, 2026-09-11): each active
  // location is a row carrying its own contact email(s) — a chain's stores each
  // reach their own inbox — falling back to the account email when a location
  // has none. A customer with no locations is one row on the account email.
  // The client dedupes addresses across selected rows and the server dedupes
  // again, so a shared inbox gets exactly one email.
  app.get("/api/admin/campaign-audience/wholesale", isAdmin, async (_req, res) => {
    try {
      const splitEmails = (s: string | null | undefined) =>
        String(s ?? '').split(/[,;\s]+/).map((e) => e.trim()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
      const customers = await storage.getWholesaleCustomers();
      const locations = await db.select().from(wholesaleLocationsTable).where(eq(wholesaleLocationsTable.isActive, true));
      const byCustomer = new Map<string, typeof locations>();
      for (const l of locations) {
        const arr = byCustomer.get(l.customerId) ?? [];
        arr.push(l);
        byCustomer.set(l.customerId, arr);
      }
      // Every authorized contact on the account (wholesale_customers.emails)
      // plus the primary — the people who actually log in and order, not just
      // the original signup. Deduped, order preserved.
      const accountEmails = (c: { email: string; emails?: string[] | null }) => {
        const all = [...splitEmails(c.email), ...(Array.isArray(c.emails) ? c.emails.flatMap((e) => splitEmails(e)) : [])];
        const seen = new Set<string>();
        return all.filter((e) => { const k = e.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
      };
      const rows: Array<{ key: string; businessName: string; locationName: string | null; emails: string[] }> = [];
      for (const c of customers) {
        const locs = byCustomer.get(c.id) ?? [];
        const covered = new Set<string>();
        for (const l of locs) {
          // A location row carries ONLY its own inbox — or the primary as a
          // fallback — never the whole account list: smearing every contact
          // across every store defeats "by location" (unticking one store
          // would remove nothing).
          const own = splitEmails(l.contactEmail);
          const emails = own.length ? own : splitEmails(c.email);
          rows.push({ key: `l:${l.id}`, businessName: c.businessName, locationName: l.locationName, emails });
          for (const e of emails) covered.add(e.toLowerCase());
        }
        // Authorized contacts no location row already reaches show up ONCE, as
        // their own tickable row, instead of being silently dropped.
        const extras = accountEmails(c).filter((e) => !covered.has(e.toLowerCase()));
        if (locs.length === 0) {
          if (extras.length) rows.push({ key: `c:${c.id}`, businessName: c.businessName, locationName: null, emails: extras });
        } else if (extras.length) {
          rows.push({ key: `a:${c.id}`, businessName: c.businessName, locationName: 'Account contacts', emails: extras });
        }
      }
      rows.sort((a, b) => a.businessName.localeCompare(b.businessName) || (a.locationName ?? '').localeCompare(b.locationName ?? ''));
      res.json(rows);
    } catch (error: any) {
      res.status(500).json({ message: "Error building audience: " + error.message });
    }
  });

  // Live preview: the exact branded email the recipients will get (same
  // sanitizer, same template), with the admin's own unsubscribe link standing
  // in for the per-recipient one. Nothing is sent or stored.
  app.post("/api/admin/email-campaign/preview", isAdmin, async (req, res) => {
    try {
      const { sanitizeCampaignHtml, unsubscribeUrlFor } = await import('./campaigns');
      const { buildCampaignEmail, UNSUBSCRIBE_PLACEHOLDER } = await import('./email');
      const subject = (typeof req.body?.subject === 'string' ? req.body.subject : '').trim().slice(0, 150) || '(no subject)';
      const bodyHtml = sanitizeCampaignHtml(typeof req.body?.bodyHtml === 'string' ? req.body.bodyHtml : '');
      const built = buildCampaignEmail(subject, bodyHtml);
      const link = unsubscribeUrlFor(req.user?.email ?? 'preview@example.com');
      res.json({ html: built.html.split(UNSUBSCRIBE_PLACEHOLDER).join(link), text: built.text.split(UNSUBSCRIBE_PLACEHOLDER).join(link) });
    } catch (error: any) {
      res.status(500).json({ message: "Error building preview: " + error.message });
    }
  });

  // "Send a test to me": the signed-in admin's own inbox, never persisted.
  app.post("/api/admin/email-campaign/test", isAdmin, async (req, res) => {
    try {
      const to = req.user?.email;
      if (!to) return res.status(400).json({ message: "Your account has no email address to send to" });
      const { sendTestCampaign } = await import('./campaigns');
      await sendTestCampaign(to, typeof req.body?.subject === 'string' ? req.body.subject : '', typeof req.body?.bodyHtml === 'string' ? req.body.bodyHtml : '');
      res.json({ to });
    } catch (error: any) {
      const status = typeof error?.status === 'number' ? error.status : 500;
      res.status(status).json({ message: status === 500 ? "Error sending test: " + error.message : error.message });
    }
  });

  // ---- Operational events (super admins only; owner, 2026-09-15) ----
  app.get("/api/admin/ops-events", isAuthenticated, isSuperAdmin, async (req, res) => {
    try {
      const days = Math.min(90, Math.max(1, Number(req.query.days ?? 7) || 7));
      const severity = ['info', 'warn', 'alert'].includes(String(req.query.severity)) ? (String(req.query.severity) as 'info' | 'warn' | 'alert') : undefined;
      const filter = { since: new Date(Date.now() - days * 24 * 60 * 60 * 1000), severity, openOnly: req.query.open === 'true' };
      // Keyset paging: `before` is the id of the last row shown (its timestamp is
      // read back in SQL at full precision — see EventCursor).
      const before = typeof req.query.before === 'string' && /^[0-9a-f-]{36}$/i.test(req.query.before) ? req.query.before : undefined;
      const PAGE = 100;
      const [page, total, openAlerts] = await Promise.all([
        listEvents({ ...filter, before, limit: PAGE + 1 }),
        before ? Promise.resolve(null) : countEvents(filter),
        before ? Promise.resolve(null) : countOpenAlerts(),
      ]);
      const events = page.slice(0, PAGE);
      const last = events[events.length - 1];
      res.json({
        events,
        nextCursor: page.length > PAGE && last ? last.id : null,
        total,
        openAlerts,
      });
    } catch (error: any) {
      res.status(500).json({ message: "Error listing events: " + error.message });
    }
  });
  app.post("/api/admin/ops-events/:id/acknowledge", isAuthenticated, isSuperAdmin, async (req: any, res) => {
    try {
      const ok = await acknowledgeEvent(req.params.id, (req.originalUser || req.user).id);
      if (!ok) return res.status(404).json({ message: "Event not found or already acknowledged" });
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: "Error acknowledging event: " + error.message });
    }
  });
  // The digest as it would be sent this morning — for checking the wording.
  app.get("/api/admin/ops-events/digest-preview", isAuthenticated, isSuperAdmin, async (_req, res) => {
    try {
      res.json(await buildDigest());
    } catch (error: any) {
      res.status(500).json({ message: "Error building digest: " + error.message });
    }
  });

  // Photo for a campaign body (owner, 2026-09-14). Deliberately NOT the site's
  // upload path: that converts to WebP, which Outlook for Windows can't show.
  // Email gets JPEG — EXIF-rotated, capped at twice the 552px text column for
  // sharp phones — or PNG when the image genuinely uses transparency. The
  // response says how wide to DISPLAY it: Outlook ignores CSS max-width, so
  // the <img> carries an explicit width attribute the sanitizer preserves.
  app.post(
    "/api/admin/email-campaign/image",
    isAdmin,
    express.raw({ type: () => true, limit: '20mb' }),
    async (req, res) => {
      try {
        if (!isS3Configured()) return res.status(503).json({ message: "Image storage is not configured" });
        const body = req.body as Buffer;
        if (!body || !Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ message: "Empty upload" });
        const contentType = String(req.headers['content-type'] || '');
        if (!/^image\/(png|jpe?g|webp|gif|heic|heif|avif|tiff?)$/i.test(contentType)) {
          return res.status(415).json({ message: "Only photos (JPEG, PNG, WebP, GIF, HEIC) are accepted" });
        }
        const { CAMPAIGN_IMAGE_COLUMN } = await import('./campaigns');
        const sharp = (await import('sharp')).default;
        let out: { data: Buffer; info: { width: number; height: number } };
        let ext = 'jpg';
        let outType = 'image/jpeg';
        try {
          // PNG survives only when it actually USES transparency (owner,
          // 2026-09-14): a logo on a see-through background keeps it, while a
          // photo that merely arrived as PNG (screenshot, phone export) becomes
          // JPEG at a fraction of the size. `isOpaque` looks at the pixels, not
          // just whether an alpha channel exists — many PNGs carry a fully
          // opaque one.
          const meta = await sharp(body).metadata();
          const transparent = !!meta.hasAlpha && !(await sharp(body).stats()).isOpaque;
          const base = sharp(body).rotate().resize({ width: CAMPAIGN_IMAGE_COLUMN * 2, withoutEnlargement: true });
          if (transparent) {
            ext = 'png';
            outType = 'image/png';
            out = await base.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
          } else {
            out = await base.flatten({ background: '#ffffff' }).jpeg({ quality: 82, mozjpeg: true }).toBuffer({ resolveWithObject: true });
          }
        } catch (convError: any) {
          console.warn(`[CAMPAIGN] photo conversion failed: ${convError?.message}`);
          return res.status(400).json({ message: "That file isn't a photo we can read — try a JPEG or PNG" });
        }
        const key = buildObjectKey(`photo.${ext}`, 'campaign-images');
        const { publicUrl } = await putObject(key, out.data, outType);
        res.json({ url: publicUrl, width: Math.min(CAMPAIGN_IMAGE_COLUMN, out.info.width), naturalWidth: out.info.width, height: out.info.height, size: out.data.length, format: ext });
      } catch (error: any) {
        console.error("Error storing campaign photo:", error);
        res.status(500).json({ message: "Error storing photo: " + error.message });
      }
    }
  );

  // ---- Unsubscribe (RFC 8058 one-click) ----
  // The token rides in the query string on both verbs, so the same URL serves
  // the footer link and the List-Unsubscribe header. GET shows a confirm page
  // (mail scanners prefetch GET links — a bare GET must not unsubscribe anyone);
  // POST performs it, whether from the confirm page's button or a mail client's
  // one-click "List-Unsubscribe=One-Click" request.
  const unsubscribePage = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — Puget Sound Kombucha Co.</title>
<style>body{font-family:Arial,sans-serif;background:#f3f4f6;margin:0;padding:40px 16px;color:#111827}main{max-width:460px;margin:0 auto;background:#fff;border-radius:8px;padding:32px 28px;box-shadow:0 2px 8px rgba(0,0,0,.06)}h1{font-size:22px;margin:0 0 12px}p{line-height:1.5;color:#374151}button{background:#111827;color:#fff;border:0;border-radius:6px;padding:12px 20px;font-size:15px;cursor:pointer}small{color:#6b7280}</style></head>
<body><main><h1>${title}</h1>${body}<p><small>Puget Sound Kombucha Co. · 4501 Shilshole Ave NW, Seattle, WA 98107</small></p></main></body></html>`;

  // Both handlers are unauthenticated and async: Express 4 does not forward a
  // rejected promise, and Node 22 turns an unhandled rejection into a process
  // exit — so the token must be a plain string (the query parser can hand back
  // arrays/objects) and every path sits inside try/catch.
  const badLinkPage = () => unsubscribePage("That link didn't work",
    `<p>This unsubscribe link is missing or invalid. Reply to any of our emails with "unsubscribe" and we'll take care of it by hand.</p>`);
  const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
  const tokenParam = (req: any): string | null => (typeof req.query?.token === 'string' && req.query.token.length <= 512 ? req.query.token : null);

  app.get("/unsubscribe", async (req, res) => {
    try {
      const token = tokenParam(req);
      const { verifyUnsubscribeToken } = await import('./campaigns');
      const email = token ? verifyUnsubscribeToken(token) : null;
      if (!token || !email) return res.status(400).type('html').send(badLinkPage());
      res.type('html').send(unsubscribePage("Unsubscribe?",
        `<p>Stop marketing emails to <strong>${escapeHtml(email)}</strong>? Order confirmations and invoices for anything you buy from us are unaffected.</p>
         <form method="post" action="/unsubscribe?token=${encodeURIComponent(token)}"><button type="submit">Yes, unsubscribe me</button></form>`));
    } catch (error: any) {
      console.error('[CAMPAIGN] unsubscribe page error:', error?.message);
      res.status(500).type('html').send(unsubscribePage("Something went wrong", `<p>Please try the link again in a moment, or reply to any of our emails with "unsubscribe".</p>`));
    }
  });

  app.post("/unsubscribe", async (req, res) => {
    try {
      const token = tokenParam(req);
      const { verifyUnsubscribeToken, addOptOut } = await import('./campaigns');
      const email = token ? verifyUnsubscribeToken(token) : null;
      if (!email) return res.status(400).type('html').send(badLinkPage());
      await addOptOut(email, null, 'unsubscribe link');
      console.log(`[CAMPAIGN] unsubscribed via link: ${email}`);
      res.type('html').send(unsubscribePage("You're unsubscribed",
        `<p>We won't send marketing emails to <strong>${escapeHtml(email)}</strong> again. Changed your mind? Just reply to any of our emails.</p>`));
    } catch (error: any) {
      console.error('[CAMPAIGN] unsubscribe error:', error?.message);
      res.status(500).type('html').send(unsubscribePage("Something went wrong", `<p>Please try the link again in a moment, or reply to any of our emails with "unsubscribe".</p>`));
    }
  });

  // Resend delivery events: hard bounces and spam complaints opt the address out
  // automatically. Signature-verified (Svix) against RESEND_WEBHOOK_SECRET; the
  // raw body comes from the global express.json verify hook (same as Stripe).
  app.post("/api/webhooks/resend", async (req: any, res) => {
    try {
      if (!process.env.RESEND_WEBHOOK_SECRET) {
        return res.status(503).send("Resend webhook secret not configured");
      }
      const { verifyResendWebhook, handleResendEvent } = await import('./campaigns');
      const event = verifyResendWebhook(req.rawBody as Buffer, {
        'svix-id': req.header('svix-id'),
        'svix-timestamp': req.header('svix-timestamp'),
        'svix-signature': req.header('svix-signature'),
      });
      if (!event) return res.status(401).send("Invalid signature");
      const { optedOut } = await handleResendEvent(event);
      if (optedOut.length) console.log(`[CAMPAIGN] ${event.type}: opted out ${optedOut.join(', ')}`);
      res.json({ received: true, optedOut: optedOut.length });
    } catch (error: any) {
      console.error('[CAMPAIGN] resend webhook error:', error);
      res.status(500).send("Webhook error");
    }
  });

  app.get("/api/wholesale/customers/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const customer = await storage.getWholesaleCustomer(req.params.id);
      if (!customer) {
        return res.status(404).json({ message: "Customer not found" });
      }
      res.json(customer);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching customer: " + error.message });
    }
  });

  app.post("/api/wholesale/customers", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const customer = insertWholesaleCustomerSchema.parse(req.body);
      if (customer.phone) customer.phone = formatPhoneNumber(customer.phone);
      const created = await storage.createWholesaleCustomer(customer);

      // Welcome email with the order-online link (owner decision 2026-08-31, replacing
      // the 2026-08-19 no-auto-email policy). Prod-only via WHOLESALE_APPROVAL_EMAILS;
      // best-effort — a mail hiccup must not fail account creation.
      try {
        await sendWholesaleWelcomeEmail({
          email: created.email,
          contactName: created.contactName,
          businessName: created.businessName,
          loginUrl: `${getBaseUrl()}/wholesale/login`,
          alreadyExisted: false,
        });
      } catch (e: any) {
        console.error(`[WHOLESALE] Welcome email failed for ${created.email}: ${e.message}`);
      }

      res.json(created);
    } catch (error: any) {
      res.status(400).json({ message: "Error creating customer: " + error.message });
    }
  });

  app.patch("/api/wholesale/customers/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const updates = insertWholesaleCustomerSchema.partial().parse(req.body);
      if (updates.phone) updates.phone = formatPhoneNumber(updates.phone);
      const updated = await storage.updateWholesaleCustomer(req.params.id, updates);
      if (!updated) {
        return res.status(404).json({ message: "Customer not found" });
      }
      res.json(updated);
    } catch (error: any) {
      res.status(400).json({ message: "Error updating customer: " + error.message });
    }
  });

  app.delete("/api/wholesale/customers/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const customer = await storage.getWholesaleCustomer(req.params.id);
      if (!customer) {
        return res.status(404).json({ message: "Customer not found" });
      }
      await storage.deleteWholesaleCustomer(req.params.id);
      res.json({ message: "Customer deleted successfully" });
    } catch (error: any) {
      // Return 400 for business logic errors (e.g., customer has orders)
      if (error.message?.includes("existing orders")) {
        return res.status(400).json({ message: error.message });
      }
      res.status(500).json({ message: "Error deleting customer: " + error.message });
    }
  });

  // Send wholesale customer CSV template via email
  app.post("/api/wholesale/customers/send-template", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { email } = req.body;
      if (!email) {
        return res.status(400).json({ message: "Email address required" });
      }

      const { sendFileEmail } = await import('./email.js');
      await sendFileEmail({
        to: email,
        subject: 'Wholesale Customer Import Template - Puget Sound Kombucha Co.',
        message: `Hello,

Here's the CSV template for importing wholesale customers into your system.

The template includes the following columns:

Customer Information:
• businessName - The name of the wholesale business
• contactName - Primary contact person's full name  
• email - Primary contact email (used for login)
• additionalEmails - Optional additional authorized emails separated by pipes (|)
• phone - Business phone number
• address - Full business address
• allowOnlinePayment - Optional. ACH bank payment is enabled by default; set to "false" for invoice-only

Delivery Location (Optional):
• locationName - Name of the delivery location
• locationAddress - Street address for delivery
• locationCity - City
• locationState - State (2-letter code)
• locationZipCode - ZIP code
• locationContactName - Contact person at this location (optional)
• locationContactPhone - Contact phone for this location (optional)

Instructions:
1. Fill in your customer data following the example rows provided
2. Multiple email addresses can be listed in additionalEmails separated by | (pipe) characters
3. All listed email addresses can be used to log in via email verification code
4. Location fields are optional - leave blank if the delivery location is the same as business address
5. Save the file and use the CSV import feature in your admin dashboard

If you have any questions, please don't hesitate to reach out!`,
        attachmentPath: 'wholesale_customers_import_template.csv',
        attachmentFilename: 'wholesale_customers_import_template.csv',
      });

      res.json({ message: "Template sent successfully" });
    } catch (error: any) {
      console.error('[API] Failed to send template email:', error);
      res.status(500).json({ message: "Failed to send template: " + error.message });
    }
  });

  // Import wholesale customers from CSV
  app.post("/api/wholesale/customers/import", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { csvData } = req.body;
      if (!csvData || !Array.isArray(csvData)) {
        return res.status(400).json({ message: "Invalid CSV data format" });
      }

      const results = await storage.importWholesaleCustomers(csvData);
      res.json(results);
    } catch (error: any) {
      console.error('[API] CSV import error:', error);
      res.status(500).json({ message: "Import failed: " + error.message });
    }
  });

  // Staff routes for managing wholesale customer locations
  app.get("/api/wholesale/customers/:customerId/locations", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const locations = await storage.getWholesaleLocations(req.params.customerId);
      res.json(locations);
    } catch (error: any) {
      console.error('[API] Error fetching locations:', error);
      res.status(500).json({ message: "Error fetching locations: " + error.message });
    }
  });

  app.post("/api/wholesale/customers/:customerId/locations", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const location = insertWholesaleLocationSchema.parse({
        ...req.body,
        customerId: req.params.customerId,
      });
      const created = await storage.createWholesaleLocation(location);
      res.json(created);
    } catch (error: any) {
      res.status(400).json({ message: "Error creating location: " + error.message });
    }
  });

  app.patch("/api/wholesale/customers/:customerId/locations/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      // Verify the location belongs to the specified customer
      const location = await storage.getWholesaleLocation(req.params.id);
      if (!location) {
        return res.status(404).json({ message: "Location not found" });
      }
      if (location.customerId !== req.params.customerId) {
        return res.status(403).json({ message: "Location does not belong to this customer" });
      }

      // lat/long are the server's geocoding cache; an edited address moves the pin.
      const updates = insertWholesaleLocationSchema
        .partial()
        .omit({ customerId: true, latitude: true, longitude: true })
        .parse(req.body);
      const pin = await geocodeForEdit(location, updates);
      const updated = await storage.updateWholesaleLocation(req.params.id, { ...updates, ...pin });
      if (!updated) {
        return res.status(404).json({ message: "Location not found" });
      }
      res.json(updated);
    } catch (error: any) {
      res.status(400).json({ message: "Error updating location: " + error.message });
    }
  });

  app.delete("/api/wholesale/customers/:customerId/locations/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      // Verify the location belongs to the specified customer
      const location = await storage.getWholesaleLocation(req.params.id);
      if (!location) {
        return res.status(404).json({ message: "Location not found" });
      }
      if (location.customerId !== req.params.customerId) {
        return res.status(403).json({ message: "Location does not belong to this customer" });
      }

      await storage.deleteWholesaleLocation(req.params.id);
      res.json({ message: "Location deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting location: " + error.message });
    }
  });

  // Retail customer routes (staff and admin access)
  /** Create a 7-day set-password token and send (or log-suppress) the retail welcome. */
  async function sendRetailWelcome(user: { id: string; email: string | null; firstName: string | null; username: string }): Promise<'sent' | 'suppressed' | 'no-email'> {
    if (!user.email) return 'no-email';
    const token = crypto.randomBytes(32).toString('hex');
    await storage.createPasswordResetToken(user.id, token, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
    await sendRetailWelcomeEmail({
      to: user.email,
      name: user.firstName || user.username,
      setPasswordUrl: `${getBaseUrl()}/reset-password?token=${token}`,
    });
    if (retailWelcomeEmailsEnabled()) {
      await pool.query('update users set welcome_sent_at = now() where id = $1', [user.id]);
      return 'sent';
    }
    return 'suppressed';
  }

  // Staff adds a retail customer; the welcome email (with its set-password link) is
  // opt-in per add and only actually sends where RETAIL_WELCOME_EMAILS=true (production).
  app.post("/api/retail/customers", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const schema = z.object({
        firstName: z.string().trim().min(1),
        lastName: z.string().trim().optional().default(''),
        email: z.string().trim().email(),
        phone: z.string().trim().optional().default(''),
        sendWelcome: z.boolean().optional().default(true),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Invalid customer data", errors: parsed.error.errors });
      const { firstName, lastName, email, phone, sendWelcome } = parsed.data;
      const existing = await storage.getUserByEmail(email);
      if (existing) return res.status(409).json({ message: `${email} already has an account` });
      const username = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '_') + '-' + crypto.randomUUID().slice(0, 6);
      const user = await storage.createUser({ username, email, firstName, lastName: lastName || undefined, phoneNumber: phone });
      const welcome = sendWelcome ? await sendRetailWelcome(user) : 'skipped';
      console.log(`[RETAIL] Customer added by staff: ${email} (welcome: ${welcome})`);
      res.status(201).json({ user, welcome });
    } catch (e: any) {
      res.status(500).json({ message: "Error adding customer: " + e.message });
    }
  });

  app.post("/api/retail/customers/:id/send-welcome", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const user = await storage.getUser(req.params.id);
      if (!user) return res.status(404).json({ message: "Customer not found" });
      if (user.role !== 'user') return res.status(400).json({ message: "Welcome emails are for retail customers only" });
      const welcome = await sendRetailWelcome(user);
      res.json({ welcome });
    } catch (e: any) {
      res.status(500).json({ message: "Error sending welcome: " + e.message });
    }
  });

  // The migration send: one button emails every retail customer who hasn't gotten a
  // welcome yet. Subscribers get the variant asking for their card (with their real
  // cadence, items, and first-charge deadline); everyone else gets the standard
  // welcome. Targets welcome_sent_at IS NULL, so re-running never double-emails.
  app.post("/api/retail/customers/send-welcome-all", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const dryRun = req.body?.dryRun === true;
      const pending = await pool.query(
        `select u.id, u.email, u.first_name, u.username, rs.id as sub_id, rs.subscription_frequency, rs.next_charge_at
           from users u
           left join retail_subscriptions rs on rs.user_id = u.id and rs.status = 'active'
          where u.role = 'user' and u.deleted_at is null and u.email is not null and u.welcome_sent_at is null
          order by u.email`
      );
      const rows = pending.rows;
      const subscribers = rows.filter((r: any) => r.sub_id);
      if (dryRun) {
        return res.json({
          dryRun: true,
          total: rows.length,
          subscribers: subscribers.map((r: any) => r.email),
          regulars: rows.length - subscribers.length,
          emailsEnabled: retailWelcomeEmailsEnabled(),
        });
      }
      if (!retailWelcomeEmailsEnabled()) {
        return res.status(400).json({ message: "RETAIL_WELCOME_EMAILS is not enabled in this environment — nothing sent." });
      }
      const results = { sent: 0, subscriberVariant: 0, failed: [] as string[] };
      for (const r of rows) {
        try {
          const token = crypto.randomBytes(32).toString('hex');
          await storage.createPasswordResetToken(r.id, token, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
          const setPasswordUrl = `${getBaseUrl()}/reset-password?token=${token}`;
          const name = r.first_name || r.username;
          if (r.sub_id) {
            const items = await pool.query(
              `select rsi.quantity, coalesce(f.name, 'Mixed') as flavor
                 from retail_subscription_items rsi
                 join retail_products rp on rp.id = rsi.retail_product_id
                 left join flavors f on f.id = rp.flavor_id
                where rsi.subscription_id = $1`, [r.sub_id]);
            const itemsLabel = items.rows
              .map((i: any) => `${i.quantity > 1 ? i.quantity + 'x ' : ''}${i.flavor} case`)
              .join(' + ');
            const deadline = r.next_charge_at
              ? new Date(r.next_charge_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/Los_Angeles' })
              : 'your next charge date';
            await sendSubscriberMigrationEmail({
              to: r.email, name, setPasswordUrl,
              cadence: frequencyLabel(r.subscription_frequency),
              items: itemsLabel, deadline,
            });
            results.subscriberVariant++;
          } else {
            await sendRetailWelcomeEmail({ to: r.email, name, setPasswordUrl });
          }
          await pool.query('update users set welcome_sent_at = now() where id = $1', [r.id]);
          results.sent++;
        } catch (e: any) {
          console.error(`[MIGRATION EMAIL] failed for ${r.email}: ${e.message}`);
          results.failed.push(r.email);
        }
      }
      console.log(`[MIGRATION EMAIL] sent ${results.sent} (${results.subscriberVariant} subscriber variant), ${results.failed.length} failed`);
      res.json(results);
    } catch (e: any) {
      res.status(500).json({ message: "Error sending welcomes: " + e.message });
    }
  });

  // Shopify customer export import. Deliberately NO welcome emails here — an import must
  // never mass-email real people by surprise; staff send welcomes per customer afterward.
  app.post("/api/retail/customers/import", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const rows = req.body?.rows;
      if (!Array.isArray(rows)) return res.status(400).json({ message: "rows array required" });
      const results = { imported: 0, skipped: 0, errors: [] as string[] };
      for (const row of rows.slice(0, 5000)) {
        const email = String(row.email || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          if (email) results.errors.push(`Skipped invalid email "${email}"`);
          continue;
        }
        const existing = await storage.getUserByEmail(email);
        if (existing) { results.skipped++; continue; }
        const username = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '_') + '-' + crypto.randomUUID().slice(0, 6);
        await storage.createUser({
          username,
          email,
          firstName: String(row.firstName || '').trim() || undefined,
          lastName: String(row.lastName || '').trim() || undefined,
          phoneNumber: String(row.phone || '').trim(),
        });
        results.imported++;
      }
      console.log(`[RETAIL] Customer import: ${results.imported} created, ${results.skipped} already existed, ${results.errors.length} rejected`);
      res.json(results);
    } catch (e: any) {
      res.status(500).json({ message: "Import failed: " + e.message });
    }
  });

  // Staff-entered retail order (phone/walk-in): no Stripe payment — pay at pickup. Uses
  // the same v2 item rows as checkout, so the orders board and stock fulfilment treat it
  // like any other order.
  app.post("/api/retail/orders", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const schema = z.object({
        userId: z.string().min(1),
        items: z.array(z.object({
          retailProductId: z.string().min(1),
          selectedFlavorId: z.string().optional().nullable(),
          quantity: z.number().int().min(1).max(50),
        })).min(1),
        pickupDate: z.string().optional().nullable(),
        notes: z.string().optional(),
        // Comped cases, or orders migrated from the old system that were already
        // paid there: goods move, no money is owed (and none hits Filing Numbers).
        noCharge: z.boolean().optional().default(false),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Invalid order", errors: parsed.error.errors });
      const user = await storage.getUser(parsed.data.userId);
      if (!user || !user.email) return res.status(400).json({ message: "Customer not found" });
      // The day typed on the form, kept as midnight in Seattle like every other dated
      // retail order. `new Date('YYYY-MM-DD')` made it midnight UTC, the afternoon before.
      const pickupDay = parsed.data.pickupDate ? pickupDayFromYMD(parsed.data.pickupDate) : null;
      if (parsed.data.pickupDate && !pickupDay) return res.status(400).json({ message: "That pickup date isn't a real day. No order was made." });

      let subtotal = 0;
      let deposit = 0;
      const lines: Array<{ retailProductId: string; selectedFlavorId: string | null; quantity: number; unitPrice: string }> = [];
      for (const item of parsed.data.items) {
        const [rp] = await db.select().from(retailProducts).where(eq(retailProducts.id, item.retailProductId));
        if (!rp) return res.status(400).json({ message: `Unknown product ${item.retailProductId}` });
        subtotal += Number(rp.price) * item.quantity;
        deposit += Number(rp.deposit || 0) * item.quantity;
        lines.push({ retailProductId: rp.id, selectedFlavorId: item.selectedFlavorId || null, quantity: item.quantity, unitPrice: parsed.data.noCharge ? '0.00' : String(rp.price) });
      }
      if (parsed.data.noCharge) { subtotal = 0; deposit = 0; }
      const total = subtotal + deposit;

      // Same ORDxxxxxx series checkout mints; retry past the rare collision.
      let order: any = null;
      for (let attempt = 0; !order; attempt++) {
        const cntRes: any = await db.execute(sql`SELECT COUNT(*)::int AS n FROM retail_orders`);
        const orderNumber = `ORD${String(Number(cntRes.rows[0].n) + 1 + attempt).padStart(6, '0')}`;
        try {
          order = await storage.createRetailOrder({
            orderNumber,
            userId: user.id,
            customerName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.username,
            customerEmail: user.email,
            customerPhone: user.phoneNumber || '',
            pickupDate: pickupDay,
            subtotal: subtotal.toFixed(2),
            taxAmount: '0.00',
            depositAmount: deposit.toFixed(2),
            totalAmount: total.toFixed(2),
            notes: (() => {
              const tail = parsed.data.noCharge ? 'staff-entered, NO CHARGE' : 'staff-entered, pay at pickup';
              return parsed.data.notes?.trim() ? `${parsed.data.notes.trim()} — ${tail}` : `${tail.charAt(0).toUpperCase()}${tail.slice(1)}`;
            })(),
          } as any);
        } catch (err: any) {
          if (attempt >= 5 || !String(err?.message || '').includes('unique')) throw err;
        }
      }
      for (const line of lines) {
        await storage.addRetailOrderItemV2({ orderId: order.id, ...line });
      }
      console.log(`[RETAIL] Staff order ${order.orderNumber} for ${user.email}: ${total.toFixed(2)} (pay at pickup)`);
      res.status(201).json(order);
    } catch (e: any) {
      res.status(500).json({ message: "Error creating order: " + e.message });
    }
  });

  // A staff-placed order charged to the customer's card on file (owner, 2026-12-03:
  // "We want to be able to place it on their behalf and have it charge"). The first
  // route says which cards there are, and whether a charge for this customer is still
  // unconfirmed; the second places the order and charges a card; the third checks an
  // unconfirmed charge, which only reads what Stripe has. How a charge is kept from
  // happening twice, and an order from existing unpaid, is in
  // server/staff-order-charge.ts. Open to whoever can place a staff order.
  app.get("/api/retail/customers/:id/cards", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const user = await storage.getUser(req.params.id);
      if (!user) return res.status(404).json({ message: "Customer not found" });
      res.json({
        ready: staffChargesReady(),
        cards: await cardsOnFile(user.stripeCustomerId),
        // Kept on the server, so a reload or another device still sees it.
        unsettled: await unsettledChargeFor(user.id),
      });
    } catch (e: any) {
      res.status(502).json({ message: "Stripe couldn't be reached to look up the card on file: " + e.message });
    }
  });

  app.post("/api/retail/orders/charge-card", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const schema = z.object({
        // Made up by the page for one attempt, and sent again only to ask about that attempt.
        attemptId: z.string().regex(/^[A-Za-z0-9-]{16,64}$/),
        userId: z.string().min(1),
        items: z.array(z.object({
          retailProductId: z.string().min(1),
          selectedFlavorId: z.string().optional().nullable(),
          quantity: z.number().int().min(1).max(50),
        })).min(1).max(40),
        pickupDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
        notes: z.string().max(1000).optional(),
        paymentMethodId: z.string().min(3).max(100),
        // What the page showed the person who pressed Charge.
        expectedTotalCents: z.number().int().positive(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "That order couldn't be read. Nothing was charged.", problem: "invalid" });
      const staffName = `${req.user?.firstName ?? ""} ${req.user?.lastName ?? ""}`.trim() || req.user?.username || null;
      const result = await chargeStaffOrder({
        ...parsed.data,
        pickupDate: parsed.data.pickupDate ?? null,
        staff: req.user?.id ? { id: req.user.id, name: staffName ?? "staff" } : null,
      });
      if (result.ok) return res.status(201).json({ order: result.order, charged: result.charged });
      res.status(result.status).json({ message: result.message, problem: result.problem, totals: result.totals, earlier: result.earlier });
    } catch (e: any) {
      // Not an answer from Stripe: the database, most likely, and possibly after
      // Stripe was asked. So this is never reported as "nothing was charged".
      console.error("[RETAIL] Staff card charge failed unexpectedly:", e);
      res.status(500).json({
        message: "Something went wrong while placing this order, and it isn't known whether the card was charged. Don't start a new charge. Press Check again.",
        problem: "uncertain",
      });
    }
  });

  app.post("/api/retail/orders/charge-card/:attemptId/check", isAuthenticated, isAdmin, async (req, res) => {
    try {
      if (!/^[A-Za-z0-9-]{16,64}$/.test(req.params.attemptId)) return res.status(400).json({ message: "That charge isn't on record.", problem: "invalid" });
      const result = await checkStaffCharge(req.params.attemptId);
      if (result.ok) return res.status(201).json({ order: result.order, charged: result.charged });
      res.status(result.status).json({ message: result.message, problem: result.problem });
    } catch (e: any) {
      console.error("[RETAIL] Checking a staff card charge failed unexpectedly:", e);
      res.status(500).json({ message: "The check itself failed, so nothing has changed and it still isn't known whether the card was charged. Check again in a moment.", problem: "uncertain" });
    }
  });

  // An admin closes an open charge as not charged after looking in Stripe themselves
  // (review, 2026-12-07). Stripe is read once more first; a payment found settles it.
  app.post("/api/retail/orders/charge-card/:attemptId/close", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      if (!/^[A-Za-z0-9-]{16,64}$/.test(req.params.attemptId)) return res.status(400).json({ message: "That charge isn't on record.", problem: "invalid" });
      const admin = req.originalUser || req.user;
      const result = await closeStaffChargeNotCharged(req.params.attemptId, admin.id);
      if (result.ok) return res.status(201).json({ order: result.order, charged: result.charged });
      res.status(result.status).json({ message: result.message, problem: result.problem });
    } catch (e: any) {
      console.error("[RETAIL] Closing a staff card charge failed unexpectedly:", e);
      res.status(500).json({ message: "Closing it failed, so nothing has changed. Try again in a moment.", problem: "uncertain" });
    }
  });

  app.get("/api/retail/customers", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const searchQuery = typeof req.query.search === 'string' ? req.query.search : undefined;
      const customers = await storage.getRetailCustomers(searchQuery);
      res.json(customers);
    } catch (error: any) {
      console.error("Error fetching retail customers:", error);
      res.status(500).json({ message: "Error fetching retail customers: " + error.message });
    }
  });

  // Backfill Stripe customer IDs for existing users (super admin only)
  app.post("/api/admin/backfill-stripe-customers", isAuthenticated, isSuperAdmin, async (req: any, res) => {
    try {
      const dryRun = req.body?.dryRun === true;
      const actor = req.user?.username || 'unknown';
      
      console.log(`[Stripe Backfill] Starting backfill process (actor: ${actor}, dryRun: ${dryRun}, timestamp: ${new Date().toISOString()})...`);
      
      // Get all users without Stripe customer IDs
      const usersWithoutStripe = await storage.getUsersWithoutStripeId();
      
      console.log(`[Stripe Backfill] Found ${usersWithoutStripe.length} users without Stripe customer IDs`);
      
      // Dry run mode - return projected user list without invoking Stripe
      if (dryRun) {
        const userList = usersWithoutStripe.map(u => ({
          userId: u.id,
          username: u.username,
          email: u.email,
          role: u.role,
        }));
        
        console.log(`[Stripe Backfill] Dry run complete - ${userList.length} users would be processed`);
        return res.json({
          dryRun: true,
          message: `Dry run: ${userList.length} users would be processed`,
          total: userList.length,
          users: userList,
        });
      }
      
      const results = {
        total: usersWithoutStripe.length,
        successful: 0,
        failed: 0,
        errors: [] as { userId: string; username: string; error: string }[],
      };
      
      // Process each user
      for (const user of usersWithoutStripe) {
        try {
          console.log(`[Stripe Backfill] Processing user ${user.username} (${user.id})...`);
          
          // Determine name based on role
          let firstName = user.username;
          let lastName: string | undefined = undefined;
          
          // For wholesale customers, try to get business name
          if (user.role === 'wholesale_customer') {
            const wholesaleCustomer = await storage.getWholesaleCustomerByUserId(user.id);
            if (wholesaleCustomer?.contactName) {
              const nameParts = wholesaleCustomer.contactName.split(' ');
              firstName = nameParts[0];
              lastName = nameParts.slice(1).join(' ') || undefined;
            }
          }
          
          // Create Stripe customer
          const stripeCustomerId = await createStripeCustomer({
            userId: user.id,
            email: user.email,
            phoneNumber: user.phoneNumber,
            firstName,
            lastName,
            username: user.username,
          });
          
          if (stripeCustomerId) {
            results.successful++;
            console.log(`[Stripe Backfill] ✓ Created Stripe customer for ${user.username}: ${stripeCustomerId}`);
          } else {
            results.failed++;
            results.errors.push({
              userId: user.id,
              username: user.username,
              error: "Stripe customer creation returned null",
            });
            console.log(`[Stripe Backfill] ✗ Failed to create Stripe customer for ${user.username}`);
          }
        } catch (error: any) {
          results.failed++;
          results.errors.push({
            userId: user.id,
            username: user.username,
            error: error.message || "Unknown error",
          });
          console.error(`[Stripe Backfill] ✗ Error creating Stripe customer for ${user.username}:`, error);
        }
      }
      
      console.log(`[Stripe Backfill] Complete: ${results.successful} successful, ${results.failed} failed`);
      
      res.json({
        message: `Backfill complete: ${results.successful} successful, ${results.failed} failed`,
        ...results,
      });
    } catch (error: any) {
      console.error("[Stripe Backfill] Error during backfill:", error);
      res.status(500).json({ message: "Error during backfill: " + error.message });
    }
  });

  // Wholesale location routes (staff and admin access)
  app.get("/api/wholesale/locations/:customerId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const locations = await storage.getWholesaleLocations(req.params.customerId);
      res.json(locations);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching locations: " + error.message });
    }
  });

  app.post("/api/wholesale/locations", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const location = insertWholesaleLocationSchema.parse(req.body);
      const created = await storage.createWholesaleLocation(location);
      res.json(created);
    } catch (error: any) {
      res.status(400).json({ message: "Error creating location: " + error.message });
    }
  });

  app.patch("/api/wholesale/locations/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const location = await storage.getWholesaleLocation(req.params.id);
      if (!location) {
        return res.status(404).json({ message: "Location not found" });
      }
      const updates = insertWholesaleLocationSchema
        .partial()
        .omit({ latitude: true, longitude: true })
        .parse(req.body);
      const pin = await geocodeForEdit(location, updates);
      const updated = await storage.updateWholesaleLocation(req.params.id, { ...updates, ...pin });
      if (!updated) {
        return res.status(404).json({ message: "Location not found" });
      }
      res.json(updated);
    } catch (error: any) {
      res.status(400).json({ message: "Error updating location: " + error.message });
    }
  });

  app.delete("/api/wholesale/locations/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      await storage.deleteWholesaleLocation(req.params.id);
      res.json({ message: "Location deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting location: " + error.message });
    }
  });

  // Wholesale location routes (wholesale customer access)
  app.get("/api/wholesale-customer/locations", isAuthenticated, isWholesaleCustomer, async (req: any, res) => {
    try {
      const wholesaleCustomer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!wholesaleCustomer) {
        // Pending contacts can pick a delivery address for the order they're building —
        // names and streets only, no phone numbers or delivery notes.
        const pending = await getPendingClaim(req.user.id);
        if (pending) {
          const locs = await storage.getWholesaleLocations(pending.customer.id);
          return res.json(locs.filter((l) => l.isActive).map((l) => ({
            id: l.id, customerId: l.customerId, locationName: l.locationName, address: l.address,
            city: l.city, state: l.state, zipCode: l.zipCode, isActive: l.isActive,
            contactName: null, contactPhone: null, deliveryInstructions: null,
          })));
        }
        return res.status(404).json({ message: "Wholesale customer not found" });
      }
      const locations = await storage.getWholesaleLocations(wholesaleCustomer.id);
      // driverNotes are ours, not the customer's — they never leave the staff side.
      res.json(locations.map(({ driverNotes: _internal, ...l }) => l));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching locations: " + error.message });
    }
  });

  app.post("/api/wholesale-customer/locations", isAuthenticated, isWholesaleCustomer, async (req: any, res) => {
    try {
      const wholesaleCustomer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!wholesaleCustomer) {
        return res.status(404).json({ message: "Wholesale customer not found" });
      }
      // customerId comes from the session, never the body. lat/long are a server-side
      // geocoding cache that feeds delivery routing — a client must not be able to set
      // them, or an address could be routed to arbitrary coordinates.
      const location = insertWholesaleLocationSchema
        .omit({ latitude: true, longitude: true, driverNotes: true })
        .parse({ ...req.body, customerId: wholesaleCustomer.id });
      const { driverNotes: _internal, ...created } = await storage.createWholesaleLocation(location);
      res.json(created);
    } catch (error: any) {
      res.status(400).json({ message: "Error creating location: " + error.message });
    }
  });

  app.patch("/api/wholesale-customer/locations/:id", isAuthenticated, isWholesaleCustomer, async (req: any, res) => {
    try {
      const wholesaleCustomer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!wholesaleCustomer) {
        return res.status(404).json({ message: "Wholesale customer not found" });
      }
      
      // Verify the location belongs to this customer
      const location = await storage.getWholesaleLocation(req.params.id);
      if (!location) {
        return res.status(404).json({ message: "Location not found" });
      }
      if (location.customerId !== wholesaleCustomer.id) {
        return res.status(403).json({ message: "Forbidden: Location belongs to another customer" });
      }

      // customerId MUST be omitted: `.partial()` made it an optional writable field, so a
      // customer could have reassigned their location onto another company's account.
      // lat/long are server-managed geocoding output that feeds delivery routing;
      // an edited address moves the pin.
      const updates = insertWholesaleLocationSchema
        .omit({ customerId: true, latitude: true, longitude: true, driverNotes: true })
        .partial()
        .parse(req.body);
      const pin = await geocodeForEdit(location, updates);
      const updated = await storage.updateWholesaleLocation(req.params.id, { ...updates, ...pin });
      const { driverNotes: _internal, ...visible } = updated ?? ({} as any);
      res.json(updated ? visible : updated);
    } catch (error: any) {
      res.status(400).json({ message: "Error updating location: " + error.message });
    }
  });

  app.delete("/api/wholesale-customer/locations/:id", isAuthenticated, isWholesaleCustomer, async (req: any, res) => {
    try {
      const wholesaleCustomer = await storage.getWholesaleCustomerByUserId(req.user.id);
      if (!wholesaleCustomer) {
        return res.status(404).json({ message: "Wholesale customer not found" });
      }
      
      // Verify the location belongs to this customer
      const location = await storage.getWholesaleLocation(req.params.id);
      if (!location) {
        return res.status(404).json({ message: "Location not found" });
      }
      if (location.customerId !== wholesaleCustomer.id) {
        return res.status(403).json({ message: "Forbidden: Location belongs to another customer" });
      }
      
      await storage.deleteWholesaleLocation(req.params.id);
      res.json({ message: "Location deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting location: " + error.message });
    }
  });

  // Wholesale order routes (staff and admin access)
  app.get("/api/wholesale/orders", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : undefined;
      const offset = req.query.offset ? parseInt(req.query.offset as string) : undefined;
      const result = await storage.getWholesaleOrders({ limit, offset });
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching orders: " + error.message });
    }
  });

  app.get("/api/wholesale/orders/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
      res.json(order);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching order: " + error.message });
    }
  });

  app.get("/api/wholesale/delivery-report", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { date, startDate, endDate } = req.query;
      
      // Handle weekly date range query
      if (startDate && endDate) {
        if (typeof startDate !== 'string' || typeof endDate !== 'string') {
          return res.status(400).json({ message: "Start and end dates must be strings" });
        }
        
        const start = new Date(startDate);
        const end = new Date(endDate);
        
        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
          return res.status(400).json({ message: "Invalid date format" });
        }
        
        const orders = await storage.getWholesaleOrdersByDeliveryDateRange(start, end);
        return res.json(await enrichOrdersWithLocation(orders));
      }
      
      // Handle single date query (daily)
      if (!date || typeof date !== 'string') {
        return res.status(400).json({ message: "Date parameter is required" });
      }

      const deliveryDate = new Date(date);
      if (isNaN(deliveryDate.getTime())) {
        return res.status(400).json({ message: "Invalid date format" });
      }

      const orders = await storage.getWholesaleOrdersByDeliveryDate(deliveryDate);
      res.json(await enrichOrdersWithLocation(orders));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching delivery report: " + error.message });
    }
  });

  /** Attach each order's delivery location so reports can show the store, not just
   *  the chain — and the store's own address/contact instead of blank account fields. */
  async function enrichOrdersWithLocation(orders: Array<{ locationId: string | null; customerId: string }>) {
    const locationCache = new Map<string, any>();
    return Promise.all(orders.map(async (order) => {
      let location = null;
      if (order.locationId) {
        if (!locationCache.has(order.locationId)) {
          locationCache.set(order.locationId, await storage.getWholesaleLocation(order.locationId));
        }
        location = locationCache.get(order.locationId) ?? null;
      }
      return { ...order, location };
    }));
  }

  app.get("/api/retail/pickup-report", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { date } = req.query;
      if (!date || typeof date !== 'string') {
        return res.status(400).json({ message: "Date parameter is required" });
      }

      // Parse YYYY-MM-DD format consistently in UTC to avoid timezone issues
      const dateMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!dateMatch) {
        return res.status(400).json({ message: "Invalid date format. Expected YYYY-MM-DD" });
      }

      const [, year, month, day] = dateMatch;
      const pickupDate = new Date(Date.UTC(parseInt(year), parseInt(month) - 1, parseInt(day)));

      // Shipped orders share the date column (their ship day) but are not pickups, and
      // neither are the ones put on a delivery day.
      const orders = (await storage.getRetailOrdersByPickupDate(pickupDate))
        .filter((o) => o.fulfillmentMethod !== 'ship' && o.fulfillmentMethod !== RETAIL_DELIVERY);
      res.json(orders);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching pickup report: " + error.message });
    }
  });

  // ===========================================================================
  // Retail shipping (owner, 2026-10-05) — settings, boxes, Monday labels, tracking
  // ===========================================================================

  app.get("/api/admin/shipping/settings", isAuthenticated, isAdmin, async (_req, res) => {
    try {
      const [settings, boxes] = await Promise.all([getShippingSettings(), getAllBoxes()]);
      let stripeTax: { status: string; detail?: string } = { status: 'unknown' };
      if (stripe) {
        try {
          const ts = await stripe.tax.settings.retrieve();
          stripeTax = { status: ts.status, detail: ts.status === 'active' ? undefined : 'Finish Stripe Tax setup in the Stripe Dashboard (origin address + registrations). Until then shipped orders fall back to the WA flat rate.' };
        } catch (e: any) {
          stripeTax = { status: 'unavailable', detail: e?.message };
        }
      } else {
        stripeTax = { status: 'no_stripe' };
      }
      res.json({ settings, boxes, provider: shippingProviderStatus(), stripeTax, nextShipDate: nextShipDate(new Date(), settings.shipWeekday).toISOString() });
    } catch (error: any) {
      res.status(500).json({ message: "Error loading shipping settings: " + error.message });
    }
  });

  app.put("/api/admin/shipping/settings", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const patch = z.object({
        enabled: z.boolean().optional(),
        shipFrom: z.object({ name: z.string(), company: z.string(), street1: z.string(), city: z.string(), state: z.string(), zip: z.string(), phone: z.string(), email: z.string() }).partial().optional(),
        shipWeekday: z.number().int().min(0).max(6).optional(),
        maxTransitDays: z.number().int().min(1).max(7).optional(),
        flatFeeCents: z.number().int().min(0).optional(),
        markupPercent: z.number().min(0).max(200).optional(),
        excludedStates: z.array(z.string()).optional(),
        stripeTaxCode: z.string().optional(),
        defaultCanWeightOz: z.number().min(1).max(64).optional(),
      }).parse(req.body);
      const settings = await saveShippingSettings(patch as any);
      res.json({ settings });
    } catch (error: any) {
      if (error.name === 'ZodError') return res.status(400).json({ message: "Validation error", errors: error.errors });
      res.status(500).json({ message: "Error saving shipping settings: " + error.message });
    }
  });

  const boxBodySchema = insertShippingBoxSchema.extend({
    lengthIn: z.coerce.number().positive(), widthIn: z.coerce.number().positive(), heightIn: z.coerce.number().positive(),
    tareWeightOz: z.coerce.number().min(0), icePackWeightOz: z.coerce.number().min(0),
    canCapacity: z.coerce.number().int().positive(), icePackCount: z.coerce.number().int().min(0),
    packagingFeeCents: z.coerce.number().int().min(0), displayOrder: z.coerce.number().int().optional(),
  });
  const boxRow = (b: z.infer<typeof boxBodySchema>) => ({
    ...b,
    lengthIn: b.lengthIn.toFixed(2), widthIn: b.widthIn.toFixed(2), heightIn: b.heightIn.toFixed(2),
    tareWeightOz: b.tareWeightOz.toFixed(2), icePackWeightOz: b.icePackWeightOz.toFixed(2),
  });

  app.post("/api/admin/shipping/boxes", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const body = boxBodySchema.parse(req.body);
      const [box] = await db.insert(shippingBoxes).values(boxRow(body)).returning();
      await saveShippingSettings({}); // bump version: quotes cached against the old box set are stale
      res.json(box);
    } catch (error: any) {
      if (error.name === 'ZodError') return res.status(400).json({ message: "Validation error", errors: error.errors });
      res.status(500).json({ message: "Error adding box: " + error.message });
    }
  });

  app.patch("/api/admin/shipping/boxes/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const body = boxBodySchema.partial().parse(req.body);
      const set: Record<string, unknown> = { ...body };
      for (const k of ['lengthIn', 'widthIn', 'heightIn', 'tareWeightOz', 'icePackWeightOz'] as const) {
        if (body[k] !== undefined) set[k] = (body[k] as number).toFixed(2);
      }
      const [box] = await db.update(shippingBoxes).set(set as any).where(eq(shippingBoxes.id, req.params.id)).returning();
      if (!box) return res.status(404).json({ message: "Box not found" });
      await saveShippingSettings({});
      res.json(box);
    } catch (error: any) {
      if (error.name === 'ZodError') return res.status(400).json({ message: "Validation error", errors: error.errors });
      res.status(500).json({ message: "Error updating box: " + error.message });
    }
  });

  // Retire rather than delete: paid orders' quotes name the box by id and labels
  // may still be re-rated against it.
  app.delete("/api/admin/shipping/boxes/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const [box] = await db.update(shippingBoxes).set({ isActive: false }).where(eq(shippingBoxes.id, req.params.id)).returning();
      if (!box) return res.status(404).json({ message: "Box not found" });
      await saveShippingSettings({});
      res.json(box);
    } catch (error: any) {
      res.status(500).json({ message: "Error retiring box: " + error.message });
    }
  });

  /** "What would N cans to this address cost?" — the owner's sanity check on the settings page. */
  app.post("/api/admin/shipping/test-quote", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const body = z.object({ cans: z.coerce.number().int().positive(), shipTo: shipToSchema, subtotal: z.coerce.number().min(0).optional() }).parse(req.body);
      const settings = await getShippingSettings();
      const quote = await quoteShipping({
        retailLines: [{ quantity: body.cans, retailProduct: { cansPerUnit: 1, canWeightOz: settings.defaultCanWeightOz } }],
        legacyLineCount: 0,
        to: validateShipTo(body.shipTo),
        settings: { ...settings, enabled: true },
      });
      const tax = await calculateShippedOrderTax(stripe, { subtotalCents: Math.round((body.subtotal ?? 0) * 100), shippingCents: quote.totalCents, to: validateShipTo(body.shipTo), settings });
      res.json({ quote, tax });
    } catch (error: any) {
      if (error instanceof ShippingError) return res.status(error.status).json({ message: error.message, code: error.code });
      if (error.name === 'ZodError') return res.status(400).json({ message: "Please complete the address and can count." });
      res.status(500).json({ message: "Test quote failed: " + error.message });
    }
  });

  /** Buy labels for one shipped order and mark it shipped (fulfilled → stock deducts). */
  async function shipOrder(orderId: string, userId: string | undefined): Promise<{ order: any; labels: ShippingLabel[]; alreadyHad: boolean }> {
    const bought = await purchaseLabelsForOrder(orderId);
    const order = await storage.updateRetailOrderStatus(orderId, 'fulfilled', userId);
    if (!bought.alreadyHad && order) {
      const { sendOrderShippedEmail } = await import('./email');
      sendOrderShippedEmail({
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        orderNumber: order.orderNumber,
        addressLines: [
          order.shipName ?? order.customerName,
          [order.shipAddress1, order.shipAddress2].filter(Boolean).join(', '),
          `${order.shipCity}, ${order.shipState} ${order.shipZip}`,
        ],
        packages: bought.labels.map((l) => ({ carrier: l.carrier, service: l.service, trackingNumber: l.trackingNumber, trackingUrl: l.trackingUrl, boxName: l.boxName })),
      }).catch((e) => console.error(`[SHIPPING] shipped email for ${order.orderNumber}:`, e));
    }
    return { order, labels: bought.labels, alreadyHad: bought.alreadyHad };
  }

  app.post("/api/staff/shipping/orders/:id/labels", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const result = await shipOrder(req.params.id, req.user?.id);
      res.json(result);
    } catch (error: any) {
      if (error instanceof ShippingError) return res.status(error.status).json({ message: error.message, code: error.code });
      console.error("Label purchase error:", error);
      res.status(500).json({ message: "Couldn't buy the label: " + error.message });
    }
  });

  /**
   * The week a board request asks for, as weeks from the calendar week holding today, and
   * which week is the ACTIVE one: the board's default view, the calendar week holding today
   * until it jumps to the coming week once SATURDAY morning hits (owner, 2026-09-04: the
   * weekend is prep time for the coming week).
   * - week=active: the active week, decided here at every request. The board is left open
   *   on a wall tablet for days, and the page used to work the week out once, when it
   *   loaded. Open since Friday, it went on asking for the week just ended through the
   *   weekend, which shows finished work only, so every open order left the board; open
   *   since the weekend, it asked for a later week from Monday (review, 2026-12-16).
   * - week=YYYY-MM-DD: the week holding that day, which stays the same week as the days go
   *   by. What the page sends once someone has moved to another week, and what it names the
   *   week of the labels PDF and the stickers CSV by: a count from "today" made on Friday
   *   means another week on Monday.
   * - weekOffset=n: weeks from the calendar week holding today. What the page sent before,
   *   kept for a page still open from then.
   * A `week` that can't be read is the active week.
   */
  function boardWeek(week: unknown, weekOffset: unknown): { weekOffset: number; activeOffset: number } {
    const pacificDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short' }).format(new Date());
    const activeOffset = pacificDay === 'Sat' || pacificDay === 'Sun' ? 1 : 0;
    const clamp = (n: number) => Math.max(-26, Math.min(26, n));
    if (typeof week !== 'string') {
      const n = parseInt(String(weekOffset ?? ''), 10);
      return { weekOffset: Number.isFinite(n) ? clamp(n) : 0, activeOffset };
    }
    const day = /^\d{4}-\d{2}-\d{2}$/.test(week) ? Date.parse(`${week}T12:00:00Z`) : NaN;
    // Not a date, or not a real one (February 31 would otherwise read as March 3).
    if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== week) return { weekOffset: activeOffset, activeOffset };
    const thisMonday = Date.parse(`${getPacificWeekRange(0).mondayISO}T12:00:00Z`);
    return { weekOffset: clamp(Math.floor((day - thisMonday) / (7 * 24 * 60 * 60 * 1000))), activeOffset };
  }

  /** The week's shipped orders, for its labels PDF and its stickers CSV: open ones due by
   *  the week's end (the batch to pack), ones dated in it, and ones already shipped within
   *  it (for the PDF/CSV after the fact). Nothing is bought from this list. */
  async function shipOrdersForWeek(weekOffset: number) {
    const { start, end } = getPacificWeekRange(weekOffset);
    const where = and(
      isNull(retailOrders.deletedAt),
      eq(retailOrders.fulfillmentMethod, 'ship'),
      ne(retailOrders.status, 'cancelled'),
      or(
        and(inArray(retailOrders.status, ['pending', 'packed']), lt(retailOrders.pickupDate, end)),
        and(gte(retailOrders.pickupDate, start), lt(retailOrders.pickupDate, end)),
        and(gte(retailOrders.shippedAt, start), lt(retailOrders.shippedAt, end)),
      ),
    );
    return db.select().from(retailOrders).where(where).orderBy(asc(retailOrders.customerName), asc(retailOrders.orderNumber));
  }

  // The most orders one batch may name. The board lists a week's shipments, a handful;
  // this only stops a wrong request from buying labels for an hour.
  const SHIP_BATCH_MAX_ORDERS = 100;

  /**
   * Monday: buy the labels of the board's shipping batch in one go. The page names the
   * orders, the open ones its button counted, so "Buy 1 label" buys that order's label
   * and no other.
   * Until 2026-12-17 the page named its week and the orders were picked here: every open
   * shipment due by that week's end. On a later week's board that is more than the board
   * lists there (the week's own orders, and everything still open from before it). And a
   * week more than four away was quietly read as the fourth, so a board further out bought
   * other orders' labels and not its own (review, 2026-12-17). A label is money spent, a
   * shipped email sent and stock taken off the shelf, so nothing is picked here any more.
   * A request that names no orders comes from a board opened before that change. It is
   * refused, never answered by picking a week's worth.
   * Failures are reported per order, never hidden, and so is an order that has stopped
   * being open to ship since the board listed it.
   */
  app.post("/api/staff/shipping/batch/labels", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const named: unknown = req.body?.orderIds;
      if (!Array.isArray(named)) {
        return res.status(400).json({ message: "No labels were bought. This board was opened before an update and can't say which orders it means. Reload the page, then press the button again." });
      }
      if (named.length === 0 || named.some((id) => typeof id !== 'string' || !id)) {
        return res.status(400).json({ message: "No labels were bought: the request didn't name its orders. Reload the board and try again." });
      }
      const ids = Array.from(new Set(named as string[]));
      if (ids.length > SHIP_BATCH_MAX_ORDERS) {
        return res.status(400).json({ message: `No labels were bought: one batch can hold ${SHIP_BATCH_MAX_ORDERS} orders and this one named ${ids.length}.` });
      }
      const orders = await db.select().from(retailOrders).where(inArray(retailOrders.id, ids))
        .orderBy(asc(retailOrders.customerName), asc(retailOrders.orderNumber));
      // What has become of an order since the board listed it as open to ship.
      const notOpen = (o: typeof orders[number]): string | null =>
        o.deletedAt ? "This order has been deleted. No label was bought."
        : o.fulfillmentMethod !== 'ship' ? "This is a pickup order. No label was bought."
        : o.status === 'cancelled' ? "This order has been cancelled. No label was bought."
        : o.status === 'fulfilled' ? "This order has already been shipped. No second label was bought."
        : !['pending', 'packed'].includes(o.status) ? `This order is marked ${o.status}, which is not open to ship. No label was bought.`
        : null;
      const bought: Array<{ orderNumber: string; labels: number }> = [];
      const failed: Array<{ orderNumber: string; message: string }> = [];
      for (const o of orders) {
        const why = notOpen(o);
        if (why) {
          failed.push({ orderNumber: o.orderNumber, message: why });
          continue;
        }
        try {
          const r = await shipOrder(o.id, req.user?.id);
          bought.push({ orderNumber: o.orderNumber, labels: r.labels.length });
        } catch (e: any) {
          failed.push({ orderNumber: o.orderNumber, message: e?.message ?? String(e) });
        }
      }
      const missing = ids.length - orders.length;
      if (missing > 0) {
        failed.push({
          orderNumber: '',
          message: `${missing} order${missing === 1 ? '' : 's'} named by the board could not be found. No label was bought for ${missing === 1 ? 'it' : 'them'}.`,
        });
      }
      res.json({ bought, failed, total: ids.length });
    } catch (error: any) {
      res.status(500).json({ message: "Batch failed: " + error.message });
    }
  });

  app.get("/api/staff/shipping/batch/labels.pdf", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { weekOffset } = boardWeek(req.query.week, req.query.weekOffset);
      const orders = (await shipOrdersForWeek(weekOffset)).filter((o) => completeLabels(o).length > 0);
      const contents = await contentsForOrders(orders.map((o) => o.id));
      const pdf = await buildLabelsPdf(orders, contents);
      const { mondayISO } = getPacificWeekRange(weekOffset);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="shipping-labels-${mondayISO}.pdf"`);
      res.send(pdf);
    } catch (error: any) {
      res.status(500).json({ message: "Couldn't build the labels PDF: " + error.message });
    }
  });

  app.get("/api/staff/shipping/batch/stickers.csv", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { weekOffset } = boardWeek(req.query.week, req.query.weekOffset);
      const orders = await shipOrdersForWeek(weekOffset);
      const contents = await contentsForOrders(orders.map((o) => o.id));
      const { mondayISO } = getPacificWeekRange(weekOffset);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="shipping-stickers-${mondayISO}.csv"`);
      res.send(buildStickersCsv(orders, contents));
    } catch (error: any) {
      res.status(500).json({ message: "Couldn't build the stickers CSV: " + error.message });
    }
  });

  // Shippo tracking webhook. Shippo doesn't sign payloads; the shared token in the
  // URL (SHIPPO_WEBHOOK_TOKEN) is the gate. Always 200 so Shippo doesn't retry forever.
  app.post("/api/webhooks/shippo", async (req, res) => {
    const expected = process.env.SHIPPO_WEBHOOK_TOKEN;
    if (!expected || req.query.token !== expected) return res.status(403).json({ message: "Forbidden" });
    try {
      const result = await handleTrackingUpdate(req.body);
      res.json({ ok: true, ...result });
    } catch (e: any) {
      console.error('[SHIPPING] tracking webhook:', e);
      res.json({ ok: false });
    }
  });

  /**
   * Weekly orders board — drives the tablet mounted at the brewery. One Monday-anchored
   * Pacific week of retail pickups + wholesale deliveries, with per-item production totals
   * so staff can see both "who gets what" and "what to make" at a glance. weekOffset shifts
   * whole weeks (0 = this week); clamped so a bad query can't scan the whole table.
   */
  app.get("/api/staff/orders-board", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      // Every open order rides along on the ACTIVE week, the board's default view (see
      // boardWeek for which week that is, and for how a request names its week).
      // That is the overdue and the undated ones, and since 2026-12-16 the ones dated for
      // a later week too (owner: "leave all open orders on the orders board"). Past weeks
      // stay date-bucketed history; weeks further out stay date-bucketed forecasts.
      const { weekOffset, activeOffset: defaultOffset } = boardWeek(req.query.week, req.query.weekOffset);
      const { start, end, mondayISO } = getPacificWeekRange(weekOffset);
      const allOpen = weekOffset === defaultOffset;
      // Weeks BEFORE the active one show only completed work — the open orders that
      // rode forward would otherwise appear on two weeks at once (owner, 2026-09-05).
      const completedOnly = weekOffset < defaultOffset;

      const { retail, wholesale } = await storage.getWeeklyBoardOrders(start, end, { allOpen, completedOnly });
      // An open order dated after the week on show is there only because every open order
      // is. The board lists those apart, each with its day. The day is read off the stored
      // date's UTC calendar date: an order's day is saved as midnight in Seattle (08:00 or
      // 07:00 UTC), as midnight on whatever device picked it, or as a bare date (00:00
      // UTC: staff-made retail orders until 2026-12-16, which keep midnight in Seattle
      // since), and the UTC date is the day meant in all three. Read in Pacific time, a
      // bare date is 4 pm the day before.
      const nextMondayISO = new Date(Date.parse(`${mondayISO}T12:00:00Z`) + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const isLater = (open: boolean, date: Date | null) => allOpen && open && !!date && date.toISOString().slice(0, 10) >= nextMondayISO;

      // Retail and wholesale sell the SAME physical units (owner, 2026-08-30), but the
      // names differ ("Twelve 16 oz bottles" vs "Case of 12 Bottles"), which split the
      // prep grid into duplicate tables. Canonicalize retail unit names to the wholesale
      // unit type sharing the same finished-goods container, so one unit = one table.
      const unitRows = (await pool.query('select name, container, unit_type from wholesale_unit_types')).rows;
      // Container is THE canonical unit link (owner, 2026-09-05): a retail product's
      // own container column first, the finished-goods link's container as fallback
      // for rows created before the column existed.
      const retailUnitLinks = (await pool.query(
        `select distinct rp.unit_description, coalesce(rp.container, p.container) as container
         from retail_products rp left join products p on p.id = rp.finished_product_id
         where coalesce(rp.container, p.container) is not null`
      )).rows;
      const retailUnitAlias = new Map<string, string>();
      for (const r of retailUnitLinks as any[]) {
        const u = (unitRows as any[]).find((u) => u.container && u.container === r.container);
        if (u) retailUnitAlias.set(r.unit_description, u.name);
      }
      const canonUnit = (unitDescription: string) => retailUnitAlias.get(unitDescription) ?? unitDescription;

      // Normalise both channels to one card shape. The client maps status→stage per kind.
      const now = new Date();
      const orders = [
        ...retail.map(o => ({
          id: o.id,
          kind: 'retail' as const,
          // Whose order it is, for the link from the name to the customer's page (admins).
          customer: o.userId ? { kind: 'retail' as const, id: o.userId } : null,
          title: o.customerName,
          reference: o.orderNumber,
          // Shipped orders (owner, 2026-10-05) say where they're going; the client
          // keeps them in a Ship lane with their own status flow.
          // An order put on a delivery day (owner, 2026-12-22) is driven to the
          // customer: one tap marks it delivered, and it is never "ready for pickup".
          fulfillment: (o.fulfillmentMethod === 'ship' ? 'ship' : o.fulfillmentMethod === RETAIL_DELIVERY ? 'delivery' : 'pickup') as 'ship' | 'pickup' | 'delivery',
          shipping: o.fulfillmentMethod === 'ship' ? (() => {
            const q = o.shippingQuote as ShippingQuote | null;
            const labels = completeLabels(o);
            return {
              destination: [o.shipCity, o.shipState].filter(Boolean).join(', '),
              boxes: q?.boxes.map((b) => ({ name: b.boxName, cans: b.cans })) ?? [],
              service: q?.boxes[0] ? `${q.boxes[0].carrier} ${q.boxes[0].service}` : null,
              labels: labels.map((l) => ({ trackingNumber: l.trackingNumber, trackingUrl: l.trackingUrl, boxName: l.boxName })),
              shipDate: o.pickupDate ? o.pickupDate.toISOString() : null,
            };
          })() : null,
          tag: o.fulfillmentMethod === 'ship'
            ? `Ships ${o.pickupDate ? formatShipDate(o.pickupDate) : 'Monday'}`
            : o.fulfillmentMethod === RETAIL_DELIVERY
              ? [o.pickupDate ? `Delivery ${formatInTimeZone(o.pickupDate, PICKUP_POLICY.timezone, 'EEE, MMM d')}` : 'Delivery', o.shipCity, o.isSubscriptionOrder ? 'Subscription' : null].filter(Boolean).join(' · ')
              : o.isSubscriptionOrder ? 'Subscription' : null,
          // An open order with no pickup date — or one whose date already slipped —
          // lands on TODAY, every day, until someone fulfils it (owner, 2026-08-30).
          // A future pickup date still files under its planned day.
          scheduledDate: !['fulfilled', 'cancelled'].includes(o.status) && (!o.pickupDate || o.pickupDate < now)
            ? now
            : (o.pickupDate ?? o.orderDate),
          later: isLater(!['fulfilled', 'cancelled'].includes(o.status), o.pickupDate),
          status: o.status,
          total: o.totalAmount,
          notes: o.notes,
          items: o.items.flatMap(i => {
            // A split case lands as 0.5 under EACH chosen flavor column (owner,
            // 2026-09-02) instead of 1 under Mixed. The note is generated by
            // splitItemFields, so the format is ours to parse.
            const split = /^Split: 6 (.+) \/ 6 (.+)$/.exec(i.notes ?? '');
            if (split) {
              const unit = i.unitDescription ? ` — ${canonUnit(i.unitDescription)}` : '';
              return [
                { label: `${split[1]}${unit}`, quantity: i.quantity / 2, note: i.notes },
                { label: `${split[2]}${unit}`, quantity: i.quantity / 2, note: null },
              ];
            }
            return [{
              label: i.unitDescription ? `${i.flavorName} — ${canonUnit(i.unitDescription)}` : i.flavorName,
              quantity: i.quantity,
              note: i.notes,
            }];
          }),
        })),
        ...wholesale.map(o => ({
          id: o.id,
          kind: 'wholesale' as const,
          customer: { kind: 'wholesale' as const, id: o.customerId },
          fulfillment: (o.fulfillmentMethod === 'pickup' ? 'pickup' : 'delivery') as 'pickup' | 'delivery',
          shipping: null,
          title: o.locationName && o.locationName !== 'Main Location' ? `${o.businessName} — ${o.locationName}` : o.businessName,
          reference: o.invoiceNumber,
          // Pickup is called out explicitly — staff must not stage it onto a delivery run.
          tag: o.fulfillmentMethod === 'pickup' ? 'Pickup at brewery' : (o.city ?? null),
          scheduledDate: o.deliveryDate ?? o.orderDate,
          later: isLater(!['delivered', 'fulfilled', 'cancelled'].includes(o.status), o.deliveryDate),
          status: o.status,
          total: o.totalAmount,
          notes: o.notes,
          items: o.items.map(i => ({
            label: `${i.flavorName} — ${i.unitTypeName}`,
            quantity: i.quantity,
            note: null as string | null,
          })),
        })),
      ].sort((a, b) => new Date(a.scheduledDate).getTime() - new Date(b.scheduledDate).getTime());

      // Production totals stay split by channel — the prep grid renders them as separate
      // rows — but labels are canonical, so both channels share one table per unit.
      const tally = (rows: typeof orders) => {
        const map = new Map<string, number>();
        for (const o of rows) {
          for (const it of o.items) {
            map.set(it.label, (map.get(it.label) ?? 0) + it.quantity);
          }
        }
        return Array.from(map.entries())
          .map(([label, quantity]) => ({ label, quantity }))
          .sort((a, b) => b.quantity - a.quantity);
      };

      // "To prepare this week" is remaining work, so completed orders (retail picked up /
      // wholesale delivered) don't count toward it — matching the board hiding them.
      // Open orders for a later week do count: they are on the board (owner, 2026-12-16)
      // and still have to leave the shelf, and the page says how many of them there are.
      const remaining = orders.filter(o =>
        !(o.kind === 'retail' && o.status === 'fulfilled') &&
        !(o.kind === 'wholesale' && o.status === 'delivered')
      );

      const totals = {
        retail: tally(remaining.filter(o => o.kind === 'retail')),
        wholesale: tally(remaining.filter(o => o.kind === 'wholesale')),
      };

      // Shelf stock per column, so the grid can show "In Stock" under Total. Wholesale
      // labels resolve via unit type -> container -> finished product; retail labels via
      // retail_products.finished_product_id. Unlinked labels stay null (shown as a dash).
      // Mixed-case stock is untracked (owner, 2026-08-31): its column still shows
      // demand when orders exist, but In Stock renders as a dash.
      // A flavor switched off on the Flavors page is off this board too (owner,
      // 2026-09-23: "take Evergreen off the display for everything"). Orders that
      // still carry it keep their demand column; only the catalog/stock column goes.
      const stockRows = (await pool.query(
        "select p.id, f.name as flavor, p.container, p.stock_quantity from products p join flavors f on f.id = p.flavor_id where f.name <> 'Mixed' and f.is_active = true"
      )).rows;
      const retailStockRows = (await pool.query(
        "select p.id, rp.unit_description, f.name as flavor, p.stock_quantity from retail_products rp left join flavors f on f.id = rp.flavor_id left join products p on p.id = rp.finished_product_id where (f.name is null or f.name <> 'Mixed') and (f.id is null or f.is_active = true)"
      )).rows;
      const containerByUnit = new Map(unitRows.map((u: any) => [u.name, u.container]));
      const shelfByFlavorContainer = new Map(stockRows.map((r: any) => [`${r.flavor}|${r.container}`, { quantity: r.stock_quantity, productId: r.id }]));
      // Keyed by CANONICAL label so aliased retail units land in the shared table.
      const shelfByRetailLabel = new Map(retailStockRows.filter((r: any) => r.flavor && r.unit_description && r.id)
        .map((r: any) => [`${r.flavor} — ${canonUnit(r.unit_description)}`, { quantity: r.stock_quantity, productId: r.id }]));
      const splitLabel = (label: string) => {
        const idx = label.lastIndexOf(' — ');
        return idx === -1 ? null : { flavor: label.slice(0, idx), unit: label.slice(idx + 3) };
      };
      const stock: Record<string, { quantity: number; productId: string } | null> = {};
      for (const it of totals.wholesale) {
        const parts = splitLabel(it.label);
        const container = parts ? containerByUnit.get(parts.unit) : null;
        stock[it.label] = container != null ? (shelfByFlavorContainer.get(`${parts!.flavor}|${container}`) ?? null) : null;
      }
      for (const it of totals.retail) {
        // Fall back to (flavor, container) like wholesale — a retail unit aliased
        // onto a wholesale table (kegs) has no per-retail-product shelf entry.
        const parts = splitLabel(it.label);
        const container = parts ? containerByUnit.get(parts.unit) : null;
        stock[it.label] = shelfByRetailLabel.get(it.label)
          ?? (container != null ? (shelfByFlavorContainer.get(`${parts!.flavor}|${container}`) ?? null) : null);
      }

      // Full flavor catalog per unit so the prep grid shows every flavor, zeros
      // included: wholesale unit types expand to every product of their container;
      // retail unit descriptions expand to their linked finished products.
      const catalog: Record<string, Array<{ flavor: string; quantity: number; productId: string }>> = {};
      for (const u of unitRows as any[]) {
        if (!u.container) continue;
        catalog[u.name] = (stockRows as any[])
          .filter((r) => r.container === u.container)
          .map((r) => ({ flavor: r.flavor, quantity: r.stock_quantity, productId: r.id }))
          .sort((a, b) => a.flavor.localeCompare(b.flavor));
      }
      for (const r of retailStockRows as any[]) {
        if (!r.flavor || !r.unit_description || !r.id) continue;
        const uname = canonUnit(r.unit_description);
        // A unit aliased onto a wholesale type already has its full container catalog.
        if (retailUnitAlias.has(r.unit_description) && catalog[uname]) continue;
        (catalog[uname] ??= []).push({ flavor: r.flavor, quantity: r.stock_quantity, productId: r.id });
      }

      // Column order on the board follows the catalog's display order (owner, 2026-09-01),
      // the same order the flavors admin page manages.
      const flavorOrder = (await pool.query('select name from flavors order by display_order, name')).rows.map((r: any) => r.name);

      res.json({
        // activeMondayISO: the active week's Monday, so the page knows when the week it
        // shows is the active one.
        week: { mondayISO, startISO: start.toISOString(), endISO: end.toISOString(), offset: weekOffset, activeMondayISO: getPacificWeekRange(defaultOffset).mondayISO },
        orders,
        totals,
        stock,
        catalog,
        flavorOrder,
        // Read only by an Orders Board loaded before the pages kept themselves current
        // (shared/page-build.ts): it reloads when this changes, which is how such a
        // board gets onto the newer pages. Pages loaded since do not look at it.
        bootId: SERVER_BOOT_ID,
        counts: { retail: retail.length, wholesale: wholesale.length },
      });
    } catch (error: any) {
      console.error("Error building orders board:", error);
      res.status(500).json({ message: "Error building orders board: " + error.message });
    }
  });

  app.post("/api/wholesale/orders", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { order, items } = req.body;

      if (!items || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: "Order must contain at least one item" });
      }
      
      if (!order.customerId) {
        return res.status(400).json({ message: "Customer ID is required" });
      }

      // Same rule as the customer-facing route: pickup carries no location, delivery must
      // name one, so an order can never be scheduled with nowhere to take it.
      order.fulfillmentMethod = order.fulfillmentMethod === 'pickup' ? 'pickup' : 'delivery';
      if (order.fulfillmentMethod === 'pickup') {
        order.locationId = null;
      } else if (!order.locationId) {
        return res.status(400).json({ message: "Choose a delivery location, or set the order to pickup." });
      }

      let serverCalculatedTotal = 0;
      const validatedItems = [];
      
      for (const item of items) {
        if (!item.unitTypeId || !item.flavorId || !item.quantity || item.quantity <= 0) {
          return res.status(400).json({ message: "Invalid item data: unitTypeId, flavorId, and quantity are required" });
        }
        
        const unitType = await storage.getWholesaleUnitType(item.unitTypeId);
        if (!unitType) {
          return res.status(404).json({ message: `Unit type ${item.unitTypeId} not found` });
        }
        // Switched off on Wholesale Units: not on new orders, staff-entered ones included.
        if (unitType.isActive === false) {
          return res.status(409).json({ message: `${unitType.name} is no longer available.` });
        }

        // Verify flavor exists
        const allFlavors = await storage.getFlavors();
        const flavor = allFlavors.find(f => f.id === item.flavorId);
        if (!flavor) {
          // Active flavors only; a switched-off one is named, not shown as an id.
          const retired = await storage.getFlavor(item.flavorId);
          return res.status(400).json({ message: retired ? `${retired.name} is no longer available.` : `Flavor ${item.flavorId} not found` });
        }
        
        // Location override -> customer override -> list price.
        const unitPrice = await storage.resolveWholesaleUnitPrice(order.customerId, order.locationId ?? null, item.unitTypeId);
        const itemTotal = unitPrice * item.quantity;
        serverCalculatedTotal += itemTotal;
        
        validatedItems.push({
          unitTypeId: item.unitTypeId,
          flavorId: item.flavorId,
          quantity: item.quantity,
          unitPrice: unitPrice.toFixed(2),
        });
      }
      
      const invoiceNumber = await storage.generateNextInvoiceNumber();
      
      // Set default 30-day due date from order date
      const orderDate = order.orderDate ? new Date(order.orderDate) : new Date();
      const dueDate = new Date(orderDate.getTime() + 30 * 24 * 60 * 60 * 1000);
      
      const orderData = insertWholesaleOrderSchema.parse({
        ...order,
        invoiceNumber,
        totalAmount: serverCalculatedTotal.toFixed(2),
        dueDate,
      });
      
      const createdOrder = await storage.createWholesaleOrder(orderData);
      
      for (const item of validatedItems) {
        await storage.createWholesaleOrderItem({
          orderId: createdOrder.id,
          unitTypeId: item.unitTypeId,
          flavorId: item.flavorId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        });
      }
      
      // Get customer for email notifications
      const customer = await storage.getWholesaleCustomer(order.customerId);
      
      if (customer) {
        // Build items list with product names for emails
        const emailItems = await Promise.all(validatedItems.map(async (item) => {
          const unitType = await storage.getWholesaleUnitType(item.unitTypeId);
          const flavor = item.flavorId ? await storage.getFlavor(item.flavorId) : null;
          const productName = flavor 
            ? `${unitType?.name || 'Item'} - ${flavor.name}`
            : unitType?.name || 'Item';
          return {
            productName,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
          };
        }));

        // Multi-location stores: emails name the store, not just the chain.
        const emailLocation = createdOrder.locationId ? await storage.getWholesaleLocation(createdOrder.locationId) : null;
        const emailBusinessName = emailLocation?.locationName && emailLocation.locationName !== 'Main Location'
          ? `${customer.businessName} — ${emailLocation.locationName}`
          : customer.businessName;

        // Customer confirmation is a CHOICE on staff-entered orders (owner, 2026-08-31):
        // historical entries and corrections shouldn't surprise the customer. Defaults
        // on; customer-placed orders always send (their path is placeCustomerOrder).
        const sendConfirmation = req.body?.sendConfirmation !== false;
        if (!sendConfirmation) {
          console.log(`[ORDER] Confirmation email skipped by staff for ${invoiceNumber}`);
        }
        // Recipients follow the one rule (wholesale-recipients.ts; owner,
        // 2026-09-02: a Fremont order emailed 2nd & Pike).
        const { to: confirmationRecipients, label: recipientLabel } = await wholesaleOrderRecipients(customer.id, createdOrder.locationId, createdOrder.contactEmail, createdOrder.contactEmailChosen);
        if (sendConfirmation && confirmationRecipients.length === 0) {
          console.log(`[ORDER] ${invoiceNumber}: confirmation not sent — ${recipientLabel}`);
        }

        // Send emails in the background (don't block the response). No recipient
        // = no email, never a fallback address.
        if (sendConfirmation && confirmationRecipients.length > 0) sendWholesaleOrderConfirmation({
          customerEmail: confirmationRecipients,
          businessName: emailBusinessName,
          contactName: (emailLocation as any)?.contactName || customer.contactName,
          // Created row, not the pre-generated variable — collisions regenerate.
          invoiceNumber: createdOrder.invoiceNumber,
          orderDate,
          deliveryDate: createdOrder.deliveryDate ? new Date(createdOrder.deliveryDate) : null,
          dueDate,
          totalAmount: serverCalculatedTotal,
          items: emailItems,
          notes: order.notes || null,
          location: emailLocation ? {
            locationName: emailLocation.locationName,
            address: emailLocation.address,
            city: emailLocation.city,
            state: emailLocation.state,
            zipCode: emailLocation.zipCode,
          } : null,
        }).catch(emailError => {
          console.error('[ORDER] Failed to send customer confirmation:', emailError);
        });

        storage.getNotificationEmails().then(async (adminEmails) => {
          if (adminEmails.length > 0) {
            await sendWholesaleOrderAdminNotification({
              adminEmails,
              businessName: emailBusinessName,
              contactName: customer.contactName,
              invoiceNumber: createdOrder.invoiceNumber,
              orderDate,
              deliveryDate: createdOrder.deliveryDate ? new Date(createdOrder.deliveryDate) : null,
              totalAmount: serverCalculatedTotal,
              items: emailItems,
            });
          }
        }).catch(emailError => {
          console.error('[ORDER] Failed to send admin notification:', emailError);
        });
      }
      
      res.json(createdOrder);
    } catch (error: any) {
      console.error("Wholesale order creation error:", error);
      res.status(400).json({ message: "Error creating order: " + error.message });
    }
  });

  app.get("/api/wholesale/orders/:id/items", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const items = await storage.getWholesaleOrderItems(req.params.id);
      res.json(items);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching order items: " + error.message });
    }
  });

  app.get("/api/wholesale/all-order-items", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const items = await storage.getAllWholesaleOrderItems();
      res.json(items);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching all order items: " + error.message });
    }
  });

  app.get("/api/wholesale/orders/:id/invoice", isAuthenticated, isStaffOrOwningWholesaleCustomer, async (req, res) => {
    try {
      const orderDetails = await storage.getWholesaleOrderWithDetails(req.params.id);
      if (!orderDetails) {
        return res.status(404).json({ message: "Order not found" });
      }
      const adjustments = await storage.getWholesaleOrderAdjustments(req.params.id);
      // Admins also get the link to hand to the customer (owner, 2026-10-29); the
      // customer's own view has no use for it, and a staff login views and prints only.
      const adminViewing = ['admin', 'super_admin'].includes((req as any).user?.role);
      res.json({ ...orderDetails, adjustments, ...(adminViewing ? { invoiceLink: wholesaleInvoiceLink(req.params.id) } : {}) });
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching invoice: " + error.message });
    }
  });

  // Edit one invoice line's quantity and/or unit price BEFORE payment (owner,
  // 2026-09-09): pallet shortages, negotiated one-off prices, entry mistakes.
  // Locked the moment payment starts, exactly like adjustments.
  app.patch("/api/wholesale/orders/:orderId/items/:itemId", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const order = await storage.getWholesaleOrder(req.params.orderId);
      if (!order || (order as any).deletedAt) return res.status(404).json({ message: "Order not found" });
      if (order.paidAt) return res.status(400).json({ message: "This invoice is already paid — lines are locked." });
      if ((order as any).paymentInitiatedAt && !(order as any).paymentFailedAt) {
        return res.status(400).json({ message: "A bank payment is processing — lines are locked until it settles or fails." });
      }

      const [item] = await db.select().from(wholesaleOrderItems)
        .where(and(eq(wholesaleOrderItems.id, req.params.itemId), eq(wholesaleOrderItems.orderId, order.id)));
      if (!item) return res.status(404).json({ message: "Invoice line not found" });

      const updates: { quantity?: number; unitPrice?: string } = {};
      if (req.body.quantity !== undefined) {
        const q = Number(req.body.quantity);
        if (!Number.isInteger(q) || q < 1 || q > 999) return res.status(400).json({ message: "Quantity must be a whole number of at least 1" });
        updates.quantity = q;
      }
      if (req.body.unitPrice !== undefined) {
        const p = Number(req.body.unitPrice);
        if (!Number.isFinite(p) || p < 0) return res.status(400).json({ message: "Unit price must be zero or more" });
        updates.unitPrice = p.toFixed(2);
      }
      if (Object.keys(updates).length === 0) return res.json({ success: true, unchanged: true });

      // The line, the total and, on a delivered order, the stock its new quantity takes
      // or gives back, as one unit (2026-12-21: this edit used to leave stock alone).
      const saved = await storage.saveWholesaleOrderLineEdit(order.id, item.id, updates, req.user?.id);
      if (!saved) return res.status(404).json({ message: "Invoice line not found" });
      res.json({ success: true, totalAmount: saved.totalAmount, stockMoved: saved.stockMoved, stockWarnings: saved.stockWarnings });
    } catch (error: any) {
      console.error("Error editing invoice line:", error);
      res.status(500).json({ message: "Error editing invoice line: " + error.message });
    }
  });

  /**
   * Invoice adjustments: signed amounts (pallet fee +, damage credit -) staff can attach
   * to an order. Locked once payment is settled or an ACH debit is in flight — changing
   * an invoice mid-debit would desync the amount charged from the amount invoiced.
   */
  app.post("/api/wholesale/orders/:id/adjustments", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) return res.status(404).json({ message: "Order not found" });
      if (order.paidAt) return res.status(400).json({ message: "This invoice is already paid — adjustments are locked." });
      if (order.paymentInitiatedAt && !order.paymentFailedAt) {
        return res.status(400).json({ message: "A bank payment is processing — adjustments are locked until it settles or fails." });
      }

      const schema = z.object({
        label: z.string().trim().min(1, "Label is required").max(100),
        amount: z.coerce.number().refine(n => Number.isFinite(n) && n !== 0, "Amount must be a non-zero number")
          .refine(n => Math.abs(n) <= 10000, "Amount out of range"),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.errors[0].message });

      // A credit larger than the invoice would produce a negative total; refuse rather
      // than invent a "we owe them money" state the payment flow can't represent.
      const wouldBe = Number(order.totalAmount) + parsed.data.amount;
      if (wouldBe < 0) {
        return res.status(400).json({ message: `That credit exceeds the invoice — total would be $${wouldBe.toFixed(2)}.` });
      }

      const { adjustment, total } = await storage.createWholesaleOrderAdjustment({
        orderId: req.params.id,
        label: parsed.data.label,
        amount: parsed.data.amount.toFixed(2),
        createdByUserId: req.user?.id ?? null,
      });
      res.json({ adjustment, totalAmount: total.toFixed(2) });
    } catch (error: any) {
      res.status(500).json({ message: "Error adding adjustment: " + error.message });
    }
  });

  app.delete("/api/wholesale/orders/:id/adjustments/:adjustmentId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) return res.status(404).json({ message: "Order not found" });
      if (order.paidAt) return res.status(400).json({ message: "This invoice is already paid — adjustments are locked." });
      if (order.paymentInitiatedAt && !order.paymentFailedAt) {
        return res.status(400).json({ message: "A bank payment is processing — adjustments are locked until it settles or fails." });
      }
      const total = await storage.deleteWholesaleOrderAdjustment(req.params.adjustmentId, req.params.id);
      if (total === null) return res.status(404).json({ message: "Adjustment not found" });
      res.json({ totalAmount: total.toFixed(2) });
    } catch (error: any) {
      res.status(500).json({ message: "Error removing adjustment: " + error.message });
    }
  });

  // Order confirmation for an existing order — preview (returns the rendered email)
  // or send, with editable recipients/subject/body. Backs the staff-order preview
  // dialog (owner, 2026-09-02).
  app.post("/api/wholesale/orders/:id/confirmation", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const isPreview = req.body?.preview === true;
      const overrides = z.object({
        to: z.array(z.string().email()).min(1).optional(),
        // Did staff actually change the To line from the default the dialog
        // showed? Only an edited To becomes the order's own address.
        toEdited: z.boolean().optional(),
        subject: z.string().trim().min(1).max(200).optional(),
        body: z.string().trim().max(2000).optional(),
      }).parse({
        to: Array.isArray(req.body?.to) ? req.body.to : undefined,
        toEdited: req.body?.toEdited === true,
        subject: req.body?.subject || undefined,
        body: req.body?.body || undefined,
      });

      const details = await storage.getWholesaleOrderWithDetails(req.params.id);
      if (!details) return res.status(404).json({ message: "Order not found" });
      const { order, customer, items } = details;
      const loc = order.location as any;

      const emailBusinessName = loc?.locationName && loc.locationName !== 'Main Location'
        ? `${customer.businessName} — ${loc.locationName}`
        : customer.businessName;
      const resolved = await wholesaleOrderRecipients(customer.id, order.locationId, order.contactEmail, order.contactEmailChosen);
      // A SEND uses the To line only if staff edited it; an unedited dialog
      // sends to the rule's answer as it stands NOW, not the default it was
      // opened with (the inbox may have been corrected since). Previews carry
      // no flag and honor whatever is typed.
      const recipients = overrides.to && (isPreview || overrides.toEdited) ? overrides.to : resolved.to;
      if (!isPreview && recipients.length === 0) {
        return res.status(400).json({ message: resolved.problem ?? "No email address to send to" });
      }

      const confirmationParams = {
        poNumber: (order as any).poNumber ?? null,
        customerEmail: recipients,
        businessName: emailBusinessName,
        contactName: loc?.contactName || customer.contactName,
        invoiceNumber: order.invoiceNumber,
        orderDate: new Date(order.orderDate),
        deliveryDate: order.deliveryDate ? new Date(order.deliveryDate) : null,
        dueDate: order.dueDate ? new Date(order.dueDate) : null,
        totalAmount: Number(order.totalAmount),
        items: items.map((item: any) => ({
          productName: item.product.flavor ? `${item.product.name} - ${item.product.flavor}` : item.product.name,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        })),
        notes: order.notes ?? null,
        location: loc ? {
          locationName: loc.locationName,
          address: loc.address,
          city: loc.city,
          state: loc.state,
          zipCode: loc.zipCode,
        } : null,
        subject: overrides.subject,
        bodyText: overrides.body,
      };

      if (isPreview) {
        const built = buildWholesaleOrderConfirmationEmail(confirmationParams);
        return res.json({
          preview: true,
          to: recipients,
          // Why the To line is empty, when it is — shown in the dialog.
          note: overrides.to ? undefined : resolved.problem,
          subject: built.subject,
          html: built.html.replace(/src="cid:[^"]*"/g, 'src=""'),
        });
      }

      await sendWholesaleOrderConfirmation(confirmationParams);
      // Addresses staff CHANGED become the order's own, so its invoice and
      // receipt follow the same choice (a pickup order otherwise has none).
      // Sending to the rule's own default is not a choice, and neither is an
      // unedited dialog that happens to hold a stale default (the location's
      // inbox was corrected while it sat open): routing stays tied to the
      // configured email unless staff actually typed something else.
      if (overrides.to && overrides.toEdited && !sameRecipients(overrides.to, resolved.to)) {
        await storage.updateWholesaleOrder(order.id, { contactEmail: overrides.to.join(", "), contactEmailChosen: true });
      }
      res.json({ success: true, message: `Confirmation sent to ${recipients.join(", ")}` });
    } catch (error: any) {
      console.error("Error with order confirmation:", error);
      res.status(500).json({ message: "Error with order confirmation: " + error.message });
    }
  });

  app.post("/api/wholesale/orders/:id/send-invoice", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { dueDate } = req.body;
      // preview=true renders the exact email and returns it WITHOUT sending or
      // touching the order (no due-date write, no payment session).
      const isPreview = req.body?.preview === true;
      // Optional overrides from the send dialog (owner, 2026-09-02): recipients,
      // subject, and a personal note rendered above the invoice details.
      const sendSchema = z.object({
        to: z.array(z.string().email()).min(1).optional(),
        // Did staff actually change the To line from the default the dialog
        // showed? Only an edited To becomes the order's own address.
        toEdited: z.boolean().optional(),
        subject: z.string().trim().min(1).max(200).optional(),
        message: z.string().trim().max(2000).optional(),
      });
      const overrides = sendSchema.parse({
        to: Array.isArray(req.body?.to) ? req.body.to : undefined,
        toEdited: req.body?.toEdited === true,
        subject: req.body?.subject || undefined,
        message: req.body?.message || undefined,
      });
      
      const orderDetails = await storage.getWholesaleOrderWithDetails(req.params.id);
      if (!orderDetails) {
        return res.status(404).json({ message: "Order not found" });
      }

      const { order, customer, items } = orderDetails;
      
      // Calculate subtotal
      // The email template renders this as the amount due, so it must be the true invoice
      // total (items + adjustments) — summing items alone would understate an invoice
      // carrying a pallet fee or overstate one carrying a credit.
      const subtotal = parseFloat(order.totalAmount);
      
      // Set due date (default 30 days from now if not provided)
      const dueDateValue = dueDate ? new Date(dueDate) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      
      // The due date and "sent" stamp are written AFTER the email goes out (see
      // below) — an invoice refused for having no recipient must not read as sent.

      // Generate payment URL for online payment customers
      let paymentUrl: string | null = null;
      // Don't email a payment link for an invoice that's already paid or has a debit in
      // flight — following it would start a second ACH debit for the same invoice.
      if ((customer.allowOnlinePayment || customer.allowCardPayment) && stripe && !order.paidAt && !order.paymentInitiatedAt) {
        // Our own link, not a Stripe session URL (those expire in a day): it opens a
        // fresh Checkout session on each click for a year. See wholesalePayLink.
        paymentUrl = isPreview ? '#payment-link-included-on-send' : wholesalePayLink(order.id);
      }

      // Prepare invoice items for email — adjustments render as qty-1 lines so the
      // emailed invoice's lines sum to the same total the customer is asked to pay.
      const orderAdjustments = await storage.getWholesaleOrderAdjustments(order.id);
      const invoiceItems = [
        ...items.map((item: any) => ({
          productName: item.product.flavor ? `${item.product.name} - ${item.product.flavor}` : item.product.name,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        })),
        ...orderAdjustments.map((a) => ({
          productName: a.label,
          quantity: 1,
          unitPrice: a.amount,
        })),
      ];

      // Prepare location if available
      const location = order.location ? {
        locationName: order.location.locationName,
        address: order.location.address,
        city: order.location.city,
        state: order.location.state,
        zipCode: order.location.zipCode,
        contactName: order.location.contactName,
        contactPhone: order.location.contactPhone,
      } : null;

      // Get customer address from location (if available)
      let customerAddress = '';
      if (location) {
        customerAddress = `${location.address}, ${location.city}, ${location.state} ${location.zipCode}`;
      } else {
        // Fall back to first location if no specific location on order
        const locations = await storage.getWholesaleLocations(customer.id);
        if (locations.length > 0) {
          const loc = locations[0];
          customerAddress = `${loc.address}, ${loc.city}, ${loc.state} ${loc.zipCode}`;
        }
      }

      // Recipients follow the one rule (wholesale-recipients.ts; owner,
      // 2026-08-31: each Evergreens store bills separately, and a location may
      // list several addresses). The send dialog can override outright.
      const resolvedInvoiceRecipients = await wholesaleOrderRecipients(customer.id, order.locationId, order.contactEmail, order.contactEmailChosen);
      // A SEND uses the To line only if staff edited it; an unedited dialog
      // sends to the rule's answer as it stands NOW (the inbox may have been
      // corrected since it opened). Previews honor whatever is typed.
      const invoiceRecipient = overrides.to && (isPreview || overrides.toEdited) ? overrides.to : resolvedInvoiceRecipients.to;
      if (!isPreview && invoiceRecipient.length === 0) {
        return res.status(400).json({ message: resolvedInvoiceRecipients.problem ?? "No email address to send to" });
      }

      const emailParams = {
        poNumber: (order as any).poNumber ?? null,
        subject: overrides.subject,
        personalMessage: overrides.message,
        customerEmail: invoiceRecipient,
        businessName: customer.businessName,
        contactName: customer.contactName,
        customerAddress,
        customerPhone: customer.phone,
        invoiceNumber: order.invoiceNumber,
        orderDate: new Date(order.orderDate),
        deliveryDate: order.deliveryDate ? new Date(order.deliveryDate) : null,
        dueDate: dueDateValue,
        items: invoiceItems,
        subtotal,
        notes: order.notes,
        location,
        allowOnlinePayment: customer.allowOnlinePayment || customer.allowCardPayment,
        paymentUrl,
        // The shared link rides along in every invoice email (owner, 2026-10-29),
        // so the customer can open the invoice without a login or the attachment.
        invoiceUrl: wholesaleInvoiceLink(order.id),
        paidAt: order.paidAt ? new Date(order.paidAt) : null,
      };

      if (isPreview) {
        const built = buildWholesaleInvoiceEmail(emailParams);
        // Logo ships as an inline attachment on the real send; previews swap the
        // cid reference for nothing rather than a broken image.
        return res.json({
          preview: true,
          to: invoiceRecipient,
          note: overrides.to ? undefined : resolvedInvoiceRecipients.problem,
          subject: built.subject,
          html: built.html.replace(/src="cid:[^"]*"/g, 'src=""'),
        });
      }

      await sendWholesaleInvoiceEmail(emailParams);

      // Only a delivered invoice is a sent invoice. Addresses staff CHANGED
      // become the order's own, so the receipt follows the same choice; the
      // rule's own default is not a choice and is not stored — nor is an
      // unedited dialog holding a default that went stale while it sat open.
      const changedTo = overrides.to && overrides.toEdited && !sameRecipients(overrides.to, resolvedInvoiceRecipients.to) ? overrides.to : null;
      await storage.updateWholesaleOrder(req.params.id, {
        dueDate: dueDateValue,
        invoiceSentAt: new Date(),
        ...(changedTo ? { contactEmail: changedTo.join(", "), contactEmailChosen: true } : {}),
      });

      res.json({
        success: true,
        message: `Invoice sent to ${invoiceRecipient.join(", ")}`,
        hasPaymentLink: !!paymentUrl,
      });
    } catch (error: any) {
      console.error("Error sending invoice email:", error);
      res.status(500).json({ message: "Error sending invoice: " + error.message });
    }
  });

  // Mark invoice as paid (admin only)
  app.post("/api/wholesale/orders/:id/mark-paid", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      if (order.paidAt) {
        return res.status(400).json({ message: "Invoice is already marked as paid" });
      }

      const user = req.user as any;
      const paidAt = new Date();
      await storage.updateWholesaleOrder(req.params.id, {
        paidAt,
        paidByUserId: user.id,
      });
      // A pay link the customer already opened must not stay payable for a check
      // that's been recorded.
      void expireWholesaleCheckoutSession(req.params.id);

      // Check arrived and staff recorded it — the customer's AP inbox gets the same
      // receipt an online payment would have produced (owner, 2026-08-31). The
      // message says what actually happened.
      let receiptNote: string;
      try {
        const receipt = await sendWholesaleReceiptForOrder(req.params.id, paidAt);
        receiptNote = receipt.sent
          ? `receipt emailed to ${receipt.to.join(", ")}`
          : `no receipt sent (${receipt.reason ?? "no address on file"})`;
      } catch (e: any) {
        // The alert is recorded by sendWholesaleReceiptForOrder itself.
        console.error('[MARK-PAID] Failed to send payment receipt:', e.message);
        receiptNote = `the receipt email failed (${e.message})`;
      }

      res.json({
        success: true,
        message: `Invoice marked as paid — ${receiptNote}`,
      });
    } catch (error: any) {
      console.error("Error marking invoice as paid:", error);
      res.status(500).json({ message: "Error marking invoice as paid: " + error.message });
    }
  });

  // Set due date without sending invoice (admin only)
  app.post("/api/wholesale/orders/:id/set-due-date", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { dueDate } = req.body;
      
      if (!dueDate) {
        return res.status(400).json({ message: "Due date is required" });
      }

      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      const dueDateValue = new Date(dueDate);
      await storage.updateWholesaleOrder(req.params.id, {
        dueDate: dueDateValue,
      });

      res.json({ 
        success: true, 
        message: `Due date set to ${dueDayInWords(dueDateValue) ?? dueDateValue.toLocaleDateString()}`,
      });
    } catch (error: any) {
      console.error("Error setting due date:", error);
      res.status(500).json({ message: "Error setting due date: " + error.message });
    }
  });

  app.patch("/api/wholesale/orders/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { status, deliveryDate, notes, items, poNumber, fulfillmentMethod, locationId } = req.body;

      // A tap in Driver Mode says which day's list it was made on (2026-12-24, as a retail
      // stop's tap does). The driver's page can be a minute behind the office, and longer
      // with no signal. An order moved to another day, changed to a pickup or taken off its
      // day since was marked delivered all the same by a tap on its old card, and its stock
      // taken off the shelf. The tap now holds only while the order is still on that day's
      // list, by the rule the list itself is made by (GET /api/driver/day/:date): not
      // deleted, not cancelled, not a pickup, its delivery date within the day. Asked under
      // the order's lock, where the status is written. A request that names no day, from
      // any other page or a Driver Mode loaded before this, works as it did.
      const tapDay: unknown = req.body?.deliveryDay;
      let tapDayBounds: [Date, Date] | null = null;
      if (tapDay !== undefined && tapDay !== null) {
        const aRealDay = typeof tapDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(tapDay)
          && !Number.isNaN(Date.parse(tapDay)) && new Date(tapDay).toISOString().slice(0, 10) === tapDay;
        if (!aRealDay) return res.status(400).json({ message: "The delivery day has to be a date." });
        tapDayBounds = routeDayBounds(tapDay as string);
      }
      const offThatDay = (current: WholesaleOrderAsHeld) =>
        !!tapDayBounds && (
          current.deleted
          || current.status === 'cancelled'
          || current.fulfillmentMethod === 'pickup'
          || !isOnRouteDay(current.deliveryDate, tapDayBounds[0], tapDayBounds[1])
        );
      const offThatDayRefused = (current: WholesaleOrderAsHeld) => {
        // The day is named as the list reads it: the UTC date of the stored moment.
        const why = current.deleted
          ? "This order has been deleted"
          : current.status === 'cancelled'
            ? "This order has been cancelled"
            : current.fulfillmentMethod === 'pickup'
              ? "This order is now a pickup"
              : current.deliveryDate
                ? `This order's delivery has been moved to ${dayInWords(new Date(current.deliveryDate).toISOString().slice(0, 10))}`
                : "This order's delivery day has been taken off";
        return { message: `${why}, so ${status === 'delivered' ? "it wasn't marked delivered" : "it was left as it is"}.`, offDeliveryDay: true };
      };

      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) {
        // A tap on the card of an order deleted since the driver's page loaded.
        if (tapDayBounds && status) {
          const [gone] = await db.select({ deletedAt: wholesaleOrdersTable.deletedAt }).from(wholesaleOrdersTable).where(eq(wholesaleOrdersTable.id, req.params.id));
          if (gone?.deletedAt) {
            return res.status(409).json(offThatDayRefused({ status: '', fulfillmentMethod: '', deliveryDate: null, deleted: true }));
          }
        }
        return res.status(404).json({ message: "Order not found" });
      }
      // Asked here for a quick answer, and so a driver is told what became of the order
      // before anything about what a staff login may do. What decides is the same rule
      // asked again under the order's lock (below).
      if (tapDayBounds && status) {
        const asRead: WholesaleOrderAsHeld = { status: order.status, fulfillmentMethod: order.fulfillmentMethod, deliveryDate: order.deliveryDate ?? null, deleted: false };
        if (offThatDay(asRead)) return res.status(409).json(offThatDayRefused(asRead));
      }

      // A staff login sets an order's delivery day, or marks it packaged or delivered, and
      // changes nothing else (owner, 2026-12-10). Status only moves forward, except Driver
      // Mode's Undo, which takes a stray Delivered tap back to packaged.
      if (isStaffLogin(req)) {
        // The day a Driver Mode tap was made on goes with its status and changes nothing.
        const keys = Object.keys(req.body ?? {}).filter((key) => key !== 'deliveryDay');
        const dayOnly = keys.length === 1 && keys[0] === 'deliveryDate';
        const step: Record<string, number> = { pending: 0, processing: 0, packaged: 1, shipped: 1, delivered: 2 };
        const from = order.status ?? '';
        const undoDelivery = from === 'delivered' && status === 'packaged';
        const statusOnly = keys.length === 1 && keys[0] === 'status';
        if (!dayOnly && (!statusOnly || (status !== 'packaged' && status !== 'delivered') || !(from in step) || (step[status] <= step[from] && !undoDelivery))) {
          return res.status(403).json({ message: "A staff login can set an order's delivery day or mark it packaged or delivered, nothing else." });
        }
      }

      let updated = order;

      // The order editor's fields (fulfillment, PO, notes, items) are VALIDATED
      // first and WRITTEN together in one transaction below — a rejected item
      // used to leave a half-saved destination behind.
      const editFields: { fulfillmentMethod?: 'delivery' | 'pickup'; locationId?: string | null; poNumber?: string | null; notes?: string | null } = {};

      // Delivery <-> pickup, or a different store, after the fact (owner,
      // 2026-09-16). Same rule as placing an order: pickup carries no location,
      // delivery must name one of this customer's — and a store being newly
      // assigned must be active (keeping an order on its current, since-retired
      // store is fine). Allowed on a paid invoice: where the cases go doesn't
      // change what was charged.
      let effectiveLocationId: string | null = order.locationId ?? null;
      if (fulfillmentMethod !== undefined || locationId !== undefined) {
        const method = fulfillmentMethod === undefined
          ? (order.fulfillmentMethod === 'pickup' ? 'pickup' : 'delivery')
          : fulfillmentMethod === 'pickup' ? 'pickup' : fulfillmentMethod === 'delivery' ? 'delivery' : null;
        if (!method) return res.status(400).json({ message: "Fulfillment must be 'delivery' or 'pickup'" });
        if (method === 'pickup') {
          effectiveLocationId = null;
        } else {
          const wanted = locationId !== undefined ? (locationId || null) : order.locationId ?? null;
          if (!wanted) return res.status(400).json({ message: "Choose a delivery location, or set the order to pickup." });
          const loc = await storage.getWholesaleLocation(wanted);
          if (!loc || loc.customerId !== order.customerId) {
            return res.status(400).json({ message: "That location doesn't belong to this customer." });
          }
          if (!loc.isActive && loc.id !== order.locationId) {
            return res.status(400).json({ message: `${loc.locationName} is inactive — reactivate it under Customers, or choose another location.` });
          }
          effectiveLocationId = loc.id;
        }
        if (method !== order.fulfillmentMethod || effectiveLocationId !== (order.locationId ?? null)) {
          editFields.fulfillmentMethod = method;
          editFields.locationId = effectiveLocationId;
        }
      }

      let stockWarnings: string[] = [];
      if (status) {
        if (!['pending', 'processing', 'packaged', 'shipped', 'delivered'].includes(status)) {
          return res.status(400).json({ message: "Invalid status" });
        }
        // DELIVERED is when the cases physically leave the shelf (owner, 2026-08-31):
        // packaging materials were already consumed when the production was logged, so
        // the order's Packaged status is just staging. Walking back restores. Idempotent.
        //
        // The status and the stock are one transaction (review, 2026-12-24;
        // storage.setWholesaleOrderStatus): they were two, and a failure between them left
        // an order delivered with its stock still on the shelf. Delivered with no delivery
        // date on file (orders-board tap) makes today the delivery date, with net-30 from
        // it, in that transaction too. A Driver Mode tap is written only if the order is
        // still on that day's list when its row is held. Nothing has been changed when the
        // change is refused, or when it fails.
        try {
          const changed = await storage.setWholesaleOrderStatus(
            req.params.id,
            status,
            (req as any).user?.id,
            tapDayBounds ? (current) => !offThatDay(current) : undefined,
          );
          if (!changed) return res.status(404).json({ message: "Order not found" });
          updated = changed.order;
          stockWarnings = changed.stockWarnings;
        } catch (refused) {
          if (refused instanceof WholesaleStatusChangeRefused) {
            return res.status(409).json(offThatDayRefused(refused.current));
          }
          throw refused;
        }
      }

      if (deliveryDate !== undefined) {
        const dateValue = deliveryDate ? new Date(deliveryDate) : null;
        updated = await storage.updateWholesaleOrderDeliveryDate(req.params.id, dateValue) || updated;
        // Net-30 runs from DELIVERY (owner, 2026-08-31): setting or moving the delivery
        // date re-anchors the due date. Staff can still override via Set Due Date after.
        if (dateValue) {
          updated = await storage.updateWholesaleOrder(req.params.id, { dueDate: new Date(dateValue.getTime() + 30 * 24 * 60 * 60 * 1000) }) || updated;
        }
      }

      // PO number is editable after the fact — accounts often supply it late.
      if (poNumber !== undefined) {
        editFields.poNumber = typeof poNumber === 'string' && poNumber.trim() ? poNumber.trim().slice(0, 50) : null;
      }

      if (notes !== undefined) {
        editFields.notes = notes || null;
      }

      // Order items (replace all) — validated here, written in the transaction below.
      let validatedItems: Array<{ unitTypeId: string; flavorId: string; quantity: number; unitPrice: string }> | undefined;
      if (items && Array.isArray(items)) {
        // Same payment locks as the invoice line editor — this endpoint used to
        // bypass them, letting a paid invoice's items (and total) be rewritten.
        if (order.paidAt) {
          return res.status(409).json({ message: "This invoice is paid — its items can't be changed." });
        }
        if (order.paymentInitiatedAt && !order.paymentFailedAt) {
          return res.status(409).json({ message: "A payment is processing on this invoice — items can't be changed right now." });
        }

        // Get the customer to determine pricing
        const customer = await storage.getWholesaleCustomer(order.customerId);
        if (!customer) {
          return res.status(400).json({ message: "Customer not found" });
        }

        // Every unit, switched-off ones too: an order keeps the lines it already has
        // after a unit is switched off (bottles, 2026-12-04), but can't gain new ones.
        const unitTypes = await storage.getWholesaleUnitTypes(true);
        const currentLines = await db.select({ unitTypeId: wholesaleOrderItems.unitTypeId, flavorId: wholesaleOrderItems.flavorId })
          .from(wholesaleOrderItems).where(eq(wholesaleOrderItems.orderId, order.id));
        const knownFlavorIds = new Set((await storage.getFlavors()).map(f => f.id));

        // Calculate new total and validate items. EVERYTHING must validate before
        // the existing lines are deleted — a fractional quantity or unknown
        // flavor used to pass this loop and then fail at the database AFTER the
        // delete, stranding the order itemless.
        validatedItems = [];

        for (const item of items) {
          if (!item.unitTypeId || !item.flavorId || !item.quantity || item.quantity <= 0) {
            return res.status(400).json({ message: "Invalid item: each item must have unitTypeId, flavorId, and positive quantity" });
          }
          if (!Number.isInteger(item.quantity)) {
            return res.status(400).json({ message: "Quantities must be whole numbers" });
          }
          if (!knownFlavorIds.has(item.flavorId)) {
            return res.status(400).json({ message: `Invalid flavor: ${item.flavorId}` });
          }

          const unitType = unitTypes.find(ut => ut.id === item.unitTypeId);
          if (!unitType) {
            return res.status(400).json({ message: `Invalid unit type: ${item.unitTypeId}` });
          }
          if (unitType.isActive === false && !currentLines.some(l => l.unitTypeId === item.unitTypeId && l.flavorId === item.flavorId)) {
            return res.status(409).json({ message: `${unitType.name} is no longer available. Lines already on the order can stay.` });
          }
          // Location override -> customer override -> list price (the location
          // as of THIS request, if it was just changed above).
          const unitPrice = await storage.resolveWholesaleUnitPrice(order.customerId, effectiveLocationId, item.unitTypeId);

          validatedItems.push({
            unitTypeId: item.unitTypeId,
            flavorId: item.flavorId,
            quantity: item.quantity,
            unitPrice: unitPrice.toString(),
          });
        }
      }

      // Everything validated — write the editor's fields and lines as one unit. On a
      // delivered order the same unit moves finished-goods stock by what the lines now
      // take (2026-12-21): the response says what moved, and warns when a product went
      // below zero, which is allowed here as it is on a delivery.
      let stockMoved: Array<{ productId: string; name: string; quantity: number }> = [];
      if (Object.keys(editFields).length || validatedItems) {
        const saved = await storage.saveWholesaleOrderEdit(req.params.id, { fields: editFields, lines: validatedItems }, (req as any).user?.id);
        updated = saved.order || updated;
        stockMoved = saved.stockMoved;
        stockWarnings = stockWarnings.concat(saved.stockWarnings);
      }

      // A saved route that drove to this order is no longer right once the order
      // is a pickup, goes to a different store, or moves to another day: the
      // packet and the stored directions both point at the old stop. Clear it
      // and let the Routes page rebuild.
      const destinationChanged = editFields.fulfillmentMethod !== undefined || editFields.locationId !== undefined;
      const dateChanged = deliveryDate !== undefined;
      // The order is saved by now; a cleanup failure must not report the save as
      // failed. It becomes a warning the response and Site Events both carry.
      let routesCleared: number | null = 0;
      if (destinationChanged || dateChanged) {
        try {
          routesCleared = await storage.deleteRoutesContainingOrder(req.params.id);
        } catch (cleanupError: any) {
          routesCleared = null;
          console.error(`[WHOLESALE] Order ${order.invoiceNumber} saved, but clearing its saved routes failed: ${cleanupError?.message}`);
          void recordEvent({
            severity: 'warn',
            kind: 'wholesale.route_cleanup_failed',
            message: `${order.invoiceNumber} changed destination or date, but its saved delivery route couldn't be cleared — delete and re-optimize that day's route: ${cleanupError?.message ?? 'unknown error'}`,
            ref: { type: 'wholesale_order', id: order.id },
          });
        }
      }

      res.json({ ...updated, stockWarnings, stockMoved, routesCleared });
    } catch (error: any) {
      res.status(500).json({ message: "Error updating order: " + error.message });
    }
  });

  // The order is kept, marked deleted with the login that did it, and can be put back from
  // the Deleted tab on Wholesale Orders (server/wholesale-deleted-orders.ts).
  app.delete("/api/wholesale/orders/:id", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const order = await storage.getWholesaleOrder(req.params.id);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
      // The login that is really signed in, not one it is viewing the site as.
      await deleteWholesaleOrder(req.params.id, (req.originalUser || req.user)?.id ?? null);
      // A checkout page the customer already has open must not stay payable for an order
      // that is gone (review, 2026-12-21). Best effort, as when a check is marked paid.
      void expireWholesaleCheckoutSession(req.params.id);
      res.json({ message: "Order deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ message: "Error deleting order: " + error.message });
    }
  });

  app.get("/api/wholesale/pricing/all", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const pricing = await storage.getAllWholesalePricing();
      res.json(pricing);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching pricing: " + error.message });
    }
  });

  app.get("/api/wholesale/pricing/:customerId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const pricing = await storage.getWholesalePricing(req.params.customerId);
      res.json(pricing);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching pricing: " + error.message });
    }
  });

  app.post("/api/wholesale/pricing", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { customerId, productTypeId, customPrice } = req.body;
      
      if (!customerId || !productTypeId || !customPrice) {
        return res.status(400).json({ message: "customerId, productTypeId, and customPrice are required" });
      }

      const pricing = await storage.setWholesalePrice({
        customerId,
        productTypeId,
        customPrice: customPrice.toString(),
      });
      res.json(pricing);
    } catch (error: any) {
      res.status(400).json({ message: "Error setting pricing: " + error.message });
    }
  });

  // Create Stripe checkout session for wholesale invoice payment
  // Was completely unauthenticated: anyone who guessed an order id could mint Stripe
  // checkout sessions against it.
  app.post("/api/wholesale/orders/:id/create-payment", isAuthenticated, isAdminOrOwningWholesaleCustomer, async (req, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({ message: "Payment processing is not configured" });
      }

      const orderDetails = await storage.getWholesaleOrderWithDetails(req.params.id);
      if (!orderDetails) {
        return res.status(404).json({ message: "Order not found" });
      }

      const { order, customer } = orderDetails;

      // Check if customer has any online payment method enabled
      if (!customer.allowOnlinePayment && !customer.allowCardPayment) {
        return res.status(403).json({ message: "Online payment not enabled for this customer" });
      }

      if (order.paidAt) {
        return res.status(400).json({ message: "This invoice has already been paid" });
      }
      // An ACH debit already in flight takes days to settle. Starting a second one would
      // debit the customer twice for the same invoice.
      if (order.paymentInitiatedAt && !order.paymentFailedAt) {
        return res.status(400).json({
          message: "A bank payment for this invoice is already processing. It can take up to 5 business days to clear.",
        });
      }

      const session = await createWholesaleCheckoutSession(order, customer, orderDetails.items);
      res.json({ url: session.url, sessionId: session.id });
    } catch (error: any) {
      if (error instanceof WholesalePaymentBlocked) {
        return res.status(400).json({ message: error.message });
      }
      console.error("Wholesale payment checkout error:", error);
      res.status(500).json({ message: "Error creating checkout: " + error.message });
    }
  });

  // Cart routes
  app.get("/api/cart", async (req, res) => {
    try {
      const sessionId = req.sessionID || "guest";
      const items = await storage.getCartItems(sessionId);
      
      const itemsWithProducts = await Promise.all(
        items.map(async (item) => {
          const product = await storage.getProduct(item.productId);
          const pricing = await getProductPricing(item.productId);
          return {
            ...item,
            product: product && pricing ? {
              id: product.id,
              name: product.name,
              retailPrice: pricing.retailPrice,
              imageUrl: product.imageUrl,
            } : null,
          };
        })
      );
      
      res.json(itemsWithProducts.filter(item => item.product !== null));
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching cart: " + error.message });
    }
  });

  app.post("/api/cart", async (req, res) => {
    try {
      const sessionId = req.sessionID || "guest";
      const { productId, quantity, isSubscription, subscriptionFrequency } = req.body;
      
      const cartItem = await storage.addToCart({
        sessionId,
        productId,
        quantity: quantity || 1,
        isSubscription: isSubscription || false,
        subscriptionFrequency: isSubscription ? subscriptionFrequency : null,
      });
      
      res.json(cartItem);
    } catch (error: any) {
      res.status(400).json({ message: "Error adding to cart: " + error.message });
    }
  });

  app.patch("/api/cart/:id", async (req, res) => {
    try {
      const { quantity } = req.body;
      const parsedQuantity = Number(quantity);
      
      if (!Number.isFinite(parsedQuantity) || parsedQuantity < 1) {
        return res.status(400).json({ message: "Invalid quantity" });
      }
      
      const updated = await storage.updateCartItemQuantity(req.params.id, parsedQuantity);
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ message: "Error updating cart item: " + error.message });
    }
  });

  app.delete("/api/cart/:id", async (req, res) => {
    try {
      await storage.removeFromCart(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: "Error removing from cart: " + error.message });
    }
  });

  // Retail Cart V2 routes (new schema)
  app.get("/api/retail-cart", async (req, res) => {
    try {
      const sessionId = req.sessionID || "guest";
      const items = await storage.getRetailCart(sessionId);
      // Lines that can no longer be bought leave the cart when it's read (owner,
      // 2026-09-23: a switched-off flavor must not sit in anyone's cart). Checkout
      // refuses carts holding one, so no line removed here was ever paid for.
      const off = await unavailableRetailCartLines(items);
      if (off.length > 0) {
        const offIds = off.map((l) => l.id);
        await db.delete(retailCartItems).where(and(eq(retailCartItems.sessionId, sessionId), inArray(retailCartItems.id, offIds)));
        return res.json(items.filter((it) => !offIds.includes(it.id)));
      }
      res.json(items);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching retail cart: " + error.message });
    }
  });

  app.post("/api/retail-cart", async (req, res) => {
    try {
      const sessionId = req.sessionID || "guest";
      const { retailProductId, selectedFlavorId, splitFlavorId, quantity, isSubscription, subscriptionFrequency } = req.body;

      const product = await storage.getRetailProduct(retailProductId);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }

      // A variety pack's flavor, only what's on offer, split rules, flavors that
      // belong to the product, bottle sell-through: checkRetailCartLine, shared
      // with reorders.
      const check = await checkRetailCartLine(product, selectedFlavorId, splitFlavorId, { quantity: Number(quantity) || 1, sessionId });
      if (!check.ok) {
        return res.status(check.status).json({ message: check.message });
      }

      // Wholesale accounts don't do subscriptions. Their login is a business identity with
      // negotiated pricing and invoiced terms; a recurring card charge against it is a
      // different commercial arrangement entirely. Blocked here rather than only in the UI,
      // since /api/retail-cart is reachable by any logged-in user.
      if (isSubscription && (req.user as any)?.role === 'wholesale_customer') {
        return res.status(403).json({
          message: "Wholesale accounts can't place subscription orders. Use the wholesale portal to order, or contact us to set up a standing order.",
        });
      }

      // Reject unknown cadences at the door — an unrecognised value used to flow all
      // the way through to billing and silently charge every 4 weeks.
      let validatedFrequency: string | null = null;
      if (isSubscription) {
        const parsed = subscriptionFrequencySchema.safeParse(subscriptionFrequency);
        if (!parsed.success) {
          return res.status(400).json({ message: `Invalid subscription frequency: ${subscriptionFrequency}` });
        }
        validatedFrequency = parsed.data;
      }

      const cartItem = await storage.addRetailProductToCart({
        sessionId,
        retailProductId,
        selectedFlavorId: selectedFlavorId || null,
        splitFlavorId: splitFlavorId || null,
        quantity: quantity || 1,
        isSubscription: isSubscription || false,
        subscriptionFrequency: validatedFrequency,
      });
      
      res.json(cartItem);
    } catch (error: any) {
      res.status(400).json({ message: "Error adding to retail cart: " + error.message });
    }
  });

  app.patch("/api/retail-cart/:id", async (req, res) => {
    try {
      const { quantity } = req.body;
      const parsedQuantity = Number(quantity);
      
      if (!Number.isFinite(parsedQuantity) || parsedQuantity < 1) {
        return res.status(400).json({ message: "Invalid quantity" });
      }

      // More bottle cases than are left can't go in (owner, 2026-12-06).
      const sessionId = req.sessionID || "guest";
      const line = (await storage.getRetailCart(sessionId)).find((it: any) => it.id === req.params.id) as any;
      if (line?.retailProduct?.container === 'bottle-case' && parsedQuantity > line.quantity) {
        const check = await checkRetailCartLine(line.retailProduct, line.selectedFlavorId, line.splitFlavorId, { quantity: parsedQuantity, sessionId, replacingLineId: line.id });
        if (!check.ok) return res.status(check.status).json({ message: check.message });
      }

      const updated = await storage.updateRetailCartItemQuantity(req.params.id, parsedQuantity);
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ message: "Error updating retail cart item: " + error.message });
    }
  });

  app.delete("/api/retail-cart/:id", async (req, res) => {
    try {
      await storage.removeRetailCartItem(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: "Error removing from retail cart: " + error.message });
    }
  });

  // Inventory management routes
  app.get("/api/inventory/low-stock", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const lowStockProducts = await storage.getLowStockProducts();
      res.json(lowStockProducts);
    } catch (error: any) {
      res.status(500).json({ message: "Error fetching low stock products: " + error.message });
    }
  });

  // A staff login sets shelf counts from the Orders Board (owner, 2026-12-10); the route
  // changes a product's stock quantity and nothing else.
  app.patch("/api/inventory/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { stockQuantity } = req.body;
      const parsedStock = Number(stockQuantity);
      
      if (!Number.isFinite(parsedStock) || parsedStock < 0) {
        return res.status(400).json({ message: "Invalid stock quantity" });
      }
      
      const product = await storage.updateProductStock(req.params.id, parsedStock);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      
      res.json(product);
    } catch (error: any) {
      res.status(500).json({ message: "Error updating stock: " + error.message });
    }
  });

  // Resend order confirmation email
  app.post("/api/orders/:orderId/resend-email", isAuthenticated, async (req: any, res) => {
    try {
      const orderId = req.params.orderId;
      
      // Get the order
      const order = await storage.getRetailOrder(orderId);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      // Verify user owns this order or is an admin (staff logins resend nothing since 2026-12-10)
      if (order.userId !== req.user!.id && req.user!.role !== 'admin' && req.user!.role !== 'super_admin') {
        return res.status(403).json({ message: "Not authorized to resend email for this order" });
      }

      // Collect order items for email
      const { sendOrderReceiptEmail } = await import('./email');
      const orderItems = await retailReceiptLines(orderId);

      if (orderItems.length === 0) {
        return res.status(400).json({ message: "No order items found to send in email" });
      }

      // Send the email
      await sendOrderReceiptEmail({
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        orderNumber: order.orderNumber,
        orderItems,
        subtotal: parseFloat(order.subtotal),
        discount: receiptDiscountFor(order),
        taxAmount: order.taxAmount ? parseFloat(order.taxAmount) : undefined,
        // The keg deposit is part of the total; the original receipt showed it too.
        depositAmount: Number(order.depositAmount ?? 0) > 0 ? Number(order.depositAmount) : undefined,
        total: parseFloat(order.totalAmount),
        orderType: order.isSubscriptionOrder ? 'subscription' : 'one-time',
        shipping: receiptShippingFor(order),
        delivery: receiptDeliveryFor(order),
      });

      console.log(`[EMAIL] Manually resent order confirmation for ${order.orderNumber} to ${order.customerEmail}`);
      
      res.json({ 
        success: true, 
        message: `Order confirmation email sent to ${order.customerEmail}` 
      });
    } catch (error: any) {
      console.error("Error resending order email:", error);
      res.status(500).json({ message: error.message || "Failed to resend order confirmation email" });
    }
  });

  // Retail order counts by status. The Retail Orders page is a staff login's too (owner,
  // 2026-12-14), so its counts, its list and the receipt email below are isStaffOrAdmin.
  app.get("/api/retail/orders/counts", isAuthenticated, isStaffOrAdmin, async (_req, res) => {
    try {
      const counts = await storage.getRetailOrderCounts();
      // The Keg Deposits tab's badge: deposits still held (server/keg-deposits.ts).
      counts.keg_deposits = await countHeldDeposits();
      res.json(counts);
    } catch (error: any) {
      console.error("Error fetching retail order counts:", error);
      res.status(500).json({ message: "Failed to fetch retail order counts" });
    }
  });

  // Retail orders routes (staff and admin access)
  app.get("/api/retail/orders", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : undefined;
      const offset = req.query.offset ? parseInt(req.query.offset as string) : undefined;
      const status = req.query.status as string | undefined;
      const { orders, total } = await storage.getRetailOrders({ limit, offset, status });
      
      // Get all order items with product details
      const orderIds = orders.map(o => o.id);
      
      // Get v2 items (current cart system)
      const v2Items = orderIds.length > 0 ? await db
        .select({
          id: retailOrderItemsV2.id,
          orderId: retailOrderItemsV2.orderId,
          retailProductId: retailOrderItemsV2.retailProductId,
          selectedFlavorId: retailOrderItemsV2.selectedFlavorId,
          notes: retailOrderItemsV2.notes,
          quantity: retailOrderItemsV2.quantity,
          unitPrice: retailOrderItemsV2.unitPrice,
          retailProduct: retailProducts,
          flavor: flavors,
        })
        .from(retailOrderItemsV2)
        .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
        .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
        .where(sql`${retailOrderItemsV2.orderId} = ANY(ARRAY[${sql.join(orderIds.map(id => sql`${id}::text`), sql`, `)}])`) : [];
      
      // Group items by orderId
      const itemsByOrderId: Record<string, Array<{
        id: string;
        quantity: number;
        unitPrice: string;
        productName: string;
        flavorName: string | null;
        unitDescription: string;
        retailProductId: string;
        selectedFlavorId: string | null;
        notes: string | null;
      }>> = {};

      for (const item of v2Items) {
        if (!itemsByOrderId[item.orderId]) {
          itemsByOrderId[item.orderId] = [];
        }
        itemsByOrderId[item.orderId].push({
          id: item.id,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          productName: item.flavor?.name || 'Unknown Product',
          flavorName: item.flavor?.name || null,
          unitDescription: item.retailProduct?.unitDescription || '',
          // For the open-order item editor: which product (multi-flavor? splits?)
          // and the current flavor/split note.
          retailProductId: item.retailProductId,
          selectedFlavorId: item.selectedFlavorId,
          notes: item.notes ?? null,
        });
      }
      
      // Attach items to orders, plus the paid amount as the edit rules see it
      // (null in the row until an order's first edit — see effectiveAmountPaid).
      // Legacy lines (the old item table) aren't listed, but they count toward
      // "is this the last line?" — the page's Remove button goes by lineCount.
      const legacyCounts = orderIds.length > 0 ? await db
        .select({ orderId: retailOrderItems.orderId, n: sql<number>`count(*)::int` })
        .from(retailOrderItems)
        .where(inArray(retailOrderItems.orderId, orderIds))
        .groupBy(retailOrderItems.orderId) : [];
      const legacyByOrder = new Map(legacyCounts.map((r) => [r.orderId, r.n]));

      const { effectiveAmountPaid, amountOwed } = await import('./retail-order-edits');
      // A cancelled order with money still here: taken, and not refunded or paid back
      // since (owner's task, 2026-12-22; server/cancelled-order-money.ts). Sent only for
      // the orders that have some.
      const notRefunded = await notRefundedByOrder(orders);
      // An order that reads Overpaid and has a refund made in Stripe outside the app, which
      // its books haven't taken in: "Record as paid back" warns against recording that one
      // (server/cancelled-order-money.ts). Sent only for the orders that have some.
      const refundedInStripe = await refundedInStripeOnOverpaid(orders);
      // A cancelled order whose refund was asked for and never confirmed: held as it is
      // until Stripe has been asked (server/cancel-money-lock.ts). The page shows that in
      // place of "not refunded", with "Check refund" in place of "Record as paid back".
      const refundUnconfirmed = await refundUnconfirmedAmong(orders);
      const ordersWithItems = orders.map(order => ({
        ...order,
        amountPaid: effectiveAmountPaid(order).toFixed(2),
        // Total less any deposit already handed back — what the balance is against.
        amountOwed: amountOwed(order).toFixed(2),
        ...(notRefunded.has(order.id) ? { notRefunded: notRefunded.get(order.id)!.toFixed(2) } : {}),
        ...(refundedInStripe.has(order.id) ? { refundedInStripe: refundedInStripe.get(order.id)!.toFixed(2) } : {}),
        ...(refundUnconfirmed.has(order.id) ? { refundUnconfirmed: true } : {}),
        items: itemsByOrderId[order.id] || [],
        lineCount: (itemsByOrderId[order.id]?.length ?? 0) + (legacyByOrder.get(order.id) ?? 0),
      }));

      res.json({ orders: ordersWithItems, total });
    } catch (error: any) {
      console.error("Error fetching retail orders:", error);
      res.status(500).json({ message: "Failed to fetch retail orders" });
    }
  });

  // Price-neutral edits on OPEN retail orders (owner, 2026-09-04): swap a line's
  // flavor or single↔split on a multi-flavor product (the case price is the same
  // either way). Quantities move money, so they're only editable on orders with no
  // Stripe charge (staff-entered / pay-at-pickup) — a paid order's stored totals
  // must keep matching the settled charge; cancel-with-refund and re-enter instead.
  app.patch("/api/retail/orders/:orderId/items/:itemId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const schema = z.object({
        selectedFlavorId: z.string().optional().nullable(),
        splitFlavorId: z.string().optional().nullable(),
        quantity: z.number().int().min(1).max(20).optional(),
      });
      const validated = schema.parse(req.body);

      const order = await storage.getRetailOrder(req.params.orderId);
      if (!order || (order as any).deletedAt) return res.status(404).json({ message: "Order not found" });
      if (!['pending', 'ready_for_pickup'].includes(order.status)) {
        return res.status(400).json({ message: "Only open orders can be edited" });
      }

      const [item] = await db.select().from(retailOrderItemsV2).where(eq(retailOrderItemsV2.id, req.params.itemId));
      if (!item || item.orderId !== order.id) return res.status(404).json({ message: "Order item not found" });

      const updates: { retailProductId?: string; selectedFlavorId?: string | null; notes?: string | null; quantity?: number } = {};

      if (validated.selectedFlavorId !== undefined || validated.splitFlavorId !== undefined) {
        let product = await storage.getRetailProduct(item.retailProductId);
        if (!product) return res.status(404).json({ message: "Product not found" });
        if (product.productType !== 'multi-flavor') {
          // Pre-consolidation line (old per-flavor product): edit it through the
          // active multi-flavor product for the same unit — price stays whatever
          // the line already charged, so this is still price-neutral.
          const all = await storage.getRetailProducts();
          // Normalized match: legacy rows disagree on spacing ("16oz" vs "16 oz").
          const unitKey = (u: string) => u.replace(/\s+/g, '').toLowerCase();
          const replacement = all.find(p =>
            p.productType === 'multi-flavor' && p.isActive
            && unitKey(p.unitDescription) === unitKey(product!.unitDescription)
            && (p.flavors?.length ?? 0) > 0
          );
          if (!replacement) {
            return res.status(400).json({ message: "This item's product has a fixed flavor" });
          }
          product = replacement;
          updates.retailProductId = replacement.id;
        }
        if (!validated.selectedFlavorId) {
          return res.status(400).json({ message: "Pick a flavor" });
        }
        if (validated.splitFlavorId) {
          if (!(product as any).allowSplit) return res.status(400).json({ message: "This product doesn't offer split cases" });
          if (validated.splitFlavorId === validated.selectedFlavorId) return res.status(400).json({ message: "Pick two different flavors for a split" });
        }
        const itemFields = await splitItemFields(validated.selectedFlavorId, validated.splitFlavorId || null);
        updates.selectedFlavorId = itemFields.selectedFlavorId;
        updates.notes = itemFields.notes;
      }

      // Quantity changes are allowed on paid orders too (owner, 2026-09-14): the
      // order remembers what was paid and the summary shows the difference.
      if (validated.quantity !== undefined && validated.quantity !== item.quantity) {
        updates.quantity = validated.quantity;
      }

      if (Object.keys(updates).length === 0) return res.json({ success: true, unchanged: true });

      // The write and the recalculation happen under the order lock; the line is
      // re-checked there in case it was removed since the reads above.
      const { withOpenOrderLocked, OrderEditError } = await import('./retail-order-edits');
      const { totals } = await withOpenOrderLocked(order.id, async (tx) => {
        const [current] = await tx.select({ id: retailOrderItemsV2.id }).from(retailOrderItemsV2)
          .where(and(eq(retailOrderItemsV2.id, item.id), eq(retailOrderItemsV2.orderId, order.id)));
        if (!current) throw new OrderEditError(404, "Order item not found");
        await tx.update(retailOrderItemsV2).set(updates).where(eq(retailOrderItemsV2.id, item.id));
      });
      res.json({ success: true, totals });
    } catch (e: any) {
      if (e instanceof z.ZodError) return res.status(400).json({ message: "Validation error", errors: e.errors });
      res.status(typeof e?.status === 'number' ? e.status : 400).json({ message: e.message });
    }
  });

  // Add a line to an OPEN retail order (owner, 2026-09-14). Priced at the
  // product's current price — or free on a no-charge order — and merged into an
  // identical existing line by the storage layer. Totals are recomputed; money
  // is not moved (see retail-order-edits.ts).
  app.post("/api/retail/orders/:orderId/items", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const schema = z.object({
        retailProductId: z.string().min(1),
        selectedFlavorId: z.string().optional().nullable(),
        splitFlavorId: z.string().optional().nullable(),
        quantity: z.number().int().min(1).max(20),
      });
      const validated = schema.parse(req.body);

      const order = await storage.getRetailOrder(req.params.orderId);
      if (!order || (order as any).deletedAt) return res.status(404).json({ message: "Order not found" });
      if (!['pending', 'ready_for_pickup'].includes(order.status)) {
        return res.status(400).json({ message: "Only open orders can be edited" });
      }

      const product = await storage.getRetailProduct(validated.retailProductId);
      if (!product || !product.isActive) return res.status(400).json({ message: "Pick an active product" });
      if (product.productType === 'multi-flavor' && !validated.selectedFlavorId) {
        return res.status(400).json({ message: "Pick a flavor" });
      }
      if (validated.splitFlavorId) {
        if (!(product as any).allowSplit) return res.status(400).json({ message: "This product doesn't offer split cases" });
        if (validated.splitFlavorId === validated.selectedFlavorId) return res.status(400).json({ message: "Pick two different flavors for a split" });
      }
      const itemFields = product.productType === 'multi-flavor'
        ? await splitItemFields(validated.selectedFlavorId ?? null, validated.splitFlavorId || null)
        : { selectedFlavorId: null, notes: null };

      const { withOpenOrderLocked } = await import('./retail-order-edits');
      const { totals } = await withOpenOrderLocked(order.id, async (tx) => {
        // A staff no-charge order (every line at $0) stays free when a line is added.
        const existing = await tx.select({ unitPrice: retailOrderItemsV2.unitPrice }).from(retailOrderItemsV2).where(eq(retailOrderItemsV2.orderId, order.id));
        const noCharge = existing.length > 0 && existing.every((l) => Number(l.unitPrice) === 0);
        // A subscription order's lines carry the subscriber discount, as the
        // renewal priced them: a can case added to a renewal went in at list
        // price while the bottle cases beside it sat at the discount (owner,
        // 2026-10-12). Same arithmetic as the renewal's live price.
        const discountPct = order.isSubscriptionOrder ? Number(product.subscriptionDiscount ?? 0) : 0;
        const unitPrice = Number(product.price) * (1 - (Number.isFinite(discountPct) ? discountPct : 0) / 100);
        await storage.addRetailOrderItemV2({
          orderId: order.id,
          retailProductId: product.id,
          selectedFlavorId: itemFields.selectedFlavorId,
          notes: itemFields.notes,
          quantity: validated.quantity,
          unitPrice: noCharge ? '0.00' : unitPrice.toFixed(2),
        }, tx);
      });
      res.status(201).json({ success: true, totals });
    } catch (e: any) {
      if (e instanceof z.ZodError) return res.status(400).json({ message: "Validation error", errors: e.errors });
      res.status(typeof e?.status === 'number' ? e.status : 400).json({ message: e.message });
    }
  });

  // Remove a line from an OPEN retail order. The last line can't go — an order
  // with nothing on it is a cancellation, which has its own (refunding) path.
  app.delete("/api/retail/orders/:orderId/items/:itemId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const order = await storage.getRetailOrder(req.params.orderId);
      if (!order || (order as any).deletedAt) return res.status(404).json({ message: "Order not found" });
      if (!['pending', 'ready_for_pickup'].includes(order.status)) {
        return res.status(400).json({ message: "Only open orders can be edited" });
      }
      // Existence, the last-line guard and the delete all run under the order
      // lock, so two simultaneous deletes can't both pass the guard.
      const { withOpenOrderLocked, OrderEditError, countOrderLines } = await import('./retail-order-edits');
      const { totals } = await withOpenOrderLocked(order.id, async (tx) => {
        const [item] = await tx.select().from(retailOrderItemsV2).where(eq(retailOrderItemsV2.id, req.params.itemId));
        if (!item || item.orderId !== order.id) throw new OrderEditError(404, "Order item not found");
        if ((await countOrderLines(tx, order.id)) <= 1) {
          throw new OrderEditError(400, "An order needs at least one item — cancel the order instead");
        }
        await tx.delete(retailOrderItemsV2).where(eq(retailOrderItemsV2.id, item.id));
      });
      res.json({ success: true, totals });
    } catch (e: any) {
      res.status(typeof e?.status === 'number' ? e.status : 400).json({ message: e.message });
    }
  });

  // Refund what the customer overpaid after edits shrank an order — an explicit
  // staff click, never automatic. Partial refund against the original charge;
  // the paid amount comes down to the new total.
  app.post("/api/retail/orders/:id/refund-difference", isAuthenticated, isAdmin, async (req, res) => {
    try {
      if (!stripe) return res.status(500).json({ message: "Stripe is not configured" });
      // A persisted, idempotent operation — see runRetailRefund.
      const { runRetailRefund } = await import('./retail-order-edits');
      const result = await runRetailRefund(stripe, req.params.id, 'overpayment', req.user?.id ?? null);
      res.json({
        success: true,
        ...result,
        message: result.reconciled
          ? `Completed an earlier $${result.amount.toFixed(2)} ${result.kind} refund that hadn't been recorded — check the balance and refund again if more is owed.`
          : `Refunded $${result.amount.toFixed(2)}`,
      });
    } catch (error: any) {
      // What happened to the money and what to do next, not the raw error (refundFailureAnswer).
      const { refundFailureAnswer } = await import('./retail-order-edits');
      const answer = refundFailureAnswer(error, 'overpayment');
      if (typeof error?.status !== 'number') console.error("refund-difference failed:", error);
      res.status(answer.status).json({ message: answer.message });
    }
  });

  // Staff-triggered receipt email (owner, 2026-09-05): normally the payment webhook
  // sends this; when an order was created or repaired by hand, staff can send it here.
  app.post("/api/retail/orders/:id/send-receipt", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const order = await storage.getRetailOrder(req.params.id);
      if (!order || (order as any).deletedAt) return res.status(404).json({ message: "Order not found" });
      if (!order.customerEmail) return res.status(400).json({ message: "Order has no customer email" });

      const orderItems = await retailReceiptLines(order.id);
      if (orderItems.length === 0) return res.status(400).json({ message: "Order has no items" });

      const { sendOrderReceiptEmail } = await import('./email');
      await sendOrderReceiptEmail({
        customerEmail: order.customerEmail,
        customerName: order.customerName,
        orderNumber: order.orderNumber,
        orderItems,
        subtotal: Number(order.subtotal),
        discount: receiptDiscountFor(order),
        taxAmount: Number(order.taxAmount) > 0 ? Number(order.taxAmount) : undefined,
        depositAmount: Number(order.depositAmount ?? 0) > 0 ? Number(order.depositAmount) : undefined,
        total: Number(order.totalAmount),
        orderType: order.isSubscriptionOrder ? 'subscription' : 'one-time',
        shipping: receiptShippingFor(order),
        delivery: receiptDeliveryFor(order),
      });

      res.json({ success: true, sentTo: order.customerEmail });
    } catch (e: any) {
      console.error("Error sending receipt:", e);
      res.status(500).json({ message: "Error sending receipt: " + e.message });
    }
  });

  app.patch("/api/retail/orders/:id/status", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const statusSchema = z.object({
        // 'packed' is the shipped-order middle step (owner, 2026-10-05).
        status: z.enum(['pending', 'ready_for_pickup', 'packed', 'fulfilled', 'cancelled']),
        // Driver Mode's Delivered and Undo say which day's list they were tapped on.
        deliveryDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      });
      
      const parsed = statusSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid status value" });
      }

      // A staff login marks an order ready (packed, when it ships) or fulfilled, and only
      // forward: never back, never cancelled (owner, 2026-12-10). Ready for pickup is a
      // pickup order's step and packed a shipped order's, as the pages offer them.
      const staffStep: Record<string, number> = { pending: 0, ready_for_pickup: 1, packed: 1, fulfilled: 2 };
      const to = parsed.data.status;
      // An order on a delivery day (owner, 2026-12-22) is driven to the customer. It has
      // no ready-for-pickup step, whoever asks: that step emails "Your Order is Ready for
      // Pickup!". Packed is a shipped order's step. A page still showing it as a pickup
      // is told so.
      const notForADelivery = (current: { fulfillmentMethod: string }) =>
        current.fulfillmentMethod === RETAIL_DELIVERY && (to === 'ready_for_pickup' || to === 'packed');
      const deliveryRefused = { message: "This order is on a delivery day, so it has no ready-for-pickup step. Mark it delivered once it has been dropped off." };
      const staffMayMove = (current: { status: string; fulfillmentMethod: string }) => {
        // Driver Mode's Undo: a stray Delivered tap on a retail delivery goes back to
        // pending, as a wholesale order's goes back to packaged.
        if (to === 'pending' && current.status === 'fulfilled' && current.fulfillmentMethod === RETAIL_DELIVERY) return true;
        if (to === 'pending' || !(to in staffStep) || !(current.status in staffStep) || staffStep[to] <= staffStep[current.status]) return false;
        const ships = current.fulfillmentMethod === 'ship';
        return to === 'packed' ? ships : to === 'ready_for_pickup' ? !ships : true;
      };
      const staffRefused = { message: "A staff login can only mark an order ready or fulfilled." };
      // A tap in Driver Mode says which day's list it was made on (review, 2026-12-24). The
      // driver's page can be a minute behind the office, and longer with no signal. An
      // order moved to another day, taken off deliveries or cancelled since was marked
      // delivered all the same by a tap on its old card, and its stock taken off the
      // shelf. The tap now holds only while the order is still on that day's list, by the
      // rule the list itself is made by (retailDeliveriesForDay): a delivery, not
      // cancelled, set for that day. Asked under the order's lock with the rest.
      const tapDay = parsed.data.deliveryDay;
      const tapDayBounds = tapDay ? retailDeliveryDayBounds(tapDay) : null;
      if (tapDay && !tapDayBounds) {
        return res.status(400).json({ message: "The delivery day has to be a date." });
      }
      const offThatDay = (current: RetailOrderAsHeld) =>
        !!tapDayBounds && (
          current.status === 'cancelled'
          || current.fulfillmentMethod !== RETAIL_DELIVERY
          || !current.scheduledFor
          || current.scheduledFor < tapDayBounds[0]
          || current.scheduledFor >= tapDayBounds[1]
        );
      const offThatDayRefused = (current: RetailOrderAsHeld) => {
        const movedTo = retailScheduledDay(current.scheduledFor);
        const why = current.status === 'cancelled'
          ? "This order has been cancelled"
          : current.fulfillmentMethod !== RETAIL_DELIVERY
            ? "This order has been taken off deliveries"
            : movedTo
              ? `This order's delivery has been moved to ${dayInWords(movedTo)}`
              : "This order's delivery day has been taken off";
        return { message: `${why}, so ${to === 'fulfilled' ? "it wasn't marked delivered" : "it was left as it is"}.`, offDeliveryDay: true };
      };
      if (isStaffLogin(req)) {
        // Asked here for a quick answer. What decides is the same rule asked again under
        // the order's lock, where the change is written (below).
        const current = await storage.getRetailOrder(req.params.id);
        if (!current) return res.status(404).json({ message: "Order not found" });
        const asRead: RetailOrderAsHeld = { status: current.status, fulfillmentMethod: current.fulfillmentMethod, scheduledFor: current.pickupDate ?? null };
        if (offThatDay(asRead)) return res.status(409).json(offThatDayRefused(asRead));
        if (notForADelivery(current)) return res.status(409).json(deliveryRefused);
        if (!staffMayMove(current)) return res.status(403).json(staffRefused);
      }

      // A shipped order reaches 'fulfilled' only through the label purchase
      // (reviewer, 2026-10-06): otherwise it would leave the Monday batch with no
      // label and no tracking. Pickups are unaffected.
      if (parsed.data.status === 'fulfilled') {
        const current = await storage.getRetailOrder(req.params.id);
        if (current?.fulfillmentMethod === 'ship') {
          const labels = completeLabels(current);
          const boxes = (current.shippingQuote as ShippingQuote | null)?.boxes?.length ?? 0;
          if (labels.length < Math.max(1, boxes)) {
            return res.status(400).json({ message: "Shipped orders are marked shipped by buying their labels — use Shipped on the orders board or Buy labels. No label has been bought for this one yet." });
          }
        }
      }

      const userId = parsed.data.status === 'fulfilled' ? req.user?.id : undefined;
      // The staff rule is put to the order as it stands under the lock the change is made
      // under (review, 2026-12-15). Judged only on the read above, two taps at once both saw
      // "pending": Fulfilled went through, then Ready for pickup took the order back out of
      // fulfilled and put its stock back.
      let order: Awaited<ReturnType<typeof storage.updateRetailOrderStatus>>;
      const staff = isStaffLogin(req);
      try {
        order = await storage.updateRetailOrderStatus(
          req.params.id,
          parsed.data.status,
          userId,
          (current) => !offThatDay(current) && !notForADelivery(current) && (!staff || staffMayMove(current)),
        );
      } catch (refused) {
        if (refused instanceof RetailStatusChangeRefused) {
          if (offThatDay(refused.current)) return res.status(409).json(offThatDayRefused(refused.current));
          return notForADelivery(refused.current) ? res.status(409).json(deliveryRefused) : res.status(403).json(staffRefused);
        }
        // "Cancel order with refund" is in the middle of its work on this order, on another
        // page: cancelled, its refund not back from Stripe yet. The order is left as it is.
        if (refused instanceof RetailOrderBeingCancelled) {
          return res.status(409).json({ message: refused.message, beingCancelled: true });
        }
        // It was cancelled with a refund whose fate never reached its record: held as it
        // is until "Check refund" has asked Stripe (server/cancel-money-lock.ts).
        if (refused instanceof RetailOrderRefundUnconfirmed) {
          return res.status(409).json({ message: refused.message, refundUnconfirmed: true });
        }
        throw refused;
      }
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
      
      // Send ready for pickup email
      if (parsed.data.status === 'ready_for_pickup') {
        try {
          const { sendReadyForPickupEmail } = await import('./email');
          const orderItems = [];
          
          // Get legacy order items
          const legacyItems = await db
            .select({
              id: retailOrderItems.id,
              orderId: retailOrderItems.orderId,
              productId: retailOrderItems.productId,
              quantity: retailOrderItems.quantity,
              unitPrice: retailOrderItems.unitPrice,
              product: products,
            })
            .from(retailOrderItems)
            .innerJoin(products, eq(products.id, retailOrderItems.productId))
            .where(eq(retailOrderItems.orderId, req.params.id));
            
          for (const item of legacyItems) {
            if (item.product) {
              orderItems.push({
                productName: item.product.name,
                quantity: item.quantity,
              });
            }
          }
          
          // Get retail v2 items
          const v2Items = await db
            .select({
              id: retailOrderItemsV2.id,
              orderId: retailOrderItemsV2.orderId,
              retailProductId: retailOrderItemsV2.retailProductId,
              quantity: retailOrderItemsV2.quantity,
              unitPrice: retailOrderItemsV2.unitPrice,
              notes: retailOrderItemsV2.notes,
              retailProduct: retailProducts,
              flavor: flavors,
            })
            .from(retailOrderItemsV2)
            .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
            // Left join on the CHOSEN flavor (falling back to the product's fixed one):
            // an inner join on the fixed flavor silently dropped multi-flavor products,
            // so a mixed-case order could send an empty ready email — or none at all.
            .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
            .where(eq(retailOrderItemsV2.orderId, req.params.id));

          for (const item of v2Items) {
            if (item.retailProduct) {
              // Same naming as receipts: split cases show both flavors from the
              // packing note; otherwise the chosen flavor leads the line.
              const splitMatch = item.notes?.match(/^Split: 6 (.+) \/ 6 (.+)$/);
              const flavorLabel = splitMatch ? `${splitMatch[1]} / ${splitMatch[2]}` : item.flavor?.name;
              const productName = flavorLabel
                ? `${flavorLabel} — ${item.retailProduct.unitDescription}`
                : (item.retailProduct.productName ?? item.retailProduct.unitDescription);
              orderItems.push({
                productName,
                quantity: item.quantity,
              });
            }
          }

          if (orderItems.length > 0) {
            await sendReadyForPickupEmail({
              customerEmail: order.customerEmail,
              customerName: order.customerName,
              orderNumber: order.orderNumber,
              orderItems,
            });
            console.log(`[EMAIL] Sent ready for pickup notification for order ${order.orderNumber}`);
          }
        } catch (emailError: any) {
          console.error('[EMAIL] Failed to send ready for pickup notification:', emailError);
          // Don't fail the status update if email fails
        }
      }
      
      // Cancelling from the status box refunds nothing. What the order had been paid was
      // written down as it was cancelled, and the page is told how much is still here so
      // it can say so in place of "Order updated" (owner's task, 2026-12-22).
      if (parsed.data.status === 'cancelled') {
        let notRefunded = 0;
        try {
          notRefunded = await notRefundedOnOrder(order.id);
        } catch (heldError: any) {
          console.error('[RETAIL ORDER] Cancelled, but what is not refunded on', order.orderNumber, "couldn't be read:", heldError?.message);
        }
        return res.json({ ...order, notRefunded });
      }

      res.json(order);
    } catch (error: any) {
      console.error("Error updating retail order status:", error);
      res.status(500).json({ message: "Failed to update retail order status" });
    }
  });

  app.post("/api/retail/orders/:id/cancel-with-refund", isAuthenticated, isAdmin, async (req, res) => {
    // Whether the order has been cancelled yet. An answer that isn't a success says which
    // (orderCancelled), since the page has to tell the admin that before anything else.
    let orderCancelled = false;
    // Lets go of the order's cancellation money (holdCancellationMoney), once it is held.
    let letGoOfTheMoney: (() => Promise<void>) | null = null;
    try {
      if (!stripe) {
        return res.status(500).json({ message: "Stripe is not configured", orderCancelled: false });
      }

      const order = await storage.getRetailOrder(req.params.id);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      if (order.status === 'cancelled') {
        return res.status(400).json({ message: "Order is already cancelled" });
      }

      if (order.status === 'fulfilled') {
        return res.status(400).json({ message: "Cannot cancel a fulfilled order" });
      }

      if (!order.stripePaymentIntentId) {
        return res.status(400).json({ message: "No payment found for this order" });
      }

      // Money already handed back outside Stripe: a keg deposit returned in cash
      // (server/keg-deposits.ts). Stripe refunds what is left of the charge and knows
      // nothing of it, so it comes off the refund below: an open $130 order with its $30
      // deposit handed back in cash sent $130 to the card, $160 returned against $130
      // received (review, 2026-12-10). Read before anything changes, so a failed read
      // cancels nothing.
      //
      // The same goes for a cancelled order's money recorded as paid back outside Stripe
      // (server/cancelled-order-money.ts), on an order opened again since: it is part of
      // the figure, and the answers then name it as what it is, not as a keg deposit.
      //
      // From here until the refund is on the order's record, or answered as not made,
      // nothing can be recorded as paid back on this order and its status can't be changed
      // (server/cancel-money-lock.ts; review, 2026-12-24: for the seconds Stripe took, the
      // cancelled order read as holding its whole payment, and $80 was recorded as paid
      // back by hand while the same $80 went to the card). If the lock can't be had,
      // nothing has changed yet and the answer below says so.
      //
      // The lock goes with this request. What holds the order after it, should it end
      // without the refund's fate on the record, is a row cancelling writes with the order
      // (a second review, 2026-12-24; server/cancel-money-lock.ts). It comes off below
      // wherever this has Stripe's word: with the refund put on the record, as made or as
      // failed, or by noCancellationRefundMade where Stripe made none. It stays where
      // Stripe's answer never came, where the record couldn't be written, and if the
      // server stops: "Check refund" on the order, or Stripe's notice, settles it then.
      letGoOfTheMoney = await holdCancellationMoney(pool, order.id);
      let outside = await handedBackOutsideStripe(order.id);
      let handedBack = outside.total;
      let handedBackIsDeposit = outside.paidBack <= 0;

      // What the admin is told if the refund can't be made (cancelRefundAnswer). Loaded
      // before anything changes, so nothing can come between a cancelled order and its answer.
      const { cancelRefundAnswer, cancelRefundFailedAnswer, handedBackInWords, recordCancelRefundProblem } = await import('./retail-order-edits');
      const { noCancellationRefundMade } = await import('./refund-failures');

      // Cancel order and restore inventory in a transaction FIRST
      // This ensures database consistency even if Stripe refund fails
      try {
        await storage.cancelRetailOrderWithInventoryRestore(
          req.params.id,
          req.user!.id,
          `Order ${order.orderNumber} cancelled - pending refund`
        );
        orderCancelled = true;
        console.log('[CANCEL ORDER] Order cancelled and inventory restored for order:', order.orderNumber);
      } catch (dbError: any) {
        // Under its lock the order was no longer open to this: marked fulfilled or cancelled
        // since it was read above, or gone (review, 2026-12-24). Nothing was changed, and
        // Stripe is not asked for anything.
        if (dbError instanceof RetailCancelRefused) {
          console.log('[CANCEL ORDER] Refused, the order is', dbError.reason, 'by now:', order.orderNumber);
          if (dbError.reason === 'not_found') return res.status(404).json({ message: "Order not found", orderCancelled: false });
          return res.status(409).json({
            message: dbError.reason === 'fulfilled'
              ? "This order was marked fulfilled a moment ago, so it wasn't cancelled and nothing was refunded."
              : "This order has just been cancelled, so nothing more was done here. Look at the order to see how its refund stands.",
            orderCancelled: false,
          });
        }
        // Database transaction failed - order is NOT cancelled
        console.error('[CANCEL ORDER] Database transaction failed:', dbError);
        return res.status(500).json({
          message: "The order couldn't be cancelled, and nothing was refunded. Try again.",
          orderCancelled: false,
          details: dbError.message
        });
      }

      // Process refund via Stripe AFTER database transaction succeeds. If it can't be
      // made the order stays cancelled, and the answer says how the refund stands.
      // Whether Stripe has been asked for the refund yet, and what was to go back where
      // that is known: both decide what a failure is answered with.
      let asked = false;
      let owedCents: number | null = null;
      // Cancelling wrote down what the order had been paid, and it reads as not refunded
      // until a refund takes that off. Where Stripe shows nothing left to refund, none of
      // it is held: the figure is brought down here, as a refund that goes through brings
      // it down (server/cancelled-order-money.ts). The answer is the same if this fails.
      const nothingIsHeld = async () => {
        try {
          await nothingLeftToRefund(order.id);
        } catch (booksError: any) {
          console.error('[CANCEL ORDER] Nothing was left to refund, but the paid amount of', order.orderNumber, "couldn't be brought down:", booksError?.message);
        }
      };
      try {
        // Marked as the app's own, so the refund.created webhook doesn't record it a second time.
        const { CANCEL_REFUND_METADATA_KEY, emailRetailRefund } = await import('./refund-notices');
        // Read again now the order is cancelled. A keg deposit can't be handed back on a
        // cancelled order, and nothing can be recorded as paid back on this one while its
        // cancellation's money is held (above), so this figure is final.
        outside = await handedBackOutsideStripe(order.id);
        handedBack = outside.total;
        handedBackIsDeposit = outside.paidBack <= 0;
        // With nothing handed back, Stripe is asked for all that is left, as before.
        let amountCents: number | undefined;
        if (handedBack > 0) {
          const intent = await stripe.paymentIntents.retrieve(order.stripePaymentIntentId, { expand: ['latest_charge'] });
          const charge = intent.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
          if (!charge) throw new Error("Stripe shows no charge on this payment");
          amountCents = charge.amount_captured - charge.amount_refunded - Math.round(handedBack * 100);
          if (amountCents <= 0) {
            console.log('[CANCEL ORDER] Nothing left to refund after what was handed back, order:', order.orderNumber);
            await nothingIsHeld();
            // Stripe was asked for nothing.
            await noCancellationRefundMade(order.id);
            return res.json({
              success: true,
              refundId: null,
              refunded: 0,
              handedBack,
              message: `Order cancelled. No refund was made: ${handedBackInWords(handedBack, handedBackIsDeposit)} covers what was left of the payment.`,
            });
          }
          owedCents = amountCents;
        }
        asked = true;
        let refund = await stripe.refunds.create(
          { payment_intent: order.stripePaymentIntentId, ...(amountCents != null ? { amount: amountCents } : {}), metadata: { [CANCEL_REFUND_METADATA_KEY]: order.id } },
          { idempotencyKey: `retail-cancel-refund:${order.id}` },
        );
        // Stripe keeps its first answer to a key for a day and gives it again: the refund as
        // it stood when it was made. An order whose cancellation refund Stripe had failed,
        // opened again and cancelled with a refund a second time, was answered "refunded"
        // from that old answer and the customer emailed, with nothing refunded (found in a
        // test, 2026-12-22). An answer that isn't fresh is read again, as the refund stands
        // now. If that read fails, the refund is unconfirmed and is answered so below.
        const answeredBefore = refund.lastResponse?.headers?.['idempotent-replayed'] === 'true'
          || Date.now() / 1000 - refund.created > 60;
        if (answeredBefore) {
          refund = await stripe.refunds.retrieve(refund.id);
        }

        // Stripe can hand back a refund it has already failed, or one that was canceled: the
        // money never reaches the customer. It is followed up as a refund Stripe fails later
        // is (server/refund-failures.ts: the order noted, staff alerted) and answered as not
        // refunded, and nobody is emailed (review, 2026-12-16: this answered "refunded" and
        // sent the customer the refund email whatever the refund's status).
        if (refund.status === 'failed' || refund.status === 'canceled') {
          console.error('[CANCEL ORDER] Stripe handed back a refund already', refund.status, 'for cancelled order:', order.orderNumber, refund.id);
          let alerted = false;
          try {
            const { failCancellationRefund } = await import('./refund-failures');
            const followUp = await failCancellationRefund(order.id, refund);
            alerted = followUp === 'followed_up' || followUp === 'already';
          } catch (followUpError: any) {
            console.error('[CANCEL ORDER] The failed refund on', order.orderNumber, "couldn't be recorded:", followUpError?.message);
          }
          const failed = cancelRefundFailedAnswer({ orderNumber: order.orderNumber, amount: refund.amount / 100, handedBack, handedBackIsDeposit, alerted });
          return res.status(failed.status).json({
            message: failed.message,
            orderCancelled: true,
            refund: 'failed',
            orderNumber: order.orderNumber,
            orderId: order.id,
            paymentIntentId: order.stripePaymentIntentId,
            refundId: refund.id,
            stripeError: null,
          });
        }

        console.log('[CANCEL ORDER] Refund created:', refund.id, 'for order:', order.orderNumber);
        // The refund goes on the order's record, where the customer's page lists it and
        // counts it as handed back (owner's task, 2026-12-22: it was nowhere in the books).
        // With it, an order edited before it was cancelled has the paid amount it keeps as
        // a stored figure brought down, now the money has gone back (review, 2026-12-22).
        // The refund has been made whatever becomes of this, so a failure here is logged and
        // never answered as an error: Stripe's own notice of the refund writes it then.
        try {
          const { cancellationRefundMade } = await import('./refund-failures');
          await cancellationRefundMade(order.id, refund, req.user?.id ?? null, { ownAnswer: true });
        } catch (booksError: any) {
          // The order's record still says the refund isn't confirmed, so the order stays
          // held until the notice, or "Check refund", has written it.
          console.error('[CANCEL ORDER] Refund made, but it could not be put on the record of', order.orderNumber, 'yet:', booksError?.message);
        }
        // The customer hears about it (owner, 2026-12-04: "Add a refund email to the customer").
        void emailRetailRefund({ orderId: order.id, amount: refund.amount / 100, reason: 'cancelled', refundId: refund.id });
        // Stripe accepted the refund and is holding it until the account's balance covers
        // it. It is recorded and emailed as made all the same; staff hear in Site Events
        // that the money hasn't gone yet (server/refund-pending.ts). Never fails the answer.
        const { heldForBalance, refundHeldPending } = await import('./refund-pending');
        if (heldForBalance(refund)) {
          await refundHeldPending({ orderId: order.id, refundId: refund.id, kind: 'cancellation', amount: refund.amount / 100, customerEmailed: true });
        }

        res.json({ 
          success: true, 
          refundId: refund.id,
          refunded: refund.amount / 100,
          handedBack,
          message: handedBack > 0
            ? `Order cancelled and $${(refund.amount / 100).toFixed(2)} refunded to the card. ${handedBackIsDeposit
                ? `The $${handedBack.toFixed(2)} keg deposit had already been handed back, so it wasn't refunded again.`
                : `The $${handedBack.toFixed(2)} already handed back outside Stripe wasn't refunded again.`}`
            : `Order cancelled and $${(refund.amount / 100).toFixed(2)} refunded to the card.` 
        });
      } catch (refundError: any) {
        // The order is cancelled and the refund wasn't made, or isn't known to have been.
        // It used to answer "Stripe refund failed. Please manually issue refund in Stripe
        // Dashboard", or "retry this endpoint", whatever had gone wrong: see cancelRefundAnswer.
        const context = { orderNumber: order.orderNumber, asked, owedCents, handedBack, handedBackIsDeposit };
        const first = cancelRefundAnswer(refundError, context);
        if (first.outcome === 'nothing_left') {
          console.log('[CANCEL ORDER] Nothing left to refund, Stripe shows the payment as refunded in full, order:', order.orderNumber);
          await nothingIsHeld();
          await noCancellationRefundMade(order.id);
          return res.json({ success: true, refundId: null, refunded: 0, handedBack, message: first.message });
        }
        let problem = first;
        if (problem.outcome === 'refused' && owedCents == null) {
          // Stripe answered, so it can say what is left of the payment: the figure the
          // customer is still owed. Without it the answer says "what is left".
          try {
            const intent = await stripe.paymentIntents.retrieve(order.stripePaymentIntentId, { expand: ['latest_charge'] });
            const charge = intent.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
            const left = charge ? charge.amount_captured - charge.amount_refunded - Math.round(handedBack * 100) : 0;
            if (left > 0) {
              const withFigure = cancelRefundAnswer(refundError, { ...context, owedCents: left });
              if (withFigure.outcome !== 'nothing_left') {
                owedCents = left;
                problem = withFigure;
              }
            }
          } catch {
            // The answer goes without the figure.
          }
        }
        console.error('[CANCEL ORDER] Refund not made for cancelled order:', order.orderNumber, problem.outcome, refundError);
        // Stripe said no, or was never asked: no refund is on its way, and the order is
        // not held for one. Unconfirmed, it stays held.
        if (problem.outcome !== 'unconfirmed') await noCancellationRefundMade(order.id);
        // Kept where it stays: the page's pop-up is gone in half a minute.
        await recordCancelRefundProblem(order.id, problem, {
          refundKind: 'cancellation',
          // What was to go back to the card, where that is known.
          amount: owedCents != null ? owedCents / 100 : null,
          handedBack,
          paymentIntentId: order.stripePaymentIntentId,
          stripeError: refundError?.message ?? null,
          customerEmailed: false,
        });
        return res.status(problem.status).json({
          message: problem.message,
          orderCancelled: true,
          refund: problem.outcome,
          orderNumber: order.orderNumber,
          orderId: order.id,
          paymentIntentId: order.stripePaymentIntentId,
          stripeError: refundError?.message ?? null,
        });
      }
    } catch (error: any) {
      // Unexpected error. After the order was cancelled it can't be said how the refund
      // stands; before that, nothing was done.
      console.error("Unexpected error in cancel-with-refund:", error);
      res.status(500).json(orderCancelled
        ? {
            message: `The order is cancelled, but its refund wasn't confirmed, so it may or may not have gone through. ${CHECK_REFUND}`,
            orderCancelled: true,
            refund: "unconfirmed",
          }
        : { message: "The order couldn't be cancelled, and nothing was refunded. Try again.", orderCancelled: false });
    } finally {
      if (letGoOfTheMoney) await letGoOfTheMoney();
    }
  });

  // Refund deposit for retail order
  app.post("/api/retail/orders/:id/refund-deposit", isAuthenticated, isAdmin, async (req, res) => {
    try {
      if (!stripe) {
        return res.status(500).json({ message: "Stripe is not configured" });
      }

      const order = await storage.getRetailOrder(req.params.id);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      if (!order.stripePaymentIntentId) {
        return res.status(400).json({ message: "No payment found for this order" });
      }

      // The deposit amount is read and validated UNDER the order lock, and the
      // refund is a persisted, idempotent operation — see runRetailRefund.
      try {
        const { runRetailRefund } = await import('./retail-order-edits');
        const result = await runRetailRefund(stripe, req.params.id, 'deposit', req.user?.id ?? null);
        // Whole result (kind, reconciled included): the page names the
        // operation that actually completed.
        res.json({
          success: true,
          ...result,
          message: result.reconciled
            ? `Completed an earlier $${result.amount.toFixed(2)} ${result.kind} refund that hadn't been recorded — check the order and try again if the deposit is still outstanding.`
            : `Deposit of $${result.amount.toFixed(2)} refunded successfully`,
        });
      } catch (refundError: any) {
        // What happened to the money and what to do next (refundFailureAnswer). It used to
        // say "Please manually issue refund in Stripe Dashboard" whatever had gone wrong:
        // Stripe refuses any further refund of the payment once one to the card has failed,
        // and a refund that only wasn't confirmed may already have been made.
        const { refundFailureAnswer } = await import('./retail-order-edits');
        const answer = refundFailureAnswer(refundError, 'deposit');
        if (typeof refundError?.status === 'number') return res.status(answer.status).json({ message: answer.message });
        console.error('[REFUND DEPOSIT] Stripe refund failed for order:', order.orderNumber, refundError);
        return res.status(answer.status).json({
          message: answer.message,
          orderNumber: order.orderNumber,
          orderId: order.id,
          paymentIntentId: order.stripePaymentIntentId,
          stripeError: refundError.message,
        });
      }
    } catch (error: any) {
      console.error("Unexpected error in refund-deposit:", error);
      res.status(500).json({ message: error.message || "Unexpected error occurred" });
    }
  });

  // ====== Staff Retail Subscription Management Routes ======
  
  // List all retail subscriptions (staff/admin)
  app.get("/api/retail/subscriptions", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const statusFilter = req.query.status as string | undefined;
      const searchQuery = req.query.search as string | undefined;
      
      let query = db
        .select()
        .from(retailSubscriptions)
        .orderBy(desc(retailSubscriptions.startDate));
      
      let subscriptionsList = await query;
      
      // Apply status filter if provided
      if (statusFilter && statusFilter !== 'all') {
        subscriptionsList = subscriptionsList.filter(s => s.status === statusFilter);
      }
      
      // Apply search filter
      if (searchQuery) {
        const search = searchQuery.toLowerCase();
        subscriptionsList = subscriptionsList.filter(s => 
          s.customerName.toLowerCase().includes(search) ||
          s.customerEmail.toLowerCase().includes(search) ||
          s.customerPhone.includes(search)
        );
      }
      
      // Fetch items for each subscription
      const subscriptionsWithItems = await Promise.all(
        subscriptionsList.map(async (sub) => {
          const items = await db
            .select()
            .from(retailSubscriptionItems)
            .where(eq(retailSubscriptionItems.subscriptionId, sub.id));
          
          // Enrich items with product and flavor data
          const enrichedItems = await Promise.all(
            items.map(async (item) => {
              const [product] = await db
                .select()
                .from(retailProducts)
                .where(eq(retailProducts.id, item.retailProductId));
              
              let flavor = null;
              if (item.selectedFlavorId) {
                const [f] = await db.select().from(flavors).where(eq(flavors.id, item.selectedFlavorId));
                flavor = f;
              } else if (product?.flavorId) {
                const [f] = await db.select().from(flavors).where(eq(flavors.id, product.flavorId));
                flavor = f;
              }
              
              return { ...item, retailProduct: product, flavor };
            })
          );
          
          return { ...sub, items: enrichedItems };
        })
      );
      
      res.json(subscriptionsWithItems);
    } catch (error: any) {
      console.error("Error fetching retail subscriptions:", error);
      res.status(500).json({ message: "Failed to fetch retail subscriptions" });
    }
  });

  // Get single retail subscription with items (staff/admin)
  app.get("/api/retail/subscriptions/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, req.params.id));
      
      if (!subscription) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      const items = await db
        .select()
        .from(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.subscriptionId, subscription.id));
      
      const enrichedItems = await Promise.all(
        items.map(async (item) => {
          const [product] = await db
            .select()
            .from(retailProducts)
            .where(eq(retailProducts.id, item.retailProductId));
          
          let flavor = null;
          if (item.selectedFlavorId) {
            const [f] = await db.select().from(flavors).where(eq(flavors.id, item.selectedFlavorId));
            flavor = f;
          } else if (product?.flavorId) {
            const [f] = await db.select().from(flavors).where(eq(flavors.id, product.flavorId));
            flavor = f;
          }
          
          return { ...item, retailProduct: product, flavor };
        })
      );
      
      res.json({ ...subscription, items: enrichedItems });
    } catch (error: any) {
      console.error("Error fetching subscription:", error);
      res.status(500).json({ message: "Failed to fetch subscription" });
    }
  });

  // Create new retail subscription (staff/admin)
  app.post("/api/retail/subscriptions", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const createSchema = z.object({
        customerName: z.string().min(1),
        customerEmail: z.string().email(),
        customerPhone: z.string().min(1),
        subscriptionFrequency: z.enum(['weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', 'every-8-weeks']),
        status: z.enum(['active', 'paused', 'cancelled']).default('active'),
        nextDeliveryDate: z.string().optional(),
        items: z.array(z.object({
          retailProductId: z.string(),
          selectedFlavorId: z.string().optional().nullable(),
          quantity: z.number().int().min(1).max(10),
        })).min(1),
      });
      
      const validated = createSchema.parse(req.body);
      
      // Create subscription
      const [newSubscription] = await db
        .insert(retailSubscriptions)
        .values({
          customerName: validated.customerName,
          customerEmail: validated.customerEmail,
          customerPhone: formatPhoneNumber(validated.customerPhone),
          subscriptionFrequency: validated.subscriptionFrequency,
          status: validated.status,
          billingType: 'local_managed',
          billingStatus: 'active',
          nextDeliveryDate: validated.nextDeliveryDate ? new Date(validated.nextDeliveryDate) : null,
        })
        .returning();
      
      // Create subscription items (identical lines consolidate)
      for (const item of validated.items) {
        await storage.addRetailSubscriptionItem({
          subscriptionId: newSubscription.id,
          retailProductId: item.retailProductId,
          selectedFlavorId: item.selectedFlavorId || null,
          quantity: item.quantity,
        });
      }
      
      // Fetch the full subscription with items
      const items = await db
        .select()
        .from(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.subscriptionId, newSubscription.id));
      
      res.status(201).json({ ...newSubscription, items });
    } catch (error: any) {
      console.error("Error creating subscription:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Failed to create subscription" });
    }
  });

  // Update retail subscription (staff/admin)
  app.patch("/api/retail/subscriptions/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const updateSchema = z.object({
        customerName: z.string().min(1).optional(),
        customerEmail: z.string().email().optional(),
        customerPhone: z.string().min(1).optional(),
        subscriptionFrequency: z.enum(['weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', 'every-8-weeks']).optional(),
        status: z.enum(['active', 'paused', 'cancelled']).optional(),
        billingStatus: z.enum(['active', 'awaiting_auth', 'awaiting_confirmation', 'retrying']).optional(),
        nextDeliveryDate: z.string().nullable().optional(),
        nextChargeAt: z.string().nullable().optional(),
        retryCount: z.number().int().min(0).optional(),
      });
      
      const validated = updateSchema.parse(req.body);
      
      // Check subscription exists
      const [existing] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, req.params.id));
      
      if (!existing) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      // Build update object
      const updates: any = {};
      if (validated.customerName !== undefined) updates.customerName = validated.customerName;
      if (validated.customerEmail !== undefined) updates.customerEmail = validated.customerEmail;
      if (validated.customerPhone !== undefined) updates.customerPhone = validated.customerPhone;
      if (validated.subscriptionFrequency !== undefined) updates.subscriptionFrequency = validated.subscriptionFrequency;
      if (validated.status !== undefined) {
        updates.status = validated.status;
        if (validated.status === 'cancelled') {
          updates.cancelledAt = new Date();
        }
      }
      if (validated.billingStatus !== undefined) updates.billingStatus = validated.billingStatus;
      if (validated.nextDeliveryDate !== undefined) {
        // The form sends a bare date: that calendar day at the brewery, as a
        // customer-made pickup date is (a bare "2026-10-22" parsed as UTC is the
        // evening before in Seattle).
        const wanted = validated.nextDeliveryDate
          ? /^\d{4}-\d{2}-\d{2}$/.test(validated.nextDeliveryDate)
            ? fromZonedTime(`${validated.nextDeliveryDate}T00:00:00`, PICKUP_POLICY.timezone)
            : new Date(validated.nextDeliveryDate)
          : null;
        // The form sends the pickup date with every save, so only a CHANGED day
        // moves anything: a name or phone edit must not pull a mid-week retry
        // back to Monday (review, 2026-10-09).
        const pacificDay = (d: Date | null) => (d ? formatInTimeZone(d, PICKUP_POLICY.timezone, 'yyyy-MM-dd') : null);
        if (pacificDay(wanted) !== pacificDay(existing.nextDeliveryDate ?? null)) {
          updates.nextDeliveryDate = wanted;
          // Billing follows the pickup: Monday 4 AM Pacific of the pickup week, the
          // same rule as signup and the customer's own skip. Moving the pickup
          // alone used to leave the charge — and its reminder email — on the old
          // week (owner, 2026-10-09: a customer who asked to skip a week was still
          // reminded of, and would have been billed on, the original Monday).
          if (wanted && validated.nextChargeAt === undefined) {
            updates.nextChargeAt = getBillingDateForPickup(wanted);
          }
        }
      }
      if (validated.nextChargeAt !== undefined) {
        updates.nextChargeAt = validated.nextChargeAt ? new Date(validated.nextChargeAt) : null;
      }
      if (validated.retryCount !== undefined) updates.retryCount = validated.retryCount;
      
      const [updated] = await db
        .update(retailSubscriptions)
        .set(updates)
        .where(eq(retailSubscriptions.id, req.params.id))
        .returning();
      
      res.json(updated);
    } catch (error: any) {
      console.error("Error updating subscription:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Failed to update subscription" });
    }
  });

  // Skip a customer's next delivery from the staff portal (owner, 2026-10-09:
  // "an easy skip button") — the customer's own Skip, done for them: one
  // cadence interval forward, charge on the Monday of the new pickup week.
  app.post("/api/retail/subscriptions/:id/skip", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const [sub] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, req.params.id));
      if (!sub) return res.status(404).json({ message: "Subscription not found" });
      if (sub.status !== 'active') {
        return res.status(400).json({ message: `This subscription is ${sub.status} — only active subscriptions can skip a delivery.` });
      }
      if (sub.billingType !== 'local_managed') {
        return res.status(400).json({ message: "This subscription bills through Stripe; skip it in the Stripe dashboard." });
      }
      const busy = billingInFlight(sub);
      if (busy) return res.status(409).json({ message: busy });

      const { updated, message } = await applySkip(sub);
      if (!updated) return res.status(409).json({ message });

      console.log(`[SUBSCRIPTION] Staff ${req.user?.email ?? req.user?.id} skipped one delivery on ${sub.id}; next pickup ${updated.nextDeliveryDate?.toISOString()}, charge ${updated.nextChargeAt?.toISOString()}`);
      res.json(updated);
    } catch (error: any) {
      console.error("Error skipping delivery:", error);
      res.status(500).json({ message: "Error skipping delivery" });
    }
  });

  // "The card is fixed — charge it now", done by an admin (owner, 2026-10-12,
  // after a renewal failed on a detached card). A fresh attempt: see
  // chargeSubscriptionNow for why it re-keys the charge when staff ask.
  app.post("/api/retail/subscriptions/:id/retry-charge", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const { chargeSubscriptionNow } = await import('./billing-cron');
      const result = await chargeSubscriptionNow(req.params.id, { byStaff: true });
      console.log(`[SUBSCRIPTION] Staff ${req.user?.email ?? req.user?.id} retried the charge on ${req.params.id}: ${result.ok ? 'charged' : result.message}`);
      res.status(result.ok ? 200 : 400).json({ message: result.message });
    } catch (error: any) {
      res.status(500).json({ message: "Retry failed: " + error.message });
    }
  });

  // Delete/Cancel retail subscription (staff/admin)
  app.delete("/api/retail/subscriptions/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, req.params.id));
      
      if (!subscription) {
        return res.status(404).json({ message: "Subscription not found" });
      }
      
      // If subscription has Stripe subscription, cancel it
      if (subscription.stripeSubscriptionId && stripe) {
        try {
          await stripe.subscriptions.cancel(subscription.stripeSubscriptionId);
          console.log(`[STAFF] Cancelled Stripe subscription ${subscription.stripeSubscriptionId}`);
        } catch (stripeError: any) {
          console.error('[STAFF] Failed to cancel Stripe subscription:', stripeError);
          // Continue with local deletion even if Stripe fails
        }
      }
      
      // Delete subscription items first (cascade should handle this, but be explicit)
      await db
        .delete(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.subscriptionId, req.params.id));
      
      // Delete subscription
      await db
        .delete(retailSubscriptions)
        .where(eq(retailSubscriptions.id, req.params.id));
      
      res.json({ success: true, message: "Subscription deleted successfully" });
    } catch (error: any) {
      console.error("Error deleting subscription:", error);
      res.status(500).json({ message: "Failed to delete subscription" });
    }
  });

  // Add item to subscription (staff/admin)
  app.post("/api/retail/subscriptions/:id/items", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const itemSchema = z.object({
        retailProductId: z.string(),
        selectedFlavorId: z.string().optional().nullable(),
        // Second flavor for split-case products: half the case of each.
        splitFlavorId: z.string().optional().nullable(),
        quantity: z.number().int().min(1).max(10),
      });

      const validated = itemSchema.parse(req.body);

      // Verify subscription exists
      const [subscription] = await db
        .select()
        .from(retailSubscriptions)
        .where(eq(retailSubscriptions.id, req.params.id));

      if (!subscription) {
        return res.status(404).json({ message: "Subscription not found" });
      }

      const product = await storage.getRetailProduct(validated.retailProductId);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      // Splitting is optional: one flavor is a normal case, two make it half of each.
      if (validated.splitFlavorId) {
        if (!(product as any).allowSplit) {
          return res.status(400).json({ message: "This product doesn't offer split cases" });
        }
        if (!validated.selectedFlavorId || validated.selectedFlavorId === validated.splitFlavorId) {
          return res.status(400).json({ message: "Pick two different flavors for a split case" });
        }
      }

      // Splits resolve to Mixed + a packing note, same as customer checkout, so
      // renewals land on the board as 0.5 under each chosen flavor.
      const itemFields = await splitItemFields(validated.selectedFlavorId || null, validated.splitFlavorId || null);

      // Consolidates into an identical existing line rather than adding a twin.
      const newItem = await storage.addRetailSubscriptionItem({
        subscriptionId: req.params.id,
        retailProductId: validated.retailProductId,
        selectedFlavorId: itemFields.selectedFlavorId,
        notes: itemFields.notes,
        quantity: validated.quantity,
      });

      res.status(201).json(newItem);
    } catch (error: any) {
      console.error("Error adding subscription item:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Failed to add subscription item" });
    }
  });

  // Update subscription item (staff/admin)
  app.patch("/api/retail/subscriptions/:subscriptionId/items/:itemId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const updateSchema = z.object({
        retailProductId: z.string().optional(),
        selectedFlavorId: z.string().nullable().optional(),
        quantity: z.number().int().min(1).max(10).optional(),
        notes: z.string().max(500).nullable().optional(),
      });
      
      const validated = updateSchema.parse(req.body);
      
      // Check item exists
      const [existing] = await db
        .select()
        .from(retailSubscriptionItems)
        .where(and(
          eq(retailSubscriptionItems.id, req.params.itemId),
          eq(retailSubscriptionItems.subscriptionId, req.params.subscriptionId)
        ));
      
      if (!existing) {
        return res.status(404).json({ message: "Subscription item not found" });
      }
      
      const updates: any = {};
      if (validated.retailProductId !== undefined) updates.retailProductId = validated.retailProductId;
      if (validated.selectedFlavorId !== undefined) updates.selectedFlavorId = validated.selectedFlavorId;
      if (validated.quantity !== undefined) updates.quantity = validated.quantity;
      if (validated.notes !== undefined) updates.notes = validated.notes?.trim() || null;

      const [updated] = await db
        .update(retailSubscriptionItems)
        .set(updates)
        .where(eq(retailSubscriptionItems.id, req.params.itemId))
        .returning();
      
      res.json(updated);
    } catch (error: any) {
      console.error("Error updating subscription item:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: "Failed to update subscription item" });
    }
  });

  // Delete subscription item (staff/admin)
  app.delete("/api/retail/subscriptions/:subscriptionId/items/:itemId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      // Check item exists
      const [existing] = await db
        .select()
        .from(retailSubscriptionItems)
        .where(and(
          eq(retailSubscriptionItems.id, req.params.itemId),
          eq(retailSubscriptionItems.subscriptionId, req.params.subscriptionId)
        ));
      
      if (!existing) {
        return res.status(404).json({ message: "Subscription item not found" });
      }
      
      // Check if this is the last item
      const items = await db
        .select()
        .from(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.subscriptionId, req.params.subscriptionId));
      
      if (items.length <= 1) {
        return res.status(400).json({ message: "Cannot delete the last item. Delete the subscription instead." });
      }
      
      await db
        .delete(retailSubscriptionItems)
        .where(eq(retailSubscriptionItems.id, req.params.itemId));
      
      res.json({ success: true, message: "Item deleted successfully" });
    } catch (error: any) {
      console.error("Error deleting subscription item:", error);
      res.status(500).json({ message: "Failed to delete subscription item" });
    }
  });

  // Staff portal routes
  // Update wholesale order status
  app.patch("/api/staff/orders/:id/status", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const statusSchema = z.object({
        status: z.enum(['pending', 'processing', 'packaged', 'shipped', 'delivered', 'fulfilled']),
      });
      
      const parsed = statusSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid status value" });
      }
      
      // The status, the stock that goes with it (taken at delivered and fulfilled, put
      // back at any other), who fulfilled it and when, and today as the delivery date of
      // an order delivered with none on file: one transaction, as on the orders-board
      // path (storage.setWholesaleOrderStatus).
      const changed = await storage.setWholesaleOrderStatus(req.params.id, parsed.data.status, req.user?.id);
      if (!changed) {
        return res.status(404).json({ message: "Order not found" });
      }
      res.json({ ...changed.order, stockWarnings: changed.stockWarnings });
    } catch (error: any) {
      console.error("Error updating order status:", error);
      res.status(500).json({ message: "Failed to update order status" });
    }
  });

  // Update product details (admin can update all fields, staff can only update stock)
  app.patch("/api/staff/products/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const isStaff = req.user.role === 'staff';
      
      if (isStaff) {
        const staffUpdateSchema = z.object({
          stockQuantity: z.number().int().nonnegative().optional(),
          lowStockThreshold: z.number().int().nonnegative().optional(),
        });
        
        const parsed = staffUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ 
            message: "Invalid product data", 
            errors: parsed.error.errors 
          });
        }
        
        const updates: any = {};
        if (parsed.data.stockQuantity !== undefined) {
          updates.stockQuantity = parsed.data.stockQuantity;
          updates.inStock = parsed.data.stockQuantity > 0;
        }
        if (parsed.data.lowStockThreshold !== undefined) {
          updates.lowStockThreshold = parsed.data.lowStockThreshold;
        }
        
        const product = await storage.updateProduct(req.params.id, updates);
        if (!product) {
          return res.status(404).json({ message: "Product not found" });
        }
        
        res.json(product);
      } else {
        const adminUpdateSchema = z.object({
          name: z.string().optional(),
          description: z.string().optional(),
          flavor: z.string().optional(),
          abv: z.string().optional(),
          ingredients: z.array(z.string()).optional(),
          retailPrice: z.number().positive().optional(),
          wholesalePrice: z.number().positive().optional(),
          stockQuantity: z.number().int().nonnegative().optional(),
          lowStockThreshold: z.number().int().nonnegative().optional(),
        });
        
        const parsed = adminUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ 
            message: "Invalid product data", 
            errors: parsed.error.errors 
          });
        }
        
        const updates: any = {};
        if (parsed.data.name !== undefined) updates.name = parsed.data.name;
        if (parsed.data.description !== undefined) updates.description = parsed.data.description;
        if (parsed.data.flavor !== undefined) updates.flavor = parsed.data.flavor;
        if (parsed.data.abv !== undefined) updates.abv = parsed.data.abv;
        if (parsed.data.ingredients !== undefined) updates.ingredients = parsed.data.ingredients;
        if (parsed.data.retailPrice !== undefined) updates.retailPrice = String(parsed.data.retailPrice);
        if (parsed.data.wholesalePrice !== undefined) updates.wholesalePrice = String(parsed.data.wholesalePrice);
        if (parsed.data.stockQuantity !== undefined) {
          updates.stockQuantity = parsed.data.stockQuantity;
          updates.inStock = parsed.data.stockQuantity > 0;
        }
        if (parsed.data.lowStockThreshold !== undefined) {
          updates.lowStockThreshold = parsed.data.lowStockThreshold;
        }
        
        const product = await storage.updateProduct(req.params.id, updates);
        if (!product) {
          return res.status(404).json({ message: "Product not found" });
        }
        
        res.json(product);
      }
    } catch (error: any) {
      console.error("Error updating product:", error);
      res.status(500).json({ message: "Failed to update product" });
    }
  });

  // Get all users (super admin only)
  app.get("/api/staff/users", isAuthenticated, isSuperAdmin, async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      res.json(users);
    } catch (error: any) {
      console.error("Error fetching users:", error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  // Create a staff/admin account directly — no retail-customer detour. The invite
  // email carries a 7-day set-password link and is gated by the same prod-only flag
  // as the retail welcome, so dev and test never email real addresses.
  app.post("/api/staff/users", isAuthenticated, isSuperAdmin, async (req, res) => {
    try {
      const schema = z.object({
        firstName: z.string().trim().min(1),
        lastName: z.string().trim().optional().default(''),
        email: z.string().trim().email(),
        role: z.enum(['staff', 'admin']),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ message: "Invalid staff data", errors: parsed.error.errors });
      const { firstName, lastName, email, role } = parsed.data;
      const existing = await storage.getUserByEmail(email);
      if (existing) return res.status(409).json({ message: `${email} already has an account — change their role in the list instead` });
      const username = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '_') + '-' + crypto.randomUUID().slice(0, 6);
      // InsertUser deliberately has no role field (self-registration can't escalate),
      // so create first and promote through the same path the role dropdown uses.
      const created = await storage.createUser({ username, email, firstName, lastName: lastName || undefined });
      const user = (await storage.updateUserRole(created.id, role)) ?? created;
      const token = crypto.randomBytes(32).toString('hex');
      await storage.createPasswordResetToken(user.id, token, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
      await sendStaffInviteEmail({ to: email, name: firstName, setPasswordUrl: `${getBaseUrl()}/reset-password?token=${token}`, role });
      const invite = retailWelcomeEmailsEnabled() ? 'sent' : 'suppressed';
      console.log(`[STAFF] ${role} account created for ${email} (invite: ${invite})`);
      res.status(201).json({ user, invite });
    } catch (e: any) {
      res.status(500).json({ message: "Error adding staff member: " + e.message });
    }
  });

  // Update user role (super admin only)
  app.patch("/api/staff/users/:id/role", isAuthenticated, isSuperAdmin, async (req, res) => {
    try {
      const roleSchema = z.object({
        // wholesale_customer included so a mis-click promoting a wholesale account is
        // REVERSIBLE — without it, the demote back was rejected and the fix needed SQL.
        role: z.enum(['user', 'wholesale_customer', 'staff', 'admin', 'super_admin']),
      });
      
      const parsed = roleSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid role value" });
      }
      
      // Prevent super admins from demoting themselves
      if (!req.user) {
        return res.status(401).json({ message: "Unauthorized" });
      }
      
      const currentUserId = req.user.id;
      if (req.params.id === currentUserId) {
        return res.status(403).json({ message: "You cannot change your own role" });
      }
      
      const user = await storage.updateUserRole(req.params.id, parsed.data.role);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      res.json(user);
    } catch (error: any) {
      console.error("Error updating user role:", error);
      res.status(500).json({ message: "Failed to update user role" });
    }
  });

  app.post("/api/impersonate/start", isAuthenticated, isSuperAdmin, async (req: any, res) => {
    try {
      const { targetUserId } = req.body;
      const originalUser = req.originalUser || req.user;
      
      if (!originalUser) {
        return res.status(401).json({ message: "Unauthorized" });
      }
      
      if (!targetUserId) {
        return res.status(400).json({ message: "Target user ID is required" });
      }
      
      if (targetUserId === originalUser.id) {
        return res.status(400).json({ message: "Cannot impersonate yourself" });
      }
      
      const targetUser = await storage.getUser(targetUserId);
      if (!targetUser) {
        return res.status(404).json({ message: "User not found" });
      }
      
      const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
      const userAgent = req.headers['user-agent'];
      
      const log = await storage.startImpersonation(
        originalUser.id,
        targetUserId,
        typeof ipAddress === 'string' ? ipAddress : ipAddress?.[0],
        userAgent
      );
      
      req.session!.impersonation = {
        originalUserId: originalUser.id,
        impersonatedUserId: targetUserId,
        logId: log.id,
      };
      
      await new Promise<void>((resolve, reject) => {
        req.session!.save((err: any) => {
          if (err) reject(err);
          else resolve();
        });
      });
      
      res.json({ success: true, impersonatedUser: targetUser });
    } catch (error: any) {
      console.error("Error starting impersonation:", error);
      res.status(500).json({ message: "Failed to start impersonation" });
    }
  });

  app.post("/api/impersonate/stop", isAuthenticated, async (req: any, res) => {
    try {
      if (!req.session?.impersonation) {
        return res.status(400).json({ message: "Not currently impersonating" });
      }
      
      await storage.endImpersonation(req.session.impersonation.logId);
      delete req.session.impersonation;
      
      await new Promise<void>((resolve, reject) => {
        req.session!.save((err: any) => {
          if (err) reject(err);
          else resolve();
        });
      });
      
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error stopping impersonation:", error);
      res.status(500).json({ message: "Failed to stop impersonation" });
    }
  });

  // ============================================
  // ADMIN TASKS - Recurring Checklist Management
  // ============================================
  // The Weekly Checklist is the owner's list: tax filings, payroll, licence renewals.
  // Admins and up only, reading and checking off included (owner, 2026-11-30: "Weekly
  // Checklist shouldn't be for staff"). The floor's own weekly checklists are a separate
  // thing (floor-tasks.ts) and stay open to staff.

  // Get all admin tasks
  app.get("/api/admin-tasks", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const includeInactive = req.query.includeInactive === 'true';
      const tasks = await storage.getAdminTasks(includeInactive);
      res.json(tasks);
    } catch (error: any) {
      console.error("Error fetching admin tasks:", error);
      res.status(500).json({ message: "Error fetching tasks: " + error.message });
    }
  });

  // Get single admin task
  app.get("/api/admin-tasks/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const task = await storage.getAdminTask(req.params.id);
      if (!task) {
        return res.status(404).json({ message: "Task not found" });
      }
      res.json(task);
    } catch (error: any) {
      console.error("Error fetching admin task:", error);
      res.status(500).json({ message: "Error fetching task: " + error.message });
    }
  });

  // Create admin task
  app.post("/api/admin-tasks", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const taskSchema = z.object({
        title: z.string().min(1, "Title is required"),
        description: z.string().optional(),
        category: z.string().optional(),
        recurrence: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'one-time']),
        dayOfWeek: z.number().min(0).max(6).optional().nullable(),
        dayOfMonth: z.number().min(1).max(31).optional().nullable(),
        monthOfYear: z.number().min(1).max(12).optional().nullable(),
        assignedToUserId: z.string().optional(),
        isActive: z.boolean().optional(),
        displayOrder: z.number().optional(),
      });

      const parsed = taskSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid task data", errors: parsed.error.errors });
      }

      const task = await storage.createAdminTask({
        ...parsed.data,
        createdByUserId: req.user?.id,
      });
      res.status(201).json(task);
    } catch (error: any) {
      console.error("Error creating admin task:", error);
      res.status(500).json({ message: "Error creating task: " + error.message });
    }
  });

  // Update admin task
  app.patch("/api/admin-tasks/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const taskSchema = z.object({
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        category: z.string().optional(),
        recurrence: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'one-time']).optional(),
        dayOfWeek: z.number().min(0).max(6).optional().nullable(),
        dayOfMonth: z.number().min(1).max(31).optional().nullable(),
        monthOfYear: z.number().min(1).max(12).optional().nullable(),
        assignedToUserId: z.string().optional().nullable(),
        isActive: z.boolean().optional(),
        displayOrder: z.number().optional(),
      });

      const parsed = taskSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid task data", errors: parsed.error.errors });
      }

      const task = await storage.updateAdminTask(req.params.id, parsed.data);
      if (!task) {
        return res.status(404).json({ message: "Task not found" });
      }
      res.json(task);
    } catch (error: any) {
      console.error("Error updating admin task:", error);
      res.status(500).json({ message: "Error updating task: " + error.message });
    }
  });

  // Delete admin task
  app.delete("/api/admin-tasks/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      await storage.deleteAdminTask(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting admin task:", error);
      res.status(500).json({ message: "Error deleting task: " + error.message });
    }
  });

  // Get task completions for a date
  app.get("/api/admin-tasks/completions/by-date", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const dateStr = req.query.date as string;
      if (!dateStr) {
        return res.status(400).json({ message: "Date is required" });
      }
      const date = new Date(dateStr);
      const completions = await storage.getAdminTaskCompletionsByDate(date);
      res.json(completions);
    } catch (error: any) {
      console.error("Error fetching task completions:", error);
      res.status(500).json({ message: "Error fetching completions: " + error.message });
    }
  });

  // Get task completions for a week range
  app.get("/api/admin-tasks/completions/by-week", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const startStr = req.query.start as string;
      const endStr = req.query.end as string;
      if (!startStr || !endStr) {
        return res.status(400).json({ message: "Start and end dates are required" });
      }
      const startDate = new Date(startStr);
      const endDate = new Date(endStr);
      const completions = await storage.getAdminTaskCompletionsByDateRange(startDate, endDate);
      res.json(completions);
    } catch (error: any) {
      console.error("Error fetching task completions:", error);
      res.status(500).json({ message: "Error fetching completions: " + error.message });
    }
  });

  // Complete a task
  app.post("/api/admin-tasks/:taskId/complete", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const completionSchema = z.object({
        instanceDate: z.string().transform(s => new Date(s)),
        notes: z.string().optional(),
      });

      const parsed = completionSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid completion data", errors: parsed.error.errors });
      }

      const completion = await storage.createAdminTaskCompletion({
        taskId: req.params.taskId,
        completedByUserId: req.user?.id,
        instanceDate: parsed.data.instanceDate,
        notes: parsed.data.notes,
      });
      res.status(201).json(completion);
    } catch (error: any) {
      console.error("Error completing task:", error);
      res.status(500).json({ message: "Error completing task: " + error.message });
    }
  });

  // Undo task completion
  app.delete("/api/admin-tasks/completions/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      await storage.deleteAdminTaskCompletion(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error undoing task completion:", error);
      res.status(500).json({ message: "Error undoing completion: " + error.message });
    }
  });

  // ============================================
  // CRM - Lead Management Routes
  // ============================================

  // Get all leads with optional filters
  app.get("/api/crm/leads", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { status, priorityLevel, assignedToUserId } = req.query;
      
      const filters: any = {};
      if (status) filters.status = status as string;
      if (priorityLevel) filters.priorityLevel = priorityLevel as string;
      if (assignedToUserId) filters.assignedToUserId = assignedToUserId as string;
      
      const leads = await storage.getLeads(filters);
      res.json(leads);
    } catch (error: any) {
      console.error("Error fetching leads:", error);
      res.status(500).json({ message: "Error fetching leads: " + error.message });
    }
  });

  // Search leads
  app.get("/api/crm/leads/search", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { q } = req.query;
      
      if (!q || typeof q !== 'string') {
        return res.status(400).json({ message: "Search query is required" });
      }
      
      const leads = await storage.searchLeads(q);
      res.json(leads);
    } catch (error: any) {
      console.error("Error searching leads:", error);
      res.status(500).json({ message: "Error searching leads: " + error.message });
    }
  });

  // Get single lead by ID
  app.get("/api/crm/leads/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      
      const lead = await storage.getLead(id);
      if (!lead) {
        return res.status(404).json({ message: "Lead not found" });
      }
      
      res.json(lead);
    } catch (error: any) {
      console.error("Error fetching lead:", error);
      res.status(500).json({ message: "Error fetching lead: " + error.message });
    }
  });

  // Type, zip and street address on a lead (owner, 2026-09-29: sort by zip, filter
  // by type; 2026-10-05: a visit needs an address): one of LEAD_TYPES or none, a
  // 5-digit zip or none, trimmed address parts; a blank field is none. Only the
  // fields the request carries, so an update can leave the rest alone.
  type LeadFields = { businessType?: LeadType | null; zipCode?: string | null; address?: string | null; city?: string | null; state?: string | null; website?: string | null };
  const leadFieldsFrom = (body: any): { value: LeadFields } | { message: string } => {
    const value: LeadFields = {};
    for (const part of ["address", "city", "state", "website"] as const) {
      if (body && part in body) {
        const text = typeof body[part] === "string" ? body[part].trim() : "";
        value[part] = text || (part === "state" ? "WA" : null);
      }
    }
    if (body && "businessType" in body) {
      const type = body.businessType || null;
      if (type !== null && !(LEAD_TYPES as readonly string[]).includes(type)) {
        return { message: `Type must be one of: ${LEAD_TYPES.join(", ")}` };
      }
      value.businessType = type as LeadType | null;
    }
    if (body && "zipCode" in body) {
      const zip = typeof body.zipCode === "string" ? body.zipCode.trim() : "";
      if (zip && !LEAD_ZIP_RE.test(zip)) return { message: "Zip code must be 5 digits, like 98107" };
      value.zipCode = zip || null;
    }
    return { value };
  };

  // Create new lead
  app.post("/api/crm/leads", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const { businessName, contactName, email, phone, priorityLevel, status, notes, assignedToUserId } = req.body;

      if (!businessName) {
        return res.status(400).json({ message: "Business name is required" });
      }
      const extra = leadFieldsFrom(req.body);
      if ("message" in extra) {
        return res.status(400).json({ message: extra.message });
      }

      const lead = await storage.createLead({
        businessName,
        // The contact usually arrives after the place does; blank is no contact.
        contactName: typeof contactName === "string" && contactName.trim() ? contactName.trim() : null,
        email,
        phone,
        priorityLevel: priorityLevel || 'medium',
        status: status || 'new',
        notes,
        assignedToUserId,
        businessType: extra.value.businessType ?? null,
        zipCode: extra.value.zipCode ?? null,
        address: extra.value.address ?? null,
        city: extra.value.city ?? null,
        state: extra.value.state ?? 'WA',
        website: extra.value.website ?? null,
      });
      // A lead with a street gets its pin now, so it can go on a route.
      const placed = await refreshLeadPin(lead);

      res.status(201).json(placed ? { ...lead, ...placed } : lead);
    } catch (error: any) {
      console.error("Error creating lead:", error);
      res.status(500).json({ message: "Error creating lead: " + error.message });
    }
  });

  // Update lead
  app.patch("/api/crm/leads/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const extra = leadFieldsFrom(req.body);
      if ("message" in extra) {
        return res.status(400).json({ message: extra.message });
      }
      const existing = await storage.getLead(id);
      if (!existing) {
        return res.status(404).json({ message: "Lead not found" });
      }
      // The pin and the visit tag have their own endpoints; an edit can't set them.
      const { latitude, longitude, geocodedAt, visitWeek, visitedAt, ...fields } = req.body ?? {};
      if ("contactName" in fields) {
        fields.contactName = typeof fields.contactName === "string" && fields.contactName.trim() ? fields.contactName.trim() : null;
      }
      // The pin follows the address, as a store location's does.
      const pin = await geocodeLeadForEdit(existing, extra.value);
      const updates = { ...fields, ...extra.value, ...pin };

      const lead = await storage.updateLead(id, updates);
      if (!lead) {
        return res.status(404).json({ message: "Lead not found" });
      }

      res.json(lead);
    } catch (error: any) {
      console.error("Error updating lead:", error);
      res.status(500).json({ message: "Error updating lead: " + error.message });
    }
  });

  // Tag a lead for a visit (owner, 2026-10-05: "tag it for a visit this week"), or
  // clear the tag. { week } is any date of the week wanted; null clears it. The
  // Routes page offers the week's tagged leads as stops on any day of that week.
  app.put("/api/crm/leads/:id/visit", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const week = req.body?.week ?? null;
      if (week !== null && !(typeof week === "string" && /^\d{4}-\d{2}-\d{2}$/.test(week))) {
        return res.status(400).json({ message: "week must be a date (YYYY-MM-DD) or null" });
      }
      // A new tag starts the visit over; the earlier visit's touch point stays as history.
      const lead = await storage.updateLead(req.params.id, { visitWeek: week ? weekMondayOf(week) : null, visitedAt: null, visitTouchPointId: null });
      if (!lead) {
        return res.status(404).json({ message: "Lead not found" });
      }
      res.json(lead);
    } catch (error: any) {
      console.error("Error tagging lead for a visit:", error);
      res.status(500).json({ message: "Error tagging lead for a visit: " + error.message });
    }
  });

  // The driver's Visited button: when it happened, and a touch point on the lead
  // so the visit is in its history. DELETE undoes both. Both are one transaction
  // and both are safe to repeat: a second Visited adds nothing, a second Undo
  // removes nothing more (review, 2026-10-06).
  app.post("/api/crm/leads/:id/visited", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const date = typeof req.body?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date) ? req.body.date : null;
      // Driver Mode sends the route day; the leads sheet sends source "sheet" for a
      // drop-in with no route, and the touch point says which it was.
      const dropIn = req.body?.source === "sheet";
      const lead = dropIn
        ? await storage.markLeadVisited(req.params.id, req.user.id, "Marked from the leads sheet", DROP_IN_TOUCH_POINT_SUBJECT)
        : await storage.markLeadVisited(req.params.id, req.user.id, date ? `Delivery route of ${date}` : null);
      if (!lead) {
        return res.status(404).json({ message: "Lead not found" });
      }
      res.json(lead);
    } catch (error: any) {
      console.error("Error marking lead visited:", error);
      res.status(500).json({ message: "Error marking lead visited: " + error.message });
    }
  });

  app.delete("/api/crm/leads/:id/visited", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const lead = await storage.undoLeadVisit(req.params.id);
      if (!lead) {
        return res.status(404).json({ message: "Lead not found" });
      }
      res.json(lead);
    } catch (error: any) {
      console.error("Error undoing a lead visit:", error);
      res.status(500).json({ message: "Error undoing a lead visit: " + error.message });
    }
  });

  // Delete lead
  app.delete("/api/crm/leads/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      
      await storage.deleteLead(id);
      res.json({ message: "Lead deleted successfully" });
    } catch (error: any) {
      console.error("Error deleting lead:", error);
      res.status(500).json({ message: "Error deleting lead: " + error.message });
    }
  });

  // ============================================
  // CRM - Touch Point Management Routes
  // ============================================

  // Get touch points for a lead
  app.get("/api/crm/leads/:id/touchpoints", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      
      const touchPoints = await storage.getLeadTouchPoints(id);
      res.json(touchPoints);
    } catch (error: any) {
      console.error("Error fetching touch points:", error);
      res.status(500).json({ message: "Error fetching touch points: " + error.message });
    }
  });

  // Create new touch point
  app.post("/api/crm/leads/:id/touchpoints", isAuthenticated, isAdmin, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { type, subject, notes } = req.body;
      
      if (!type || !subject) {
        return res.status(400).json({ message: "Type and subject are required" });
      }
      
      const touchPoint = await storage.createLeadTouchPoint({
        leadId: id,
        type,
        subject,
        notes,
        createdByUserId: req.user.id,
      });
      
      res.status(201).json(touchPoint);
    } catch (error: any) {
      console.error("Error creating touch point:", error);
      res.status(500).json({ message: "Error creating touch point: " + error.message });
    }
  });

  // Get recent touch points across all leads
  app.get("/api/crm/touchpoints/recent", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;
      
      const touchPoints = await storage.getRecentTouchPoints(limit);
      res.json(touchPoints);
    } catch (error: any) {
      console.error("Error fetching recent touch points:", error);
      res.status(500).json({ message: "Error fetching recent touch points: " + error.message });
    }
  });

  // Admin endpoint to manually trigger billing (for testing)
  app.post("/api/admin/trigger-billing", isAdmin, async (req, res) => {
    try {
      console.log('[ADMIN] Manually triggering billing process...');
      const { runDailyBilling } = await import('./billing-cron');
      await runDailyBilling();
      res.json({ success: true, message: 'Billing process triggered successfully' });
    } catch (error: any) {
      console.error('[ADMIN] Error triggering billing:', error);
      res.status(500).json({ message: 'Error triggering billing: ' + error.message });
    }
  });

  // ==================== ACCOUNTING MODULE ROUTES ====================

  // Check if Plaid is configured
  app.get("/api/accounting/plaid/status", isAuthenticated, isAdmin, async (req, res) => {
    res.json({
      configured: !!plaidClient,
      environment: process.env.PLAID_ENV || 'sandbox',
    });
  });

  // Create Plaid Link token
  app.post("/api/accounting/plaid/link-token", isAuthenticated, isAdmin, async (req, res) => {
    try {
      if (!plaidClient) {
        return res.status(503).json({ message: "Plaid is not configured. Please add PLAID_CLIENT_ID and PLAID_SECRET environment variables." });
      }

      const response = await plaidClient.linkTokenCreate({
        user: { client_user_id: req.user.id },
        client_name: 'Puget Sound Kombucha Accounting',
        products: [Products.Transactions],
        country_codes: [CountryCode.Us],
        language: 'en',
      });

      res.json({ link_token: response.data.link_token });
    } catch (error: any) {
      console.error("Error creating Plaid link token:", error);
      res.status(500).json({ message: "Error creating link token: " + error.message });
    }
  });

  // Exchange public token for access token
  app.post("/api/accounting/plaid/exchange-token", isAuthenticated, isAdmin, async (req, res) => {
    try {
      if (!plaidClient) {
        return res.status(503).json({ message: "Plaid is not configured" });
      }

      const { public_token, institution } = req.body;

      if (!public_token) {
        return res.status(400).json({ message: "Public token is required" });
      }

      const exchangeResponse = await plaidClient.itemPublicTokenExchange({
        public_token,
      });

      const accessToken = exchangeResponse.data.access_token;
      const itemId = exchangeResponse.data.item_id;

      // Get account information
      const accountsResponse = await plaidClient.accountsGet({
        access_token: accessToken,
      });

      // Store the Plaid item
      const plaidItem = await storage.createPlaidItem({
        itemId,
        accessToken,
        institutionId: institution?.institution_id || null,
        institutionName: institution?.name || 'Unknown',
      });

      // Store the accounts
      for (const account of accountsResponse.data.accounts) {
        await storage.createPlaidAccount({
          plaidItemId: plaidItem.id,
          accountId: account.account_id,
          name: account.name,
          officialName: account.official_name || null,
          type: account.type,
          subtype: account.subtype || null,
          mask: account.mask || null,
        });
      }

      res.json({
        success: true,
        plaidItemId: plaidItem.id,
        accounts: accountsResponse.data.accounts.map(a => ({
          id: a.account_id,
          name: a.name,
          type: a.type,
          mask: a.mask,
        })),
      });
    } catch (error: any) {
      console.error("Error exchanging Plaid token:", error);
      res.status(500).json({ message: "Error connecting bank account: " + error.message });
    }
  });

  // Sync transactions from Plaid
  app.post("/api/accounting/plaid/sync/:itemId", isAuthenticated, isAdmin, async (req, res) => {
    try {
      if (!plaidClient) {
        return res.status(503).json({ message: "Plaid is not configured" });
      }

      const { itemId } = req.params;
      const plaidItem = await storage.getPlaidItem(itemId);

      if (!plaidItem) {
        return res.status(404).json({ message: "Plaid item not found" });
      }

      // Use transactions sync for incremental updates
      let cursor = plaidItem.cursor || undefined;
      let added: any[] = [];
      let modified: any[] = [];
      let removed: any[] = [];
      let hasMore = true;

      while (hasMore) {
        const syncResponse = await plaidClient.transactionsSync({
          access_token: plaidItem.accessToken,
          cursor,
        });

        added = added.concat(syncResponse.data.added);
        modified = modified.concat(syncResponse.data.modified);
        removed = removed.concat(syncResponse.data.removed);
        hasMore = syncResponse.data.has_more;
        cursor = syncResponse.data.next_cursor;
      }

      // Get accounts for this item
      const accounts = await storage.getPlaidAccounts(plaidItem.id);
      const accountMap = new Map(accounts.map(a => [a.accountId, a.id]));

      // Process added transactions
      const newTransactions = [];
      for (const tx of added) {
        // Check if transaction already exists
        const existing = await storage.getAccountingTransactionByTransactionId(tx.transaction_id);
        if (!existing) {
          const plaidAccountId = accountMap.get(tx.account_id);
          newTransactions.push({
            plaidAccountId: plaidAccountId || null,
            transactionId: tx.transaction_id,
            date: new Date(tx.date),
            name: tx.name,
            merchantName: tx.merchant_name || null,
            amount: tx.amount.toString(),
            category: tx.category?.[0] || null,
            pending: tx.pending,
          });
        }
      }

      if (newTransactions.length > 0) {
        await storage.createAccountingTransactions(newTransactions);
      }

      // Apply corrections — these used to be counted in the response and then
      // dropped on the floor while the cursor advanced past them forever.
      let modifiedApplied = 0;
      for (const tx of modified) {
        const updated = await storage.updateAccountingTransactionByTransactionId(tx.transaction_id, {
          date: new Date(tx.date),
          name: tx.name,
          merchantName: tx.merchant_name || null,
          amount: tx.amount.toString(),
          category: tx.category?.[0] || null,
          pending: tx.pending,
        });
        if (updated) modifiedApplied++;
      }

      let removedApplied = 0;
      for (const tx of removed) {
        if (await storage.deleteAccountingTransactionByTransactionId(tx.transaction_id)) removedApplied++;
      }

      // Update the cursor for next sync
      if (cursor) {
        await storage.updatePlaidItemCursor(plaidItem.id, cursor);
      }

      res.json({
        success: true,
        added: newTransactions.length,
        modified: modifiedApplied,
        removed: removedApplied,
      });
    } catch (error: any) {
      console.error("Error syncing Plaid transactions:", error);
      res.status(500).json({ message: "Error syncing transactions: " + error.message });
    }
  });

  // Get all connected bank accounts
  app.get("/api/accounting/plaid/items", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const items = await storage.getPlaidItems();
      const itemsWithAccounts = await Promise.all(
        items.map(async (item) => {
          const accounts = await storage.getPlaidAccounts(item.id);
          return {
            ...item,
            accessToken: undefined, // Don't expose access token
            accounts,
          };
        })
      );
      res.json(itemsWithAccounts);
    } catch (error: any) {
      console.error("Error fetching Plaid items:", error);
      res.status(500).json({ message: "Error fetching connected accounts: " + error.message });
    }
  });

  // Delete a connected bank account
  app.delete("/api/accounting/plaid/items/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.deletePlaidItem(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting Plaid item:", error);
      res.status(500).json({ message: "Error disconnecting bank account: " + error.message });
    }
  });

  // ==================== ACCOUNTING CATEGORIES ROUTES ====================

  // Get all categories
  app.get("/api/accounting/categories", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const categories = await storage.getAccountingCategories();
      res.json(categories);
    } catch (error: any) {
      console.error("Error fetching categories:", error);
      res.status(500).json({ message: "Error fetching categories: " + error.message });
    }
  });

  // Create category
  app.post("/api/accounting/categories", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const validatedData = insertAccountingCategorySchema.parse(req.body);
      const category = await storage.createAccountingCategory(validatedData);
      res.status(201).json(category);
    } catch (error: any) {
      console.error("Error creating category:", error);
      res.status(500).json({ message: "Error creating category: " + error.message });
    }
  });

  // Update category
  app.patch("/api/accounting/categories/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const category = await storage.updateAccountingCategory(id, req.body);
      if (!category) {
        return res.status(404).json({ message: "Category not found" });
      }
      res.json(category);
    } catch (error: any) {
      console.error("Error updating category:", error);
      res.status(500).json({ message: "Error updating category: " + error.message });
    }
  });

  // Delete category
  app.delete("/api/accounting/categories/:id", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.deleteAccountingCategory(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting category:", error);
      res.status(500).json({ message: "Error deleting category: " + error.message });
    }
  });

  // Seed default categories
  app.post("/api/accounting/categories/seed", isAuthenticated, isAdmin, async (req, res) => {
    try {
      await storage.seedDefaultCategories();
      const categories = await storage.getAccountingCategories();
      res.json(categories);
    } catch (error: any) {
      console.error("Error seeding categories:", error);
      res.status(500).json({ message: "Error seeding categories: " + error.message });
    }
  });

  // ==================== ACCOUNTING TRANSACTIONS ROUTES ====================

  // Get transactions with filters
  app.get("/api/accounting/transactions", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const filters: any = {};
      
      if (req.query.startDate) {
        filters.startDate = new Date(req.query.startDate as string);
      }
      if (req.query.endDate) {
        filters.endDate = new Date(req.query.endDate as string);
      }
      if (req.query.categoryId) {
        filters.categoryId = req.query.categoryId as string;
      }
      if (req.query.allocated !== undefined) {
        filters.allocated = req.query.allocated === 'true';
      }
      if (req.query.search) {
        filters.search = req.query.search as string;
      }
      if (req.query.plaidAccountId) {
        filters.plaidAccountId = req.query.plaidAccountId as string;
      }
      if (req.query.limit) {
        filters.limit = parseInt(req.query.limit as string);
      }
      if (req.query.offset) {
        filters.offset = parseInt(req.query.offset as string);
      }

      const transactions = await storage.getAccountingTransactions(filters);
      res.json(transactions);
    } catch (error: any) {
      console.error("Error fetching transactions:", error);
      res.status(500).json({ message: "Error fetching transactions: " + error.message });
    }
  });

  // Create manual transaction
  app.post("/api/accounting/transactions", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const validatedData = insertAccountingTransactionSchema.parse(req.body);
      const transaction = await storage.createAccountingTransaction(validatedData);
      res.status(201).json(transaction);
    } catch (error: any) {
      console.error("Error creating transaction:", error);
      res.status(500).json({ message: "Error creating transaction: " + error.message });
    }
  });

  // Import transactions from CSV
  app.post("/api/accounting/transactions/import", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { transactions } = req.body;
      
      if (!Array.isArray(transactions)) {
        return res.status(400).json({ message: "Transactions must be an array" });
      }

      const validatedTransactions = transactions.map((tx: any) => ({
        date: new Date(tx.date),
        name: tx.name || tx.description,
        merchantName: tx.merchantName || null,
        amount: tx.amount.toString(),
        category: tx.category || null,
        pending: false,
        source: 'csv',
      }));

      const created = await storage.createAccountingTransactions(validatedTransactions);
      res.status(201).json({ imported: created.length, transactions: created });
    } catch (error: any) {
      console.error("Error importing transactions:", error);
      res.status(500).json({ message: "Error importing transactions: " + error.message });
    }
  });

  // ==================== TRANSACTION ALLOCATION ROUTES ====================

  // Allocate a transaction to a category
  app.post("/api/accounting/transactions/:id/allocate", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { categoryId, amount, note } = req.body;

      if (!categoryId) {
        return res.status(400).json({ message: "Category ID is required" });
      }

      const transaction = await storage.getAccountingTransaction(id);
      if (!transaction) {
        return res.status(404).json({ message: "Transaction not found" });
      }

      // Delete existing allocations for this transaction
      await storage.deleteTransactionAllocations(id);

      // Create new allocation
      const allocation = await storage.createTransactionAllocation({
        transactionId: id,
        categoryId,
        amount: amount || transaction.amount,
        notes: note || null,
      });

      res.json(allocation);
    } catch (error: any) {
      console.error("Error allocating transaction:", error);
      res.status(500).json({ message: "Error allocating transaction: " + error.message });
    }
  });

  // Split a transaction across multiple categories
  app.post("/api/accounting/transactions/:id/split", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { allocations } = req.body;

      if (!Array.isArray(allocations) || allocations.length === 0) {
        return res.status(400).json({ message: "Allocations array is required" });
      }

      const transaction = await storage.getAccountingTransaction(id);
      if (!transaction) {
        return res.status(404).json({ message: "Transaction not found" });
      }

      // Validate that the sum of allocations equals the transaction amount
      const transactionAmount = Math.abs(parseFloat(transaction.amount));
      const allocationsSum = allocations.reduce((sum: number, alloc: any) => {
        return sum + Math.abs(parseFloat(alloc.amount));
      }, 0);

      // Allow small floating point differences (up to 1 cent)
      if (Math.abs(transactionAmount - allocationsSum) > 0.01) {
        return res.status(400).json({ 
          message: `Allocation amounts must sum to transaction amount. Transaction: $${transactionAmount.toFixed(2)}, Allocations: $${allocationsSum.toFixed(2)}` 
        });
      }

      // Delete existing allocations
      await storage.deleteTransactionAllocations(id);

      // Create new allocations
      const created = [];
      for (const alloc of allocations) {
        const allocation = await storage.createTransactionAllocation({
          transactionId: id,
          categoryId: alloc.categoryId,
          amount: alloc.amount,
          notes: alloc.note || null,
        });
        created.push(allocation);
      }

      res.json(created);
    } catch (error: any) {
      console.error("Error splitting transaction:", error);
      res.status(500).json({ message: "Error splitting transaction: " + error.message });
    }
  });

  // Bulk allocate transactions
  app.post("/api/accounting/transactions/bulk-allocate", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { transactionIds, categoryId } = req.body;

      if (!Array.isArray(transactionIds) || transactionIds.length === 0) {
        return res.status(400).json({ message: "Transaction IDs array is required" });
      }

      if (!categoryId) {
        return res.status(400).json({ message: "Category ID is required" });
      }

      await storage.bulkAllocateTransactions(transactionIds, categoryId);
      res.json({ success: true, allocated: transactionIds.length });
    } catch (error: any) {
      console.error("Error bulk allocating transactions:", error);
      res.status(500).json({ message: "Error bulk allocating transactions: " + error.message });
    }
  });

  // Clear transaction allocations
  app.delete("/api/accounting/transactions/:id/allocations", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.deleteTransactionAllocations(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error clearing allocations:", error);
      res.status(500).json({ message: "Error clearing allocations: " + error.message });
    }
  });

  // ==================== FINANCIAL SUMMARY ROUTES ====================

  // Get financial summary
  app.get("/api/accounting/summary", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const startDate = req.query.startDate ? new Date(req.query.startDate as string) : undefined;
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : undefined;

      const summary = await storage.getFinancialSummary(startDate, endDate);
      res.json(summary);
    } catch (error: any) {
      console.error("Error fetching financial summary:", error);
      res.status(500).json({ message: "Error fetching financial summary: " + error.message });
    }
  });

  // Get income statement data
  app.get("/api/accounting/income-statement", isAuthenticated, isAdmin, async (req, res) => {
    try {
      const startDate = req.query.startDate ? new Date(req.query.startDate as string) : undefined;
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : undefined;

      const summary = await storage.getFinancialSummary(startDate, endDate);
      
      // Format for income statement display
      const incomeStatement = {
        period: {
          start: startDate || 'All Time',
          end: endDate || 'Present',
        },
        revenue: {
          items: summary.incomeByCategory,
          total: summary.totalIncome,
        },
        expenses: {
          items: summary.expensesByCategory,
          total: summary.totalExpenses,
        },
        transfers: {
          items: summary.transfersByCategory,
        },
        netIncome: summary.netIncome,
        unallocated: {
          income: summary.unallocatedIncome,
          expenses: summary.unallocatedExpenses,
        },
      };

      res.json(incomeStatement);
    } catch (error: any) {
      console.error("Error generating income statement:", error);
      res.status(500).json({ message: "Error generating income statement: " + error.message });
    }
  });

  // ==================== DELIVERY ROUTE OPTIMIZATION ROUTES ====================

  // Get facility location
  app.get("/api/delivery/facility", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const facility = getFacilityLocation();
      res.json(facility);
    } catch (error: any) {
      console.error("Error fetching facility location:", error);
      res.status(500).json({ message: "Error fetching facility location: " + error.message });
    }
  });

  // Get all custom delivery stops
  app.get("/api/delivery/stops", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const stops = await storage.getDeliveryStops();
      res.json(stops);
    } catch (error: any) {
      console.error("Error fetching delivery stops:", error);
      res.status(500).json({ message: "Error fetching delivery stops: " + error.message });
    }
  });

  // Create a custom delivery stop
  app.post("/api/delivery/stops", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const parseResult = insertDeliveryStopSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({ 
          message: "Validation error", 
          errors: parseResult.error.errors 
        });
      }
      const validatedData = parseResult.data;
      
      // Geocode the address
      const geocodeResult = await geocodeAddress(
        validatedData.address,
        validatedData.city,
        validatedData.state || 'WA',
        validatedData.zipCode
      );

      const stopData = {
        ...validatedData,
        latitude: geocodeResult?.latitude?.toString() || null,
        longitude: geocodeResult?.longitude?.toString() || null,
        geocodedAt: geocodeResult ? new Date() : null,
        createdByUserId: req.user!.id,
      };

      const stop = await storage.createDeliveryStop(stopData);
      res.status(201).json(stop);
    } catch (error: any) {
      console.error("Error creating delivery stop:", error);
      res.status(500).json({ message: "Error creating delivery stop: " + error.message });
    }
  });

  // Update a custom delivery stop
  app.patch("/api/delivery/stops/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const existingStop = await storage.getDeliveryStop(id);
      
      if (!existingStop) {
        return res.status(404).json({ message: "Delivery stop not found" });
      }

      // If address changed, re-geocode
      let updates = { ...req.body };
      if (req.body.address || req.body.city || req.body.state || req.body.zipCode) {
        const geocodeResult = await geocodeAddress(
          req.body.address || existingStop.address,
          req.body.city || existingStop.city,
          req.body.state || existingStop.state,
          req.body.zipCode || existingStop.zipCode
        );
        
        if (geocodeResult) {
          updates.latitude = geocodeResult.latitude.toString();
          updates.longitude = geocodeResult.longitude.toString();
          updates.geocodedAt = new Date();
        }
      }

      const stop = await storage.updateDeliveryStop(id, updates);
      res.json(stop);
    } catch (error: any) {
      console.error("Error updating delivery stop:", error);
      res.status(500).json({ message: "Error updating delivery stop: " + error.message });
    }
  });

  // Delete a custom delivery stop
  app.delete("/api/delivery/stops/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.deleteDeliveryStop(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting delivery stop:", error);
      res.status(500).json({ message: "Error deleting delivery stop: " + error.message });
    }
  });

  // Geocode a wholesale location
  app.post("/api/delivery/geocode-location/:locationId", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const location = await storage.getWholesaleLocation(req.params.locationId);
      if (!location) {
        return res.status(404).json({ message: "Location not found" });
      }

      const pin = await refreshLocationPin(location);
      if (!pin) {
        return res.status(400).json({ message: "Failed to geocode address" });
      }

      res.json({ success: true, ...pin });
    } catch (error: any) {
      console.error("Error geocoding location:", error);
      res.status(500).json({ message: "Error geocoding location: " + error.message });
    }
  });

  // Geocode every wholesale location without a trustworthy pin: none yet, or one
  // computed from a street with no city/ZIP (see getWholesaleLocationsNeedingGeocode).
  app.post("/api/delivery/geocode-all", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const unGeocodedLocations = await storage.getWholesaleLocationsNeedingGeocode();

      let successCount = 0;
      let failCount = 0;

      for (const location of unGeocodedLocations) {
        if (await refreshLocationPin(location)) {
          successCount++;
        } else {
          failCount++;
        }

        // Add a small delay between requests to avoid rate limiting
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      // Leads with a street but no pin, too (owner, 2026-10-05: a lead tagged for
      // a visit is a route stop).
      const leadsToPlace = await storage.getLeadsNeedingGeocode();
      for (const lead of leadsToPlace) {
        if (await refreshLeadPin(lead)) {
          successCount++;
        } else {
          failCount++;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      res.json({
        success: true,
        geocoded: successCount,
        failed: failCount,
        total: unGeocodedLocations.length + leadsToPlace.length,
      });
    } catch (error: any) {
      console.error("Error geocoding all locations:", error);
      res.status(500).json({ message: "Error geocoding locations: " + error.message });
    }
  });

  // Get deliveries for a specific date (for route optimization)
  app.get("/api/delivery/orders/:date", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { date } = req.params;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Date must be YYYY-MM-DD" });
      const [dayStart, dayEnd] = routeDayBounds(date);

      // Get all scheduled wholesale orders for this date. The day is the UTC
      // day the date names — the same window optimize stores the route under —
      // rather than the server clock's calendar day, so it doesn't drift with
      // the host's timezone (identical on Railway, which runs in UTC).
      const { orders } = await storage.getWholesaleOrders();
      const scheduledOrders = orders.filter(order =>
        isOnRouteDay(order.deliveryDate, dayStart, dayEnd) &&
        order.status !== 'cancelled' &&
        // Pickups are collected at the brewery — never route a driver to them.
        order.fulfillmentMethod !== 'pickup');

      // Enrich orders with customer and location data
      const enrichedOrders = await Promise.all(
        scheduledOrders.map(async (order) => {
          const customer = await storage.getWholesaleCustomer(order.customerId);
          let location = null;
          
          if (order.locationId) {
            const locations = await storage.getWholesaleLocations(order.customerId);
            location = locations.find((l: any) => l.id === order.locationId);
          }

          return {
            ...order,
            customer,
            location,
          };
        })
      );

      res.json(enrichedOrders);
    } catch (error: any) {
      console.error("Error fetching delivery orders:", error);
      res.status(500).json({ message: "Error fetching delivery orders: " + error.message });
    }
  });

  // Stock check for a delivery day: the day's total demand per flavor/unit against
  // finished-goods on the shelf, so shortages surface BEFORE the route is built.
  app.get("/api/delivery/stock-check/:date", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const targetDate = new Date(req.params.date);
      if (isNaN(targetDate.getTime())) return res.status(400).json({ message: "Invalid date" });
      // Delivered orders left the shelf when they were marked delivered, so
      // they are no longer demand against it.
      const dayOrders = (await storage.getWholesaleOrdersByDeliveryDate(targetDate))
        .filter(o => o.status !== 'cancelled' && o.status !== 'delivered' && o.fulfillmentMethod !== 'pickup');
      // Retail orders put on this day (owner, 2026-12-22) come off the same shelf.
      const retailOpen = /^\d{4}-\d{2}-\d{2}$/.test(req.params.date)
        ? (await retailDeliveriesForDay(req.params.date)).filter((d) => !d.delivered)
        : [];
      if (!dayOrders.length && !retailOpen.length) return res.json({ rows: [], shortages: 0 });

      const orderIds = dayOrders.map(o => o.id);
      const itemRows = orderIds.length === 0 ? [] : await db
        .select({
          unitName: wholesaleUnitTypes.name,
          container: wholesaleUnitTypes.container,
          flavorName: flavors.name,
          quantity: wholesaleOrderItems.quantity,
        })
        .from(wholesaleOrderItems)
        .leftJoin(wholesaleUnitTypes, eq(wholesaleOrderItems.unitTypeId, wholesaleUnitTypes.id))
        .leftJoin(flavors, eq(wholesaleOrderItems.flavorId, flavors.id))
        .where(inArray(wholesaleOrderItems.orderId, orderIds));

      // One row per shelf row: a flavor in a container. Lines that come off the same
      // shelf row add up, whatever their unit is called, so a retail case and a wholesale
      // case of the same cans are one need. A line with no container is its own row.
      const demand = new Map<string, { label: string; flavor: string; container: string | null; needed: number }>();
      const need = (flavorName: string | null, unitName: string | null, container: string | null, quantity: number) => {
        const flavor = flavorName || 'Unknown';
        const unit = unitName || 'Item';
        const key = container ? `${flavor}|c:${container}` : `${flavor}|u:${unit}`;
        const entry = demand.get(key) ?? { label: `${flavor} — ${unit}`, flavor, container, needed: 0 };
        entry.needed += quantity;
        demand.set(key, entry);
      };
      for (const r of itemRows) need(r.flavorName, r.unitName, r.container ?? null, r.quantity);
      // A retail line is named as the wholesale unit that shares its container; one with
      // no such unit keeps its own name.
      if (retailOpen.length > 0) {
        const unitByContainer = new Map<string, string>();
        for (const u of await db.select({ name: wholesaleUnitTypes.name, container: wholesaleUnitTypes.container }).from(wholesaleUnitTypes)) {
          if (u.container && !unitByContainer.has(u.container)) unitByContainer.set(u.container, u.name);
        }
        for (const r of await retailShelfDemand(retailOpen.map((d) => d.id))) {
          need(r.flavor, (r.container && unitByContainer.get(r.container)) || r.unit, r.container ?? null, r.quantity);
        }
      }

      const shelf = (await pool.query(
        'select f.name as flavor, p.container, p.stock_quantity from products p join flavors f on f.id = p.flavor_id'
      )).rows as Array<{ flavor: string; container: string; stock_quantity: number }>;
      const shelfBy = new Map(shelf.map(s => [`${s.flavor}|${s.container}`, s.stock_quantity]));

      const rows = Array.from(demand.values()).map(d => {
        // Mixed cases are assembled from single-flavor stock and untracked.
        const tracked = d.flavor !== 'Mixed' && d.container != null;
        const inStock = tracked ? (shelfBy.get(`${d.flavor}|${d.container}`) ?? null) : null;
        return {
          label: d.label,
          needed: d.needed,
          inStock,
          short: inStock != null && inStock < d.needed,
        };
      }).sort((a, b) => Number(b.short) - Number(a.short) || a.label.localeCompare(b.label));

      res.json({ rows, shortages: rows.filter(r => r.short).length });
    } catch (error: any) {
      res.status(500).json({ message: "Error checking stock: " + error.message });
    }
  });

  // Generate optimized route for a date
  // The week's tagged leads, for the Routes page to offer as stops on any day of
  // that week (owner, 2026-10-05). Each says whether it can be driven to yet (it
  // has a pin) and whether it has been visited already.
  app.get("/api/delivery/visits/:date", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { date } = req.params;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Date must be YYYY-MM-DD" });
      const week = weekMondayOf(date);
      const tagged = await storage.getLeadsForVisitWeek(week);
      res.json({
        week,
        visits: tagged.map((lead) => ({
          id: lead.id,
          businessName: lead.businessName,
          contactName: lead.contactName || null,
          phone: lead.phone || null,
          address: [lead.address, lead.city].filter(Boolean).join(', ') || null,
          geocoded: !!(lead.latitude && lead.longitude),
          visitedAt: lead.visitedAt,
        })),
      });
    } catch (error: any) {
      console.error("Error fetching the week's visits:", error);
      res.status(500).json({ message: "Error fetching the week's visits: " + error.message });
    }
  });

  app.post("/api/delivery/optimize/:date", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { date } = req.params;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Date must be YYYY-MM-DD" });
      const { customStopIds = [], visitLeadIds = [] } = req.body;
      const targetDate = new Date(date);

      // One stop can be tagged as the first of the day (owner, 2026-12-17):
      // the drive is start, that stop, the other stops in the best order, end.
      // The page names it the way the saved stops are named: its kind and id.
      const firstStopAsk = req.body?.firstStop;
      const firstStopWanted = firstStopAsk == null
        ? null
        : { type: String(firstStopAsk.type ?? ''), id: String(firstStopAsk.id ?? '') };
      if (firstStopWanted && (!['order', 'custom', 'visit', 'retail'].includes(firstStopWanted.type) || !firstStopWanted.id)) {
        return res.status(400).json({ message: "The first stop has to be one of the day's stops, named by its kind and id." });
      }

      // Editable route endpoints (owner, 2026-09-03): blank = the brewery.
      // Free-text addresses are geocoded once per optimize.
      const facility = getFacilityLocation();
      const resolveEndpoint = async (raw: unknown): Promise<{ label: string; latitude: number; longitude: number; isFacility: boolean }> => {
        const address = typeof raw === 'string' ? raw.trim() : '';
        if (!address) return { label: 'Ballard Facility', latitude: facility.latitude, longitude: facility.longitude, isFacility: true };
        // The airport is a preset on the Routes page; pinned coords beat geocoding a POI name.
        if (/sea-?tac|seattle-tacoma/i.test(address)) {
          return { label: 'Sea-Tac Airport', latitude: 47.4436, longitude: -122.3016, isFacility: false };
        }
        const geo = await geocodeAddress(address, '', '', '');
        if (!geo) throw new Error(`Couldn't find "${address}" on the map — try a fuller address`);
        return { label: address, latitude: geo.latitude, longitude: geo.longitude, isFacility: false };
      };
      const startPoint = await resolveEndpoint(req.body?.startAddress);
      const endPoint = await resolveEndpoint(req.body?.endAddress);
      
      // Get all scheduled wholesale orders for this date
      const { orders } = await storage.getWholesaleOrders();
      const scheduledOrders = orders.filter(order => {
        if (!order.deliveryDate) return false;
        const orderDate = new Date(order.deliveryDate);
        return orderDate.toDateString() === targetDate.toDateString() &&
               order.status !== 'cancelled' &&
               // Already delivered — shipped separately, or dropped before a
               // re-optimize — isn't a stop (owner, 2026-10-07: three Portland
               // stores marked delivered were about to send the van to Oregon).
               order.status !== 'delivered' &&
               // Pickups are collected at the brewery — never route a driver to them.
               order.fulfillmentMethod !== 'pickup';
      });

      // Build list of stops from orders
      const orderStops: Array<{
        id: string;
        latitude: number;
        longitude: number;
        name: string;
        address: string;
        type: "order" | "custom" | "visit" | "retail";
        orderId?: string;
        customerId?: string;
        leadId?: string;
      }> = [];

      for (const order of scheduledOrders) {
        const customer = await storage.getWholesaleCustomer(order.customerId);
        let location = null;
        
        if (order.locationId) {
          const locations = await storage.getWholesaleLocations(order.customerId);
          location = locations.find((l: any) => l.id === order.locationId);
        }

        // Use location coordinates if available, otherwise try to get customer's default
        const lat = location?.latitude;
        const lng = location?.longitude;

        if (lat && lng) {
          orderStops.push({
            id: order.id,
            latitude: parseFloat(lat),
            longitude: parseFloat(lng),
            // Multi-location stores need the store on the stop: "Evergreens — Thomas & Boren"
            name: location?.locationName && location.locationName !== 'Main Location'
              ? `${customer?.businessName || 'Unknown'} — ${location.locationName}`
              : (customer?.businessName || 'Unknown'),
            address: location ? `${location.address}, ${location.city}` : 'Unknown',
            type: 'order',
            orderId: order.id,
            customerId: order.customerId,
          });
        }
      }

      // Retail orders put on this day (owner, 2026-12-22). One still to be delivered
      // and placed on the map is a stop like a wholesale order's; a delivered one is
      // not, and one whose address couldn't be placed waits for its address.
      for (const delivery of await retailDeliveriesForDay(date)) {
        if (delivery.delivered || delivery.latitude == null || delivery.longitude == null) continue;
        orderStops.push({
          id: delivery.id,
          latitude: delivery.latitude,
          longitude: delivery.longitude,
          name: delivery.customerName,
          address: delivery.addressLine,
          type: 'retail',
        });
      }

      // Add custom stops
      const customStops = await storage.getDeliveryStops();
      const selectedCustomStops = customStops.filter(stop => 
        customStopIds.includes(stop.id) && stop.latitude && stop.longitude
      );

      for (const stop of selectedCustomStops) {
        orderStops.push({
          id: stop.id,
          latitude: parseFloat(stop.latitude!),
          longitude: parseFloat(stop.longitude!),
          name: stop.name,
          address: `${stop.address}, ${stop.city}`,
          type: 'custom',
        });
      }

      // Visits (owner, 2026-10-05): the week's tagged leads picked for this day.
      // Only a placed lead can be driven to; one without a pin stays on offer
      // until Geocode All places it.
      const pickedLeadIds = new Set(Array.isArray(visitLeadIds) ? visitLeadIds.map(String) : []);
      const visitLeads = (await storage.getLeadsForVisitWeek(weekMondayOf(date)))
        .filter((lead) => pickedLeadIds.has(lead.id) && lead.latitude && lead.longitude);
      for (const lead of visitLeads) {
        orderStops.push({
          id: lead.id,
          latitude: parseFloat(lead.latitude!),
          longitude: parseFloat(lead.longitude!),
          name: lead.businessName,
          address: [lead.address, lead.city].filter(Boolean).join(', '),
          type: 'visit',
          leadId: lead.id,
        });
      }

      // The tag has to sit on a stop this day is routed to. One that has since
      // been delivered, moved to another day, unticked or left without a pin
      // is said so: a route is never quietly built without the stop asked for.
      const firstStopIndex = firstStopWanted
        ? orderStops.findIndex((s) => s.type === firstStopWanted.type && String(s.id) === firstStopWanted.id)
        : null;
      if (firstStopIndex != null && firstStopIndex < 0) {
        return res.status(409).json({
          message: "The stop tagged as the first stop is no longer on this day's route. It may have been delivered, moved, unticked or left without a map pin. Tag another one or clear the tag, then optimize again.",
        });
      }

      if (orderStops.length === 0) {
        return res.json({
          success: true,
          message: "No geocoded stops found for this date",
          route: null,
          stops: [],
        });
      }

      // Call Mapbox optimization API
      const optimizedRoute = await optimizeDeliveryRoute(orderStops, {
        start: { latitude: startPoint.latitude, longitude: startPoint.longitude },
        end: { latitude: endPoint.latitude, longitude: endPoint.longitude },
        firstStop: firstStopIndex ?? undefined,
      });

      if (!optimizedRoute) {
        return res.status(500).json({ message: "Route optimization isn't set up on this server: no Mapbox token." });
      }

      // Reorder stops into the optimized drive sequence. stopIndex says which INPUT
      // stop each entry is; waypointIndex says where it lands in the drive. The old
      // mapping used them the other way around, scrambling names against distances.
      const reorderedStops = [...optimizedRoute.stops]
        .sort((a, b) => a.waypointIndex - b.waypointIndex)
        .map(optStop => ({
          ...orderStops[optStop.stopIndex],
          stopOrder: optStop.waypointIndex,
          distanceFromPrevious: optStop.distanceFromPrevious,
          durationFromPrevious: optStop.durationFromPrevious,
          // The tag is saved on its stop, so it shows on every computer and a
          // Re-optimize keeps it.
          ...(optStop.stopIndex === firstStopIndex ? { firstStop: true } : {}),
        }));
      if (firstStopIndex != null && !reorderedStops[0]?.firstStop) {
        throw new Error("the stop tagged as the first stop didn't come out first");
      }

      // One saved route per day (owner, 2026-09-22): the new route, its stops,
      // and the removal of the day's earlier routes commit as ONE unit, and
      // saves for the same day are serialized on an advisory lock — two
      // computers optimizing the same day at once used to each delete the
      // other's new route and leave none (review). Under the lock the later
      // save wins; the other computer picks the survivor up on its next load.
      const [dayStart, dayEnd] = routeDayBounds(date);
      const savedRoute = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'delivery_route_day:' + date}))`);
        // Endpoint columns stay null for the brewery default. Mapbox returns
        // fractional meters/seconds; the columns are integers.
        const [created] = await tx.insert(deliveryRoutes).values({
          routeDate: targetDate,
          totalDistanceMeters: Math.round(optimizedRoute.totalDistance),
          totalDurationSeconds: Math.round(optimizedRoute.totalDuration),
          optimizedStops: JSON.stringify(reorderedStops),
          startLabel: startPoint.isFacility ? null : startPoint.label,
          startLatitude: startPoint.isFacility ? null : String(startPoint.latitude),
          startLongitude: startPoint.isFacility ? null : String(startPoint.longitude),
          endLabel: endPoint.isFacility ? null : endPoint.label,
          endLatitude: endPoint.isFacility ? null : String(endPoint.latitude),
          endLongitude: endPoint.isFacility ? null : String(endPoint.longitude),
          generatedByUserId: req.user!.id,
        }).returning();
        if (reorderedStops.length) {
          await tx.insert(deliveryRouteStops).values(reorderedStops.map((stop) => ({
            routeId: created.id,
            stopOrder: stop.stopOrder,
            stopType: stop.type,
            wholesaleOrderId: stop.type === 'order' ? stop.id : null,
            deliveryStopId: stop.type === 'custom' ? stop.id : null,
            leadId: stop.type === 'visit' ? stop.id : null,
            distanceFromPrevious: stop.distanceFromPrevious != null ? Math.round(stop.distanceFromPrevious) : null,
            durationFromPrevious: stop.durationFromPrevious != null ? Math.round(stop.durationFromPrevious) : null,
          })));
        }
        await tx.delete(deliveryRoutes).where(and(
          gte(deliveryRoutes.routeDate, dayStart),
          lt(deliveryRoutes.routeDate, dayEnd),
          ne(deliveryRoutes.id, created.id),
        ));
        return created;
      });

      res.json({
        success: true,
        route: savedRoute,
        stops: reorderedStops,
        totalDuration: optimizedRoute.totalDuration,
        totalDistance: optimizedRoute.totalDistance,
        geometry: optimizedRoute.geometry,
        start: { label: startPoint.label, latitude: startPoint.latitude, longitude: startPoint.longitude },
        end: { label: endPoint.label, latitude: endPoint.latitude, longitude: endPoint.longitude },
        ...(await routeProvenance(savedRoute)),
      });
    } catch (error: any) {
      // Mapbox's own refusal (too many stops, a pin off the road network, a bad
      // token) reaches the page in its own words; everything else stays a 500.
      if (error instanceof RouteOptimizationError) {
        console.error("Route optimization refused:", error.message);
        return res.status(502).json({ message: error.message });
      }
      console.error("Error optimizing route:", error);
      res.status(500).json({ message: "Error optimizing route: " + error.message });
    }
  });

  /** The UTC day a route date string ("YYYY-MM-DD") names — the same instant
   *  optimize stores as routeDate, so lookups by day find what optimize saved. */
  function routeDayBounds(date: string): [Date, Date] {
    const start = new Date(date);
    return [start, new Date(start.getTime() + 24 * 60 * 60 * 1000)];
  }

  /** Does a delivery date fall on the route day? */
  function isOnRouteDay(deliveryDate: Date | string | null | undefined, dayStart: Date, dayEnd: Date): boolean {
    if (!deliveryDate) return false;
    const t = new Date(deliveryDate).getTime();
    return t >= dayStart.getTime() && t < dayEnd.getTime();
  }

  /** Who generated a saved route and when — shown so a second computer knows
   *  what it is looking at. */
  async function routeProvenance(route: any): Promise<{ generatedAt: string | null; generatedBy: string | null }> {
    const generatedAt = route?.generatedAt ? new Date(route.generatedAt).toISOString() : null;
    let generatedBy: string | null = null;
    if (route?.generatedByUserId) {
      const user = await storage.getUser(route.generatedByUserId);
      if (user) generatedBy = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || user.username || user.email || null;
    }
    return { generatedAt, generatedBy };
  }

  /** A saved route in the shape the Routes page renders (what optimize,
   *  reverse and reorder respond with), rebuilt from the stored stops. */
  async function savedRouteResponse(route: any) {
    const stops: any[] = JSON.parse(route.optimizedStops ?? '[]');
    const { start, end } = routeEndpoints(route);
    return {
      success: true,
      route,
      stops,
      totalDuration: route.totalDurationSeconds ?? 0,
      totalDistance: route.totalDistanceMeters ?? 0,
      start,
      end,
      ...(await routeProvenance(route)),
    };
  }

  // The day's saved route, for the page to show on open and on every computer
  // (owner, 2026-09-22: "Does the last calculated route for a given day persist
  // when the page is loaded again or on a different computer?" — it didn't).
  // `route: null` when the day has none yet.
  app.get("/api/delivery/routes/for-date/:date", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.date)) return res.status(400).json({ message: "Date must be YYYY-MM-DD" });
      const [dayStart, dayEnd] = routeDayBounds(req.params.date);
      const [route] = await db
        .select()
        .from(deliveryRoutes)
        .where(and(gte(deliveryRoutes.routeDate, dayStart), lt(deliveryRoutes.routeDate, dayEnd)))
        .orderBy(desc(deliveryRoutes.generatedAt))
        .limit(1);
      if (!route) return res.json({ success: true, route: null, stops: [], totalDuration: 0, totalDistance: 0 });
      res.json(await savedRouteResponse(route));
    } catch (error: any) {
      console.error("Error loading the day's route:", error);
      res.status(500).json({ message: "Error loading the day's route: " + error.message });
    }
  });

  // ---- Driver mode (owner, 2026-09-22: a phone app for deliveries — see the
  // route, tap a stop to navigate, mark it delivered). One call gives the day
  // as the driver needs it: the saved route's stops in drive order (or, with
  // no route yet, the day's deliveries), each with the address, who to ask
  // for, what to unload, and where the order stands. A staff login uses it to mark
  // orders delivered (owner, 2026-12-10). ----
  app.get("/api/driver/day/:date", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { date } = req.params;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Date must be YYYY-MM-DD" });
      const [dayStart, dayEnd] = routeDayBounds(date);
      const [route] = await db
        .select()
        .from(deliveryRoutes)
        .where(and(gte(deliveryRoutes.routeDate, dayStart), lt(deliveryRoutes.routeDate, dayEnd)))
        .orderBy(desc(deliveryRoutes.generatedAt))
        .limit(1);

      // The day's deliveries — the same window the Routes page plans from,
      // read as one range query rather than every order the company has ever
      // taken (that scan was most of this call's time; the driver waits on it
      // after every Delivered tap).
      const dayOrders = (await storage.getWholesaleOrdersByDeliveryDateRange(dayStart, dayEnd))
        .filter((o) => o.status !== 'cancelled');
      const dayOrderIds = new Set(dayOrders.map((o) => o.id));

      // Retail orders put on this day (owner, 2026-12-22), the delivered ones too.
      const retailDay = await retailDeliveriesForDay(date);
      const retailById = new Map(retailDay.map((d) => [d.id, d]));

      type Skeleton = { type: 'order' | 'custom' | 'visit' | 'retail'; id: string; latitude: number | null; longitude: number | null; distanceFromPrevious: number | null; durationFromPrevious: number | null; routed: boolean };
      const skeleton: Skeleton[] = [];
      if (route) {
        const saved: any[] = JSON.parse(route.optimizedStops ?? '[]');
        for (const s of saved) {
          skeleton.push({ type: s.type === 'custom' || s.type === 'visit' || s.type === 'retail' ? s.type : 'order', id: String(s.id), latitude: s.latitude ?? null, longitude: s.longitude ?? null, distanceFromPrevious: s.distanceFromPrevious ?? null, durationFromPrevious: s.durationFromPrevious ?? null, routed: true });
        }
      }
      // Deliveries scheduled since the route was built (or with no route at
      // all) ride along at the end, marked unrouted so the driver knows.
      // A delivered order that was never routed (shipped separately, or done
      // before a re-optimize left it out) isn't a stop to ride along; one the
      // route does hold stays, shown as done.
      const routedOrders = new Set(skeleton.filter((s) => s.type === 'order').map((s) => s.id));
      for (const o of dayOrders) {
        if (!routedOrders.has(o.id) && o.status !== 'delivered') skeleton.push({ type: 'order', id: o.id, latitude: null, longitude: null, distanceFromPrevious: null, durationFromPrevious: null, routed: false });
      }
      // The same for retail orders put on the day since the route was built.
      const routedRetail = new Set(skeleton.filter((s) => s.type === 'retail').map((s) => s.id));
      for (const d of retailDay) {
        if (!routedRetail.has(d.id) && !d.delivered) skeleton.push({ type: 'retail', id: d.id, latitude: null, longitude: null, distanceFromPrevious: null, durationFromPrevious: null, routed: false });
      }

      // Navigation uses the stop's CURRENT pin — never the coordinates frozen in
      // the saved route, which point at wherever the address was when the
      // route was built. A pin that has moved since (or been cleared by an
      // address correction) marks the stop so the driver knows the drive
      // order and legs are stale; with no pin at all, the client navigates by
      // the current address text.
      const pinMoved = (s: Skeleton, lat: number | null, lng: number | null) =>
        s.routed && s.latitude != null && s.longitude != null
        && (lat == null || lng == null || Math.abs(lat - s.latitude) > 0.0005 || Math.abs(lng - s.longitude) > 0.0005);

      // Stops are built side by side (each is a handful of queries) and kept
      // in drive order; a stop that no longer applies comes back null.
      const buildStop = async (s: Skeleton): Promise<any | null> => {
        if (s.type === 'custom') {
          const custom = await storage.getDeliveryStop(s.id);
          if (!custom) return null;
          const lat = custom.latitude ? Number(custom.latitude) : null;
          const lng = custom.longitude ? Number(custom.longitude) : null;
          return {
            key: `custom:${custom.id}`,
            type: 'custom',
            id: custom.id,
            name: custom.name,
            address: [custom.address, custom.city].filter(Boolean).join(', '),
            latitude: lat,
            longitude: lng,
            notes: custom.notes ?? null,
            distanceFromPrevious: s.distanceFromPrevious,
            durationFromPrevious: s.durationFromPrevious,
            routed: s.routed,
            addressChanged: pinMoved(s, lat, lng),
          };
        }
        // A visit (owner, 2026-10-05): the lead's current address, who to ask
        // for, and its notes. A lead untagged (or deleted) since the route was
        // built is no visit to make.
        if (s.type === 'visit') {
          const lead = await storage.getLead(s.id);
          if (!lead || lead.visitWeek !== weekMondayOf(date)) return null;
          const lat = lead.latitude ? Number(lead.latitude) : null;
          const lng = lead.longitude ? Number(lead.longitude) : null;
          return {
            key: `visit:${lead.id}`,
            type: 'visit',
            id: lead.id,
            name: lead.businessName,
            address: [lead.address, lead.city].filter(Boolean).join(', ') || null,
            latitude: lat,
            longitude: lng,
            contactName: lead.contactName || null,
            contactPhone: lead.phone || null,
            notes: lead.notes ?? null,
            visited: !!lead.visitedAt,
            distanceFromPrevious: s.distanceFromPrevious,
            durationFromPrevious: s.durationFromPrevious,
            routed: s.routed,
            addressChanged: pinMoved(s, lat, lng),
          };
        }
        // A retail order (owner, 2026-12-22): the customer's address and phone, the
        // driver's notes, what to hand over and whether anything is still to be
        // paid. One cancelled, taken off deliveries or moved to another day since
        // the route was built is no stop to make.
        if (s.type === 'retail') {
          const d = retailById.get(s.id);
          if (!d) return null;
          return {
            key: `retail:${d.id}`,
            type: 'retail',
            id: d.id,
            orderNumber: d.orderNumber,
            name: d.customerName,
            address: d.addressLine || null,
            latitude: d.latitude,
            longitude: d.longitude,
            addressChanged: pinMoved(s, d.latitude, d.longitude),
            contactPhone: d.customerPhone,
            driverNotes: d.notes,
            orderNotes: d.orderNotes,
            status: d.status,
            delivered: d.delivered,
            paid: d.due <= 0,
            due: d.due,
            total: d.total,
            lines: d.lines,
            items: d.lines.reduce((n, l) => n + l.quantity, 0),
            distanceFromPrevious: s.distanceFromPrevious,
            durationFromPrevious: s.durationFromPrevious,
            routed: s.routed,
          };
        }
        // An order stop whose order was cancelled, moved to another day or
        // deleted since the route was built is left out — that route is stale
        // for it, and the driver shouldn't drive there.
        if (!dayOrderIds.has(s.id)) return null;
        const details = await storage.getWholesaleOrderWithDetails(s.id);
        if (!details) return null;
        const { order, customer, items } = details;
        const location = order.locationId ? await storage.getWholesaleLocation(order.locationId) : null;
        const storeName = location?.locationName && location.locationName !== 'Main Location' ? location.locationName : null;
        const lines = items.map((it) => ({
          label: it.product.flavor ? `${it.product.flavor} — ${it.product.name}` : it.product.name,
          quantity: it.quantity,
        }));
        const lat = location?.latitude ? Number(location.latitude) : null;
        const lng = location?.longitude ? Number(location.longitude) : null;
        return {
          key: `order:${order.id}`,
          type: 'order',
          id: order.id,
          invoiceNumber: order.invoiceNumber,
          name: storeName ? `${customer.businessName} — ${storeName}` : customer.businessName,
          address: location ? [location.address, location.city].filter(Boolean).join(', ') : null,
          latitude: lat,
          longitude: lng,
          addressChanged: pinMoved(s, lat, lng),
          contactName: location?.contactName || customer.contactName || null,
          contactPhone: location?.contactPhone || customer.phone || null,
          deliveryInstructions: location?.deliveryInstructions ?? null,
          driverNotes: location?.driverNotes ?? null,
          orderNotes: order.notes ?? null,
          poNumber: (order as any).poNumber ?? null,
          status: order.status,
          paid: !!order.paidAt,
          total: Number(order.totalAmount),
          lines,
          cases: lines.reduce((n, l) => n + l.quantity, 0),
          distanceFromPrevious: s.distanceFromPrevious,
          durationFromPrevious: s.durationFromPrevious,
          routed: s.routed,
        };
      };
      const stops: any[] = (await Promise.all(skeleton.map(buildStop))).filter((s) => s !== null);

      const deliveries = stops.filter((s) => s.type === 'order');
      const retailStops = stops.filter((s) => s.type === 'retail');
      const visits = stops.filter((s) => s.type === 'visit');
      res.json({
        date,
        // Read only by a Driver Mode loaded from the one build (59ebc04) that looked for
        // the served build here. Every answer names it in a header now, for every staff
        // page (shared/page-build.ts).
        pageBuild: servedPageBuild(),
        route: route
          ? {
              id: route.id,
              totalDistanceMeters: route.totalDistanceMeters,
              totalDurationSeconds: route.totalDurationSeconds,
              ...routeEndpoints(route),
              ...(await routeProvenance(route)),
            }
          : null,
        stops,
        summary: {
          // A retail order is a delivery like any other; cases are wholesale cases.
          deliveries: deliveries.length + retailStops.length,
          delivered: deliveries.filter((s) => s.status === 'delivered').length + retailStops.filter((s) => s.delivered).length,
          cases: deliveries.reduce((n, s) => n + s.cases, 0),
          retailOrders: retailStops.length,
          visits: visits.length,
          visited: visits.filter((s) => s.visited).length,
        },
      });
    } catch (error: any) {
      console.error("Error building the driver's day:", error);
      res.status(500).json({ message: "Error loading the day: " + error.message });
    }
  });

  /** A route's endpoints: the saved custom ones, or the brewery. */
  function routeEndpoints(route: any) {
    const facility = getFacilityLocation();
    const start = route.startLatitude && route.startLongitude
      ? { label: route.startLabel ?? 'Custom start', latitude: Number(route.startLatitude), longitude: Number(route.startLongitude) }
      : { label: 'Ballard Facility', latitude: facility.latitude, longitude: facility.longitude };
    const end = route.endLatitude && route.endLongitude
      ? { label: route.endLabel ?? 'Custom end', latitude: Number(route.endLatitude), longitude: Number(route.endLongitude) }
      : { label: 'Ballard Facility', latitude: facility.latitude, longitude: facility.longitude };
    return { start, end };
  }

  /** Re-leg a stop sequence over real roads and persist it as the route's new order.
   *  A stop's firstStop tag rides along untouched: it is what the optimizer was
   *  asked for, and an order made by hand doesn't take the ask back. */
  async function saveRouteSequence(route: any, sequence: any[], res: any) {
      const reversed = sequence.map((s, i) => ({ ...s, stopOrder: i }));
      const { start, end } = routeEndpoints(route);
      const directions = await getRouteDirections([
        { latitude: start.latitude, longitude: start.longitude },
        ...reversed.map((s) => ({ latitude: Number(s.latitude), longitude: Number(s.longitude) })),
        { latitude: end.latitude, longitude: end.longitude },
      ]);
      if (!directions) return res.status(500).json({ message: "Could not recompute the drive for this order" });

      // legs[i] is the drive INTO stop i (leg 0 leaves the facility).
      const restopped = reversed.map((s, i) => ({
        ...s,
        distanceFromPrevious: directions.legs[i]?.distance ?? 0,
        durationFromPrevious: directions.legs[i]?.duration ?? 0,
      }));

      await db.update(deliveryRoutes).set({
        totalDistanceMeters: Math.round(directions.distance),
        totalDurationSeconds: Math.round(directions.duration),
        optimizedStops: JSON.stringify(restopped),
      }).where(eq(deliveryRoutes.id, route.id));

      await db.delete(deliveryRouteStops).where(eq(deliveryRouteStops.routeId, route.id));
      for (const stop of restopped) {
        await storage.createDeliveryRouteStop({
          routeId: route.id,
          stopOrder: stop.stopOrder,
          stopType: stop.type,
          wholesaleOrderId: stop.type === 'order' ? stop.id : null,
          deliveryStopId: stop.type === 'custom' ? stop.id : null,
          leadId: stop.type === 'visit' ? stop.id : null,
          distanceFromPrevious: Math.round(stop.distanceFromPrevious),
          durationFromPrevious: Math.round(stop.durationFromPrevious),
        });
      }

      const savedRoute = await storage.getDeliveryRoute(route.id);
      const finalEndpoints = routeEndpoints(savedRoute);
      res.json({
        success: true,
        route: savedRoute,
        stops: restopped,
        totalDuration: directions.duration,
        totalDistance: directions.distance,
        geometry: directions.geometry,
        start: finalEndpoints.start,
        end: finalEndpoints.end,
        ...(await routeProvenance(savedRoute)),
      });
  }

  // Reverse a saved route (owner, 2026-09-01): same stops, opposite direction, with
  // legs and totals recomputed over real roads via the Directions API.
  app.post("/api/delivery/routes/:id/reverse", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const route = await storage.getDeliveryRoute(req.params.id);
      if (!route) return res.status(404).json({ message: "Route not found" });
      const saved: any[] = JSON.parse((route as any).optimizedStops ?? "[]");
      if (saved.length < 2) return res.status(400).json({ message: "Not enough stops to reverse" });
      // Reversing the drive also swaps custom start/end points.
      await db.update(deliveryRoutes).set({
        startLabel: (route as any).endLabel, startLatitude: (route as any).endLatitude, startLongitude: (route as any).endLongitude,
        endLabel: (route as any).startLabel, endLatitude: (route as any).startLatitude, endLongitude: (route as any).startLongitude,
      }).where(eq(deliveryRoutes.id, route.id));
      const swapped = await storage.getDeliveryRoute(route.id);
      await saveRouteSequence(swapped, [...saved].reverse(), res);
    } catch (error: any) {
      console.error("Error reversing route:", error);
      res.status(500).json({ message: "Error reversing route: " + error.message });
    }
  });

  // Hand-reorder a saved route (owner, 2026-09-02): the body carries the stop ids in
  // the new order; legs and totals recompute over real roads.
  app.post("/api/delivery/routes/:id/reorder", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const route = await storage.getDeliveryRoute(req.params.id);
      if (!route) return res.status(404).json({ message: "Route not found" });
      const saved: any[] = JSON.parse((route as any).optimizedStops ?? "[]");
      const order: string[] = Array.isArray(req.body?.order) ? req.body.order.map(String) : [];
      const byId = new Map(saved.map((s) => [String(s.id), s]));
      if (order.length !== saved.length || !order.every((id) => byId.has(id))) {
        return res.status(400).json({ message: "Order must list every stop on the route exactly once" });
      }
      await saveRouteSequence(route, order.map((id) => byId.get(id)), res);
    } catch (error: any) {
      console.error("Error reordering route:", error);
      res.status(500).json({ message: "Error reordering route: " + error.message });
    }
  });

  // Get saved routes
  app.get("/api/delivery/routes", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const routes = await storage.getDeliveryRoutes();
      res.json(routes);
    } catch (error: any) {
      console.error("Error fetching routes:", error);
      res.status(500).json({ message: "Error fetching routes: " + error.message });
    }
  });

  // Printable delivery packet: page 1 is the route in drive order, then each
  // order-stop's invoice — one print job hands the driver everything.
  app.get("/api/delivery/routes/:id/packet", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const route = await storage.getDeliveryRoute(req.params.id);
      if (!route) return res.status(404).json({ message: "Route not found" });
      const stops = await storage.getDeliveryRouteStops(req.params.id);
      const customStops = await storage.getDeliveryStops();
      const customById = new Map(customStops.map((c: any) => [c.id, c]));

      // A retail stop's row names no order: the route's own list of stops does, at the
      // same place in the drive (owner, 2026-12-22).
      const routeDay = new Date(route.routeDate).toISOString().slice(0, 10);
      const savedStops: any[] = JSON.parse(route.optimizedStops ?? '[]');
      const retailIdAt = new Map<number, string>(
        savedStops.filter((s) => s?.type === 'retail').map((s) => [Number(s.stopOrder), String(s.id)]),
      );
      const retailOnRoute = await retailDeliveriesByIds(Array.from(retailIdAt.values()));
      const retailPacked: Array<{ name: string; orderNumber: string; lines: Array<{ label: string; quantity: number }> }> = [];

      const stopLines: any[] = [];
      const invoices: any[] = [];
      const samples: Array<{ leadName: string }> = [];
      for (const stop of [...stops].sort((a, b) => a.stopOrder - b.stopOrder)) {
        if (stop.stopType === 'order' && stop.wholesaleOrderId) {
          const details = await storage.getWholesaleOrderWithDetails(stop.wholesaleOrderId);
          if (!details) continue;
          const { order, customer, items } = details;
          const adjustments = await storage.getWholesaleOrderAdjustments(order.id);
          const invoiceItems = [
            ...items.map((item: any) => ({ productName: item.product.flavor ? `${item.product.name} - ${item.product.flavor}` : item.product.name, quantity: item.quantity, unitPrice: item.unitPrice })),
            ...adjustments.map((a) => ({ productName: a.label, quantity: 1, unitPrice: a.amount })),
          ];
          const location = order.location ?? null;
          const customerAddress = location ? `${location.address}, ${location.city}, ${location.state} ${location.zipCode}` : '';
          stopLines.push({
            order: stop.stopOrder + 1,
            label: `${customer.businessName}${location && location.locationName !== 'Main Location' ? ` — ${location.locationName}` : ''}`,
            address: customerAddress,
            arrival: stop.arrivalEstimate ? new Date(stop.arrivalEstimate) : null,
            invoiceNumber: order.invoiceNumber,
            totalAmount: order.totalAmount,
            notes: order.notes,
            paid: !!order.paidAt,
          });
          invoices.push({
            poNumber: (order as any).poNumber ?? null,
            customerEmail: customer.email,
            businessName: customer.businessName,
            contactName: customer.contactName,
            customerAddress,
            customerPhone: customer.phone,
            invoiceNumber: order.invoiceNumber,
            orderDate: new Date(order.orderDate),
            deliveryDate: order.deliveryDate ? new Date(order.deliveryDate) : new Date(route.routeDate),
            dueDate: order.dueDate ? new Date(order.dueDate) : null,
            items: invoiceItems,
            subtotal: Number(order.totalAmount),
            notes: order.notes,
            location,
            // Print copies never carry a payment link — the footer falls back to
            // "Net 30, mail a check".
            allowOnlinePayment: false,
            paymentUrl: null,
            paidAt: order.paidAt ? new Date(order.paidAt) : null,
          });
        } else if (stop.stopType === 'retail') {
          // Taken off deliveries, cancelled or moved to another day since the route
          // was built: no stop to make, as in Driver Mode.
          const d = retailOnRoute.get(retailIdAt.get(stop.stopOrder) ?? '');
          if (!d || d.day !== routeDay) continue;
          retailPacked.push({ name: d.customerName, orderNumber: d.orderNumber, lines: d.lines });
          stopLines.push({
            order: stop.stopOrder + 1,
            label: `${d.customerName} (retail order)`,
            address: deliveryAddressFull(d),
            arrival: stop.arrivalEstimate ? new Date(stop.arrivalEstimate) : null,
            invoiceNumber: `#${d.orderNumber}`,
            totalAmount: d.total.toFixed(2),
            paid: d.due <= 0,
            due: d.due,
            detail: [d.customerPhone, d.lines.map((l) => `${l.quantity} × ${l.label}`).join(', ')].filter(Boolean).join('  ·  ') || null,
            notes: [d.notes, d.orderNotes].filter(Boolean).join('  ·  ') || null,
          });
        } else if (stop.deliveryStopId) {
          const c: any = customById.get(stop.deliveryStopId);
          stopLines.push({
            order: stop.stopOrder + 1,
            label: c?.name ?? 'Custom stop',
            address: c ? [c.address, c.city, c.state, c.zipCode].filter(Boolean).join(', ') : '',
            arrival: stop.arrivalEstimate ? new Date(stop.arrivalEstimate) : null,
            notes: c?.notes ?? null,
          });
        } else if (stop.stopType === 'visit' && stop.leadId) {
          // A sales visit (owner, 2026-10-05): the lead and who to ask for. A lead
          // untagged since the route was built is no visit to make — the same
          // check Driver Mode makes (review, 2026-10-06).
          const lead = await storage.getLead(stop.leadId);
          if (!lead || lead.visitWeek !== weekMondayOf(new Date(route.routeDate).toISOString().slice(0, 10))) continue;
          // A sample 6-pack rides along for every lead visited (owner, 2026-10-14).
          samples.push({ leadName: lead.businessName });
          stopLines.push({
            order: stop.stopOrder + 1,
            label: `Visit: ${lead.businessName}`,
            address: [lead.address, lead.city, lead.state, lead.zipCode].filter(Boolean).join(', '),
            arrival: stop.arrivalEstimate ? new Date(stop.arrivalEstimate) : null,
            notes: [lead.contactName ? `Ask for ${lead.contactName}` : null, lead.phone].filter(Boolean).join(' · ') || null,
          });
        }
      }

      // Packing list: real products aggregated across every delivery on the route,
      // as unit × flavor cells for the matrix page. Adjustments (pallet fees,
      // credits) are invoice lines, not things on a truck.
      const packing = new Map<string, { unit: string; flavor: string; quantity: number }>();
      for (const stop of [...stops].sort((a, b) => a.stopOrder - b.stopOrder)) {
        if (stop.stopType !== 'order' || !stop.wholesaleOrderId) continue;
        const details = await storage.getWholesaleOrderWithDetails(stop.wholesaleOrderId);
        for (const item of details?.items ?? []) {
          const p = (item as any).product;
          const key = `${p.name}|${p.flavor || ''}`;
          const entry = packing.get(key) ?? { unit: p.name, flavor: p.flavor || 'Other', quantity: 0 };
          entry.quantity += item.quantity;
          packing.set(key, entry);
        }
      }
      const packingList = Array.from(packing.values());

      const pdf = await generateDeliveryPacketPDF({
        routeDate: new Date(route.routeDate),
        totalDistanceMeters: route.totalDistanceMeters,
        totalDurationSeconds: route.totalDurationSeconds,
        stops: stopLines,
        packingList,
        samples,
        retailOrders: retailPacked,
        invoices,
      });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="delivery-packet-${format(new Date(route.routeDate), 'yyyy-MM-dd')}.pdf"`);
      res.send(pdf);
    } catch (error: any) {
      console.error("Error building delivery packet:", error);
      res.status(500).json({ message: "Error building delivery packet: " + error.message });
    }
  });

  // Get a specific route with stops
  app.get("/api/delivery/routes/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const route = await storage.getDeliveryRoute(id);
      
      if (!route) {
        return res.status(404).json({ message: "Route not found" });
      }

      const stops = await storage.getDeliveryRouteStops(id);
      
      // Get the geometry for the route
      const optimizedStops = JSON.parse(route.optimizedStops);
      const facility = getFacilityLocation();
      
      const allCoords = [
        { latitude: facility.latitude, longitude: facility.longitude },
        ...optimizedStops.map((s: any) => ({ latitude: s.latitude, longitude: s.longitude })),
        { latitude: facility.latitude, longitude: facility.longitude },
      ];
      
      const directions = await getRouteDirections(allCoords);

      res.json({
        route,
        stops,
        geometry: directions?.geometry,
      });
    } catch (error: any) {
      console.error("Error fetching route:", error);
      res.status(500).json({ message: "Error fetching route: " + error.message });
    }
  });

  // Delete a route
  app.delete("/api/delivery/routes/:id", isAuthenticated, isStaffOrAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      await storage.deleteDeliveryRoute(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting route:", error);
      res.status(500).json({ message: "Error deleting route: " + error.message });
    }
  });

  registerClaimRoutes(app, { isAuthenticated, isAdmin, placeCustomerOrder, baseUrl: getBaseUrl });
  registerProfitabilityRoutes(app, { isAuthenticated, isAdmin });
  registerTankMapRoutes(app, { isAuthenticated, isStaffOrAdmin, isAdmin });
  registerFloorTaskRoutes(app, { isAuthenticated, isStaffOrAdmin, isAdmin });
  registerProductionPlanRoutes(app, { isAuthenticated, isAdmin });
  registerRetailCouponRoutes(app, { isAuthenticated, isAdmin });
  registerKegDepositRoutes(app, { isAuthenticated, isStaffOrAdmin, isAdmin });
  registerCancelledOrderMoneyRoutes(app, { isAuthenticated, isAdmin, stripe });
  registerDeletedWholesaleOrderRoutes(app, { isAuthenticated, isAdmin });
  // A customer's own page: orders, deliveries, invoices and payments in one answer. Admins only.
  registerCustomerHistoryRoutes(app, { isAuthenticated, isAdmin });
  // Retail orders on a delivery day (owner, 2026-12-22): the lists and the add, change and take off.
  registerRetailDeliveryRoutes(app, { isAuthenticated, isStaffOrAdmin });
  registerDriveExportRoutes(app, { isAuthenticated, isSuperAdmin });

  const httpServer = createServer(app);

  return httpServer;
}
