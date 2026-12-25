import { sql } from "drizzle-orm";
import { pgTable, text, varchar, integer, decimal, timestamp, date, boolean, index, jsonb, unique, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { MAX_WASTE_RATE } from "./material-waste";

// Session storage table (managed by connect-pg-simple)
// Note: connect-pg-simple creates and manages this table automatically
// We define it here for type safety but let connect-pg-simple handle the actual creation
export const sessions = pgTable("sessions", {
  sid: varchar("sid").primaryKey(),
  sess: jsonb("sess").notNull(),
  expire: timestamp("expire").notNull(),
});

// User storage table
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  username: varchar("username").notNull().unique(),
  password: text("password"),
  email: varchar("email"),
  phoneNumber: varchar("phone_number"),
  firstName: varchar("first_name"),
  lastName: varchar("last_name"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  zipCode: text("zip_code"),
  role: text("role").notNull().default('user'), // 'user', 'wholesale_customer', 'staff', 'admin', 'super_admin'
  isAdmin: boolean("is_admin").notNull().default(false),
  stripeCustomerId: text("stripe_customer_id"),
  wholesaleCustomerId: varchar("wholesale_customer_id"), // Links wholesale users to their business
  profileImageUrl: text("profile_image_url"),
  // When the migration/welcome email went out — bulk send targets NULLs only, so it
  // can be re-run safely and never double-emails anyone.
  welcomeSentAt: timestamp("welcome_sent_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  deletedAt: timestamp("deleted_at"),
});

// Verification codes for SMS authentication
export const verificationCodes = pgTable("verification_codes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  phoneNumber: varchar("phone_number").notNull(),
  code: varchar("code", { length: 6 }).notNull(),
  purpose: text("purpose").notNull().default('registration'), // 'registration' | 'login'
  expiresAt: timestamp("expires_at").notNull(),
  verified: boolean("verified").notNull().default(false),
  consumedAt: timestamp("consumed_at"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

// Password reset tokens
export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  token: varchar("token", { length: 64 }).notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").notNull().default(false),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Email verification codes for passwordless email login
export const emailVerificationCodes = pgTable("email_verification_codes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: varchar("email").notNull(),
  code: varchar("code", { length: 6 }).notNull(),
  purpose: text("purpose").notNull().default('login'), // 'login' | 'registration'  
  wholesaleCustomerId: varchar("wholesale_customer_id"), // Link to wholesale customer for wholesale auth
  // Magic-link token: a high-entropy alternative to typing the 6-digit code. Same row,
  // same expiry, same single-use consumption — the link and the code are two ways to
  // redeem one issued credential, so redeeming either retires both.
  loginToken: varchar("login_token"),
  // Store-first ordering: delivery location picked before sign-in; preselected on the
  // order page after the link/code is redeemed.
  claimLocationId: varchar("claim_location_id"),
  expiresAt: timestamp("expires_at").notNull(),
  verified: boolean("verified").notNull().default(false),
  consumedAt: timestamp("consumed_at"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

// Site settings for global configuration
export const siteSettings = pgTable("site_settings", {
  key: varchar("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// OLD SCHEMA - Keep for backwards compatibility during migration
// Product Types - represents product categories with pricing (e.g., "Mixed Case - 12 bottles")
export const productTypes = pgTable("product_types", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  description: text("description").notNull(),
  retailPrice: decimal("retail_price", { precision: 10, scale: 2 }).notNull(),
  wholesalePrice: decimal("wholesale_price", { precision: 10, scale: 2 }).notNull(),
  unitType: text("unit_type").notNull().default('case'), // 'case', '1/6-barrel', '1/2-barrel'
  isActive: boolean("is_active").notNull().default(true),
});

// Products - represents individual flavors (linked to a product type for pricing)
export const products = pgTable("products", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  productTypeId: varchar("product_type_id").notNull().references(() => productTypes.id),
  name: text("name").notNull(), // Flavor name (e.g., "Bonfire", "Evergreen")
  description: text("description").notNull(),
  flavor: text("flavor").notNull(), // Flavor description (e.g., "warm spiced", "matcha")
  ingredients: text("ingredients").array().notNull(),
  imageUrl: text("image_url").notNull(),
  imageUrls: text("image_urls").array().notNull().default(sql`ARRAY[]::text[]`),
  inStock: boolean("in_stock").notNull().default(true),
  isActive: boolean("is_active").notNull().default(true),
  stockQuantity: integer("stock_quantity").notNull().default(0),
  lowStockThreshold: integer("low_stock_threshold").notNull().default(50),
  // Structured identity: (flavor, container) is how order lines and recipes resolve to a
  // finished-goods product. Containers: 'bottle-case' | 'can-case' | 'keg-sixth'.
  flavorId: varchar("flavor_id").references(() => flavors.id),
  container: text("container"),
});

export const inventoryAdjustments = pgTable("inventory_adjustments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  productId: varchar("product_id").notNull().references(() => products.id),
  quantity: integer("quantity").notNull(), // Can be positive (production) or negative (fulfillment)
  reason: text("reason").notNull(), // 'production', 'fulfillment', 'manual', 'correction'
  staffUserId: varchar("staff_user_id").references(() => users.id),
  orderId: varchar("order_id"), // For fulfillment tracking (retail or wholesale)
  orderType: text("order_type"), // 'retail' or 'wholesale'
  batchMetadata: text("batch_metadata"), // JSON string for production batch info
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// NEW SCHEMA - Parallel tables for new flavor-centric approach
// Flavors - Master table for all kombucha flavors (shared between retail and wholesale)
export const flavors = pgTable("flavors", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(), // e.g., "Bonfire", "Evergreen", "Ginger Lemon"
  description: text("description").notNull(),
  flavorProfile: text("flavor_profile").notNull(), // e.g., "warm spiced", "matcha green tea"
  ingredients: text("ingredients").array().notNull(),
  primaryImageUrl: text("primary_image_url"), // Main product photo (uploaded via object storage)
  secondaryImageUrl: text("secondary_image_url"), // Optional additional photo
  isActive: boolean("is_active").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
});

// Retail Products - Each flavor+unit combination sold to retail customers
// Now supports both single-flavor and multi-flavor products (e.g., variety packs)
export const retailProducts = pgTable("retail_products", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  productType: text("product_type").notNull().default('single-flavor'), // 'single-flavor' | 'multi-flavor'
  productName: text("product_name"), // For multi-flavor products, e.g., "Variety Pack"
  flavorId: varchar("flavor_id").references(() => flavors.id), // Nullable for multi-flavor products
  unitType: text("unit_type").notNull(), // 'case', '1/6-barrel', '1/2-barrel'
  unitDescription: text("unit_description").notNull(), // e.g., "12 bottles", "5.16 gallons"
  price: decimal("price", { precision: 10, scale: 2 }).notNull(),
  deposit: decimal("deposit", { precision: 10, scale: 2 }).notNull().default('0.00'), // Refundable deposit (e.g., $75 for keg)
  subscriptionDiscount: decimal("subscription_discount", { precision: 5, scale: 2 }).notNull().default('10.00'), // Percentage discount for subscriptions (e.g., 10.00 = 10%)
  productImageUrl: text("product_image_url"), // For multi-flavor products (uploaded via object storage)
  // Split case (owner, 2026-09-02): the customer picks TWO flavors and gets half the
  // case of each (6+6 on a 12-bottle case). Only meaningful on multi-flavor products.
  allowSplit: boolean("allow_split").notNull().default(false),
  // Shop merchandising (owner, 2026-09-03): render one shop card per flavor for this
  // multi-flavor product — the flavor wall — instead of a single card with a dropdown.
  displayPerFlavor: boolean("display_per_flavor").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
  // Finished-goods product whose stock this draws down when an order is fulfilled.
  // Nullable on purpose: kegs have no finished-goods counterpart, so they decrement
  // nothing. Without this link, v2 orders never touched stock at all.
  finishedProductId: varchar("finished_product_id").references(() => products.id),
  // The physical unit this sells (owner, 2026-09-05) — same vocabulary as
  // products.container and wholesale_unit_types.container ('bottle-case',
  // 'keg-sixth', …). THE canonical link between retail and wholesale units: matching
  // containers share one prep-grid table, and stock resolves by (flavor, container).
  container: text("container"),
  // Shipping (owner, 2026-10-05): cans per unit and the weight of one full can,
  // so a cart packs into shipping_boxes and rates by weight. Null cans = not
  // shippable (kegs), and a cart holding one is pickup-only.
  cansPerUnit: integer("cans_per_unit"),
  canWeightOz: decimal("can_weight_oz", { precision: 6, scale: 2 }),
});

// Shipping boxes (owner, 2026-10-05): the insulated shippers retail orders pack
// into. Dimensions and tare drive the carrier rate; the packaging fee is the
// owner's add-on for the box, liner and ice packs, charged per box on top of
// the carrier rate. Edited on /admin/shipping, never hardcoded.
export const shippingBoxes = pgTable("shipping_boxes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(), // e.g. "12-can shipper"
  canCapacity: integer("can_capacity").notNull(),
  lengthIn: decimal("length_in", { precision: 6, scale: 2 }).notNull(),
  widthIn: decimal("width_in", { precision: 6, scale: 2 }).notNull(),
  heightIn: decimal("height_in", { precision: 6, scale: 2 }).notNull(),
  tareWeightOz: decimal("tare_weight_oz", { precision: 7, scale: 2 }).notNull().default('0'), // box + liner, empty
  icePackCount: integer("ice_pack_count").notNull().default(0),
  icePackWeightOz: decimal("ice_pack_weight_oz", { precision: 6, scale: 2 }).notNull().default('0'), // each
  packagingFeeCents: integer("packaging_fee_cents").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdateFn(() => new Date()),
});

// Retail Product Flavors - Junction table for multi-flavor products
export const retailProductFlavors = pgTable("retail_product_flavors", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  retailProductId: varchar("retail_product_id").notNull().references(() => retailProducts.id, { onDelete: 'cascade' }),
  flavorId: varchar("flavor_id").notNull().references(() => flavors.id, { onDelete: 'cascade' }),
}, (table) => ({
  uniqueProductFlavor: unique().on(table.retailProductId, table.flavorId),
}));

// Wholesale Unit Types - Defines wholesale unit types with default pricing
export const wholesaleUnitTypes = pgTable("wholesale_unit_types", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(), // e.g., "Case", "1/6 Barrel Keg", "1/2 Barrel Keg"
  unitType: text("unit_type").notNull().unique(), // 'case', '1/6-barrel', '1/2-barrel'
  // Which physical package this sells — resolves order lines to finished-goods stock by
  // (flavor, container). Same vocabulary as products.container.
  container: text("container"),
  description: text("description").notNull(), // e.g., "12 bottles per case"
  defaultPrice: decimal("default_price", { precision: 10, scale: 2 }).notNull(),
  // Orderable now, deliverable from this date (owner, 2026-09-08, for the cans
  // launch): customer pickers show "available <date>" until it passes, then the
  // note disappears on its own. Null = available now.
  availableFrom: timestamp("available_from"),
  isActive: boolean("is_active").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
});

// Wholesale Unit Type Flavors - Junction table: which flavors are available for each unit type
export const wholesaleUnitTypeFlavors = pgTable("wholesale_unit_type_flavors", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  unitTypeId: varchar("unit_type_id").notNull().references(() => wholesaleUnitTypes.id, { onDelete: 'cascade' }),
  flavorId: varchar("flavor_id").notNull().references(() => flavors.id, { onDelete: 'cascade' }),
}, (table) => ({
  uniqueUnitTypeFlavor: unique().on(table.unitTypeId, table.flavorId),
}));

// Wholesale Customer Pricing - Custom pricing per customer and unit type
export const wholesaleCustomerPricing = pgTable("wholesale_customer_pricing", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  customerId: varchar("customer_id").notNull().references(() => wholesaleCustomers.id, { onDelete: 'cascade' }),
  unitTypeId: varchar("unit_type_id").notNull().references(() => wholesaleUnitTypes.id, { onDelete: 'cascade' }),
  customPrice: decimal("custom_price", { precision: 10, scale: 2 }).notNull(),
}, (table) => ({
  uniqueCustomerUnitType: unique().on(table.customerId, table.unitTypeId),
}));

// Wholesale Location Pricing (owner, 2026-09-09) - per-LOCATION overrides for
// multi-location customers. Resolution order everywhere an order is priced:
// location price -> customer price -> unit list price.
export const wholesaleLocationPricing = pgTable("wholesale_location_pricing", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  locationId: varchar("location_id").notNull().references(() => wholesaleLocations.id, { onDelete: 'cascade' }),
  unitTypeId: varchar("unit_type_id").notNull().references(() => wholesaleUnitTypes.id, { onDelete: 'cascade' }),
  customPrice: decimal("custom_price", { precision: 10, scale: 2 }).notNull(),
}, (table) => ({
  uniqueLocationUnitType: unique().on(table.locationId, table.unitTypeId),
}));

// NEW SCHEMA - Retail Cart Items (references retailProducts)
export const retailCartItems = pgTable("retail_cart_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sessionId: text("session_id").notNull(),
  retailProductId: varchar("retail_product_id").notNull().references(() => retailProducts.id),
  selectedFlavorId: varchar("selected_flavor_id").references(() => flavors.id), // For multi-flavor products, tracks which flavor customer selected
  // Second flavor for split-case products (allowSplit): the case is half selectedFlavorId,
  // half this. Null for everything else.
  splitFlavorId: varchar("split_flavor_id").references(() => flavors.id),
  quantity: integer("quantity").notNull().default(1),
  isSubscription: boolean("is_subscription").notNull().default(false),
  subscriptionFrequency: text("subscription_frequency"), // 'weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', or 'every-8-weeks'
});

// NEW SCHEMA - Retail Order Items V2 (references retailProducts)
export const retailOrderItemsV2 = pgTable("retail_order_items_v2", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => retailOrders.id),
  retailProductId: varchar("retail_product_id").notNull().references(() => retailProducts.id),
  selectedFlavorId: varchar("selected_flavor_id").references(() => flavors.id), // For multi-flavor products, tracks which flavor customer selected
  quantity: integer("quantity").notNull(),
  unitPrice: decimal("unit_price", { precision: 10, scale: 2 }).notNull(),
  // Per-unit deposit AS CHARGED when the line was created (kegs). Recalculating
  // an edited order uses this, not today's catalogue figure, so a flavor swap
  // can't change what the customer owes (reviewer, 2026-09-14). Null on rows
  // from before the column: the catalogue figure stands in.
  depositEach: decimal("deposit_each", { precision: 10, scale: 2 }),
  // Packing note, e.g. what goes in a mixed case ("6 HUM, 6 Mist"). Copied from the
  // subscription item on renewal orders; shown on the orders board.
  notes: text("notes"),
});

// Operational events (owner, 2026-09-15): the things that used to be one line in
// the Railway log — a dropped spam message, a receipt with nowhere to go, a
// campaign that gave up, a refund left pending, a webhook failure, a billing
// run — recorded here so super admins can see them on a page, get the alerts
// by email at once, and the rest in a daily digest. Never read by customers.
export const opsEvents = pgTable("ops_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // 'info' (worth knowing), 'warn' (look when you can), 'alert' (emailed at once)
  severity: text("severity").notNull(),
  // Dotted kind, e.g. 'contact.spam_dropped', 'campaign.stalled', 'refund.failed'
  kind: text("kind").notNull(),
  message: text("message").notNull(),
  detail: jsonb("detail"),
  // What it concerns, when it concerns one thing: 'order' | 'campaign' | 'lead' …
  refType: text("ref_type"),
  refId: text("ref_id"),
  acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
  acknowledgedByUserId: varchar("acknowledged_by_user_id").references(() => users.id),
});

// Every Stripe refund issued against a retail order, recorded BEFORE the Stripe
// call with the idempotency key it will use. A refund that reached Stripe but
// whose bookkeeping failed stays 'pending' and is reconciled (same key = same
// refund) before any new refund is allowed on that order (reviewer, 2026-09-14).
export const retailOrderRefunds = pgTable("retail_order_refunds", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => retailOrders.id),
  kind: text("kind").notNull(), // 'overpayment' | 'deposit' | 'stripe' (made in Stripe, outside the app) | 'cash' (a keg deposit handed back outside Stripe: no refund, always 'done'; server/keg-deposits.ts) | 'cancellation' (the refund made by cancelling an order: 'done' once Stripe accepts it, 'failed' if Stripe fails it, never pending; server/refund-failures.ts) | 'paid_back' (a cancelled order's money recorded as paid back to the customer outside Stripe: no refund, always 'done'; server/cancelled-order-money.ts) | 'overpayment_paid_back' (the same for what an order that isn't cancelled shows as overpaid)
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  stripeRefundId: text("stripe_refund_id"),
  // 'pending' | 'done' | 'failed': Stripe turned it down, or accepted it and failed it later.
  // A 'deposit' or 'overpayment' that failed later carries its Stripe refund id, and the order
  // was put back as it stood before the refund (server/refund-failures.ts).
  // 'unconfirmed', on a 'cancellation' row with no refund id: the refund was asked for as the
  // order was cancelled and its fate isn't on the record yet. The order is held as it is
  // until it is, and the row then comes off (server/cancel-money-lock.ts).
  status: text("status").notNull().default('pending'),
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

// A retail order placed by staff and charged to the customer's card on file (owner,
// 2026-12-03: "We want to be able to place it on their behalf and have it charge").
// One row per attempt, written BEFORE Stripe is asked, holding the order exactly as
// it will be created; the order row itself is made only once the charge has
// succeeded. The id is made up by the staff page and is the stem of the Stripe
// idempotency key, so asking again about an attempt can never charge twice. See
// server/staff-order-charge.ts; table from scripts/migrate-staff-order-charges.sql.
export const retailStaffCharges = pgTable("retail_staff_charges", {
  id: varchar("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  staffUserId: varchar("staff_user_id").references(() => users.id),
  stripeCustomerId: text("stripe_customer_id").notNull(),
  stripePaymentMethodId: text("stripe_payment_method_id").notNull(),
  cardLabel: text("card_label").notNull(), // as staff saw it: "Visa ···· 4242"
  amountCents: integer("amount_cents").notNull(),
  snapshot: jsonb("snapshot").notNull(), // StaffOrderSnapshot: lines as priced, totals, pickup day, notes
  // 'pending' (asked, no answer recorded yet) | 'succeeded' | 'failed' (certain:
  // nothing was charged) | 'uncertain' (Stripe gave no answer; ask again, same id)
  status: text("status").notNull().default('pending'),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  orderId: varchar("order_id").references((): AnyPgColumn => retailOrders.id),
  failure: text("failure"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  byUser: index("retail_staff_charges_user_idx").on(table.userId, table.createdAt),
  // One charge open per customer: a second, while the first's outcome isn't known,
  // could charge the card twice for one order (review, 2026-12-03).
  oneOpenPerUser: uniqueIndex("retail_staff_charges_one_open_per_user").on(table.userId).where(sql`${table.status} IN ('pending', 'uncertain')`),
}));
export type RetailStaffCharge = typeof retailStaffCharges.$inferSelect;

// NEW SCHEMA - Retail Subscriptions V2 (references retailProducts)
export const retailSubscriptions = pgTable("retail_subscriptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  customerName: text("customer_name").notNull(),
  customerEmail: text("customer_email").notNull(),
  customerPhone: text("customer_phone").notNull(),
  subscriptionFrequency: text("subscription_frequency").notNull(), // 'weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', or 'every-8-weeks'
  stripeSubscriptionId: text("stripe_subscription_id"),
  stripeCheckoutSessionId: text("stripe_checkout_session_id").unique(),
  stripeCustomerId: text("stripe_customer_id"),
  stripePaymentMethodId: text("stripe_payment_method_id"),
  status: text("status").notNull().default('active'), // 'active', 'paused', 'cancelled'
  billingType: text("billing_type").notNull().default('stripe_managed'), // 'stripe_managed' or 'local_managed'
  billingStatus: text("billing_status").notNull().default('active'), // 'active', 'awaiting_auth', 'awaiting_confirmation', 'retrying'
  nextChargeAt: timestamp("next_charge_at"),
  retryCount: integer("retry_count").notNull().default(0),
  lastPaymentIntentId: text("last_payment_intent_id"),
  lastRefundId: text("last_refund_id"),
  lastRefundedAt: timestamp("last_refunded_at"),
  processingLock: boolean("processing_lock").notNull().default(false),
  // When the lock was taken. Lets billing tell a genuinely in-flight charge from one
  // stranded by a crash, so stale locks are reclaimed instead of silently excluding
  // the subscription from billing forever.
  processingLockedAt: timestamp("processing_locked_at"),
  startDate: timestamp("start_date").notNull().defaultNow(),
  nextDeliveryDate: timestamp("next_delivery_date"),
  cancelledAt: timestamp("cancelled_at"),
  // The coupon code the FIRST order was charged with (owner, 2026-12-07), kept so a retried
  // signup charges the same amount and the first order records it. Renewals never use it.
  firstCouponId: varchar("first_coupon_id").references((): AnyPgColumn => retailCoupons.id),
  firstCouponCode: text("first_coupon_code"),
  firstCouponKind: text("first_coupon_kind"),
  firstCouponValue: decimal("first_coupon_value", { precision: 10, scale: 2 }),
  firstCouponProductIds: text("first_coupon_product_ids").array(),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdateFn(() => new Date()),
});

// NEW SCHEMA - Retail Subscription Items V2 (junction table)
export const retailSubscriptionItems = pgTable("retail_subscription_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  subscriptionId: varchar("subscription_id").notNull().references(() => retailSubscriptions.id, { onDelete: 'cascade' }),
  retailProductId: varchar("retail_product_id").notNull().references(() => retailProducts.id),
  selectedFlavorId: varchar("selected_flavor_id").references(() => flavors.id), // For multi-flavor products, tracks which flavor customer selected
  quantity: integer("quantity").notNull().default(1),
  // Price (already discounted) agreed at signup. Renewals bill THIS, not the current
  // catalogue price — otherwise an admin editing a product silently re-prices every
  // existing subscriber's next charge with no notice. Nullable for rows created
  // before this column existed; billing falls back to the live price when null.
  unitPriceAtSignup: decimal("unit_price_at_signup", { precision: 10, scale: 2 }),
  // Standing packing note for this item — what goes in a mixed case. Copied onto
  // every order this subscription generates.
  notes: text("notes"),
});

export const subscriptionPlans = pgTable("subscription_plans", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  frequency: text("frequency").notNull(), // 'weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', or 'every-8-weeks'
  bottleCount: integer("bottle_count").notNull(),
  price: decimal("price", { precision: 10, scale: 2 }).notNull(),
  savings: text("savings"),
  benefits: text("benefits").array().notNull(),
  stripePriceId: text("stripe_price_id"),
});

export const cartItems = pgTable("cart_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sessionId: text("session_id").notNull(),
  productId: varchar("product_id").notNull().references(() => products.id),
  quantity: integer("quantity").notNull().default(1),
  isSubscription: boolean("is_subscription").notNull().default(false),
  subscriptionFrequency: text("subscription_frequency"), // 'weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', or 'every-8-weeks'
});

export const subscriptions = pgTable("subscriptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  customerName: text("customer_name").notNull(),
  customerEmail: text("customer_email").notNull(),
  customerPhone: text("customer_phone").notNull(),
  planId: varchar("plan_id").references(() => subscriptionPlans.id),
  productId: varchar("product_id").references(() => products.id),
  subscriptionFrequency: text("subscription_frequency"), // 'weekly', 'bi-weekly', 'every-4-weeks', 'every-6-weeks', or 'every-8-weeks'
  stripeSubscriptionId: text("stripe_subscription_id"),
  stripeCheckoutSessionId: text("stripe_checkout_session_id").unique(), // For idempotency
  stripeCustomerId: text("stripe_customer_id"),
  stripePaymentMethodId: text("stripe_payment_method_id"), // For local subscription management
  status: text("status").notNull().default('active'), // 'active', 'paused', 'cancelled'
  billingType: text("billing_type").notNull().default('stripe_managed'), // 'stripe_managed' or 'local_managed'
  billingStatus: text("billing_status").notNull().default('active'), // 'active', 'awaiting_auth', 'awaiting_confirmation', 'retrying'
  nextChargeAt: timestamp("next_charge_at"), // When to charge next (for local_managed)
  retryCount: integer("retry_count").notNull().default(0), // Payment retry attempts
  lastPaymentIntentId: text("last_payment_intent_id"), // Track last charge attempt
  lastRefundId: text("last_refund_id"), // Track last refund for failed fulfillment
  lastRefundedAt: timestamp("last_refunded_at"), // When we refunded lastPaymentIntentId
  processingLock: boolean("processing_lock").notNull().default(false), // Prevent concurrent processing
  startDate: timestamp("start_date").notNull().defaultNow(),
  nextDeliveryDate: timestamp("next_delivery_date"),
  cancelledAt: timestamp("cancelled_at"),
});

export const subscriptionItems = pgTable("subscription_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  subscriptionId: varchar("subscription_id").notNull().references(() => subscriptions.id, { onDelete: 'cascade' }),
  productId: varchar("product_id").notNull().references(() => products.id),
  quantity: integer("quantity").notNull().default(1),
});

export const wholesaleCustomers = pgTable("wholesale_customers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  businessName: text("business_name").notNull(),
  contactName: text("contact_name").notNull(),
  email: text("email").notNull().unique(), // Primary contact email (kept for backwards compatibility)
  emails: text("emails").array().notNull().default(sql`ARRAY[]::text[]`), // All authorized email addresses
  phone: text("phone").notNull(),
  // Two independent payment-method switches (owner decision 2026-08-30): ACH bank
  // transfer (on by default) and credit card (OFF by default — owner decision
  // 2026-08-31: ACH-only is the starting point; card gets enabled per account on
  // purpose, since the ~3% fee is real money on big invoices). Both off = no online
  // payment at all (invoice-only terms / credit hold). Column name kept from when it
  // meant "online payment at all" — it now specifically means ACH.
  allowOnlinePayment: boolean("allow_online_payment").notNull().default(true),
  allowCardPayment: boolean("allow_card_payment").notNull().default(false),
  // Overdue invoice reminder emails for this account (owner, 2026-10-07); off
  // for accounts handled in person.
  paymentReminders: boolean("payment_reminders").notNull().default(true),
  // Stripe customer for this business, created lazily at first invoice checkout so
  // Stripe can remember their bank account/card and re-offer it one-click on the
  // next invoice (entering ACH details every time was the pain point).
  stripeCustomerId: text("stripe_customer_id"),
});

export const wholesaleLocations = pgTable("wholesale_locations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  customerId: varchar("customer_id").notNull().references(() => wholesaleCustomers.id, { onDelete: 'cascade' }),
  locationName: text("location_name").notNull(), // e.g., "Main Store", "Downtown Location", "Warehouse"
  address: text("address").notNull(),
  city: text("city").notNull(),
  state: text("state").notNull().default('WA'),
  zipCode: text("zip_code").notNull(),
  contactName: text("contact_name"),
  contactPhone: text("contact_phone"),
  // Invoices go to the store when set (e.g. each Evergreens location bills its own
  // inbox); the account email is the fallback.
  contactEmail: text("contact_email"),
  deliveryInstructions: text("delivery_instructions"),
  // Our own notes for the driver (owner, 2026-09-22): staff-written, shown in
  // Driver Mode next to the customer's instructions, never sent to the customer.
  driverNotes: text("driver_notes"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  // Geocoding cache
  latitude: decimal("latitude", { precision: 10, scale: 7 }),
  longitude: decimal("longitude", { precision: 10, scale: 7 }),
  geocodedAt: timestamp("geocoded_at"),
});

// Custom delivery stops (non-order stops like supply pickups, etc.)
export const deliveryStops = pgTable("delivery_stops", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(), // e.g., "Supplier Pickup", "Bank Deposit"
  address: text("address").notNull(),
  city: text("city").notNull(),
  state: text("state").notNull().default('WA'),
  zipCode: text("zip_code").notNull(),
  notes: text("notes"),
  latitude: decimal("latitude", { precision: 10, scale: 7 }),
  longitude: decimal("longitude", { precision: 10, scale: 7 }),
  geocodedAt: timestamp("geocoded_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
});

// Delivery routes - stores optimized routes for a given date
export const deliveryRoutes = pgTable("delivery_routes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  routeDate: timestamp("route_date").notNull(), // The delivery date this route is for
  totalDistanceMeters: integer("total_distance_meters"),
  totalDurationSeconds: integer("total_duration_seconds"),
  optimizedStops: text("optimized_stops").notNull(), // JSON array of ordered stops with details
  // Route endpoints (owner, 2026-09-03): null = the brewery. Persisted so reverse,
  // reorder, and the packet all agree on where the drive begins and ends.
  startLabel: text("start_label"),
  startLatitude: decimal("start_latitude", { precision: 10, scale: 7 }),
  startLongitude: decimal("start_longitude", { precision: 10, scale: 7 }),
  endLabel: text("end_label"),
  endLatitude: decimal("end_latitude", { precision: 10, scale: 7 }),
  endLongitude: decimal("end_longitude", { precision: 10, scale: 7 }),
  generatedAt: timestamp("generated_at").notNull().defaultNow(),
  generatedByUserId: varchar("generated_by_user_id").references(() => users.id),
});

// Route stops for a specific route (links orders and custom stops to a route)
export const deliveryRouteStops = pgTable("delivery_route_stops", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  routeId: varchar("route_id").notNull().references(() => deliveryRoutes.id, { onDelete: 'cascade' }),
  stopOrder: integer("stop_order").notNull(), // Order in the route (1-indexed)
  stopType: text("stop_type").notNull(), // 'order', 'custom', 'visit' (a sales call on a lead) or 'retail' (a retail order on a delivery day: no id column here, its id is in the route's optimized_stops)
  wholesaleOrderId: varchar("wholesale_order_id").references(() => wholesaleOrders.id),
  deliveryStopId: varchar("delivery_stop_id").references(() => deliveryStops.id),
  leadId: varchar("lead_id").references(() => leads.id, { onDelete: 'cascade' }),
  arrivalEstimate: timestamp("arrival_estimate"),
  distanceFromPrevious: integer("distance_from_previous"), // meters
  durationFromPrevious: integer("duration_from_previous"), // seconds
});

// Coupon codes for one-time retail orders (owner, 2026-12-07; scripts/migrate-retail-coupons.sql,
// rules in shared/retail-coupons.ts). `value` is a percent for 'percent', dollars for 'amount'.
// Dates are calendar days in the shop's zone; a code is used by the orders that carry its id.
export const retailCoupons = pgTable("retail_coupons", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  code: text("code").notNull().unique(),
  kind: text("kind").notNull(), // 'percent' | 'amount'
  value: decimal("value", { precision: 10, scale: 2 }).notNull(),
  isActive: boolean("is_active").notNull().default(true),
  startsOn: date("starts_on", { mode: "string" }),
  endsOn: date("ends_on", { mode: "string" }),
  maxUses: integer("max_uses"),
  oncePerCustomer: boolean("once_per_customer").notNull().default(false),
  minSubtotal: decimal("min_subtotal", { precision: 10, scale: 2 }),
  note: text("note"),
  // The retail products it takes money off; null = all of them (owner, 2026-12-07).
  productIds: text("product_ids").array(),
  // Where it works: one-time orders, a new subscription's first order, or both.
  forOneTime: boolean("for_one_time").notNull().default(true),
  forFirstSubscription: boolean("for_first_subscription").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export type RetailCoupon = typeof retailCoupons.$inferSelect;

export const retailCheckoutSessions = pgTable("retail_checkout_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sessionId: text("session_id").notNull(),
  paymentIntentId: text("payment_intent_id"),
  customerName: text("customer_name").notNull(),
  customerEmail: text("customer_email").notNull(),
  customerPhone: text("customer_phone").notNull(),
  userId: varchar("user_id").references(() => users.id),
  taxMode: text("tax_mode").notNull().default('exclusive'), // 'exclusive', 'inclusive', 'none'
  taxRateBps: integer("tax_rate_bps").notNull().default(1035), // 10.35% = 1035 basis points
  taxAmountCents: integer("tax_amount_cents").notNull().default(0),
  isTaxExempt: boolean("is_tax_exempt").notNull().default(false),
  notes: text("notes"), // Customer flavor notes for mixed cases
  // Shipping (owner, 2026-10-05). The quote is computed server-side when the
  // customer submits their info, stored here, and the payment intent amount is
  // raised to match — the webhook verifies against THESE figures, never the client's.
  fulfillmentMethod: text("fulfillment_method").notNull().default('pickup'), // 'pickup' | 'ship'
  shipName: text("ship_name"),
  shipAddress1: text("ship_address1"),
  shipAddress2: text("ship_address2"),
  shipCity: text("ship_city"),
  shipState: text("ship_state"),
  shipZip: text("ship_zip"),
  shipPhone: text("ship_phone"),
  shippingCents: integer("shipping_cents").notNull().default(0), // carrier + packaging, as charged
  shippingQuote: jsonb("shipping_quote"), // ShippingQuote: boxes, rate ids, breakdown
  shipDate: timestamp("ship_date"),
  stripeTaxCalculationId: text("stripe_tax_calculation_id"),
  // Which checkout ATTEMPT (one load of the cart checkout page) wrote this. The page
  // sends the same id with every PaymentIntent it creates and with the customer
  // details, so a paid intent this row doesn't name can still be matched to its own
  // checkout, never to a later one in the same browser session (reviewer, 2026-10-22).
  attemptId: varchar("attempt_id"),
  // The coupon code the customer applied, as it priced the intent (owner, 2026-12-07). The
  // webhook works the discount out again from the kind and value against the paid cart.
  couponId: varchar("coupon_id"),
  couponCode: text("coupon_code"),
  couponKind: text("coupon_kind"),
  couponValue: decimal("coupon_value", { precision: 10, scale: 2 }),
  couponProductIds: text("coupon_product_ids").array(),
  discountCents: integer("discount_cents").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const retailOrders = pgTable("retail_orders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderNumber: text("order_number").notNull().unique(),
  userId: varchar("user_id").references(() => users.id),
  customerName: text("customer_name").notNull(),
  customerEmail: text("customer_email").notNull(),
  customerPhone: text("customer_phone").notNull(),
  orderDate: timestamp("order_date").notNull().defaultNow(),
  // The scheduled day: the pickup day, or for a shipped order the Monday it
  // ships. One column so the board, backlog and week bucketing treat both alike.
  pickupDate: timestamp("pickup_date"),
  // 'pending' | 'ready_for_pickup' | 'fulfilled' | 'cancelled' for pickups;
  // shipped orders go 'pending' | 'packed' | 'fulfilled' (= label bought, shipped).
  // 'fulfilled' is the one terminal state that deducts stock, for both.
  status: text("status").notNull().default('pending'),
  subtotal: decimal("subtotal", { precision: 10, scale: 2 }).notNull(),
  taxAmount: decimal("tax_amount", { precision: 10, scale: 2 }).notNull().default('0'),
  depositAmount: decimal("deposit_amount", { precision: 10, scale: 2 }).notNull().default('0'), // Refundable deposit (not subject to tax)
  totalAmount: decimal("total_amount", { precision: 10, scale: 2 }).notNull(),
  // Shipping (owner, 2026-10-05): cans only, insulated shippers, ships Mondays.
  // 'delivery' (owner, 2026-12-22): the brewery drives the order to the customer on a
  // delivery day (shared/retail-delivery.ts). Its address is in the ship-to columns, its
  // day in pickup_date and the rest (driver notes, map pin) in shipping_quote.
  fulfillmentMethod: text("fulfillment_method").notNull().default('pickup'), // 'pickup' | 'ship' | 'delivery'
  shipName: text("ship_name"),
  shipAddress1: text("ship_address1"),
  shipAddress2: text("ship_address2"),
  shipCity: text("ship_city"),
  shipState: text("ship_state"),
  shipZip: text("ship_zip"),
  shipPhone: text("ship_phone"),
  shippingAmount: decimal("shipping_amount", { precision: 10, scale: 2 }).notNull().default('0'), // carrier + packaging, as charged
  shippingQuote: jsonb("shipping_quote"), // ShippingQuote frozen at checkout; a RetailDeliveryRecord on a 'delivery' order
  shippingLabels: jsonb("shipping_labels"), // ShippingLabel[] once bought: one per box
  shippedAt: timestamp("shipped_at"),
  deliveredAt: timestamp("delivered_at"),
  stripeTaxCalculationId: text("stripe_tax_calculation_id"),
  stripeTaxTransactionId: text("stripe_tax_transaction_id"),
  // What the customer has actually paid, net of refunds (owner, 2026-09-14:
  // editable orders). Null = never materialized: read it through
  // effectiveAmountPaid(), which infers "paid in full at the current total"
  // from the Stripe ids; the first edit pins the value before totals move.
  // Cancelling pins it too (2026-12-22): a cancelled order reads what it was
  // paid until a refund takes it off (server/cancelled-order-money.ts).
  amountPaid: decimal("amount_paid", { precision: 10, scale: 2 }),
  // A coupon code (owner, 2026-12-07; shared/retail-coupons.ts). `subtotal` stays at list
  // prices and `discountAmount` comes off it before tax; deposits and shipping are never
  // discounted. The code's kind and value are kept so an edit works the discount out again.
  couponId: varchar("coupon_id").references(() => retailCoupons.id),
  couponCode: text("coupon_code"),
  couponKind: text("coupon_kind"),
  couponValue: decimal("coupon_value", { precision: 10, scale: 2 }),
  // The products the code covered (null = all), so an edit takes it off the same lines.
  couponProductIds: text("coupon_product_ids").array(),
  discountAmount: decimal("discount_amount", { precision: 10, scale: 2 }).notNull().default('0'),
  stripePaymentIntentId: text("stripe_payment_intent_id").unique(),
  stripeCheckoutSessionId: text("stripe_checkout_session_id"),
  stripeInvoiceId: text("stripe_invoice_id").unique(),
  isSubscriptionOrder: boolean("is_subscription_order").notNull().default(false),
  depositRefundedAt: timestamp("deposit_refunded_at"), // When deposit was refunded
  depositRefundedByUserId: varchar("deposit_refunded_by_user_id").references(() => users.id), // Staff who processed refund
  fulfilledAt: timestamp("fulfilled_at"),
  fulfilledByUserId: varchar("fulfilled_by_user_id").references(() => users.id),
  notes: text("notes"),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdateFn(() => new Date()),
  deletedAt: timestamp("deleted_at"), // Soft delete - null means active
});

export const retailOrderItems = pgTable("retail_order_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => retailOrders.id),
  productId: varchar("product_id").notNull().references(() => products.id),
  quantity: integer("quantity").notNull(),
  unitPrice: decimal("unit_price", { precision: 10, scale: 2 }).notNull(),
});

export const wholesaleOrders = pgTable("wholesale_orders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  invoiceNumber: text("invoice_number").notNull().unique(),
  customerId: varchar("customer_id").notNull().references(() => wholesaleCustomers.id),
  locationId: varchar("location_id").references(() => wholesaleLocations.id), // Delivery location for this order
  // 'delivery' | 'pickup'. Explicit rather than inferring pickup from a null locationId —
  // null is already ambiguous (it also means "no address on file"), and the delivery report
  // and route optimizer must be able to exclude pickups so they never hit a driver's route.
  fulfillmentMethod: text("fulfillment_method").notNull().default('delivery'),
  // Which login placed it (customer-portal orders only; staff-entered and legacy rows are
  // null). Lets the per-store contact list show "last ordered" per person.
  placedByUserId: varchar("placed_by_user_id").references(() => users.id),
  orderDate: timestamp("order_date").notNull().defaultNow(),
  deliveryDate: timestamp("delivery_date"),
  status: text("status").notNull().default('pending'), // 'pending', 'packaged', 'delivered'
  totalAmount: decimal("total_amount", { precision: 10, scale: 2 }).notNull(),
  fulfilledAt: timestamp("fulfilled_at"),
  fulfilledByUserId: varchar("fulfilled_by_user_id").references(() => users.id),
  notes: text("notes"),
  // Email the orderer gave at submission — the confirmation goes here. Often differs
  // from the billing/primary contact (owner: floor staff order, office pays).
  contactEmail: text("contact_email"),
  // True only when that address was a DELIBERATE choice for this order (typed
  // on the guest form, or staff sent to something other than the rule's
  // default). Historical rows hold auto-filled login emails and must not act
  // as overrides (reviewer, 2026-09-14); routing follows the configured
  // location/account email unless this is set.
  contactEmailChosen: boolean("contact_email_chosen").notNull().default(false),
  // Customer's purchase-order number — optional, but some accounts require it on the
  // invoice before they'll pay it.
  poNumber: text("po_number"),
  // Invoice payment tracking
  dueDate: timestamp("due_date"), // Payment due date (default 30 days from order)
  paidAt: timestamp("paid_at"), // When payment SETTLED (money actually received)
  paidByUserId: varchar("paid_by_user_id").references(() => users.id), // Who marked it as paid (for manual marking)
  // ACH is not instant. The customer authorises a bank debit and the funds arrive ~4-5
  // business days later — and can still fail after that. This records the authorisation;
  // `paidAt` stays null until Stripe confirms settlement. Never treat this as paid.
  paymentInitiatedAt: timestamp("payment_initiated_at"),
  paymentFailedAt: timestamp("payment_failed_at"), // ACH debit returned (e.g. insufficient funds)
  stripePaymentIntentId: text("stripe_payment_intent_id"), // Links to Stripe payment
  invoiceSentAt: timestamp("invoice_sent_at"), // When invoice was emailed
  // Overdue reminders (owner, 2026-10-07): the days-overdue stage of the last
  // reminder emailed (0 = due today, then 7, 14, 21, …) and when. See
  // server/invoice-reminders.ts.
  paymentReminderStage: integer("payment_reminder_stage"),
  paymentReminderAt: timestamp("payment_reminder_at"),
  // The due date that stage counted from: a new due date starts the schedule over.
  paymentReminderDueDate: timestamp("payment_reminder_due_date"),
  // The open Stripe Checkout session for this invoice, reused by every pay link
  // click and the Pay button while it lasts, so two clicks can't leave two
  // payable sessions (review, 2026-10-07).
  checkoutSessionId: text("checkout_session_id"),
  updatedAt: timestamp("updated_at").defaultNow().$onUpdateFn(() => new Date()),
  deletedAt: timestamp("deleted_at"), // Soft delete - null means active
  // The table has one more column, deleted_by_user_id (who deleted the order; owner,
  // 2026-12-21; scripts/migrate-wholesale-order-deleted-by.sql). It is left undeclared on
  // purpose: every select of this table names every column declared here, so declaring it
  // would fail every read of wholesale orders on a database the migration hasn't reached.
  // server/wholesale-deleted-orders.ts reads and writes it in plain SQL and works either
  // side of the migration. Declare it here once no database is without it. Until then
  // `npm run db:push` takes it for a column to drop: answer no if it asks.
});

// Signed invoice adjustments (pallet fees, damage credits, negotiated discounts).
// Itemized rather than a single column so multiple fees coexist and each is auditable.
// wholesale_orders.totalAmount ALWAYS equals items subtotal + sum(adjustments) — it is
// recomputed server-side whenever an adjustment changes, never trusted from a client.
export const wholesaleOrderAdjustments = pgTable("wholesale_order_adjustments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => wholesaleOrders.id),
  label: text("label").notNull(), // e.g. 'Pallet fee', 'Damaged case credit'
  amount: decimal("amount", { precision: 10, scale: 2 }).notNull(), // signed: + fee, - credit
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const wholesaleOrderItems = pgTable("wholesale_order_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => wholesaleOrders.id),
  productId: varchar("product_id").references(() => products.id), // Made nullable for backward compatibility
  unitTypeId: varchar("unit_type_id").references(() => wholesaleUnitTypes.id),
  flavorId: varchar("flavor_id").references(() => flavors.id),
  quantity: integer("quantity").notNull(),
  unitPrice: decimal("unit_price", { precision: 10, scale: 2 }).notNull(),
});

export const wholesalePricing = pgTable("wholesale_pricing", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  customerId: varchar("customer_id").notNull().references(() => wholesaleCustomers.id),
  productTypeId: varchar("product_type_id").notNull().references(() => productTypes.id),
  customPrice: decimal("custom_price", { precision: 10, scale: 2 }).notNull(),
});

// Wave's "Income By Customer" report (owner, 2026-12-03: "Please store this in our
// database for integration into sales reports. We don't have the product mix, but it
// does have dollar amounts"). Wave did the invoicing until the app took it over on
// 2026-08-30, so sales from before then exist only here. One row is one customer
// line of one report, and a report is a date range: Wave gives a total for the range,
// with no dates and no products, so a row can be counted whole or left out, never
// split. Loaded by scripts/import-wave-income.mjs, which keeps reports from
// overlapping; table from scripts/migrate-wave-income.sql.
export const waveCustomerIncome = pgTable("wave_customer_income", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  // The report's date range, as calendar days.
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),
  // The last day any of the report's invoices can carry, when that is earlier than
  // the range's end: the 2026 report runs to the day it was exported, but Wave
  // issued nothing after 2026-08-30. Null means the range's own end.
  invoicedThrough: date("invoiced_through"),
  customerName: text("customer_name").notNull(), // as Wave names the customer
  // The app's customer, when the name matches one. Wave kept each store of a
  // multi-store account as its own customer ("Evergreens PDX Airport - OR03");
  // those lines carry the store too.
  customerId: varchar("customer_id").references(() => wholesaleCustomers.id, { onDelete: 'set null' }),
  locationId: varchar("location_id").references(() => wholesaleLocations.id, { onDelete: 'set null' }),
  invoiced: decimal("invoiced", { precision: 12, scale: 2 }).notNull(), // Wave's ALL INCOME: invoiced in the range
  paid: decimal("paid", { precision: 12, scale: 2 }).notNull(), // Wave's PAID INCOME: received in the range, earlier invoices included
  sourceFile: text("source_file").notNull(),
  importedAt: timestamp("imported_at").notNull().defaultNow(),
}, (table) => ({
  periodCustomer: unique("wave_customer_income_period_customer").on(table.periodStart, table.customerName),
}));
export type WaveCustomerIncome = typeof waveCustomerIncome.$inferSelect;

export const impersonationLogs = pgTable("impersonation_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  adminUserId: varchar("admin_user_id").notNull().references(() => users.id),
  impersonatedUserId: varchar("impersonated_user_id").notNull().references(() => users.id),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  startedAt: timestamp("started_at").notNull().defaultNow(),
  endedAt: timestamp("ended_at"),
}, (table) => ({
  activeImpersonationIdx: index("active_impersonation_idx").on(table.adminUserId).where(sql`${table.endedAt} IS NULL`),
}));

// CRM - Leads table for tracking potential customers
export const leads = pgTable("leads", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  businessName: text("business_name").notNull(),
  // Optional: a lead usually starts as a place, and the person comes later
  // (owner, 2026-10-07: "we don't usually have that at first").
  contactName: text("contact_name"),
  email: varchar("email"),
  phone: varchar("phone"),
  // The business's website, as typed (owner, 2026-10-07: "we can't add the
  // website in the edit modal"); the sheet falls back to a link in the notes.
  website: text("website"),
  priorityLevel: text("priority_level").notNull().default('medium'), // 'low', 'medium', 'high'
  status: text("status").notNull().default('new'), // 'new', 'contacted', 'qualified', 'proposal', 'negotiation', 'won', 'lost'
  notes: text("notes"),
  assignedToUserId: varchar("assigned_to_user_id").references(() => users.id),
  // Owner, 2026-09-29: "Sort by fields should be name and zip code. Also add a
  // filter for type (gym, coffee, restaurant, grocery)." One of LEAD_TYPES, or
  // none; a 5-digit zip (LEAD_ZIP_RE), or none.
  businessType: text("business_type"),
  zipCode: varchar("zip_code", { length: 10 }),
  // Street address and pin (owner, 2026-10-05: "tag it for a visit this week.
  // Then it flows as an option to add to the delivery route"): a visit is a
  // route stop, so a lead carries what a store location does.
  address: text("address"),
  city: text("city"),
  state: text("state").default('WA'),
  latitude: decimal("latitude", { precision: 10, scale: 7 }),
  longitude: decimal("longitude", { precision: 10, scale: 7 }),
  geocodedAt: timestamp("geocoded_at"),
  // The Monday of the week staff want this lead visited (shared/lead-visits.ts),
  // and when the driver marked it visited. A past week is simply no longer a tag.
  visitWeek: date("visit_week"),
  visitedAt: timestamp("visited_at"),
  // The touch point that visit wrote, so Undo takes back exactly that one. The
  // two tables reference each other, so this side names its column type to
  // keep TypeScript from chasing the cycle.
  visitTouchPointId: varchar("visit_touch_point_id").references((): AnyPgColumn => leadTouchPoints.id, { onDelete: 'set null' }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Distributor added 2026-10-05 (owner: "Need a lead type for Distributor").
export const LEAD_TYPES = ["gym", "coffee", "restaurant", "grocery", "distributor", "brewery"] as const;
export type LeadType = (typeof LEAD_TYPES)[number];
export const LEAD_TYPE_LABELS: Record<LeadType, string> = {
  gym: "Gym",
  coffee: "Coffee",
  restaurant: "Restaurant",
  grocery: "Grocery",
  distributor: "Distributor",
  brewery: "Brewery",
};
export const LEAD_ZIP_RE = /^\d{5}(-\d{4})?$/;
// The ZIP in what someone typed on a public form ("98107", " 98107-1234",
// "WA 98107"), or null when there isn't one.
export const leadZipFrom = (typed: string | null | undefined): string | null =>
  typed?.match(/\b\d{5}(?:-\d{4})?\b/)?.[0] ?? null;

// CRM - Lead touch points (interaction history)
export const leadTouchPoints = pgTable("lead_touch_points", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  leadId: varchar("lead_id").notNull().references(() => leads.id, { onDelete: 'cascade' }),
  type: text("type").notNull(), // 'email', 'phone_call', 'meeting', 'note', 'other'
  subject: text("subject").notNull(),
  notes: text("notes"),
  createdByUserId: varchar("created_by_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ==================== ACCOUNTING MODULE ====================

// Plaid Items - Connected bank accounts via Plaid
export const plaidItems = pgTable("plaid_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  accessToken: text("access_token").notNull(), // Encrypted Plaid access token
  itemId: text("item_id").notNull().unique(), // Plaid item ID
  institutionId: text("institution_id"),
  institutionName: text("institution_name"),
  status: text("status").default('good'), // 'good', 'error', 'pending'
  cursor: text("cursor"), // For cursor-based transaction sync
  lastSynced: timestamp("last_synced_at"), // Last successful sync (DB column is last_synced_at)
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Plaid Accounts - Individual bank accounts within a Plaid item
export const plaidAccounts = pgTable("plaid_accounts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  plaidItemId: varchar("plaid_item_id").notNull().references(() => plaidItems.id, { onDelete: 'cascade' }),
  accountId: text("account_id").notNull().unique(), // Plaid account ID
  name: text("name").notNull(),
  officialName: text("official_name"), // Bank's official name for the account
  mask: text("mask"), // Last 4 digits
  accountType: text("account_type"), // 'depository', 'credit', etc.
  subtype: text("subtype"), // 'checking', 'savings', etc.
  isActive: boolean("is_active").notNull().default(true),
});

// Accounting Categories - For classifying transactions
export const accountingCategories = pgTable("accounting_categories", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  type: text("type").notNull(), // 'income', 'expense', 'transfer'
  code: text("code"), // Optional accounting code (e.g., "5000", "5015")
  description: text("description"),
  color: text("color"), // Hex color for UI
  parentId: varchar("parent_id"), // For hierarchical categories (self-reference)
  displayOrder: integer("display_order").notNull().default(0),
  isDefault: boolean("is_default").notNull().default(false), // System default categories
  isActive: boolean("is_active").notNull().default(true), // Active/inactive toggle
  excludeFromReports: boolean("exclude_from_reports").notNull().default(false), // Exclude from income statement totals
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Accounting Transactions - Synced from Plaid or imported via CSV
export const accountingTransactions = pgTable("accounting_transactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  plaidAccountId: varchar("plaid_account_id").references(() => plaidAccounts.id, { onDelete: 'set null' }),
  transactionId: text("transaction_id").unique(), // Plaid transaction ID (null for CSV imports)
  date: timestamp("date").notNull(),
  name: text("name").notNull(), // Transaction description
  merchantName: text("merchant_name"), // Merchant name from Plaid
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(), // Positive = expense (Plaid convention)
  category: text("category"), // Plaid's category (for reference)
  categoryDetailed: text("category_detailed"), // Detailed Plaid category
  pending: boolean("pending").notNull().default(false),
  paymentChannel: text("payment_channel"), // Plaid payment channel (online, in store, etc.)
  status: text("status").notNull().default('active'), // 'active', 'removed' (soft delete)
  isManualImport: boolean("is_manual_import").notNull().default(false), // True for CSV imports
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  dateIdx: index("accounting_transactions_date_idx").on(table.date),
  accountIdx: index("accounting_transactions_account_idx").on(table.plaidAccountId),
  statusIdx: index("accounting_transactions_status_idx").on(table.status),
}));

// Transaction Allocations - Assigns transactions to accounting categories
export const transactionAllocations = pgTable("transaction_allocations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  transactionId: varchar("transaction_id").notNull().references(() => accountingTransactions.id, { onDelete: 'cascade' }),
  categoryId: varchar("category_id").notNull().references(() => accountingCategories.id, { onDelete: 'cascade' }),
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(), // Allocated amount (for split transactions)
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Admin Tasks - Recurring task checklists for staff/admin
export const adminTasks = pgTable("admin_tasks", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  description: text("description"),
  category: text("category"), // e.g., 'operations', 'finance', 'maintenance', 'compliance'
  recurrence: text("recurrence").notNull().default('weekly'), // 'daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'one-time'
  dayOfWeek: integer("day_of_week"), // 0-6 (Sun-Sat) for weekly tasks
  dayOfMonth: integer("day_of_month"), // 1-31 for monthly tasks
  monthOfYear: integer("month_of_year"), // 1-12 for yearly tasks
  startDate: timestamp("start_date"), // When the task starts recurring (required for recurring tasks)
  endDate: timestamp("end_date"), // Optional end date for the recurring task
  assignedToUserId: varchar("assigned_to_user_id").references(() => users.id),
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
  isActive: boolean("is_active").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Admin Task Completions - Records of task completions with instance tracking
export const adminTaskCompletions = pgTable("admin_task_completions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  taskId: varchar("task_id").notNull().references(() => adminTasks.id, { onDelete: 'cascade' }),
  completedByUserId: varchar("completed_by_user_id").references(() => users.id),
  completedAt: timestamp("completed_at").notNull().defaultNow(),
  instanceDate: timestamp("instance_date").notNull(), // The specific date this completion is for
  notes: text("notes"),
});

// ---- Email campaigns (2026-09-11) ----
// Persistent marketing opt-outs: a ticked-off name on the campaign page lasts one
// send; an opt-out is enforced server-side on every campaign until removed.
export const marketingOptOuts = pgTable("marketing_opt_outs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: text("email").notNull().unique(), // stored lowercase
  reason: text("reason"),
  createdBy: varchar("created_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// A campaign and each recipient's delivery state live in the database so a
// restart mid-send RESUMES the pending rows instead of abandoning them (or, on a
// manual re-run, duplicating the ones already sent).
export const emailCampaigns = pgTable("email_campaigns", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  subject: text("subject").notNull(),
  audience: text("audience").notNull(), // 'retail' | 'wholesale'
  bodyHtml: text("body_html").notNull(),
  status: text("status").notNull().default("sending"), // 'scheduled' | 'sending' | 'done' | 'cancelled'
  // Set for a scheduled send; the scheduler flips 'scheduled' -> 'sending' once
  // it passes. With time zone on purpose: compared against now() in SQL.
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
  createdBy: varchar("created_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  completedAt: timestamp("completed_at"),
}, (table) => ({
  // At most ONE campaign may be 'sending' at a time — the concurrency guard the
  // campaign module relies on (a second insert gets 23505 -> 409). Declared here
  // as well as in the migration so a schema push never drops it.
  oneSending: uniqueIndex("email_campaigns_one_sending_idx").on(table.status).where(sql`status = 'sending'`),
}));

export const emailCampaignRecipients = pgTable("email_campaign_recipients", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => emailCampaigns.id, { onDelete: 'cascade' }),
  email: text("email").notNull(),
  name: text("name"),
  // 'pending' -> claimed 'sending' -> 'sent' | 'failed'; 'skipped' = opted out;
  // 'uncertain' = a worker died between delivery and the 'sent' stamp — never
  // re-sent automatically (a duplicate is worse than a miss on a marketing mail).
  status: text("status").notNull().default("pending"),
  error: text("error"),
  // claimed_at is the LEASE (refreshed on every claim, including retries);
  // first_claimed_at is immutable and bounds the provider's idempotency window.
  claimedAt: timestamp("claimed_at"),
  firstClaimedAt: timestamp("first_claimed_at"),
  sentAt: timestamp("sent_at"),
});

// Insert schemas - OLD SCHEMA (for backwards compatibility)
export const insertProductTypeSchema = createInsertSchema(productTypes).omit({ id: true });
export const insertProductSchema = createInsertSchema(products).omit({ id: true });
export const insertInventoryAdjustmentSchema = createInsertSchema(inventoryAdjustments).omit({ id: true, createdAt: true });
export const insertWholesalePricingSchema = createInsertSchema(wholesalePricing).omit({ id: true });

// Insert schemas - NEW SCHEMA (for migration)
export const insertFlavorSchema = createInsertSchema(flavors).omit({ id: true });
export const insertRetailProductSchema = createInsertSchema(retailProducts).omit({ id: true });
export const insertRetailProductFlavorSchema = createInsertSchema(retailProductFlavors).omit({ id: true });
export const insertWholesaleUnitTypeSchema = createInsertSchema(wholesaleUnitTypes).omit({ id: true });
export const insertWholesaleUnitTypeFlavorSchema = createInsertSchema(wholesaleUnitTypeFlavors).omit({ id: true });
export const insertWholesaleCustomerPricingSchema = createInsertSchema(wholesaleCustomerPricing).omit({ id: true });
export const insertRetailCartItemSchema = createInsertSchema(retailCartItems).omit({ id: true });
export const insertRetailOrderItemV2Schema = createInsertSchema(retailOrderItemsV2).omit({ id: true });
export const insertRetailSubscriptionSchema = createInsertSchema(retailSubscriptions).omit({ id: true, startDate: true, cancelledAt: true, updatedAt: true });
export const insertRetailSubscriptionItemSchema = createInsertSchema(retailSubscriptionItems).omit({ id: true });

// Insert schemas - COMMON (used by both old and new)
export const insertUserSchema = createInsertSchema(users).omit({ id: true, createdAt: true, updatedAt: true, isAdmin: true, role: true });
export const insertSubscriptionPlanSchema = createInsertSchema(subscriptionPlans).omit({ id: true });
export const insertCartItemSchema = createInsertSchema(cartItems).omit({ id: true });
export const insertSubscriptionSchema = createInsertSchema(subscriptions).omit({ id: true, startDate: true, cancelledAt: true });
export const insertSubscriptionItemSchema = createInsertSchema(subscriptionItems).omit({ id: true });
export const insertRetailCheckoutSessionSchema = createInsertSchema(retailCheckoutSessions).omit({ id: true, createdAt: true });
export const insertShippingBoxSchema = createInsertSchema(shippingBoxes).omit({ id: true, createdAt: true, updatedAt: true });
export const insertRetailOrderSchema = createInsertSchema(retailOrders).omit({ id: true, orderDate: true, fulfilledAt: true, updatedAt: true, deletedAt: true });
export const insertRetailOrderItemSchema = createInsertSchema(retailOrderItems).omit({ id: true });
export const insertWholesaleCustomerSchema = createInsertSchema(wholesaleCustomers).omit({ id: true });
export const insertWholesaleLocationSchema = createInsertSchema(wholesaleLocations).omit({ id: true, createdAt: true, geocodedAt: true });
export const insertDeliveryStopSchema = createInsertSchema(deliveryStops).omit({ id: true, createdAt: true, geocodedAt: true, latitude: true, longitude: true, createdByUserId: true });
export const insertDeliveryRouteSchema = createInsertSchema(deliveryRoutes).omit({ id: true, generatedAt: true });
export const insertDeliveryRouteStopSchema = createInsertSchema(deliveryRouteStops).omit({ id: true });
export const insertWholesaleOrderSchema = createInsertSchema(wholesaleOrders).omit({ id: true, orderDate: true, fulfilledAt: true, updatedAt: true, deletedAt: true });
export const insertWholesaleOrderItemSchema = createInsertSchema(wholesaleOrderItems).omit({ id: true });
export const insertVerificationCodeSchema = createInsertSchema(verificationCodes).omit({ id: true, createdAt: true });
export const insertEmailVerificationCodeSchema = createInsertSchema(emailVerificationCodes).omit({ id: true, createdAt: true, consumedAt: true });
export const insertImpersonationLogSchema = createInsertSchema(impersonationLogs).omit({ id: true, startedAt: true });
export const insertLeadSchema = createInsertSchema(leads).omit({ id: true, createdAt: true, updatedAt: true }).extend({
  businessType: z.enum(LEAD_TYPES).nullable().optional(),
  // "" is a blank form field: no zip.
  zipCode: z.string().trim().refine((zip) => zip === "" || LEAD_ZIP_RE.test(zip), "Enter a 5-digit zip code").nullable().optional(),
});
export const insertLeadTouchPointSchema = createInsertSchema(leadTouchPoints).omit({ id: true, createdAt: true });

// Insert schemas - ACCOUNTING MODULE
export const insertPlaidItemSchema = createInsertSchema(plaidItems).omit({ id: true, createdAt: true, updatedAt: true });
export const insertPlaidAccountSchema = createInsertSchema(plaidAccounts).omit({ id: true });
export const insertAccountingCategorySchema = createInsertSchema(accountingCategories).omit({ id: true, createdAt: true });
export const insertAccountingTransactionSchema = createInsertSchema(accountingTransactions).omit({ id: true, createdAt: true });
export const insertTransactionAllocationSchema = createInsertSchema(transactionAllocations).omit({ id: true, createdAt: true });

// Insert schemas - ADMIN TASKS
export const insertAdminTaskSchema = createInsertSchema(adminTasks).omit({ id: true, createdAt: true });
export const insertAdminTaskCompletionSchema = createInsertSchema(adminTaskCompletions).omit({ id: true, completedAt: true });

// Update profile schema - allows customers to update their contact information
export const updateProfileSchema = z.object({
  firstName: z.string().min(1, "First name is required").optional(),
  lastName: z.string().min(1, "Last name is required").optional(),
  email: z.string().email("Invalid email address").optional(),
  phoneNumber: z.string().min(10, "Phone number must be at least 10 digits").optional(),
  // Billing address — retail is pickup-only, so this is the card's address, not shipping.
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  zipCode: z.string().optional(),
});

// Insert types - OLD SCHEMA
export type InsertProductType = z.infer<typeof insertProductTypeSchema>;
export type InsertProduct = z.infer<typeof insertProductSchema>;
export type InsertInventoryAdjustment = z.infer<typeof insertInventoryAdjustmentSchema>;
export type InsertWholesalePricing = z.infer<typeof insertWholesalePricingSchema>;

// Insert types - NEW SCHEMA
export type InsertFlavor = z.infer<typeof insertFlavorSchema>;
export type InsertRetailProduct = z.infer<typeof insertRetailProductSchema>;
export type InsertRetailProductFlavor = z.infer<typeof insertRetailProductFlavorSchema>;
export type InsertWholesaleUnitType = z.infer<typeof insertWholesaleUnitTypeSchema>;
export type InsertWholesaleUnitTypeFlavor = z.infer<typeof insertWholesaleUnitTypeFlavorSchema>;
export type InsertWholesaleCustomerPricing = z.infer<typeof insertWholesaleCustomerPricingSchema>;
export type InsertRetailCartItem = z.infer<typeof insertRetailCartItemSchema>;
export type InsertRetailOrderItemV2 = z.infer<typeof insertRetailOrderItemV2Schema>;
export type InsertRetailSubscription = z.infer<typeof insertRetailSubscriptionSchema>;
export type InsertRetailSubscriptionItem = z.infer<typeof insertRetailSubscriptionItemSchema>;

// Insert types - COMMON
export type InsertUser = z.infer<typeof insertUserSchema>;
export type InsertSubscriptionPlan = z.infer<typeof insertSubscriptionPlanSchema>;
export type InsertCartItem = z.infer<typeof insertCartItemSchema>;
export type InsertSubscription = z.infer<typeof insertSubscriptionSchema>;
export type InsertSubscriptionItem = z.infer<typeof insertSubscriptionItemSchema>;
export type InsertRetailCheckoutSession = z.infer<typeof insertRetailCheckoutSessionSchema>;
export type InsertRetailOrder = z.infer<typeof insertRetailOrderSchema>;
export type InsertRetailOrderItem = z.infer<typeof insertRetailOrderItemSchema>;
export type InsertWholesaleCustomer = z.infer<typeof insertWholesaleCustomerSchema>;
export type InsertWholesaleLocation = z.infer<typeof insertWholesaleLocationSchema>;
export type InsertDeliveryStop = z.infer<typeof insertDeliveryStopSchema>;
export type InsertDeliveryRoute = z.infer<typeof insertDeliveryRouteSchema>;
export type InsertDeliveryRouteStop = z.infer<typeof insertDeliveryRouteStopSchema>;
export type InsertWholesaleOrder = z.infer<typeof insertWholesaleOrderSchema>;
export type InsertWholesaleOrderItem = z.infer<typeof insertWholesaleOrderItemSchema>;
export type InsertVerificationCode = z.infer<typeof insertVerificationCodeSchema>;
export type InsertEmailVerificationCode = z.infer<typeof insertEmailVerificationCodeSchema>;
export type InsertImpersonationLog = z.infer<typeof insertImpersonationLogSchema>;
export type InsertLead = z.infer<typeof insertLeadSchema>;
export type InsertLeadTouchPoint = z.infer<typeof insertLeadTouchPointSchema>;
export type UpdateProfile = z.infer<typeof updateProfileSchema>;

// Insert types - ACCOUNTING MODULE
export type InsertPlaidItem = z.infer<typeof insertPlaidItemSchema>;
export type InsertPlaidAccount = z.infer<typeof insertPlaidAccountSchema>;
export type InsertAccountingCategory = z.infer<typeof insertAccountingCategorySchema>;
export type InsertAccountingTransaction = z.infer<typeof insertAccountingTransactionSchema>;
export type InsertTransactionAllocation = z.infer<typeof insertTransactionAllocationSchema>;

// Insert types - ADMIN TASKS
export type InsertAdminTask = z.infer<typeof insertAdminTaskSchema>;
export type InsertAdminTaskCompletion = z.infer<typeof insertAdminTaskCompletionSchema>;

// Select types - OLD SCHEMA
export type ProductType = typeof productTypes.$inferSelect;
export type Product = typeof products.$inferSelect;
export type InventoryAdjustment = typeof inventoryAdjustments.$inferSelect;
export type WholesalePricing = typeof wholesalePricing.$inferSelect;

// Select types - NEW SCHEMA
export type Flavor = typeof flavors.$inferSelect;
export type RetailProduct = typeof retailProducts.$inferSelect;
export type ShippingBox = typeof shippingBoxes.$inferSelect;
export type InsertShippingBox = z.infer<typeof insertShippingBoxSchema>;
export type WholesaleUnitType = typeof wholesaleUnitTypes.$inferSelect;
export type WholesaleUnitTypeFlavor = typeof wholesaleUnitTypeFlavors.$inferSelect;
export type WholesaleCustomerPricing = typeof wholesaleCustomerPricing.$inferSelect;
export type WholesaleLocationPricing = typeof wholesaleLocationPricing.$inferSelect;
export type RetailCartItem = typeof retailCartItems.$inferSelect;
export type RetailOrderItemV2 = typeof retailOrderItemsV2.$inferSelect;
export type RetailSubscription = typeof retailSubscriptions.$inferSelect;
export type RetailSubscriptionItem = typeof retailSubscriptionItems.$inferSelect;

// Select types - COMMON
export type User = typeof users.$inferSelect;
export type SubscriptionPlan = typeof subscriptionPlans.$inferSelect;
export type CartItem = typeof cartItems.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
export type SubscriptionItem = typeof subscriptionItems.$inferSelect;
export type RetailCheckoutSession = typeof retailCheckoutSessions.$inferSelect;
export type RetailOrder = typeof retailOrders.$inferSelect;
export type RetailOrderItem = typeof retailOrderItems.$inferSelect;
export type WholesaleCustomer = typeof wholesaleCustomers.$inferSelect;
export type WholesaleLocation = typeof wholesaleLocations.$inferSelect;
export type DeliveryStop = typeof deliveryStops.$inferSelect;
export type DeliveryRoute = typeof deliveryRoutes.$inferSelect;
export type DeliveryRouteStop = typeof deliveryRouteStops.$inferSelect;
export type WholesaleOrder = typeof wholesaleOrders.$inferSelect;
export type WholesaleOrderItem = typeof wholesaleOrderItems.$inferSelect;
export type VerificationCode = typeof verificationCodes.$inferSelect;
export type EmailVerificationCode = typeof emailVerificationCodes.$inferSelect;
export type ImpersonationLog = typeof impersonationLogs.$inferSelect;
export type Lead = typeof leads.$inferSelect;
export type LeadTouchPoint = typeof leadTouchPoints.$inferSelect;

// Select types - ACCOUNTING MODULE
export type PlaidItem = typeof plaidItems.$inferSelect;
export type PlaidAccount = typeof plaidAccounts.$inferSelect;
export type AccountingCategory = typeof accountingCategories.$inferSelect;
export type AccountingTransaction = typeof accountingTransactions.$inferSelect;
export type TransactionAllocation = typeof transactionAllocations.$inferSelect;

// Select types - ADMIN TASKS
export type AdminTask = typeof adminTasks.$inferSelect;
export type AdminTaskCompletion = typeof adminTaskCompletions.$inferSelect;

// Select types - SITE SETTINGS
export type SiteSetting = typeof siteSettings.$inferSelect;

// ============================================================
// SUPPLY / MATERIALS INVENTORY MODULE
// Ported from the legacy Laravel inventory app. Tracks raw process
// inputs distinct from the finished-goods stock on `products`:
//   suppliers -> materials -> recipes (processes + BOM)
//   productions consume materials; purchase orders replenish them.
// ============================================================

// Suppliers - vendors that materials are ordered from
export const suppliers = pgTable("suppliers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  website: text("website"),
  email: varchar("email"),
  leadTimeDays: integer("lead_time_days").notNull().default(14), // days from order to delivery
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
  deletedAt: timestamp("deleted_at"),
});

// Materials - raw process inputs (tea, sugar, cultures, bottles, ...)
export const materials = pgTable("materials", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  unit: text("unit").notNull(), // e.g. 'lb', 'gal', 'each'
  cost: decimal("cost", { precision: 12, scale: 4 }).notNull().default('0'), // cost per unit
  // Waste on top of what recipes call for, as a percentage (owner, 2026-10-15: "if I
  // say 2% of cans are wasted, then the inventories and costs reflect that 2%
  // additional usage"). Applied wherever a recipe line becomes a quantity, by the one
  // multiplier in shared/material-waste.ts.
  wasteRate: decimal("waste_rate", { precision: 6, scale: 3 }).notNull().default('0'),
  supplierId: varchar("supplier_id").references(() => suppliers.id),
  orderSize: decimal("order_size", { precision: 14, scale: 4 }).notNull().default('0'), // default reorder quantity
  stock: decimal("stock", { precision: 14, scale: 4 }).notNull().default('0'), // current on-hand
  // Inactive = retired but kept: hidden from the list (behind a toggle), excluded from
  // reorder/dashboard numbers and pickers. Distinct from deletedAt, which means gone.
  isActive: boolean("is_active").notNull().default(true),
  // When admins were emailed that this material reached Watch / Reorder (see
  // shared/material-health.ts and server/material-alerts.ts). Each clears once
  // stock climbs back above its level, so the next dip emails again.
  // Server-managed; never set from a form.
  watchAlertedAt: timestamp("watch_alerted_at"),
  reorderAlertedAt: timestamp("reorder_alerted_at"),
  createdAt: timestamp("created_at").defaultNow(),
  deletedAt: timestamp("deleted_at"),
});

// Processes - recipes that consume materials to produce output (a brew or a bottling run)
export const processes = pgTable("processes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(), // e.g. "Brew — Sunbreak", "Bottle — Mist"
  unit: text("unit").notNull(), // output unit e.g. 'gal', 'case'
  standardBatch: decimal("standard_batch", { precision: 14, scale: 4 }).notNull().default('0'),
  flavorId: varchar("flavor_id").references(() => flavors.id), // optional link to a flavor (for unified production / dashboards)
  // When set, logging a production of this recipe adds its output to this finished-goods product's stock
  finishedProductId: varchar("finished_product_id").references(() => products.id),
  // Inactive = retired but kept (e.g. Bottle:* after the cans switch): hidden from the
  // Recipes page (behind a toggle), the production-log picker, and the limit report.
  // Production history, COGS, and dashboards still count logged batches.
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  deletedAt: timestamp("deleted_at"),
});

// Process ⇄ Material bill of materials: units of each material per unit of process output
export const processMaterials = pgTable("process_materials", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  processId: varchar("process_id").notNull().references(() => processes.id),
  materialId: varchar("material_id").notNull().references(() => materials.id),
  units: decimal("units", { precision: 16, scale: 6 }).notNull(),
});

// Productions - logged batches; recording one decrements material stock via the recipe
// What each batch ACTUALLY consumed, captured at logging time. Deleting a batch reverses
// from this snapshot — never from the recipe as it stands today. Recipes get tuned (new
// can recipes especially); without this, deleting an old batch after a recipe edit would
// restore the wrong amounts and the count would drift by the difference, silently.
export const productionMaterialUsage = pgTable("production_material_usage", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  productionId: varchar("production_id").notNull().references(() => productions.id, { onDelete: 'cascade' }),
  materialId: varchar("material_id").notNull().references(() => materials.id),
  unitsConsumed: decimal("units_consumed", { precision: 16, scale: 6 }).notNull(),
});

// Ledger of every manual change to a material's stock: physical counts and corrections.
// `delta` is the correction applied; `stock_after` is the number the shelf was set to.
// This is what makes a monthly count auditable — the system's number vs the counted
// number, by whom, when, and why — and what lets drift be diagnosed instead of guessed at.
export const materialStockAdjustments = pgTable("material_stock_adjustments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  materialId: varchar("material_id").notNull().references(() => materials.id),
  delta: decimal("delta", { precision: 14, scale: 4 }).notNull(),
  stockBefore: decimal("stock_before", { precision: 14, scale: 4 }).notNull(),
  stockAfter: decimal("stock_after", { precision: 14, scale: 4 }).notNull(),
  reason: text("reason").notNull(), // 'count' | 'correction'
  note: text("note"),
  userId: varchar("user_id").references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  // When the shelves were counted, for a count typed in afterwards (the one-screen
  // entry, shared/material-count.ts). Null means the moment it was recorded. A count
  // can be typed again for the same moment, to fix a slip, but not laid over a count
  // that stands for a later one.
  countedAt: timestamp("counted_at"),
});

export const productions = pgTable("productions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  processId: varchar("process_id").notNull().references(() => processes.id),
  units: decimal("units", { precision: 14, scale: 4 }).notNull(), // amount produced
  date: timestamp("date").notNull().defaultNow(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Material purchase orders to suppliers (renamed from legacy `orders` to avoid clashing with retail/wholesale orders)
export const materialOrders = pgTable("material_orders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  supplierId: varchar("supplier_id").notNull().references(() => suppliers.id),
  dateOrdered: timestamp("date_ordered").notNull().defaultNow(),
  dateDelivered: timestamp("date_delivered"),
  cost: decimal("cost", { precision: 12, scale: 2 }).notNull().default('0'),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Purchase-order line items. What arrives against a line is in its receipts
// (order_material_receipts), each of which added its amount to material stock.
export const orderMaterials = pgTable("order_materials", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId: varchar("order_id").notNull().references(() => materialOrders.id),
  materialId: varchar("material_id").notNull().references(() => materials.id),
  units: decimal("units", { precision: 16, scale: 6 }).notNull(), // the amount ordered
  // The line is closed: nothing more is expected on it. Either its receipts cover what
  // was ordered, or someone said the rest isn't coming (closed_short_at).
  delivered: boolean("delivered").notNull().default(false),
  // When the line closed; cleared when it opens again. Null on lines received before
  // 2026-12-03.
  deliveredAt: timestamp("delivered_at"),
  // When it was closed with less received than ordered: the rest isn't coming
  // (owner, 2026-12-08). Null on a line closed by its receipts.
  closedShortAt: timestamp("closed_short_at", { withTimezone: true }),
});

// One delivery against a purchase-order line, all of it or part (owner, 2026-12-08: "need
// to be able to mark purchase orders partially received"). Recording it added its units to
// the material's stock; undoing it deletes it and takes them back off. A count typed in
// after it was taken lists the receipts since (shared/material-count.ts). Lines received
// before receipts existed have one for the whole line, under the line's own id
// (scripts/migrate-po-receipts.sql).
export const orderMaterialReceipts = pgTable("order_material_receipts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  lineId: varchar("line_id").notNull().references(() => orderMaterials.id, { onDelete: "cascade" }),
  units: decimal("units", { precision: 16, scale: 6 }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  receivedByUserId: varchar("received_by_user_id").references(() => users.id, { onDelete: "set null" }),
});

// Insert schemas - MATERIALS INVENTORY MODULE
export const insertSupplierSchema = createInsertSchema(suppliers).omit({ id: true, createdAt: true, deletedAt: true });
export const insertMaterialSchema = createInsertSchema(materials, {
  // A percentage from 0 to 100 (a decimal column arrives as a string).
  wasteRate: (schema) => schema.refine(
    (v) => { const pct = Number(v); return Number.isFinite(pct) && pct >= 0 && pct <= MAX_WASTE_RATE; },
    { message: `Waste rate must be between 0 and ${MAX_WASTE_RATE} percent` },
  ),
}).omit({ id: true, createdAt: true, deletedAt: true, watchAlertedAt: true, reorderAlertedAt: true });
export const insertProcessSchema = createInsertSchema(processes).omit({ id: true, createdAt: true, deletedAt: true });
export const insertProcessMaterialSchema = createInsertSchema(processMaterials).omit({ id: true });
export const insertProductionSchema = createInsertSchema(productions).omit({ id: true, createdAt: true });
export const insertMaterialOrderSchema = createInsertSchema(materialOrders).omit({ id: true, createdAt: true });
export const insertOrderMaterialSchema = createInsertSchema(orderMaterials).omit({ id: true });

// Insert types - MATERIALS INVENTORY MODULE
export type InsertSupplier = z.infer<typeof insertSupplierSchema>;
export type InsertMaterial = z.infer<typeof insertMaterialSchema>;
export type InsertProcess = z.infer<typeof insertProcessSchema>;
export type InsertProcessMaterial = z.infer<typeof insertProcessMaterialSchema>;
export type InsertProduction = z.infer<typeof insertProductionSchema>;
export type InsertMaterialOrder = z.infer<typeof insertMaterialOrderSchema>;
export type InsertOrderMaterial = z.infer<typeof insertOrderMaterialSchema>;

// Select types - MATERIALS INVENTORY MODULE
export type Supplier = typeof suppliers.$inferSelect;
export type Material = typeof materials.$inferSelect;
export type Process = typeof processes.$inferSelect;
export type ProcessMaterial = typeof processMaterials.$inferSelect;
export type Production = typeof productions.$inferSelect;
export type MaterialOrder = typeof materialOrders.$inferSelect;
export type OrderMaterial = typeof orderMaterials.$inferSelect;
export type OrderMaterialReceipt = typeof orderMaterialReceipts.$inferSelect;

// ---------------------------------------------------------------------------
// Claim-your-store: a new contact at a store we already serve verifies an email,
// names the store, and asks to be linked. Auto-approved when the email domain is
// already on the account; otherwise staff approve with one tap.
// ---------------------------------------------------------------------------
export const wholesaleLinkRequests = pgTable("wholesale_link_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  email: text("email").notNull(), // lower-cased
  customerId: varchar("customer_id").notNull().references(() => wholesaleCustomers.id, { onDelete: 'cascade' }),
  status: text("status").notNull().default('pending'), // pending | approved | denied
  autoApproved: boolean("auto_approved").notNull().default(false),
  // An order the claimant built while waiting, held as JSON (not a real order row) and
  // placed through the normal path the moment staff approve. Nothing else in the system
  // can see it until then.
  pendingOrder: jsonb("pending_order"),
  placedOrderId: varchar("placed_order_id"),
  denyReason: text("deny_reason"),
  decidedAt: timestamp("decided_at"),
  decidedByUserId: varchar("decided_by_user_id").references(() => users.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type WholesaleLinkRequest = typeof wholesaleLinkRequests.$inferSelect;

// Every store-name search a claimant runs: the audit trail, and the per-email daily
// rate limit is a count over this table.
export const wholesaleStoreSearches = pgTable("wholesale_store_searches", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  email: text("email").notNull(),
  query: text("query").notNull(),
  resultCount: integer("result_count").notNull().default(0),
  ip: text("ip"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Tank map (owner, 2026-11-16) ──────────────────────────────────────────────
// The brewhouse's vessels — fermenters, brite tanks, the keg fridge — and what is in
// them. A fill is one thing in one vessel from the day it went in until the day it
// left: the open fills (emptied_at null) are the map, the closed ones the history.
// Moving kombucha closes the fill in one vessel and opens one in the next, linked by
// from_fill_id, with the brew date carried along. Words and shapes: shared/tank-map.ts;
// the table DDL and the seeded vessels: scripts/migrate-tank-map.sql.
export const vessels = pgTable("vessels", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(), // "FV1", "BT2", "Fridge"
  kind: text("kind").notNull(), // 'fermenter' | 'brite' | 'fridge'
  capacityGal: decimal("capacity_gal", { precision: 6, scale: 2 }), // gallons; null for the fridge
  // How it is drawn: 'conical' | 'pot' | 'tote'; null draws the kind's usual shape (shared/tank-map.ts defaultVesselShape).
  shape: text("shape"),
  // What an empty tank is good for: 'clean' | 'starter' | 'needs_cleaning'; null until someone says
  // (owner, 2026-11-22). Kept while a batch is in the tank and shown again once it is empty.
  status: text("status"),
  starterFlavorId: varchar("starter_flavor_id").references(() => flavors.id), // the starter it holds, when status is 'starter'
  starterGal: decimal("starter_gal", { precision: 6, scale: 2 }), // how much starter, when a batch left a known amount behind
  statusAt: timestamp("status_at", { withTimezone: true }),
  // The last time it was marked clean (owner, 2026-12-11: "display how many batches have gone in
  // since cleaning"). The status above is overwritten by the next one; this stays.
  cleanedAt: timestamp("cleaned_at", { withTimezone: true }),
  displayOrder: integer("display_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export type Vessel = typeof vessels.$inferSelect;

export const vesselFills = pgTable("vessel_fills", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  vesselId: varchar("vessel_id").notNull().references(() => vessels.id),
  flavorId: varchar("flavor_id").notNull().references(() => flavors.id),
  filledAt: timestamp("filled_at", { withTimezone: true }).notNull().defaultNow(),
  // The batch's brew date, carried from fermenter to brite to fridge. A fermenter's
  // own filled_at is its brew date, so this is null there.
  brewedAt: timestamp("brewed_at", { withTimezone: true }),
  volumeGal: decimal("volume_gal", { precision: 6, scale: 2 }), // tanks: gallons in it now
  kegs: integer("kegs"), // the fridge: kegs in it now
  // The fridge holds half-barrels and sixtels (owner, 2026-11-22): 'half' | 'sixth'; null reads as half.
  kegSize: text("keg_size"),
  // The amount as it went in; volume_gal / kegs shrink as parts move on or leave.
  volumeGalIn: decimal("volume_gal_in", { precision: 6, scale: 2 }),
  kegsIn: integer("kegs_in"),
  notes: text("notes"),
  emptiedAt: timestamp("emptied_at", { withTimezone: true }),
  outcome: text("outcome"), // one of FILL_OUTCOMES in shared/tank-map.ts
  // The fill this one came out of: a move's source, or the larger fill a part was taken from.
  fromFillId: varchar("from_fill_id").references((): AnyPgColumn => vesselFills.id),
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export type VesselFill = typeof vesselFills.$inferSelect;

// Readings taken on a batch (owner, 2026-11-22): pH, and total sugar in grams per litre.
// A reading belongs to the fill it was taken on and is read back along the batch's moves
// (vessel_fills.from_fill_id), so a brite shows what was measured in the fermenter.
export const vesselFillReadings = pgTable("vessel_fill_readings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  fillId: varchar("fill_id").notNull().references(() => vesselFills.id, { onDelete: "cascade" }),
  takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
  ph: decimal("ph", { precision: 4, scale: 2 }),
  sugarGl: decimal("sugar_gl", { precision: 6, scale: 2 }),
  note: text("note"),
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export type VesselFillReading = typeof vesselFillReadings.$inferSelect;

// The week's work on the floor (owner, 2026-11-22: "a weekly checklist for brewing and
// draining that I populate ... a weekly checklist for canning and kegging"). Checking a task
// off records what was done on the tank map and logs the production in the inventory, and
// the task keeps what it recorded. Words, shapes and the week's plan: shared/floor-tasks.ts.
export const floorTasks = pgTable("floor_tasks", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  dueDate: date("due_date").notNull(), // the brewery's calendar day
  kind: text("kind").notNull(), // 'brew' | 'drain' | 'can' | 'keg' | 'clean' | 'other'
  area: text("area").notNull(), // 'brewing' | 'production': which checklist it is on
  vesselId: varchar("vessel_id").references(() => vessels.id), // the tank it is about (brew: filled; drain, can, keg: emptied)
  toVesselId: varchar("to_vessel_id").references(() => vessels.id), // drain: the brite
  flavorId: varchar("flavor_id").references(() => flavors.id),
  gallons: decimal("gallons", { precision: 7, scale: 2 }), // brew: fresh tea; drain: gallons to move
  cases: integer("cases"),
  halfBarrels: integer("half_barrels"),
  sixtels: integer("sixtels"),
  title: text("title"), // 'other': what to do
  notes: text("notes"),
  displayOrder: integer("display_order").notNull().default(0),
  doneAt: timestamp("done_at", { withTimezone: true }),
  doneByUserId: varchar("done_by_user_id").references(() => users.id),
  result: jsonb("result"), // what checking it off recorded (shared/floor-tasks.ts TaskResult)
  fillId: varchar("fill_id").references(() => vesselFills.id, { onDelete: "set null" }),
  productionId: varchar("production_id").references(() => productions.id, { onDelete: "set null" }),
  createdByUserId: varchar("created_by_user_id").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // The production plan's cycle that put it on the checklist, by that cycle's brew day.
  // Deploying the cycle again replaces its tasks that aren't done; null for tasks added by hand.
  planBrewDate: date("plan_brew_date"),
});
export type FloorTaskRow = typeof floorTasks.$inferSelect;

// The production plan (owner, 2026-12-03: "I want the planning page to be a separate admin
// only page with the option to tweak it and deploy to the tank map"). The settings are one
// row; each weekly cycle keeps its lines as last saved, and deploying a cycle turns them into
// floor tasks that carry its brew day. The planning itself is shared/production-plan.ts, the
// routes server/production-plan.ts; tables from scripts/migrate-production-plan.sql.
export const productionPlanSettings = pgTable("production_plan_settings", {
  id: text("id").primaryKey(), // 'default'
  settings: jsonb("settings").notNull(), // PlanSettings
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedByUserId: varchar("updated_by_user_id").references(() => users.id),
});
export const productionPlanCycles = pgTable("production_plan_cycles", {
  brewDate: date("brew_date").primaryKey(),
  lines: jsonb("lines").notNull(), // PlanLine[]
  deployedAt: timestamp("deployed_at", { withTimezone: true }),
  deployedByUserId: varchar("deployed_by_user_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedByUserId: varchar("updated_by_user_id").references(() => users.id),
});
