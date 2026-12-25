import { formatPhoneNumber } from "../shared/phone";
import { 
  type Flavor, type InsertFlavor,
  type RetailProduct, type InsertRetailProduct,
  type InsertRetailProductFlavor,
  type WholesaleUnitType, type InsertWholesaleUnitType,
  type WholesaleUnitTypeFlavor, type InsertWholesaleUnitTypeFlavor,
  type WholesaleCustomerPricing, type InsertWholesaleCustomerPricing,
  type WholesaleLocationPricing,
  type RetailCartItem, type InsertRetailCartItem,
  type RetailOrderItemV2, type InsertRetailOrderItemV2,
  type RetailSubscription, type InsertRetailSubscription,
  type RetailSubscriptionItem, type InsertRetailSubscriptionItem,
  type SubscriptionPlan, type InsertSubscriptionPlan,
  type CartItem, type InsertCartItem,
  type RetailCheckoutSession, type InsertRetailCheckoutSession,
  type RetailOrder, type InsertRetailOrder,
  type RetailOrderItem, type InsertRetailOrderItem,
  type WholesaleCustomer, type InsertWholesaleCustomer,
  type WholesaleLocation, type InsertWholesaleLocation,
  type DeliveryStop, type InsertDeliveryStop,
  type DeliveryRoute, type InsertDeliveryRoute,
  type DeliveryRouteStop, type InsertDeliveryRouteStop,
  type WholesaleOrder, type InsertWholesaleOrder,
  type WholesaleOrderItem, type InsertWholesaleOrderItem,
  type User, type InsertUser,
  type VerificationCode, type InsertVerificationCode,
  type EmailVerificationCode, type InsertEmailVerificationCode,
  type ImpersonationLog, type InsertImpersonationLog,
  type Lead, type InsertLead,
  type LeadTouchPoint, type InsertLeadTouchPoint,
  type PlaidItem, type InsertPlaidItem,
  type PlaidAccount, type InsertPlaidAccount,
  type AccountingCategory, type InsertAccountingCategory,
  type AccountingTransaction, type InsertAccountingTransaction,
  type TransactionAllocation, type InsertTransactionAllocation,
  type AdminTask, type InsertAdminTask,
  type AdminTaskCompletion, type InsertAdminTaskCompletion,
  flavors,
  retailProducts,
  retailProductFlavors,
  wholesaleUnitTypes,
  wholesaleUnitTypeFlavors,
  wholesaleCustomerPricing,
  wholesaleLocationPricing,
  retailCartItems,
  retailOrderItemsV2,
  retailSubscriptions,
  retailSubscriptionItems,
  subscriptionPlans,
  cartItems,
  retailCheckoutSessions,
  retailOrders,
  retailOrderItems,
  wholesaleCustomers,
  wholesaleLocations,
  deliveryStops,
  deliveryRoutes,
  deliveryRouteStops,
  wholesaleOrders,
  wholesaleOrderItems,
  wholesaleOrderAdjustments,
  users,
  verificationCodes,
  emailVerificationCodes,
  impersonationLogs,
  passwordResetTokens,
  leads,
  leadTouchPoints,
  plaidItems,
  plaidAccounts,
  accountingCategories,
  accountingTransactions,
  transactionAllocations,
  adminTasks,
  adminTaskCompletions,
  // Compatibility imports (temporary - old names mapping to new tables)
  products,
  productTypes,
  wholesalePricing,
  inventoryAdjustments,

  productionMaterialUsage,

  materialStockAdjustments,
  type Product, type InsertProduct,
  type ProductType, type InsertProductType,
  type WholesalePricing, type InsertWholesalePricing,
  type InventoryAdjustment, type InsertInventoryAdjustment,
  // Materials inventory module
  suppliers, materials, processes, processMaterials, productions, materialOrders, orderMaterials, orderMaterialReceipts,
  type Supplier, type InsertSupplier,
  type Material, type InsertMaterial,
  type Process, type InsertProcess,
  type ProcessMaterial, type InsertProcessMaterial,
  type Production, type InsertProduction,
  type MaterialOrder, type InsertMaterialOrder,
  type OrderMaterial,
} from "@shared/schema";
import { VISIT_TOUCH_POINT_SUBJECT } from "@shared/lead-visits";
import { eq, and, or, desc, asc, sql, inArray, isNull, isNotNull, gt, gte, lt } from "drizzle-orm";
import { breweryDay, breweryWhen, keptByMaterial, type MovementsSince, type RecordedCount, type StockMovement } from "@shared/material-count";
import {
  materialLevel,
  suggestedOrderQty,
  usageRate,
  orderCoverage,
  DEFAULT_LEAD_TIME_DAYS,
  type MaterialLevel,
  type MaterialLevelKey,
  type OrderNowReason,
  type OnOrder,
  type OrderCoverageKey,
} from "@shared/material-health";
import { wasteMultiplier } from "@shared/material-waste";
import { WHOLESALE_STOCK_OUT_STATUSES } from "@shared/wholesale-deleted-orders";
import { createPool } from "./db-pool";
import { cancellationMoneyIsFree, cancelRefundAskedFor, cancelRefundIsUnconfirmed } from "./cancel-money-lock";
import { CHECK_REFUND } from "@shared/refund-wording";
import type { Pool as PgPool } from "pg";
import session from "express-session";
import connectPg from "connect-pg-simple";
import { db } from "./db";

// Exported so other modules (e.g. billing-cron) can run true interactive
// transactions with advisory locks — the neon-http `db` client cannot.
export const pool = createPool("storage"); // Neon's driver, or node-postgres for a local DATABASE_URL (db-pool.ts)

const PostgresSessionStore = connectPg(session);

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * How a wholesale order line finds its finished-goods product: the line's own product
 * (legacy rows), else the product of the line's flavor in its unit type's container.
 * One row per line; no product (samples) comes back as a null product_id. The one text
 * for it, because a delivery (applyWholesaleOrderStock) and an edit of a delivered
 * order's lines (wholesaleStockFollowsLines) must take the same product for the same line.
 */
const WHOLESALE_LINE_PRODUCTS_SQL = `
  SELECT COALESCE(oi.product_id, p.id) AS product_id, oi.quantity,
         COALESCE(f.name, '?') AS flavor_name, COALESCE(ut.name, '?') AS unit_name,
         p2.name AS product_name
  FROM wholesale_order_items oi
  LEFT JOIN wholesale_unit_types ut ON ut.id = oi.unit_type_id
  LEFT JOIN flavors f ON f.id = oi.flavor_id
  LEFT JOIN products p ON p.flavor_id = oi.flavor_id AND p.container = ut.container
  LEFT JOIN products p2 ON p2.id = COALESCE(oi.product_id, p.id)`;

/** What an order's lines take off the shelf, product by product, and its lines that have no product. */
type WholesaleLinesTake = { byProduct: Map<string, number>; noProduct: Map<string, number> };

/**
 * What an edit of an order's lines did to finished-goods stock: each product's change on
 * the shelf (+ came back, - left), and anything the person editing should hear about.
 * Both are empty when the order's stock is not taken, which is every order not yet delivered.
 */
export type WholesaleStockMove = {
  stockMoved: Array<{ productId: string; name: string; quantity: number }>;
  stockWarnings: string[];
};

/** One delivery against a purchase-order line, as the Purchase Orders page shows it. */
export type PurchaseOrderReceipt = { id: string; units: number; receivedAt: string; receivedBy: string | null };
/** A purchase-order line with what has arrived against it. */
export type PurchaseOrderLine = OrderMaterial & {
  materialTitle: string;
  materialUnit: string;
  /** What its receipts add up to. */
  received: number;
  receipts: PurchaseOrderReceipt[];
};
// Amounts received go onto material stock, which keeps 4 decimals; two amounts closer
// than half of the last one are the same amount.
const roundReceived = (x: number) => Number(x.toFixed(4));
const SAME_AMOUNT = 0.00005;

/** One line of a customer's own order, from either item table, as My Account lists it. */
export type CustomerOrderLine = {
  id: string;
  productName: string;
  // The flavor chosen on a multi-flavor product; null when the name already says it.
  flavorName: string | null;
  // A split case's "Split: 6 A / 6 B" note; other packing notes stay with staff.
  notes: string | null;
  quantity: number;
  unitPrice: string;
};

export interface IStorage {
  sessionStore: ReturnType<typeof connectPg>;
  
  getUser(id: string): Promise<User | undefined>;
  getUserByUsername(username: string): Promise<User | undefined>;
  getUserByPhoneNumber(phoneNumber: string): Promise<User | undefined>;
  getUserByEmailOrUsername(emailOrUsername: string): Promise<User | undefined>;
  createUser(user: InsertUser): Promise<User>;
  getAllUsers(): Promise<User[]>;
  updateUserRole(id: string, role: string): Promise<User | undefined>;
  updateUserStripeId(id: string, stripeCustomerId: string): Promise<User | undefined>;
  getUsersWithoutStripeId(): Promise<User[]>;
  getUsersByRole(role: string): Promise<User[]>;
  /**
   * Who hears about site activity by email: every admin and super admin with an
   * address, once each. The staff role is never on the list — staff get no email
   * but password resets (owner, 2026-10-29) — so notifications take their
   * recipients from here instead of querying roles themselves.
   */
  getNotificationEmails(): Promise<string[]>;
  
  startImpersonation(adminUserId: string, impersonatedUserId: string, ipAddress?: string, userAgent?: string): Promise<ImpersonationLog>;
  endImpersonation(logId: string): Promise<void>;
  getActiveImpersonation(adminUserId: string): Promise<ImpersonationLog | undefined>;
  getImpersonationLogById(logId: string): Promise<ImpersonationLog | undefined>;
  listImpersonationLogs(adminUserId?: string): Promise<ImpersonationLog[]>;
  
  createVerificationCode(code: InsertVerificationCode): Promise<VerificationCode>;
  getLatestVerificationCode(phoneNumber: string): Promise<VerificationCode | undefined>;
  getLatestVerificationCodeByPurpose(phoneNumber: string, purpose: 'registration' | 'login'): Promise<VerificationCode | undefined>;
  markVerificationCodeAsVerified(id: string): Promise<void>;
  markVerificationCodeAsConsumed(id: string): Promise<void>;
  incrementVerificationAttempts(id: string): Promise<void>;
  
  createEmailVerificationCode(code: InsertEmailVerificationCode): Promise<EmailVerificationCode>;
  getLatestEmailVerificationCode(email: string): Promise<EmailVerificationCode | undefined>;
  getEmailVerificationCodeByToken(token: string): Promise<EmailVerificationCode | undefined>;
  getLatestEmailVerificationCodeByPurpose(email: string, purpose: 'registration' | 'login' | 'retail_2fa'): Promise<EmailVerificationCode | undefined>;
  markEmailVerificationCodeAsVerified(id: string): Promise<void>;
  markEmailVerificationCodeAsConsumed(id: string): Promise<void>;
  incrementEmailVerificationAttempts(id: string): Promise<void>;
  
  // OLD SCHEMA - Product management
  getProducts(includeInactive?: boolean): Promise<Product[]>;
  getProduct(id: string): Promise<Product | undefined>;
  createProduct(product: InsertProduct): Promise<Product>;
  updateProduct(id: string, updates: Partial<InsertProduct>): Promise<Product | undefined>;
  updateProductStock(id: string, stockQuantity: number): Promise<Product | undefined>;
  getLowStockProducts(): Promise<Product[]>;
  
  createInventoryAdjustment(adjustment: InsertInventoryAdjustment): Promise<InventoryAdjustment>;
  
  // NEW SCHEMA - Flavor management
  getFlavors(includeInactive?: boolean): Promise<Flavor[]>;
  getFlavor(id: string): Promise<Flavor | undefined>;
  createFlavor(flavor: InsertFlavor): Promise<Flavor>;
  updateFlavor(id: string, updates: Partial<InsertFlavor>): Promise<Flavor | undefined>;
  deleteFlavor(id: string): Promise<void>;
  
  // NEW SCHEMA - Retail Product management
  getRetailProducts(includeInactive?: boolean): Promise<(RetailProduct & { flavor: Flavor | null, flavors: Flavor[] })[]>;
  getRetailProduct(id: string): Promise<(RetailProduct & { flavor: Flavor | null, flavors: Flavor[] }) | undefined>;
  createRetailProduct(product: InsertRetailProduct): Promise<RetailProduct>;
  updateRetailProduct(id: string, updates: Partial<InsertRetailProduct>): Promise<RetailProduct | undefined>;
  deleteRetailProduct(id: string): Promise<void>;
  setRetailProductFlavors(productId: string, flavorIds: string[]): Promise<void>;
  
  // NEW SCHEMA - Wholesale Unit Type management
  getWholesaleUnitTypes(includeInactive?: boolean): Promise<WholesaleUnitType[]>;
  getWholesaleUnitType(id: string): Promise<WholesaleUnitType | undefined>;
  getWholesaleUnitTypeWithFlavors(id: string): Promise<(WholesaleUnitType & { flavors: Flavor[] }) | undefined>;
  getAllWholesaleUnitTypesWithFlavors(): Promise<(WholesaleUnitType & { flavors: Flavor[] })[]>;
  createWholesaleUnitType(unitType: InsertWholesaleUnitType): Promise<WholesaleUnitType>;
  updateWholesaleUnitType(id: string, updates: Partial<InsertWholesaleUnitType>): Promise<WholesaleUnitType | undefined>;
  deleteWholesaleUnitType(id: string): Promise<void>;
  setWholesaleUnitTypeFlavors(unitTypeId: string, flavorIds: string[]): Promise<void>;
  
  getWholesaleCustomerPricing(customerId: string): Promise<WholesaleCustomerPricing[]>;
  getWholesaleLocationPricingForCustomer(customerId: string): Promise<WholesaleLocationPricing[]>;
  getWholesaleCustomerPrice(customerId: string, unitTypeId: string): Promise<WholesaleCustomerPricing | undefined>;
  setWholesaleCustomerPrice(pricing: InsertWholesaleCustomerPricing): Promise<WholesaleCustomerPricing>;
  deleteWholesaleCustomerPrice(id: string): Promise<void>;
  getInventoryAdjustments(filters?: { productId?: string; reason?: string; limit?: number }): Promise<Array<InventoryAdjustment & { productName: string }>>;
  checkStockAvailability(productId: string, requiredQuantity: number): Promise<{ available: boolean; currentStock: number; deficit?: number }>;
  
  getSubscriptionPlans(): Promise<SubscriptionPlan[]>;
  getSubscriptionPlan(id: string): Promise<SubscriptionPlan | undefined>;
  createSubscriptionPlan(plan: InsertSubscriptionPlan): Promise<SubscriptionPlan>;
  
  getCartItems(sessionId: string, client?: any): Promise<CartItem[]>;
  migrateCartToSession(oldSessionId: string, newSessionId: string): Promise<void>;
  addToCart(item: InsertCartItem): Promise<CartItem>;
  updateCartItemQuantity(id: string, quantity: number): Promise<CartItem | undefined>;
  removeFromCart(id: string): Promise<void>;
  clearCart(sessionId: string): Promise<void>;
  
  getRetailCart(sessionId: string, client?: any): Promise<Array<RetailCartItem & { retailProduct: RetailProduct & { flavor: Flavor | null, flavors: Flavor[] } }>>;
  addRetailProductToCart(item: InsertRetailCartItem): Promise<RetailCartItem>;
  updateRetailCartItemQuantity(id: string, quantity: number): Promise<RetailCartItem | undefined>;
  removeRetailCartItem(id: string): Promise<void>;
  clearRetailCart(sessionId: string): Promise<void>;
  
  // NEW SCHEMA - Retail Subscriptions
  getRetailSubscriptionByStripeId(stripeSubscriptionId: string): Promise<RetailSubscription | undefined>;
  getRetailSubscriptionBySessionId(sessionId: string): Promise<RetailSubscription | undefined>;
  createRetailSubscription(subscription: InsertRetailSubscription): Promise<RetailSubscription>;
  updateRetailSubscriptionByStripeId(stripeSubscriptionId: string, updates: Partial<RetailSubscription>): Promise<RetailSubscription | undefined>;
  
  getRetailSubscriptionItems(subscriptionId: string): Promise<Array<RetailSubscriptionItem & { retailProduct: RetailProduct & { flavor: Flavor } }>>;
  addRetailSubscriptionItem(item: InsertRetailSubscriptionItem): Promise<RetailSubscriptionItem>;
  
  getWholesaleCustomers(): Promise<WholesaleCustomer[]>;
  getWholesaleCustomer(id: string): Promise<WholesaleCustomer | undefined>;
  getWholesaleCustomerByEmail(email: string): Promise<WholesaleCustomer | undefined>;
  getWholesaleCustomerByAnyEmail(email: string): Promise<WholesaleCustomer | undefined>;
  getWholesaleCustomerByUserId(userId: string): Promise<WholesaleCustomer | undefined>;
  createWholesaleCustomer(customer: InsertWholesaleCustomer): Promise<WholesaleCustomer>;
  updateWholesaleCustomer(id: string, updates: Partial<InsertWholesaleCustomer>): Promise<WholesaleCustomer | undefined>;
  deleteWholesaleCustomer(id: string): Promise<void>;
  importWholesaleCustomers(csvData: any[]): Promise<{ imported: number; failed: number; errors: string[]; locationsAdded: number; usersCreated: number }>;
  
  getWholesaleLocations(customerId: string): Promise<WholesaleLocation[]>;
  getWholesaleLocation(id: string): Promise<WholesaleLocation | undefined>;
  createWholesaleLocation(location: InsertWholesaleLocation): Promise<WholesaleLocation>;
  updateWholesaleLocation(id: string, updates: Partial<InsertWholesaleLocation> & { geocodedAt?: Date | null }): Promise<WholesaleLocation | undefined>;
  deleteWholesaleLocation(id: string): Promise<void>;
  
  getWholesaleOrders(options?: { limit?: number; offset?: number }): Promise<{ orders: Array<WholesaleOrder & { locationName: string | null; locationEmail: string | null; locationContactName: string | null; locationContactPhone: string | null }>; total: number }>;
  getWholesaleOrder(id: string): Promise<WholesaleOrder | undefined>;
  getWholesaleOrdersByDeliveryDate(deliveryDate: Date): Promise<WholesaleOrder[]>;
  getWholesaleOrdersByDeliveryDateRange(startDate: Date, endDate: Date): Promise<WholesaleOrder[]>;
  getWeeklyBoardOrders(start: Date, end: Date, opts?: { allOpen?: boolean; completedOnly?: boolean }): Promise<{
    retail: Array<{ id: string; userId: string | null; orderNumber: string; customerName: string; pickupDate: Date | null; orderDate: Date; status: string; isSubscriptionOrder: boolean; totalAmount: string; notes: string | null; fulfillmentMethod: string; shipCity: string | null; shipState: string | null; shippingQuote: unknown; shippingLabels: unknown; items: Array<{ flavorName: string; unitDescription: string; quantity: number; notes: string | null }> }>;
    wholesale: Array<{ id: string; customerId: string; invoiceNumber: string; businessName: string; city: string | null; locationName: string | null; fulfillmentMethod: string; deliveryDate: Date | null; orderDate: Date; status: string; totalAmount: string; notes: string | null; items: Array<{ unitTypeName: string; flavorName: string; quantity: number }> }>;
  }>;
  getWholesaleOrdersByCustomerId(customerId: string): Promise<Array<WholesaleOrder & { items: Array<WholesaleOrderItem & { productName: string | null; unitTypeName: string | null; flavorName: string | null }> }>>;
  getWholesaleOrderWithDetails(id: string): Promise<{
    order: WholesaleOrder;
    customer: WholesaleCustomer;
    items: Array<WholesaleOrderItem & { product: { name: string; flavor: string } }>;
  } | undefined>;
  createWholesaleOrder(order: InsertWholesaleOrder): Promise<WholesaleOrder>;
  setWholesaleOrderStatus(id: string, status: string, userId?: string, mayChange?: WholesaleStatusRule): Promise<{ order: WholesaleOrder; stockWarnings: string[] } | undefined>;
  updateWholesaleOrderDeliveryDate(id: string, deliveryDate: Date | null): Promise<WholesaleOrder | undefined>;
  generateNextInvoiceNumber(): Promise<string>;
  
  getWholesaleOrderItems(orderId: string): Promise<WholesaleOrderItem[]>;
  getAllWholesaleOrderItems(): Promise<WholesaleOrderItem[]>;
  createWholesaleOrderItem(item: InsertWholesaleOrderItem): Promise<WholesaleOrderItem>;
  deleteWholesaleOrderItems(orderId: string): Promise<void>;
  updateWholesaleOrder(id: string, updates: { 
    totalAmount?: string; 
    poNumber?: string | null;
    notes?: string | null;
    dueDate?: Date | null;
    paidAt?: Date | null;
    paidByUserId?: string | null;
    // ACH is asynchronous: initiated = debit authorised, paidAt = funds actually received.
    paymentInitiatedAt?: Date | null;
    paymentFailedAt?: Date | null;
    stripePaymentIntentId?: string | null;
    invoiceSentAt?: Date | null;
    // Address chosen for this order (guest form, or typed in a send dialog),
    // and whether it was a deliberate choice (only then does it override routing).
    contactEmail?: string | null;
    contactEmailChosen?: boolean;
    // Delivery <-> pickup after the fact; pickup carries a null location.
    fulfillmentMethod?: 'delivery' | 'pickup';
    locationId?: string | null;
  }): Promise<WholesaleOrder | undefined>;
  
  saveWholesaleOrderEdit(orderId: string, edit: {
    fields?: { fulfillmentMethod?: 'delivery' | 'pickup'; locationId?: string | null; poNumber?: string | null; notes?: string | null };
    lines?: Array<{ unitTypeId: string; flavorId: string; quantity: number; unitPrice: string }>;
  }, userId?: string): Promise<{ order: WholesaleOrder | undefined } & WholesaleStockMove>;
  saveWholesaleOrderLineEdit(orderId: string, itemId: string, updates: { quantity?: number; unitPrice?: string }, userId?: string): Promise<({ totalAmount: string } & WholesaleStockMove) | undefined>;
  deleteRoutesContainingOrder(orderId: string): Promise<number>;

  getAllWholesalePricing(): Promise<WholesalePricing[]>;
  getWholesalePricing(customerId: string): Promise<WholesalePricing[]>;
  getWholesalePrice(customerId: string, productTypeId: string): Promise<WholesalePricing | undefined>;
  setWholesalePrice(pricing: InsertWholesalePricing): Promise<WholesalePricing>;
  getProductTypes(): Promise<ProductType[]>;
  createProductType(productType: InsertProductType): Promise<ProductType>;
  updateProductType(id: string, updates: Partial<ProductType>): Promise<ProductType | undefined>;
  
  getRetailCustomers(searchQuery?: string): Promise<Array<{
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phoneNumber: string;
    subscriptionCount: number;
    activeSubscriptionCount: number;
  }>>;
  
  createRetailCheckoutSession(session: InsertRetailCheckoutSession): Promise<RetailCheckoutSession>;
  getRetailCheckoutSessionByPaymentIntent(paymentIntentId: string): Promise<RetailCheckoutSession | undefined>;
  deleteRetailCheckoutSession(id: string): Promise<void>;
  
  getRetailOrders(options?: { limit?: number; offset?: number; status?: string }): Promise<{ orders: RetailOrder[]; total: number }>;
  getRetailOrderCounts(): Promise<Record<string, number>>;
  getRetailOrder(id: string): Promise<RetailOrder | undefined>;
  getRetailOrdersByUserId(userId: string): Promise<RetailOrder[]>;
  getRetailOrderWithDetails(id: string): Promise<{
    order: RetailOrder;
    items: Array<RetailOrderItem & { product: Product }>;
  } | undefined>;
  getRetailOrdersWithDetailsByUserId(userId: string): Promise<Array<{
    order: RetailOrder;
    items: Array<RetailOrderItem & { product: Product }>;
    lines: CustomerOrderLine[];
  }>>;
  createRetailOrder(order: InsertRetailOrder): Promise<RetailOrder>;
  createRetailOrderItem(item: InsertRetailOrderItem): Promise<RetailOrderItem>;
  updateRetailOrderStatus(id: string, status: string, userId?: string, mayChange?: RetailStatusRule): Promise<RetailOrder | undefined>;
  cancelRetailOrderWithInventoryRestore(id: string, staffUserId: string, reason: string): Promise<void>;
  generateNextOrderNumber(): Promise<string>;
  applyWholesaleOrderStock(orderId: string, action: 'apply' | 'restore', userId?: string, inSameTransaction?: (client: StockTransactionClient) => Promise<void>, onceHeld?: (client: StockTransactionClient, held: WholesaleOrderRowHeld | undefined) => Promise<void>): Promise<{ changed: boolean; warnings: string[] }>;
  
  createPasswordResetToken(userId: string, token: string, expiresAt: Date): Promise<void>;
  getPasswordResetToken(token: string): Promise<{ id: string; userId: string; expiresAt: Date; used: boolean } | undefined>;
  markPasswordResetTokenAsUsed(token: string): Promise<void>;
  updateUserPassword(userId: string, hashedPassword: string): Promise<void>;
  getUserByEmail(email: string): Promise<User | undefined>;
  
  // CRM - Lead management
  getLeads(filters?: { status?: string; priorityLevel?: string; assignedToUserId?: string }): Promise<Lead[]>;
  getLead(id: string): Promise<Lead | undefined>;
  createLead(lead: InsertLead): Promise<Lead>;
  updateLead(id: string, updates: Partial<InsertLead>): Promise<Lead | undefined>;
  deleteLead(id: string): Promise<void>;
  searchLeads(query: string): Promise<Lead[]>;
  getLeadsNeedingGeocode(): Promise<Lead[]>;
  getLeadsForVisitWeek(monday: string): Promise<Lead[]>;

  // CRM - Touch point management
  getLeadTouchPoints(leadId: string): Promise<LeadTouchPoint[]>;
  createLeadTouchPoint(touchPoint: InsertLeadTouchPoint): Promise<LeadTouchPoint>;
  markLeadVisited(leadId: string, createdByUserId: string, notes: string | null, subject?: string): Promise<Lead | undefined>;
  undoLeadVisit(leadId: string): Promise<Lead | undefined>;
  getRecentTouchPoints(limit?: number): Promise<Array<LeadTouchPoint & { leadBusinessName: string; createdByName: string }>>;
  
  // ACCOUNTING MODULE - Plaid Items
  getPlaidItems(): Promise<PlaidItem[]>;
  getPlaidItem(id: string): Promise<PlaidItem | undefined>;
  getPlaidItemByItemId(itemId: string): Promise<PlaidItem | undefined>;
  createPlaidItem(item: InsertPlaidItem): Promise<PlaidItem>;
  updatePlaidItemCursor(id: string, cursor: string): Promise<void>;
  deletePlaidItem(id: string): Promise<void>;
  
  // ACCOUNTING MODULE - Plaid Accounts
  getPlaidAccounts(plaidItemId: string): Promise<PlaidAccount[]>;
  getAllPlaidAccounts(): Promise<PlaidAccount[]>;
  getPlaidAccount(id: string): Promise<PlaidAccount | undefined>;
  getPlaidAccountByAccountId(accountId: string): Promise<PlaidAccount | undefined>;
  createPlaidAccount(account: InsertPlaidAccount): Promise<PlaidAccount>;
  updatePlaidAccountStatus(id: string, isActive: boolean): Promise<void>;
  
  // ACCOUNTING MODULE - Categories
  getAccountingCategories(): Promise<AccountingCategory[]>;
  getAccountingCategory(id: string): Promise<AccountingCategory | undefined>;
  createAccountingCategory(category: InsertAccountingCategory): Promise<AccountingCategory>;
  updateAccountingCategory(id: string, updates: Partial<InsertAccountingCategory>): Promise<AccountingCategory | undefined>;
  deleteAccountingCategory(id: string): Promise<void>;
  seedDefaultCategories(): Promise<void>;
  
  // ACCOUNTING MODULE - Transactions
  getAccountingTransactions(filters?: {
    startDate?: Date;
    endDate?: Date;
    categoryId?: string;
    allocated?: boolean;
    search?: string;
    plaidAccountId?: string;
    limit?: number;
    offset?: number;
  }): Promise<Array<AccountingTransaction & { allocations: TransactionAllocation[] }>>;
  getAccountingTransaction(id: string): Promise<AccountingTransaction | undefined>;
  createAccountingTransaction(transaction: InsertAccountingTransaction): Promise<AccountingTransaction>;
  createAccountingTransactions(transactions: InsertAccountingTransaction[]): Promise<AccountingTransaction[]>;
  getAccountingTransactionByTransactionId(transactionId: string): Promise<AccountingTransaction | undefined>;
  
  // ACCOUNTING MODULE - Allocations
  getTransactionAllocations(transactionId: string): Promise<TransactionAllocation[]>;
  createTransactionAllocation(allocation: InsertTransactionAllocation): Promise<TransactionAllocation>;
  deleteTransactionAllocations(transactionId: string): Promise<void>;
  bulkAllocateTransactions(transactionIds: string[], categoryId: string): Promise<void>;
  
  // ACCOUNTING MODULE - Financial Summary
  getFinancialSummary(startDate?: Date, endDate?: Date): Promise<{
    totalIncome: number;
    totalExpenses: number;
    netIncome: number;
    incomeByCategory: Array<{ categoryId: string | null; categoryName: string; amount: number }>;
    expensesByCategory: Array<{ categoryId: string | null; categoryName: string; amount: number }>;
    transfersByCategory: Array<{ categoryId: string | null; categoryName: string; amount: number }>;
    unallocatedIncome: number;
    unallocatedExpenses: number;
  }>;
  
  // DELIVERY ROUTE OPTIMIZATION
  getDeliveryStops(): Promise<DeliveryStop[]>;
  getDeliveryStop(id: string): Promise<DeliveryStop | undefined>;
  createDeliveryStop(stop: InsertDeliveryStop): Promise<DeliveryStop>;
  updateDeliveryStop(id: string, updates: Partial<InsertDeliveryStop>): Promise<DeliveryStop | undefined>;
  deleteDeliveryStop(id: string): Promise<void>;
  
  getDeliveryRoutes(): Promise<DeliveryRoute[]>;
  getDeliveryRoute(id: string): Promise<DeliveryRoute | undefined>;
  createDeliveryRoute(route: InsertDeliveryRoute): Promise<DeliveryRoute>;
  deleteDeliveryRoute(id: string): Promise<void>;
  
  getDeliveryRouteStops(routeId: string): Promise<DeliveryRouteStop[]>;
  createDeliveryRouteStop(stop: InsertDeliveryRouteStop): Promise<DeliveryRouteStop>;
  
  getWholesaleLocationsNeedingGeocode(): Promise<WholesaleLocation[]>;
  
  seedData(): Promise<void>;
}

/**
 * A rule a retail order's status change has to pass, asked of the order as it stands under
 * the row lock the change is made under. A check made on an earlier read can be out of date
 * by the time the change is written: two requests both saw "pending", and the slower one
 * moved an order back out of fulfilled (review, 2026-12-15).
 */
export type RetailStatusRule = (current: RetailOrderAsHeld) => boolean;
/**
 * The order as a rule sees it under the lock. `scheduledFor` is the stored moment of the
 * day it is set for, pickup or delivery: Driver Mode's tap says which day's list it was
 * made on, and the rule holds it to that (review, 2026-12-24).
 */
export type RetailOrderAsHeld = { status: string; fulfillmentMethod: string; scheduledFor: Date | null };

/** The rule said no: the order was left as it is. */
export class RetailStatusChangeRefused extends Error {
  constructor(public current: RetailOrderAsHeld) {
    super(`A change of status from ${current.status} was refused`);
  }
}

/**
 * "Cancel order with refund" found the order closed to it under its lock: fulfilled or
 * cancelled since the page and the route last read it, or gone. Nothing was changed, and
 * the route asks Stripe for nothing.
 */
export class RetailCancelRefused extends Error {
  constructor(public reason: "not_found" | "cancelled" | "fulfilled") {
    super(`A cancellation was refused: the order is ${reason === "not_found" ? "not there" : reason}`);
  }
}

/**
 * A change of status found the order in the middle of "Cancel order with refund":
 * cancelled, with its refund not back from Stripe yet. The order was left as it is. The
 * message is for the person who asked.
 */
export class RetailOrderBeingCancelled extends Error {
  constructor() {
    super("This order is being cancelled with a refund right now, so it was left as it is. Look at it again in a moment.");
  }
}

/**
 * A change of status found the order cancelled with a refund whose fate was never put on
 * its record: the request that cancelled it ended without Stripe's answer, or the server
 * stopped under it (server/cancel-money-lock.ts). The order was left as it is. The message
 * is for the person who asked.
 */
export class RetailOrderRefundUnconfirmed extends Error {
  constructor() {
    super(`This order was cancelled with a refund that hasn't been confirmed, so it was left as it is. ${CHECK_REFUND}`);
  }
}

/**
 * No change of status while an order's cancellation is waiting for its refund (review,
 * 2026-12-24; server/cancel-money-lock.ts). A page still showing the order as open could
 * mark it fulfilled in those seconds: the refund then went to the card and was never put on
 * the record, since the order was no longer cancelled, and it read fulfilled and paid in
 * full. The order's row is locked here first, so two changes at once wait for each other on
 * the row and not on the cancellation's lock, which is asked for without waiting.
 *
 * Nor afterwards, for as long as the refund's fate is not on the order's record (a second
 * review, that day): moved out of Cancelled then, the order read as open and paid, and
 * Stripe's notice of the refund found no cancelled order to put it on.
 */
async function mustNotBeMidCancellation(client: { query: (text: string, values?: any[]) => Promise<{ rows: any[] }> }, id: string): Promise<void> {
  await client.query(`SELECT 1 FROM retail_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
  if (!(await cancellationMoneyIsFree(client, id))) throw new RetailOrderBeingCancelled();
  if (await cancelRefundIsUnconfirmed(client, id)) throw new RetailOrderRefundUnconfirmed();
}

/**
 * Lock a retail order's row for the rest of the transaction and put the rule to it. False
 * when there is no such order; throws RetailStatusChangeRefused when the rule says no.
 */
async function holdRetailOrderFor(client: { query: (text: string, values?: any[]) => Promise<{ rows: any[] }> }, id: string, mayChange: RetailStatusRule): Promise<boolean> {
  const { rows } = await client.query(
    // pickup_date holds UTC with no zone. It is read as text that says so, so the moment
    // is the same whichever driver, and whatever time zone the server, reads it.
    `SELECT status, fulfillment_method, to_char(pickup_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS scheduled_utc
       FROM retail_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [id],
  );
  if (!rows[0]) return false;
  const scheduledFor = rows[0].scheduled_utc ? new Date(rows[0].scheduled_utc as string) : null;
  const current: RetailOrderAsHeld = {
    status: rows[0].status as string,
    fulfillmentMethod: rows[0].fulfillment_method as string,
    scheduledFor: scheduledFor && !Number.isNaN(scheduledFor.getTime()) ? scheduledFor : null,
  };
  if (!mayChange(current)) throw new RetailStatusChangeRefused(current);
  return true;
}

/**
 * A rule a wholesale order's status change has to pass, asked of the order as it stands
 * under its row lock: the lock a delivery, a walk back, a line edit and a delete take
 * (applyWholesaleOrderStock), in the transaction that writes the status and moves the
 * stock (setWholesaleOrderStatus). Driver Mode's Delivered and Undo say which day's list they
 * were tapped on, and the rule holds the tap to that list (2026-12-24). The driver's page
 * can be a minute behind the office, and longer with no signal: an order moved to another
 * day, changed to a pickup or taken off its day since was marked delivered all the same by
 * a tap on its old card, and its stock taken off the shelf.
 */
export type WholesaleStatusRule = (current: WholesaleOrderAsHeld) => boolean;
/** The order as a rule sees it under the lock. `deleted` is one in the Deleted tab. */
export type WholesaleOrderAsHeld = { status: string; fulfillmentMethod: string; deliveryDate: Date | null; deleted: boolean };

/** The rule said no: the order was left as it is. */
export class WholesaleStatusChangeRefused extends Error {
  constructor(public current: WholesaleOrderAsHeld) {
    super(`A change of a wholesale order's status from ${current.status} was refused`);
  }
}

/**
 * What a retail order had been paid, written down as it is cancelled (owner's task,
 * 2026-12-22; server/cancelled-order-money.ts). SQL for the new `amount_paid` of the row
 * `o`, read as it stands before the change.
 *
 * An order's paid amount is null until something pins it, and is read through
 * effectiveAmountPaid (server/retail-order-edits.ts), which takes an order paid through
 * Stripe as paid in full and a cancelled one as paid nothing. So cancelling alone turned
 * "paid $50" into "nothing kept", whether or not the $50 ever went back. Pinned here, the
 * figure stays until a refund takes it off.
 *
 * This is that function's rule for an order not yet cancelled: a stored figure stands; with
 * none, an order paid through Stripe was paid what it owes (its total, less a keg deposit
 * already handed back), and any other has nothing to write down. An order that is already
 * cancelled is left as it is: one cancelled before this was written has no figure, and
 * nothing says what became of its payment.
 */
const PAID_AS_CANCELLED = (o: string) => `
  CASE
    WHEN ${o}.amount_paid IS NOT NULL OR ${o}.status = 'cancelled' THEN ${o}.amount_paid
    WHEN ${o}.stripe_payment_intent_id IS NULL AND ${o}.stripe_invoice_id IS NULL THEN NULL
    ELSE GREATEST(0, ${o}.total_amount - CASE WHEN ${o}.deposit_refunded_at IS NOT NULL THEN COALESCE(${o}.deposit_amount, 0) ELSE 0 END)
  END`;

/** The connection applyWholesaleOrderStock holds its transaction on, as its `inSameTransaction` sees it. */
export type StockTransactionClient = { query: (text: string, params?: any[]) => Promise<unknown> };
/** The order's row as applyWholesaleOrderStock reads it when it takes the lock, for its `onceHeld`. */
export type WholesaleOrderRowHeld = { status: string; fulfillment_method: string; delivery_date: Date | null; deleted_at: Date | null };

export class PostgresStorage implements IStorage {
  sessionStore: any;

  constructor() {
    this.sessionStore = new PostgresSessionStore({ 
      // Typed as Neon's pool (db-pool.ts); the session store wants pg's, which it matches in API.
      pool: pool as unknown as PgPool,
      tableName: "sessions",
      createTableIfMissing: true
    });
  }

  async getUser(id: string): Promise<User | undefined> {
    const result = await db.select().from(users).where(eq(users.id, id));
    return result[0];
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    const result = await db.select().from(users).where(eq(users.username, username));
    return result[0];
  }

  async getUserByPhoneNumber(phoneNumber: string): Promise<User | undefined> {
    const result = await db.select().from(users).where(eq(users.phoneNumber, phoneNumber));
    return result[0];
  }

  async getUserByEmailOrUsername(emailOrUsername: string): Promise<User | undefined> {
    const result = await db.select().from(users).where(
      sql`LOWER(${users.email}) = LOWER(${emailOrUsername}) OR ${users.username} = ${emailOrUsername}`
    );
    return result[0];
  }

  async createUser(userData: InsertUser): Promise<User> {
    // One phone format everywhere — normalize at the door, not at every caller.
    const result = await db.insert(users).values({
      ...userData,
      ...(userData.phoneNumber ? { phoneNumber: formatPhoneNumber(userData.phoneNumber) } : {}),
    }).returning();
    return result[0];
  }

  async getAllUsers(): Promise<User[]> {
    return await db.select().from(users);
  }

  async updateUserRole(id: string, role: string): Promise<User | undefined> {
    const isAdmin = role === 'admin' || role === 'super_admin';
    const result = await db
      .update(users)
      .set({ 
        role, 
        isAdmin,
        updatedAt: new Date() 
      })
      .where(eq(users.id, id))
      .returning();
    return result[0];
  }

  async updateUserStripeId(id: string, stripeCustomerId: string): Promise<User | undefined> {
    const result = await db
      .update(users)
      .set({ 
        stripeCustomerId,
        updatedAt: new Date() 
      })
      .where(eq(users.id, id))
      .returning();
    return result[0];
  }

  async getUsersWithoutStripeId(): Promise<User[]> {
    const result = await db
      .select()
      .from(users)
      .where(
        and(
          sql`${users.stripeCustomerId} IS NULL`,
          eq(users.role, 'user')
        )
      );
    return result;
  }

  async getUsersByRole(role: string): Promise<User[]> {
    const result = await db
      .select()
      .from(users)
      .where(eq(users.role, role));
    return result;
  }

  async getNotificationEmails(): Promise<string[]> {
    const rows = await db
      .select({ email: users.email })
      .from(users)
      .where(and(inArray(users.role, ['admin', 'super_admin']), isNotNull(users.email)));
    return Array.from(new Set(rows.map((r) => r.email!.trim()).filter((e) => e.length > 0)));
  }

  async startImpersonation(adminUserId: string, impersonatedUserId: string, ipAddress?: string, userAgent?: string): Promise<ImpersonationLog> {
    return await pool.connect().then(async (client) => {
      try {
        await client.query('BEGIN');
        
        // Find any active impersonation logs for this admin
        const activeLogResult = await client.query(`
          SELECT id FROM impersonation_logs
          WHERE admin_user_id = $1 AND ended_at IS NULL
          LIMIT 1
        `, [adminUserId]);
        
        // Close any active sessions
        if (activeLogResult.rows.length > 0) {
          await client.query(`
            UPDATE impersonation_logs
            SET ended_at = NOW()
            WHERE id = $1
          `, [activeLogResult.rows[0].id]);
        }
        
        // Create new impersonation log
        const result = await client.query(`
          INSERT INTO impersonation_logs (admin_user_id, impersonated_user_id, ip_address, user_agent)
          VALUES ($1, $2, $3, $4)
          RETURNING id, admin_user_id, impersonated_user_id, ip_address, user_agent, started_at, ended_at
        `, [adminUserId, impersonatedUserId, ipAddress, userAgent]);
        
        await client.query('COMMIT');
        
        const row = result.rows[0];
        return {
          id: row.id,
          adminUserId: row.admin_user_id,
          impersonatedUserId: row.impersonated_user_id,
          ipAddress: row.ip_address,
          userAgent: row.user_agent,
          startedAt: row.started_at,
          endedAt: row.ended_at,
        };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async endImpersonation(logId: string): Promise<void> {
    await db
      .update(impersonationLogs)
      .set({ endedAt: new Date() })
      .where(eq(impersonationLogs.id, logId));
  }

  async getActiveImpersonation(adminUserId: string): Promise<ImpersonationLog | undefined> {
    const result = await db
      .select()
      .from(impersonationLogs)
      .where(
        and(
          eq(impersonationLogs.adminUserId, adminUserId),
          sql`${impersonationLogs.endedAt} IS NULL`
        )
      )
      .limit(1);
    
    return result[0];
  }

  async getImpersonationLogById(logId: string): Promise<ImpersonationLog | undefined> {
    const result = await db
      .select()
      .from(impersonationLogs)
      .where(eq(impersonationLogs.id, logId))
      .limit(1);
    
    return result[0];
  }

  async listImpersonationLogs(adminUserId?: string): Promise<ImpersonationLog[]> {
    const query = db.select().from(impersonationLogs);
    
    if (adminUserId) {
      return await query.where(eq(impersonationLogs.adminUserId, adminUserId)).orderBy(desc(impersonationLogs.startedAt));
    }
    
    return await query.orderBy(desc(impersonationLogs.startedAt));
  }

  async createVerificationCode(codeData: InsertVerificationCode): Promise<VerificationCode> {
    const result = await db.insert(verificationCodes).values(codeData).returning();
    return result[0];
  }

  async getLatestVerificationCode(phoneNumber: string): Promise<VerificationCode | undefined> {
    const result = await db
      .select()
      .from(verificationCodes)
      .where(eq(verificationCodes.phoneNumber, phoneNumber))
      .orderBy(desc(verificationCodes.createdAt))
      .limit(1);
    return result[0];
  }

  async getLatestVerificationCodeByPurpose(phoneNumber: string, purpose: 'registration' | 'login'): Promise<VerificationCode | undefined> {
    const result = await db
      .select()
      .from(verificationCodes)
      .where(
        and(
          eq(verificationCodes.phoneNumber, phoneNumber),
          eq(verificationCodes.purpose, purpose)
        )
      )
      .orderBy(desc(verificationCodes.createdAt))
      .limit(1);
    return result[0];
  }

  async markVerificationCodeAsVerified(id: string): Promise<void> {
    await db
      .update(verificationCodes)
      .set({ verified: true })
      .where(eq(verificationCodes.id, id));
  }

  async markVerificationCodeAsConsumed(id: string): Promise<void> {
    await db
      .update(verificationCodes)
      .set({ consumedAt: new Date() })
      .where(eq(verificationCodes.id, id));
  }

  async incrementVerificationAttempts(id: string): Promise<void> {
    await db
      .update(verificationCodes)
      .set({ attempts: sql`${verificationCodes.attempts} + 1` })
      .where(eq(verificationCodes.id, id));
  }

  async createEmailVerificationCode(codeData: InsertEmailVerificationCode): Promise<EmailVerificationCode> {
    const result = await db.insert(emailVerificationCodes).values(codeData).returning();
    return result[0];
  }

  async getLatestEmailVerificationCode(email: string): Promise<EmailVerificationCode | undefined> {
    const result = await db
      .select()
      .from(emailVerificationCodes)
      .where(sql`LOWER(${emailVerificationCodes.email}) = LOWER(${email})`)
      .orderBy(desc(emailVerificationCodes.createdAt))
      .limit(1);
    return result[0];
  }

  /**
   * Look up an unconsumed magic-link token. Matches on the token alone — it carries its
   * own entropy, so the caller does not supply an email that could be probed.
   */
  async getEmailVerificationCodeByToken(token: string): Promise<EmailVerificationCode | undefined> {
    if (!token) return undefined;
    const result = await db
      .select()
      .from(emailVerificationCodes)
      .where(and(
        eq(emailVerificationCodes.loginToken, token),
        eq(emailVerificationCodes.verified, false),
      ))
      .limit(1);
    return result[0];
  }

  async getLatestEmailVerificationCodeByPurpose(email: string, purpose: 'registration' | 'login' | 'retail_2fa'): Promise<EmailVerificationCode | undefined> {
    const result = await db
      .select()
      .from(emailVerificationCodes)
      .where(
        and(
          sql`LOWER(${emailVerificationCodes.email}) = LOWER(${email})`,
          eq(emailVerificationCodes.purpose, purpose)
        )
      )
      .orderBy(desc(emailVerificationCodes.createdAt))
      .limit(1);
    return result[0];
  }

  async markEmailVerificationCodeAsVerified(id: string): Promise<void> {
    await db
      .update(emailVerificationCodes)
      .set({ verified: true })
      .where(eq(emailVerificationCodes.id, id));
  }

  async markEmailVerificationCodeAsConsumed(id: string): Promise<void> {
    await db
      .update(emailVerificationCodes)
      .set({ consumedAt: new Date() })
      .where(eq(emailVerificationCodes.id, id));
  }

  async incrementEmailVerificationAttempts(id: string): Promise<void> {
    await db
      .update(emailVerificationCodes)
      .set({ attempts: sql`${emailVerificationCodes.attempts} + 1` })
      .where(eq(emailVerificationCodes.id, id));
  }

  async getProducts(includeInactive = false): Promise<Product[]> {
    if (includeInactive) {
      return await db.select().from(products);
    }
    return await db.select().from(products).where(eq(products.isActive, true));
  }

  async getProduct(id: string): Promise<Product | undefined> {
    const result = await db.select().from(products).where(eq(products.id, id));
    return result[0];
  }

  async createProduct(insertProduct: InsertProduct): Promise<Product> {
    const result = await db.insert(products).values(insertProduct).returning();
    return result[0];
  }

  async updateProduct(id: string, updates: Partial<InsertProduct>): Promise<Product | undefined> {
    const result = await db
      .update(products)
      .set(updates)
      .where(eq(products.id, id))
      .returning();
    return result[0];
  }

  async updateProductStock(id: string, stockQuantity: number): Promise<Product | undefined> {
    const result = await db
      .update(products)
      .set({ stockQuantity, inStock: stockQuantity > 0 })
      .where(eq(products.id, id))
      .returning();
    return result[0];
  }

  async getLowStockProducts(): Promise<Product[]> {
    const allProducts = await db.select().from(products);
    return allProducts.filter(p => p.stockQuantity <= p.lowStockThreshold);
  }

  async createInventoryAdjustment(adjustment: InsertInventoryAdjustment): Promise<InventoryAdjustment> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const productResult = await client.query(
        'SELECT stock_quantity FROM products WHERE id = $1 FOR UPDATE',
        [adjustment.productId]
      );

      if (productResult.rows.length === 0) {
        throw new Error('Product not found');
      }

      const currentStock = productResult.rows[0].stock_quantity;
      const newStock = currentStock + adjustment.quantity;

      await client.query(
        'UPDATE products SET stock_quantity = $1, in_stock = $2 WHERE id = $3',
        [newStock, newStock > 0, adjustment.productId]
      );

      const adjustmentResult = await client.query(
        `INSERT INTO inventory_adjustments 
        (product_id, quantity, reason, staff_user_id, order_id, order_type, batch_metadata, notes)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *`,
        [
          adjustment.productId,
          adjustment.quantity,
          adjustment.reason,
          adjustment.staffUserId || null,
          adjustment.orderId || null,
          adjustment.orderType || null,
          adjustment.batchMetadata || null,
          adjustment.notes || null
        ]
      );

      await client.query('COMMIT');

      const row = adjustmentResult.rows[0];
      return {
        id: row.id,
        productId: row.product_id,
        quantity: row.quantity,
        reason: row.reason,
        staffUserId: row.staff_user_id,
        orderId: row.order_id,
        orderType: row.order_type,
        batchMetadata: row.batch_metadata,
        notes: row.notes,
        createdAt: row.created_at
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getInventoryAdjustments(filters?: { productId?: string; reason?: string; limit?: number }): Promise<Array<InventoryAdjustment & { productName: string }>> {
    let query = sql`
      SELECT 
        ia.*,
        p.name as product_name
      FROM inventory_adjustments ia
      JOIN products p ON ia.product_id = p.id
      WHERE 1=1
    `;

    if (filters?.productId) {
      query = sql`${query} AND ia.product_id = ${filters.productId}`;
    }

    if (filters?.reason) {
      query = sql`${query} AND ia.reason = ${filters.reason}`;
    }

    query = sql`${query} ORDER BY ia.created_at DESC`;

    if (filters?.limit) {
      query = sql`${query} LIMIT ${filters.limit}`;
    }

    const result = await db.execute(query);
    
    return result.rows.map((row: any) => ({
      id: row.id,
      productId: row.product_id,
      quantity: row.quantity,
      reason: row.reason,
      staffUserId: row.staff_user_id,
      orderId: row.order_id,
      orderType: row.order_type,
      batchMetadata: row.batch_metadata,
      notes: row.notes,
      createdAt: row.created_at,
      productName: row.product_name
    }));
  }

  async checkStockAvailability(productId: string, requiredQuantity: number): Promise<{ available: boolean; currentStock: number; deficit?: number }> {
    const product = await this.getProduct(productId);
    if (!product) {
      throw new Error('Product not found');
    }

    const available = product.stockQuantity >= requiredQuantity;
    const deficit = available ? undefined : requiredQuantity - product.stockQuantity;

    return {
      available,
      currentStock: product.stockQuantity,
      deficit
    };
  }

  // NEW SCHEMA - Flavor management implementation
  async getFlavors(includeInactive = false): Promise<Flavor[]> {
    if (includeInactive) {
      return await db.select().from(flavors).orderBy(flavors.displayOrder, flavors.name);
    }
    return await db.select().from(flavors).where(eq(flavors.isActive, true)).orderBy(flavors.displayOrder, flavors.name);
  }

  async getFlavor(id: string): Promise<Flavor | undefined> {
    const result = await db.select().from(flavors).where(eq(flavors.id, id));
    return result[0];
  }

  async createFlavor(insertFlavor: InsertFlavor): Promise<Flavor> {
    const result = await db.insert(flavors).values(insertFlavor).returning();
    return result[0];
  }

  async updateFlavor(id: string, updates: Partial<InsertFlavor>): Promise<Flavor | undefined> {
    const result = await db
      .update(flavors)
      .set(updates)
      .where(eq(flavors.id, id))
      .returning();
    return result[0];
  }

  async deleteFlavor(id: string): Promise<void> {
    await db.delete(flavors).where(eq(flavors.id, id));
  }

  // Retail orders scheduled for pickup on a given day (UTC day window).
  // Backs GET /api/retail/pickup-report.
  async getRetailOrdersByPickupDate(date: Date): Promise<RetailOrder[]> {
    const start = new Date(date);
    start.setUTCHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 1);

    return await db
      .select()
      .from(retailOrders)
      .where(
        and(
          isNull(retailOrders.deletedAt),
          gte(retailOrders.pickupDate, start),
          lt(retailOrders.pickupDate, end)
        )
      )
      .orderBy(asc(retailOrders.pickupDate));
  }

  // ===== Materials inventory module =====

  // Suppliers (excludes soft-deleted)
  async getSuppliers(): Promise<Supplier[]> {
    return await db
      .select()
      .from(suppliers)
      .where(isNull(suppliers.deletedAt))
      .orderBy(asc(suppliers.name));
  }

  async createSupplier(data: InsertSupplier): Promise<Supplier> {
    const result = await db.insert(suppliers).values(data).returning();
    return result[0];
  }

  async updateSupplier(id: string, updates: Partial<InsertSupplier>): Promise<Supplier | undefined> {
    const result = await db.update(suppliers).set(updates).where(eq(suppliers.id, id)).returning();
    return result[0];
  }

  /**
   * Delete a supplier — softly, so purchase-order history keeps its name — and
   * detach its materials in the same transaction: they show no supplier and use
   * the default lead time until someone reassigns them. A deleted supplier used
   * to stay joined to its materials, name and lead time included, while the
   * material form's supplier list no longer offered it. Returns how many ACTIVE
   * materials lost their supplier, for the confirmation.
   */
  async deleteSupplier(id: string): Promise<number> {
    return await db.transaction(async (tx) => {
      await tx.update(suppliers).set({ deletedAt: new Date() }).where(eq(suppliers.id, id));
      const detached = await tx
        .update(materials)
        .set({ supplierId: null })
        .where(eq(materials.supplierId, id))
        .returning({ isActive: materials.isActive, deletedAt: materials.deletedAt });
      return detached.filter((m) => m.isActive && !m.deletedAt).length;
    });
  }

  // Materials, enriched with supplier name + lead time for display
  async getMaterials(): Promise<(Material & { supplierName: string | null; supplierLeadTimeDays: number | null })[]> {
    const rows = await db
      .select({
        material: materials,
        supplierName: suppliers.name,
        supplierLeadTimeDays: suppliers.leadTimeDays,
      })
      .from(materials)
      // A deleted supplier is no supplier: no name, and the default lead time.
      .leftJoin(suppliers, and(eq(materials.supplierId, suppliers.id), isNull(suppliers.deletedAt)))
      .where(isNull(materials.deletedAt))
      .orderBy(asc(materials.title));
    return rows.map((r) => ({
      ...r.material,
      supplierName: r.supplierName ?? null,
      supplierLeadTimeDays: r.supplierLeadTimeDays ?? null,
    }));
  }

  async getMaterial(id: string): Promise<Material | undefined> {
    const result = await db.select().from(materials).where(eq(materials.id, id));
    return result[0];
  }

  async createMaterial(data: InsertMaterial): Promise<Material> {
    const result = await db.insert(materials).values(data).returning();
    return result[0];
  }

  async updateMaterial(id: string, updates: Partial<InsertMaterial>): Promise<Material | undefined> {
    const result = await db.update(materials).set(updates).where(eq(materials.id, id)).returning();
    return result[0];
  }

  async deleteMaterial(id: string): Promise<void> {
    await db.update(materials).set({ deletedAt: new Date() }).where(eq(materials.id, id));
  }

  // Recipes (processes) enriched with flavor name and their bill-of-materials
  async getProcesses(): Promise<(Process & {
    flavorName: string | null;
    finishedProductName: string | null;
    flavorRetired: boolean;
    materials: { id: string; materialId: string; units: string; materialTitle: string; materialUnit: string; materialCost: string; materialWasteRate: string }[];
  })[]> {
    const procRows = await db
      .select({
        process: processes,
        flavorName: flavors.name,
        finishedProductName: products.name,
        // The recipe's flavor — or the flavor of the finished product it stocks —
        // is switched off on the Flavors page (owner, 2026-09-23). Kept apart from
        // the recipe's own isActive, so switching the flavor back on brings the
        // recipe back without anyone editing it.
        flavorRetired: sql<boolean>`(coalesce(${flavors.isActive}, true) = false OR EXISTS (
          SELECT 1 FROM products fp JOIN flavors ff ON ff.id = fp.flavor_id
          WHERE fp.id = ${processes.finishedProductId} AND ff.is_active = false))`,
      })
      .from(processes)
      .leftJoin(flavors, eq(processes.flavorId, flavors.id))
      .leftJoin(products, eq(processes.finishedProductId, products.id))
      .where(isNull(processes.deletedAt))
      .orderBy(asc(processes.title));

    const bomRows = await db
      .select({
        id: processMaterials.id,
        processId: processMaterials.processId,
        materialId: processMaterials.materialId,
        units: processMaterials.units,
        materialTitle: materials.title,
        materialUnit: materials.unit,
        materialCost: materials.cost,
        materialWasteRate: materials.wasteRate,
      })
      .from(processMaterials)
      .innerJoin(materials, eq(processMaterials.materialId, materials.id));

    return procRows.map((p) => ({
      ...p.process,
      flavorName: p.flavorName ?? null,
      finishedProductName: p.finishedProductName ?? null,
      flavorRetired: !!p.flavorRetired,
      materials: bomRows
        .filter((b) => b.processId === p.process.id)
        .map((b) => ({
          id: b.id,
          materialId: b.materialId,
          units: b.units,
          materialTitle: b.materialTitle,
          materialUnit: b.materialUnit,
          materialCost: b.materialCost,
          materialWasteRate: b.materialWasteRate,
        })),
    }));
  }

  async createProcess(data: InsertProcess): Promise<Process> {
    const result = await db.insert(processes).values(data).returning();
    return result[0];
  }

  async updateProcess(id: string, updates: Partial<InsertProcess>): Promise<Process | undefined> {
    const result = await db.update(processes).set(updates).where(eq(processes.id, id)).returning();
    return result[0];
  }

  async deleteProcess(id: string): Promise<void> {
    await db.update(processes).set({ deletedAt: new Date() }).where(eq(processes.id, id));
  }

  // Bill-of-materials lines for a recipe. Changing these only affects FUTURE
  // productions — stock already drawn by past batches is deliberately untouched.
  async addProcessMaterial(data: InsertProcessMaterial): Promise<ProcessMaterial> {
    const result = await db.insert(processMaterials).values(data).returning();
    return result[0];
  }

  async updateProcessMaterial(id: string, units: string): Promise<ProcessMaterial | undefined> {
    const result = await db
      .update(processMaterials)
      .set({ units })
      .where(eq(processMaterials.id, id))
      .returning();
    return result[0];
  }

  async deleteProcessMaterial(id: string): Promise<void> {
    await db.delete(processMaterials).where(eq(processMaterials.id, id));
  }

  // Productions, enriched with recipe title + flavor, most recent first
  async getProductions(limit = 200): Promise<(Production & { processTitle: string; flavorName: string | null })[]> {
    const rows = await db
      .select({ production: productions, processTitle: processes.title, flavorName: flavors.name })
      .from(productions)
      .innerJoin(processes, eq(productions.processId, processes.id))
      .leftJoin(flavors, eq(processes.flavorId, flavors.id))
      .orderBy(desc(productions.date))
      .limit(limit);
    return rows.map((r) => ({
      ...r.production,
      processTitle: r.processTitle,
      flavorName: r.flavorName ?? null,
    }));
  }

  /**
   * Draw a batch's materials per the recipe AS IT IS NOW, keep the snapshot of what it
   * used, and add its finished stock. What logging a batch and re-logging an edited one
   * share (createProduction, updateProduction).
   */
  private async applyProductionStock(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], prod: Production, edited = false, stockProductId?: string): Promise<void> {
    // The snapshot is the record of truth for reversal, so later recipe edits can't change
    // what this batch "used". Each line is drawn with its material's waste rate on top
    // (shared/material-waste.ts): 2% waste on cans means the batch uses 2% more cans than
    // the recipe line says.
    await tx.execute(sql`
      INSERT INTO production_material_usage (production_id, material_id, units_consumed)
      SELECT ${prod.id}, pm.material_id, (${String(prod.units)}::numeric * pm.units * (1 + m.waste_rate / 100))
      FROM process_materials pm
      JOIN materials m ON m.id = pm.material_id
      WHERE pm.process_id = ${prod.processId} AND pm.units > 0
    `);

    // One statement, exact numeric arithmetic, no per-line round trips.
    await tx.execute(sql`
      UPDATE materials m
      SET stock = m.stock - u.units_consumed
      FROM production_material_usage u
      WHERE u.production_id = ${prod.id} AND u.material_id = m.id
    `);

    const [proc] = await tx.select().from(processes).where(eq(processes.id, prod.processId));
    // The recipe's product, unless the batch is being logged again and stays with the
    // product it stocked the first time (updateProduction).
    const productId = stockProductId ?? proc?.finishedProductId;
    if (proc && productId) {
      const qty = Math.round(Number(prod.units));
      if (qty !== 0) {
        await tx.insert(inventoryAdjustments).values({
          productId,
          quantity: qty,
          reason: 'production',
          batchMetadata: JSON.stringify({ productionId: prod.id, processTitle: proc.title, ...(edited ? { edited: true } : {}) }),
          notes: `${edited ? 'Production edited' : 'Production logged'}: ${proc.title}`,
        });
        await tx.update(products)
          .set({ stockQuantity: sql`${products.stockQuantity} + ${qty}`, inStock: sql`(${products.stockQuantity} + ${qty}) > 0` })
          .where(eq(products.id, productId));
      }
    }
  }

  /**
   * The finished product a batch stocked, read from the ledger lines the batch wrote
   * (review, 2026-11-30). A recipe's link to a product can be changed afterwards (Bottle
   * to Can), and a correction or a deletion has to reach the product that received the
   * units, not the one the recipe points at today.
   *   productId  the product of the batch's latest logging or correction line
   *   net        what the batch still accounts for, product by product
   *   known      false for a batch the ledger never heard of: one logged before
   *              productions wrote ledger lines, or one that stocked nothing. For those
   *              the recipe as it stands is all there is to go on. The first correction
   *              of such a batch writes what it had stocked onto the ledger before its
   *              own lines (recordStockedBeforeLedger), so the batch is known from then
   *              on and `net` is its whole account.
   */
  private async productionStocked(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], productionId: string): Promise<{ known: boolean; productId: string | null; net: { productId: string; quantity: number }[] }> {
    // The two ways a ledger line names a batch, exactly as JSON.stringify wrote them.
    const made = `"productionId":${JSON.stringify(productionId)}`;
    const undone = `"reversedProductionId":${JSON.stringify(productionId)}`;
    const rows = (await tx.execute(sql`
      SELECT product_id AS "productId", quantity, (strpos(batch_metadata, ${made}) > 0) AS made
      FROM inventory_adjustments
      WHERE batch_metadata IS NOT NULL
        AND (strpos(batch_metadata, ${made}) > 0 OR strpos(batch_metadata, ${undone}) > 0)
      ORDER BY created_at, id
    `)).rows as { productId: string; quantity: number; made: boolean }[];
    const totals = new Map<string, number>();
    let productId: string | null = null;
    for (const r of rows) {
      totals.set(r.productId, (totals.get(r.productId) ?? 0) + Number(r.quantity));
      if (r.made) productId = r.productId;
    }
    const net = Array.from(totals, ([id, quantity]) => ({ productId: id, quantity })).filter((n) => n.quantity !== 0);
    return { known: rows.length > 0, productId, net };
  }

  /**
   * What a batch had stocked before the ledger heard of it goes on the ledger first
   * (review, 2026-12-03). A batch logged before productions wrote ledger lines has none,
   * and productionStocked's callers go by the recipe instead. But a correction writes
   * lines of its own, and from then on those read as the whole of what the batch stocked:
   * 10 corrected to 12 left "+2" (or "-10, +12") on the ledger, and deleting the batch
   * took back 2 and left 10 on the shelf with no batch behind them.
   *
   * The line moves no stock, since those units are in it already. It names the recipe's
   * product as it stands, the same reading the callers make for a batch this old. And it
   * is dated the batch's own day, so it sorts ahead of the correction written in the same
   * transaction: productionStocked takes the latest line that names a batch for its
   * product, and lines of one transaction share a timestamp.
   */
  private async recordStockedBeforeLedger(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], prod: Production): Promise<void> {
    if ((await this.productionStocked(tx, prod.id)).known) return;
    const [proc] = await tx.select().from(processes).where(eq(processes.id, prod.processId));
    const qty = Math.round(Number(prod.units));
    if (!proc?.finishedProductId || qty === 0) return;
    await tx.insert(inventoryAdjustments).values({
      productId: proc.finishedProductId,
      quantity: qty,
      reason: 'correction',
      batchMetadata: JSON.stringify({ productionId: prod.id, processTitle: proc.title, beforeLedger: true }),
      notes: `In stock from before the ledger: ${proc.title}. Recorded when the batch was first corrected; no stock moved.`,
      createdAt: new Date(Math.min(prod.date.getTime(), Date.now() - 1000)),
    });
  }

  /**
   * Put back EXACTLY what a batch consumed, from its usage snapshot — not from the recipe
   * as it stands today — and take back the finished stock it added. Batches logged before
   * the snapshot table existed have no usage rows; for those the current recipe is the
   * best information available, and the log says so. The snapshot rows go with it. What
   * deleting a batch and re-logging an edited one share (deleteProduction, updateProduction).
   */
  private async reverseProductionStock(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], prod: Production, why: 'deleted' | 'edited'): Promise<void> {
    const usage = await tx.select().from(productionMaterialUsage).where(eq(productionMaterialUsage.productionId, prod.id));
    if (usage.length > 0) {
      await tx.execute(sql`
        UPDATE materials m
        SET stock = m.stock + u.units_consumed
        FROM production_material_usage u
        WHERE u.production_id = ${prod.id} AND u.material_id = m.id
      `);
    } else {
      // No waste rate here: a batch this old was drawn before waste rates existed.
      console.warn(`[INVENTORY] Production ${prod.id} predates usage snapshots — restoring from the CURRENT recipe (may differ from what was consumed if the recipe changed).`);
      await tx.execute(sql`
        UPDATE materials m
        SET stock = m.stock + (${String(prod.units)}::numeric * pm.units)
        FROM process_materials pm
        WHERE pm.process_id = ${prod.processId} AND pm.material_id = m.id AND pm.units > 0
      `);
    }
    await tx.delete(productionMaterialUsage).where(eq(productionMaterialUsage.productionId, prod.id));

    // The finished stock comes back off the product that received it. The ledger says
    // which, and how much is still there on the batch's account; the recipe may point at
    // another product by now (review, 2026-11-30).
    const [proc] = await tx.select().from(processes).where(eq(processes.id, prod.processId));
    const stocked = await this.productionStocked(tx, prod.id);
    const takeBack = stocked.known
      ? stocked.net
      : proc?.finishedProductId ? [{ productId: proc.finishedProductId, quantity: Math.round(Number(prod.units)) }] : [];
    for (const { productId, quantity: qty } of takeBack) {
      if (qty === 0) continue;
      await tx.insert(inventoryAdjustments).values({
        productId,
        quantity: -qty,
        reason: 'correction',
        batchMetadata: JSON.stringify({ reversedProductionId: prod.id, why }),
        notes: `Reversal of ${why} production: ${proc?.title ?? prod.processId}`,
      });
      await tx.update(products)
        .set({ stockQuantity: sql`${products.stockQuantity} - ${qty}`, inStock: sql`(${products.stockQuantity} - ${qty}) > 0` })
        .where(eq(products.id, productId));
    }
  }

  /**
   * Log a batch, in one transaction with exact numeric SQL: the row, then what it drew
   * (applyProductionStock). An earlier version deducted line by line in JS float math
   * without a transaction, so a failure left a batch on record with its materials only
   * partly deducted.
   */
  async createProduction(data: InsertProduction, executor?: Parameters<Parameters<typeof db.transaction>[0]>[0]): Promise<Production> {
    const run = async (tx: NonNullable<typeof executor>) => {
      const [created] = await tx.insert(productions).values(data).returning();
      await this.applyProductionStock(tx, created);
      return created;
    };
    // Given a transaction (the floor checklists record a tank event and its production
    // together), the batch is logged inside it; otherwise in one of its own.
    return executor ? run(executor) : db.transaction(run);
  }

  /**
   * Correct a logged batch so that stock follows the correction (owner, 2026-11-18:
   * "editable in a way that adjusts stock correctly"), in one transaction and under the
   * batch's own id:
   * - a different recipe, or a batch too old to have a usage snapshot: as if it had been
   *   deleted and logged again, drawing the recipe as it is now;
   * - the same recipe with a different count: what the batch used is scaled, as it was
   *   drawn then, so stock moves by exactly the difference, and the finished stock by the
   *   difference in whole units;
   * - a date or a note alone: the row changes, stock does not.
   * Returns undefined when there is no such batch.
   *
   * The batch's row is locked first (review, 2026-11-30): two corrections at once would
   * both work from the count as it was, and each would move stock by its own difference.
   * The second now waits and starts from what the first left. Deleting takes the same lock.
   */
  async updateProduction(id: string, data: Partial<Pick<InsertProduction, 'processId' | 'units' | 'date' | 'notes'>>): Promise<Production | undefined> {
    return await db.transaction(async (tx) => {
      const [prod] = await tx.select().from(productions).where(eq(productions.id, id)).for('update');
      if (!prod) return undefined;
      if (Object.keys(data).length === 0) return prod;
      const recipeChanged = data.processId !== undefined && data.processId !== prod.processId;
      const oldUnits = Number(prod.units);
      const newUnits = data.units !== undefined ? Number(data.units) : oldUnits;
      const unitsChanged = newUnits !== oldUnits;
      const snapshot = await tx.select({ id: productionMaterialUsage.id }).from(productionMaterialUsage)
        .where(eq(productionMaterialUsage.productionId, id)).limit(1);

      // Either way of moving stock below writes ledger lines for the batch. One the
      // ledger has never heard of gets what it stocked until now written first, or those
      // lines would pass for its whole history (recordStockedBeforeLedger).
      if (recipeChanged || unitsChanged) await this.recordStockedBeforeLedger(tx, prod);

      if (recipeChanged || (unitsChanged && (snapshot.length === 0 || oldUnits <= 0))) {
        // Logged again under the same recipe, the batch stays with the product it stocked;
        // under another recipe it goes to that recipe's product.
        const keepProduct = recipeChanged ? undefined : (await this.productionStocked(tx, id)).productId ?? undefined;
        await this.reverseProductionStock(tx, prod, 'edited');
        const [updated] = await tx.update(productions).set(data).where(eq(productions.id, id)).returning();
        await this.applyProductionStock(tx, updated, true, keepProduct);
        return updated;
      }

      if (unitsChanged) {
        await tx.execute(sql`
          UPDATE materials m
          SET stock = m.stock - u.units_consumed * (${String(newUnits)}::numeric / ${String(oldUnits)}::numeric - 1)
          FROM production_material_usage u
          WHERE u.production_id = ${id} AND u.material_id = m.id
        `);
        await tx.execute(sql`
          UPDATE production_material_usage
          SET units_consumed = units_consumed * (${String(newUnits)}::numeric / ${String(oldUnits)}::numeric)
          WHERE production_id = ${id}
        `);
        const [proc] = await tx.select().from(processes).where(eq(processes.id, prod.processId));
        const delta = Math.round(newUnits) - Math.round(oldUnits);
        // The difference goes to the product the batch stocked, which the ledger names. The
        // recipe may have been pointed at another product since: a batch of bottle cases
        // corrected from 10 to 12 is two more bottle cases, whatever the recipe makes now
        // (review, 2026-11-30).
        const stocked = await this.productionStocked(tx, id);
        const productId = stocked.known ? stocked.productId : proc?.finishedProductId ?? null;
        if (productId && delta !== 0) {
          await tx.insert(inventoryAdjustments).values({
            productId,
            quantity: delta,
            reason: 'correction',
            batchMetadata: JSON.stringify({ productionId: id, edited: true, unitsFrom: oldUnits, unitsTo: newUnits }),
            notes: `Production edited: ${proc?.title ?? prod.processId}, ${oldUnits} to ${newUnits}`,
          });
          await tx.update(products)
            .set({ stockQuantity: sql`${products.stockQuantity} + ${delta}`, inStock: sql`(${products.stockQuantity} + ${delta}) > 0` })
            .where(eq(products.id, productId));
        }
      }

      const [updated] = await tx.update(productions).set(data).where(eq(productions.id, id)).returning();
      return updated;
    });
  }

  /** Delete a batch, restoring what it consumed (reverseProductionStock says how). */
  async deleteProduction(id: string): Promise<void> {
    await db.transaction(async (tx) => {
      // Locked like a correction, so a delete and an edit of one batch can't both act on it.
      const [prod] = await tx.select().from(productions).where(eq(productions.id, id)).for('update');
      if (!prod) return;
      await this.reverseProductionStock(tx, prod, 'deleted');
      await tx.delete(productions).where(eq(productions.id, id));
    });
  }

  // Purchase orders (replenishment). What arrives against a line is a receipt, all of the
  // line or part of it (owner, 2026-12-08: "need to be able to mark purchase orders
  // partially received"), and each receipt added its units to material stock.
  async getMaterialOrders(): Promise<(MaterialOrder & { supplierName: string | null; lines: PurchaseOrderLine[] })[]> {
    const orderRows = await db
      .select({ order: materialOrders, supplierName: suppliers.name })
      .from(materialOrders)
      .leftJoin(suppliers, eq(materialOrders.supplierId, suppliers.id))
      .orderBy(desc(materialOrders.dateOrdered));

    // In a fixed order: unsorted, a line moved within its order each time it was updated.
    const lineRows = await db
      .select({ line: orderMaterials, materialTitle: materials.title, materialUnit: materials.unit })
      .from(orderMaterials)
      .innerJoin(materials, eq(orderMaterials.materialId, materials.id))
      .orderBy(asc(materials.title), asc(orderMaterials.id));

    const receiptRows = await db
      .select({
        id: orderMaterialReceipts.id,
        lineId: orderMaterialReceipts.lineId,
        units: orderMaterialReceipts.units,
        receivedAt: orderMaterialReceipts.receivedAt,
        receivedBy: sql<string | null>`coalesce(nullif(trim(concat_ws(' ', ${users.firstName}, ${users.lastName})), ''), ${users.username})`,
      })
      .from(orderMaterialReceipts)
      .leftJoin(users, eq(users.id, orderMaterialReceipts.receivedByUserId))
      .orderBy(asc(orderMaterialReceipts.receivedAt), asc(orderMaterialReceipts.id));
    const receiptsByLine = new Map<string, PurchaseOrderReceipt[]>();
    for (const r of receiptRows) {
      const list = receiptsByLine.get(r.lineId) ?? [];
      list.push({ id: r.id, units: Number(r.units), receivedAt: r.receivedAt.toISOString(), receivedBy: r.receivedBy });
      receiptsByLine.set(r.lineId, list);
    }

    const linesByOrder = new Map<string, PurchaseOrderLine[]>();
    for (const l of lineRows) {
      const receipts = receiptsByLine.get(l.line.id) ?? [];
      const list = linesByOrder.get(l.line.orderId) ?? [];
      list.push({
        ...l.line,
        materialTitle: l.materialTitle,
        materialUnit: l.materialUnit,
        received: roundReceived(receipts.reduce((sum, r) => sum + r.units, 0)),
        receipts,
      });
      linesByOrder.set(l.line.orderId, list);
    }
    return orderRows.map((o) => ({ ...o.order, supplierName: o.supplierName ?? null, lines: linesByOrder.get(o.order.id) ?? [] }));
  }

  async createMaterialOrder(
    order: InsertMaterialOrder,
    lines: { materialId: string; units: string }[]
  ): Promise<MaterialOrder> {
    const result = await db.insert(materialOrders).values(order).returning();
    const created = result[0];
    if (lines.length > 0) {
      await db.insert(orderMaterials).values(
        lines.map((l) => ({
          orderId: created.id,
          materialId: l.materialId,
          units: l.units,
          delivered: false,
        }))
      );
    }
    return created;
  }

  /**
   * Record what arrived against a purchase-order line: all that's left of it, or part. The
   * amount goes onto the material's stock as a receipt of its own, with when and by whom. The
   * line closes once its receipts cover what was ordered; more than was ordered is taken as
   * it came. A rest that isn't coming is closed separately (setOrderLineClosedShort).
   *
   * `seenReceived` is the total received the person was looking at. When the line has had a
   * receipt recorded or undone since (a second tap, two people at one delivery), nothing is
   * recorded and they're told, so one delivery can't go onto the shelf twice.
   */
  async receiveOrderLine(
    lineId: string,
    opts: { units: number; seenReceived: number },
    userId: string | null,
  ): Promise<{ ok: true } | { ok: false; reason: 'not-found' } | { ok: false; reason: 'closed' } | { ok: false; reason: 'changed'; received: number }> {
    const units = roundReceived(opts.units);
    if (!(units > 0)) throw new Error('A receipt has to be more than nothing');
    return await db.transaction(async (tx) => {
      const line = await this.lockOrderLine(tx, lineId);
      if (!line) return { ok: false as const, reason: 'not-found' as const };
      if (line.delivered) return { ok: false as const, reason: 'closed' as const };
      const received = await this.receivedOnLine(tx, lineId);
      if (Math.abs(received - opts.seenReceived) > SAME_AMOUNT) return { ok: false as const, reason: 'changed' as const, received };

      await tx.insert(orderMaterialReceipts).values({ lineId, units: units.toFixed(4), receivedByUserId: userId });
      await tx.update(materials).set({ stock: sql`${materials.stock} + ${units.toFixed(4)}::numeric` }).where(eq(materials.id, line.materialId));
      if (received + units >= Number(line.units) - SAME_AMOUNT) {
        await tx.update(orderMaterials).set({ delivered: true, deliveredAt: new Date(), closedShortAt: null }).where(eq(orderMaterials.id, lineId));
      }
      await this.stampOrderDelivered(tx, line.orderId);
      return { ok: true as const };
    });
  }

  /**
   * Undo a receipt: its units come back off the material's stock, and the line is open again
   * unless the receipts left still cover what was ordered. A line closed short opens again
   * too, since what it was closed on has changed. Undoing one already gone does nothing.
   */
  async undoOrderReceipt(receiptId: string): Promise<boolean> {
    return await db.transaction(async (tx) => {
      const [found] = await tx.select({ lineId: orderMaterialReceipts.lineId }).from(orderMaterialReceipts).where(eq(orderMaterialReceipts.id, receiptId));
      if (!found) return false;
      const line = await this.lockOrderLine(tx, found.lineId);
      if (!line) return false;
      const [gone] = await tx.delete(orderMaterialReceipts).where(eq(orderMaterialReceipts.id, receiptId)).returning({ units: orderMaterialReceipts.units });
      if (!gone) return false; // undone by someone else while this waited
      await tx.update(materials).set({ stock: sql`${materials.stock} - ${String(gone.units)}::numeric` }).where(eq(materials.id, line.materialId));
      const received = await this.receivedOnLine(tx, line.id);
      const covered = received > 0 && received >= Number(line.units) - SAME_AMOUNT;
      await tx.update(orderMaterials)
        .set({ delivered: covered, deliveredAt: covered ? (line.deliveredAt ?? new Date()) : null, closedShortAt: null })
        .where(eq(orderMaterials.id, line.id));
      await this.stampOrderDelivered(tx, line.orderId);
      return true;
    });
  }

  /**
   * Close a line with less than was ordered: the rest isn't coming, so it no longer counts as
   * on order. Or open a line closed that way again. Stock doesn't move either way, and asking
   * for what's already so is fine.
   */
  async setOrderLineClosedShort(lineId: string, closedShort: boolean): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'received' }> {
    return await db.transaction(async (tx) => {
      const line = await this.lockOrderLine(tx, lineId);
      if (!line) return { ok: false as const, reason: 'not-found' as const };
      if (closedShort) {
        if (line.delivered) return line.closedShortAt ? { ok: true as const } : { ok: false as const, reason: 'received' as const };
        const now = new Date();
        await tx.update(orderMaterials).set({ delivered: true, deliveredAt: now, closedShortAt: now }).where(eq(orderMaterials.id, lineId));
      } else {
        if (!line.delivered) return { ok: true as const };
        if (!line.closedShortAt) return { ok: false as const, reason: 'received' as const };
        await tx.update(orderMaterials).set({ delivered: false, deliveredAt: null, closedShortAt: null }).where(eq(orderMaterials.id, lineId));
      }
      await this.stampOrderDelivered(tx, line.orderId);
      return { ok: true as const };
    });
  }

  /**
   * The page's one switch per line from before receipts (PATCH /api/material-orders/lines/
   * :lineId), for a page still open from then: on receives whatever is left and closes the
   * line; off undoes every receipt on it and opens it again.
   */
  async setOrderMaterialDelivered(lineId: string, delivered: boolean, userId: string | null): Promise<void> {
    await db.transaction(async (tx) => {
      const line = await this.lockOrderLine(tx, lineId);
      if (!line) return;
      if (delivered) {
        if (line.delivered) return;
        const left = roundReceived(Number(line.units) - await this.receivedOnLine(tx, lineId));
        if (left > 0) {
          await tx.insert(orderMaterialReceipts).values({ lineId, units: left.toFixed(4), receivedByUserId: userId });
          await tx.update(materials).set({ stock: sql`${materials.stock} + ${left.toFixed(4)}::numeric` }).where(eq(materials.id, line.materialId));
        }
        await tx.update(orderMaterials).set({ delivered: true, deliveredAt: new Date(), closedShortAt: null }).where(eq(orderMaterials.id, lineId));
      } else {
        const gone = await tx.delete(orderMaterialReceipts).where(eq(orderMaterialReceipts.lineId, lineId)).returning({ units: orderMaterialReceipts.units });
        if (gone.length) {
          const total = gone.reduce((sum, r) => sum + Number(r.units), 0);
          await tx.update(materials).set({ stock: sql`${materials.stock} - ${String(total)}::numeric` }).where(eq(materials.id, line.materialId));
        }
        await tx.update(orderMaterials).set({ delivered: false, deliveredAt: null, closedShortAt: null }).where(eq(orderMaterials.id, lineId));
      }
      await this.stampOrderDelivered(tx, line.orderId);
    });
  }

  async deleteMaterialOrder(id: string): Promise<void> {
    // Reversing received stock and deleting the order must land together: a failure
    // between them used to leave either phantom stock or a vanished order with stock
    // still counted.
    await db.transaction(async (tx) => {
      await tx.select({ id: materialOrders.id }).from(materialOrders).where(eq(materialOrders.id, id)).for('update');
      await this.adoptWholeLineReceipts(tx, id);
      // Everything its receipts put on the shelf comes back off, summed per material first:
      // an UPDATE joined straight to the lines applied only one of two lines of a material.
      await tx.execute(sql`
        UPDATE materials m
        SET stock = m.stock - r.units
        FROM (
          SELECT om.material_id, sum(rc.units) AS units
          FROM order_material_receipts rc
          JOIN order_materials om ON om.id = rc.line_id
          WHERE om.order_id = ${id}
          GROUP BY om.material_id
        ) r
        WHERE m.id = r.material_id
      `);
      await tx.delete(orderMaterials).where(eq(orderMaterials.orderId, id)); // their receipts go with them
      await tx.delete(materialOrders).where(eq(materialOrders.id, id));
    });
  }

  /**
   * Lock a purchase-order line before what it has received changes: its order's row first, so
   * two people at one order go one after the other and the order's delivered date comes out
   * right, then the line's. Null when there's no such line.
   */
  private async lockOrderLine(tx: DbTx, lineId: string): Promise<OrderMaterial | null> {
    const [found] = await tx.select({ orderId: orderMaterials.orderId }).from(orderMaterials).where(eq(orderMaterials.id, lineId));
    if (!found) return null;
    await tx.select({ id: materialOrders.id }).from(materialOrders).where(eq(materialOrders.id, found.orderId)).for('update');
    await this.adoptWholeLineReceipts(tx, found.orderId);
    const [line] = await tx.select().from(orderMaterials).where(eq(orderMaterials.id, lineId)).for('update');
    return line ?? null;
  }

  private async receivedOnLine(tx: DbTx, lineId: string): Promise<number> {
    const [row] = await tx
      .select({ total: sql<string>`coalesce(sum(${orderMaterialReceipts.units}), 0)` })
      .from(orderMaterialReceipts)
      .where(eq(orderMaterialReceipts.lineId, lineId));
    return Number(row?.total ?? 0);
  }

  /** An order is delivered once every line is closed: dated then, and undated when a line opens again. */
  private async stampOrderDelivered(tx: DbTx, orderId: string): Promise<void> {
    const lines = await tx.select({ delivered: orderMaterials.delivered }).from(orderMaterials).where(eq(orderMaterials.orderId, orderId));
    const allClosed = lines.length > 0 && lines.every((l) => l.delivered);
    const [order] = await tx.select({ dateDelivered: materialOrders.dateDelivered }).from(materialOrders).where(eq(materialOrders.id, orderId));
    if (!order) return;
    const dateDelivered = allClosed ? (order.dateDelivered ?? new Date()) : null;
    if (dateDelivered?.getTime() === order.dateDelivered?.getTime()) return;
    await tx.update(materialOrders).set({ dateDelivered }).where(eq(materialOrders.id, orderId));
  }

  /**
   * Lines marked received before receipts existed have one receipt for the whole line, under
   * the line's own id (scripts/migrate-po-receipts.sql). Until this version was deployed, the
   * one before it could still mark lines received or not received without receipts; this
   * brings such lines into step, the same two statements as the migration. Nothing this
   * version does looks like that: a line it closes has receipts or was closed short, and a
   * whole-line receipt is only ever on a line it can't add to. Runs when the server starts,
   * and for an order before its lines change. Returns how many receipts it added or removed.
   */
  async adoptWholeLineReceipts(executor: DbTx | typeof db = db, orderId?: string): Promise<number> {
    const onOrder = orderId ? sql`AND om.order_id = ${orderId}` : sql``;
    const added = await executor.execute(sql`
      INSERT INTO order_material_receipts (id, line_id, units, received_at)
      SELECT om.id, om.id, om.units, coalesce(om.delivered_at, mo.date_delivered, mo.date_ordered) AT TIME ZONE 'UTC'
      FROM order_materials om
      JOIN material_orders mo ON mo.id = om.order_id
      WHERE om.delivered AND om.closed_short_at IS NULL AND om.units > 0 ${onOrder}
        AND NOT EXISTS (SELECT 1 FROM order_material_receipts r WHERE r.line_id = om.id)
      ON CONFLICT (id) DO NOTHING`);
    const removed = await executor.execute(sql`
      DELETE FROM order_material_receipts r
      USING order_materials om
      WHERE r.id = r.line_id AND om.id = r.line_id AND NOT om.delivered ${onOrder}`);
    return (added.rowCount ?? 0) + (removed.rowCount ?? 0);
  }

  /**
   * Record a physical count (or a correction) for a material. The shelf number is SET to
   * `counted`, and the ledger records the delta against what the system believed — which
   * is the number that matters for finding drift. Computed inside the transaction from the
   * live value, so a batch logged while the count was being typed is not lost.
   *
   * This is the ONLY sanctioned way to change stock by hand; the generic material PATCH
   * refuses the stock field. Overwriting stock silently was how drift became invisible.
   */
  async recordMaterialCount(materialId: string, counted: number, reason: 'count' | 'correction', note: string | null, userId: string | null) {
    return await db.transaction(async (tx) => {
      const [before] = await tx.select({ stock: materials.stock }).from(materials).where(eq(materials.id, materialId)).for('update');
      if (!before) return null;
      const stockBefore = Number(before.stock);
      const delta = counted - stockBefore;
      await tx.update(materials).set({ stock: counted.toFixed(4) }).where(eq(materials.id, materialId));
      const [adj] = await tx.insert(materialStockAdjustments).values({
        materialId,
        delta: delta.toFixed(4),
        stockBefore: stockBefore.toFixed(4),
        stockAfter: counted.toFixed(4),
        reason,
        note,
        userId,
      }).returning();
      return adj;
    });
  }

  /**
   * What moved material stock after `since`, as far as the records show
   * (shared/material-count.ts): the batches logged since, each by the snapshot of what it
   * drew, and the purchase-order receipts recorded since, each delivery on its own. Also
   * the counts and corrections recorded since, which a count dated before them can't be
   * laid over.
   *
   * A batch corrected or deleted since, and a receipt undone since, are not listed. Those
   * set the record straight about something earlier, and the count already is what was on
   * the shelf.
   */
  async getMaterialMovementsSince(since: Date, executor: Pick<typeof db, 'select'> = db): Promise<MovementsSince> {
    const countDay = breweryDay(since);
    const batchRows = await executor
      .select({
        id: productions.id,
        at: productions.createdAt,
        day: productions.date,
        units: productions.units,
        title: processes.title,
        unit: processes.unit,
        materialId: productionMaterialUsage.materialId,
        used: productionMaterialUsage.unitsConsumed,
      })
      .from(productions)
      .innerJoin(processes, eq(processes.id, productions.processId))
      .innerJoin(productionMaterialUsage, eq(productionMaterialUsage.productionId, productions.id))
      .where(gt(productions.createdAt, since))
      .orderBy(asc(productions.createdAt), asc(productions.id));
    const batches = new Map<string, StockMovement>();
    for (const r of batchRows) {
      if (!r.at) continue;
      let batch = batches.get(r.id);
      if (!batch) {
        // A batch's day is kept as midnight UTC of its calendar day at the brewery.
        const lateLog = r.day.toISOString().slice(0, 10) < countDay;
        batch = {
          key: `batch:${r.id}`,
          kind: "batch",
          at: r.at.toISOString(),
          title: r.title,
          detail: `${Number(r.units).toLocaleString("en-US")} ${r.unit}`,
          lines: [],
          keptByDefault: !lateLog,
          lateLog,
        };
        batches.set(r.id, batch);
      }
      batch.lines.push({ materialId: r.materialId, delta: -Number(r.used) });
    }

    // A whole line received before receipts existed has its receipt under the line's own
    // id, so a count being typed when this changed keeps its choice for it.
    const deliveryRows = await executor
      .select({
        id: orderMaterialReceipts.id,
        at: orderMaterialReceipts.receivedAt,
        materialId: orderMaterials.materialId,
        units: orderMaterialReceipts.units,
        supplier: suppliers.name,
      })
      .from(orderMaterialReceipts)
      .innerJoin(orderMaterials, eq(orderMaterials.id, orderMaterialReceipts.lineId))
      .innerJoin(materialOrders, eq(materialOrders.id, orderMaterials.orderId))
      .leftJoin(suppliers, eq(suppliers.id, materialOrders.supplierId))
      .where(gt(orderMaterialReceipts.receivedAt, since))
      .orderBy(asc(orderMaterialReceipts.receivedAt), asc(orderMaterialReceipts.id));
    const deliveries: StockMovement[] = deliveryRows.map((r) => ({
      key: `delivery:${r.id}`,
      kind: "delivery",
      at: r.at.toISOString(),
      title: r.supplier ?? "A supplier",
      detail: null,
      lines: [{ materialId: r.materialId, delta: Number(r.units) }],
      keptByDefault: false,
      lateLog: false,
    }));

    // A count stands for the moment the shelves were counted, which for one typed in
    // afterwards is its counted_at. Newest record first, so the first one met for a
    // material is its latest.
    const recountRows = await executor
      .select({
        materialId: materialStockAdjustments.materialId,
        countedAt: materialStockAdjustments.countedAt,
        createdAt: materialStockAdjustments.createdAt,
        stockAfter: materialStockAdjustments.stockAfter,
      })
      .from(materialStockAdjustments)
      .where(or(
        gt(materialStockAdjustments.countedAt, since),
        and(isNull(materialStockAdjustments.countedAt), gt(materialStockAdjustments.createdAt, since)),
      ))
      .orderBy(desc(materialStockAdjustments.createdAt));
    const recounts = new Map<string, { materialId: string; at: string; stockAfter: number }>();
    for (const r of recountRows) {
      if (!recounts.has(r.materialId)) {
        recounts.set(r.materialId, { materialId: r.materialId, at: (r.countedAt ?? r.createdAt).toISOString(), stockAfter: Number(r.stockAfter) });
      }
    }

    const movements = [...Array.from(batches.values()), ...deliveries].sort((a, b) => a.at.localeCompare(b.at));
    return { since: since.toISOString(), movements, recounts: Array.from(recounts.values()) };
  }

  /**
   * Record a whole count at once (owner, 2026-12-03: "Add one-screen entry for a
   * materials count"): every material given is set and written to the ledger in one
   * transaction, so a failure records nothing.
   *
   * The count was taken at `countedAt`, which may be hours or days before it is typed.
   * What was logged since is read inside the transaction, with the rows locked, and each
   * movement is kept on top of the count or left to it (shared/material-count.ts; the
   * person's choices by movement key, the defaults for anything they didn't see). Stock
   * becomes the count plus what is kept. The ledger's delta is therefore the count
   * against what the system had when the shelves were counted, which is the figure that
   * matters for finding drift.
   *
   * Refused whole, with nothing written: a material that doesn't exist, and a material
   * with a count or correction that stands for a later moment than `countedAt`, since an
   * older count can't be laid over a newer one. A count for the same moment can be
   * typed again, which is how a slip is fixed: the stock is worked out afresh from the
   * count and what was kept.
   */
  async recordMaterialCounts(
    entries: { materialId: string; counted: number; note: string | null }[],
    opts: { countedAt: Date; choices: Record<string, boolean>; backdated: boolean },
    userId: string | null,
  ): Promise<
    | { ok: true; recorded: RecordedCount[] }
    | { ok: false; reason: 'not-found'; materialIds: string[] }
    | { ok: false; reason: 'recounted'; recounts: { materialId: string; title: string; at: string; stockAfter: number }[] }
  > {
    return await db.transaction(async (tx) => {
      // Locked in one order every time, so two counts saved at once can't wait on each other.
      const ids = entries.map((e) => e.materialId).sort();
      const rows = await tx
        .select({ id: materials.id, title: materials.title, unit: materials.unit, stock: materials.stock })
        .from(materials)
        .where(and(inArray(materials.id, ids), isNull(materials.deletedAt)))
        .orderBy(asc(materials.id))
        .for('update');
      const byId = new Map(rows.map((r) => [r.id, r]));
      const missing = ids.filter((id) => !byId.has(id));
      if (missing.length) return { ok: false as const, reason: 'not-found' as const, materialIds: missing };

      const since = await this.getMaterialMovementsSince(opts.countedAt, tx);
      const recounted = since.recounts.filter((r) => byId.has(r.materialId));
      if (recounted.length) {
        return {
          ok: false as const,
          reason: 'recounted' as const,
          recounts: recounted.map((r) => ({ ...r, title: byId.get(r.materialId)!.title })),
        };
      }

      const kept = keptByMaterial(since.movements, opts.choices);
      const recorded: RecordedCount[] = [];
      const ledger: (typeof materialStockAdjustments.$inferInsert)[] = [];
      for (const e of entries) {
        const row = byId.get(e.materialId)!;
        const stockBefore = Number(row.stock);
        const keptHere = kept.get(e.materialId) ?? 0;
        const stockAfter = Number((e.counted + keptHere).toFixed(4));
        const delta = Number((stockAfter - stockBefore).toFixed(4));
        await tx.update(materials).set({ stock: stockAfter.toFixed(4) }).where(eq(materials.id, e.materialId));
        // The ledger keeps what the shelf was set to. When that isn't the count itself, or
        // the count is from earlier, the note says what was counted and when.
        const context = keptHere !== 0
          ? `Counted ${e.counted} ${row.unit} ${breweryWhen(opts.countedAt)}; ${keptHere > 0 ? '+' : ''}${Number(keptHere.toFixed(4))} logged since was kept`
          : opts.backdated ? `Counted ${breweryWhen(opts.countedAt)}` : null;
        const note = [context, e.note].filter(Boolean).join('. ').slice(0, 500) || null;
        ledger.push({
          materialId: e.materialId,
          delta: delta.toFixed(4),
          stockBefore: stockBefore.toFixed(4),
          stockAfter: stockAfter.toFixed(4),
          reason: 'count',
          note,
          userId,
          countedAt: opts.countedAt,
        });
        recorded.push({ materialId: e.materialId, counted: e.counted, kept: Number(keptHere.toFixed(4)), stockBefore, stockAfter, delta });
      }
      await tx.insert(materialStockAdjustments).values(ledger);
      return { ok: true as const, recorded };
    });
  }

  async getMaterialAdjustments(materialId: string, limit = 50) {
    return await db
      .select({
        id: materialStockAdjustments.id,
        delta: materialStockAdjustments.delta,
        stockBefore: materialStockAdjustments.stockBefore,
        stockAfter: materialStockAdjustments.stockAfter,
        reason: materialStockAdjustments.reason,
        note: materialStockAdjustments.note,
        createdAt: materialStockAdjustments.createdAt,
        userName: users.username,
      })
      .from(materialStockAdjustments)
      .leftJoin(users, eq(users.id, materialStockAdjustments.userId))
      .where(eq(materialStockAdjustments.materialId, materialId))
      .orderBy(desc(materialStockAdjustments.createdAt))
      .limit(limit);
  }

  // ===== Analytics: smart reorder + dashboard =====

  /**
   * Each material's daily usage rate by the shared rule (usageRate in
   * shared/material-health.ts): only the time since its first recorded use,
   * with the last 30 days weighted most. Consumption per batch is the batch's
   * recorded consumption (production_material_usage, kept since 2026-08-31) or,
   * for batches logged before that, its recipe times the units produced. A
   * material's waste rate is already in the recorded consumption; the fallback
   * batches were drawn before waste rates existed, so none is added there.
   */
  async getMaterialUsageRates(): Promise<Map<string, number>> {
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const since = (days: number) => new Date(now - days * DAY);
    const rows = (await db.execute(sql`
      WITH per_batch AS (
        SELECT u.material_id, p.date, u.units_consumed AS qty
        FROM production_material_usage u JOIN productions p ON p.id = u.production_id
        UNION ALL
        SELECT pm.material_id, p.date, p.units * pm.units AS qty
        FROM productions p JOIN process_materials pm ON pm.process_id = p.process_id
        WHERE NOT EXISTS (SELECT 1 FROM production_material_usage u WHERE u.production_id = p.id)
      )
      SELECT material_id AS "materialId",
        min(date) AS "firstUse",
        coalesce(sum(qty) FILTER (WHERE date >= ${since(30)}), 0)::float8 AS "used30",
        coalesce(sum(qty) FILTER (WHERE date >= ${since(60)}), 0)::float8 AS "used60",
        coalesce(sum(qty) FILTER (WHERE date >= ${since(90)}), 0)::float8 AS "used90"
      FROM per_batch
      GROUP BY material_id`)).rows as Array<{ materialId: string; firstUse: Date | string | null; used30: number; used60: number; used90: number }>;
    return new Map(rows.map((r) => {
      const historyDays = r.firstUse ? Math.max(0, (now - new Date(r.firstUse).getTime()) / DAY) : null;
      return [r.materialId, usageRate(historyDays, { 30: Number(r.used30), 60: Number(r.used60), 90: Number(r.used90) })];
    }));
  }

  /**
   * Each material's open purchase orders (shared/material-health.ts, OnOrder):
   * what's still to come on every open line, the amount ordered less what its
   * receipts have brought, with its calendar due date — the day
   * the order was placed (as picked on the form, stored as midnight UTC) plus
   * that PO supplier's lead time, the default without a supplier. Computed and
   * returned as dates, never instants, so the server's time zone can't move
   * them a day (review, 2026-09-24). The rest of a line received in part keeps
   * the line's due date, so a late remainder reads as overdue.
   */
  async getMaterialOnOrder(): Promise<Map<string, OnOrder>> {
    const rows = (await db.execute(sql`
      SELECT om.material_id AS "materialId",
        (om.units - coalesce(rc.units, 0))::float8 AS units,
        (mo.date_ordered::date + coalesce(s.lead_time_days, ${DEFAULT_LEAD_TIME_DAYS}))::text AS due
      FROM order_materials om
      JOIN material_orders mo ON mo.id = om.order_id
      LEFT JOIN suppliers s ON s.id = mo.supplier_id
      LEFT JOIN (
        SELECT line_id, sum(units) AS units FROM order_material_receipts GROUP BY line_id
      ) rc ON rc.line_id = om.id
      WHERE NOT om.delivered AND om.units - coalesce(rc.units, 0) > 0`)).rows as Array<{ materialId: string; units: number; due: string }>;
    const byMaterial = new Map<string, OnOrder>();
    for (const r of rows) {
      const delivery = { units: Number(r.units), due: r.due };
      const seen = byMaterial.get(r.materialId);
      if (!seen) {
        byMaterial.set(r.materialId, { units: delivery.units, firstDue: delivery.due, lastDue: delivery.due, deliveries: [delivery] });
        continue;
      }
      seen.units += delivery.units;
      seen.deliveries.push(delivery);
      if (delivery.due < seen.firstDue) seen.firstDue = delivery.due;
      if (delivery.due > seen.lastDue) seen.lastDue = delivery.due;
    }
    return byMaterial;
  }

  /**
   * Every material's stock level by the shared rule (shared/material-health.ts):
   * recency-weighted daily usage against the supplier's lead time, plus the
   * reorder-size check. The inventory dashboard, the Materials table and the
   * stock emails all read this, so they can't disagree. Open purchase orders
   * ride alongside (onOrder, and whether they cover a shortfall: coverage);
   * they never change the level, which is what's actually on hand.
   */
  async getMaterialLevels(): Promise<Array<Material & {
    supplierName: string | null;
    supplierLeadTimeDays: number | null;
    level: MaterialLevel;
    suggestedQty: number;
    onOrder: OnOrder | null;
    coverage: OrderCoverageKey | null;
  }>> {
    const [mats, rates, onOrders] = await Promise.all([this.getMaterials(), this.getMaterialUsageRates(), this.getMaterialOnOrder()]);
    const now = new Date();
    return mats.map((m) => {
      const dailyUsage = rates.get(m.id) ?? 0;
      const leadTimeDays = m.supplierLeadTimeDays ?? DEFAULT_LEAD_TIME_DAYS;
      const level = materialLevel(Number(m.stock), dailyUsage, leadTimeDays, Number(m.orderSize));
      const onOrder = onOrders.get(m.id) ?? null;
      const coverage = onOrder ? orderCoverage(Number(m.stock), dailyUsage, leadTimeDays, Number(m.orderSize), onOrder, now) : null;
      return { ...m, level, suggestedQty: suggestedOrderQty(Number(m.orderSize), dailyUsage), onOrder, coverage };
    });
  }

  /** The dashboard's Reorder alerts: active materials, in the shape the panel reads. */
  async getReorderReport(): Promise<Array<{
    id: string; title: string; unit: string; stock: number; supplierName: string | null;
    dailyUsage: number; daysOfCover: number | null; leadTimeDays: number;
    orderNowAt: number | null; watchAt: number | null; suggestedQty: number; status: MaterialLevelKey;
    orderNowReasons: OrderNowReason[]; orderSize: number;
    onOrder: OnOrder | null; coverage: OrderCoverageKey | null;
  }>> {
    // Inactive materials are retired — never suggest reordering them.
    return (await this.getMaterialLevels())
      .filter((m) => m.isActive)
      .map((m) => ({
        id: m.id,
        title: m.title,
        unit: m.unit,
        stock: Number(m.stock),
        supplierName: m.supplierName,
        dailyUsage: m.level.dailyUsage,
        daysOfCover: m.level.daysOfCover,
        leadTimeDays: m.level.leadTimeDays,
        orderNowAt: m.level.orderNowAt,
        watchAt: m.level.watchAt,
        suggestedQty: m.suggestedQty,
        status: m.level.key,
        orderNowReasons: m.level.orderNowReasons,
        orderSize: Number(m.orderSize),
        onOrder: m.onOrder,
        coverage: m.coverage,
      }));
  }

  // Cost of goods PRODUCED over a window: material cost actually consumed by batches,
  // derived from each recipe's BOM × units produced × material unit cost.
  //
  // NOTE: this is reporting only — it deliberately does NOT post transactions into the
  // accounting ledger. Supplier payments already land there (via Plaid/manual import),
  // so booking production cost as a second expense would double-count. Use this to see
  // true production cost and margin alongside revenue.
  async getCogsReport(windowDays = 90): Promise<{
    windowDays: number;
    totalMaterialCost: number;
    byRecipe: { processId: string; title: string; flavorName: string | null; units: number; materialCost: number }[];
  }> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - windowDays);

    const prods = await db
      .select({
        processId: productions.processId,
        units: productions.units,
        title: processes.title,
        flavorName: flavors.name,
      })
      .from(productions)
      .innerJoin(processes, eq(productions.processId, processes.id))
      .leftJoin(flavors, eq(processes.flavorId, flavors.id))
      .where(gte(productions.date, cutoff));

    // Per-unit material cost for each recipe, each line with its material's waste
    // on top (shared/material-waste.ts), as a logged batch draws it.
    const bom = await db
      .select({
        processId: processMaterials.processId,
        units: processMaterials.units,
        cost: materials.cost,
        wasteRate: materials.wasteRate,
      })
      .from(processMaterials)
      .innerJoin(materials, eq(processMaterials.materialId, materials.id));

    const costPerUnit = new Map<string, number>();
    for (const b of bom) {
      costPerUnit.set(
        b.processId,
        (costPerUnit.get(b.processId) ?? 0) + Number(b.units) * wasteMultiplier(b.wasteRate) * Number(b.cost)
      );
    }

    const agg = new Map<string, { title: string; flavorName: string | null; units: number; materialCost: number }>();
    for (const p of prods) {
      const cpu = costPerUnit.get(p.processId) ?? 0;
      const entry = agg.get(p.processId) ?? {
        title: p.title, flavorName: p.flavorName ?? null, units: 0, materialCost: 0,
      };
      entry.units += Number(p.units);
      entry.materialCost += Number(p.units) * cpu;
      agg.set(p.processId, entry);
    }

    const byRecipe = Array.from(agg.entries())
      .map(([processId, v]) => ({
        processId,
        title: v.title,
        flavorName: v.flavorName,
        units: Math.round(v.units * 100) / 100,
        materialCost: Math.round(v.materialCost * 100) / 100,
      }))
      .sort((a, b) => b.materialCost - a.materialCost);

    return {
      windowDays,
      totalMaterialCost: Math.round(byRecipe.reduce((s, r) => s + r.materialCost, 0) * 100) / 100,
      byRecipe,
    };
  }

  /**
   * Production-limit report: for every recipe, the maximum output producible from raw
   * material stock on hand, and which ingredient runs out first.
   *
   * Mirrors applyProductionStock's math exactly — that method deducts
   * `produced units x bomLine.units` per material, so the ceiling for one line is
   * stock / perUnit and the recipe's ceiling is the minimum across its lines. Floored to
   * whole output units (you can't sell 0.7 of a case, and a conservative number is the
   * useful one on the brewery floor).
   */
  async getInventoryLimitReport(): Promise<Array<{
    processId: string; title: string; unit: string;
    maxUnits: number | null;
    limiting: { materialId: string; title: string; unit: string; stock: number; perUnit: number } | null;
    lines: Array<{ materialId: string; title: string; unit: string; stock: number; perUnit: number; maxFromThis: number }>;
  }>> {
    const rows = await db
      .select({
        processId: processes.id,
        processTitle: processes.title,
        processUnit: processes.unit,
        materialId: materials.id,
        materialTitle: materials.title,
        materialUnit: materials.unit,
        stock: materials.stock,
        // What one unit of output really draws (the recipe line plus the material's
        // waste) and how many whole units the stock covers, both in exact numeric
        // SQL, the arithmetic the deduction itself uses. In JS, 12 x 1.05 is
        // 12.600000000000001, and 126 caps floored to 9 cases instead of 10
        // (review, 2026-10-16).
        perUnit: sql<string>`(${processMaterials.units} * (1 + ${materials.wasteRate} / 100))`,
        maxFromThis: sql<number | null>`CASE WHEN ${processMaterials.units} > 0
          THEN floor(greatest(${materials.stock}, 0) / (${processMaterials.units} * (1 + ${materials.wasteRate} / 100)))::float8 END`,
      })
      .from(processes)
      .leftJoin(processMaterials, eq(processMaterials.processId, processes.id))
      .leftJoin(materials, eq(materials.id, processMaterials.materialId))
      // Retired recipes don't belong in "how many can we make" — nor do recipes for a
      // flavor switched off on the Flavors page, directly or through the finished
      // product they stock (owner, 2026-09-23).
      .where(and(
        isNull(processes.deletedAt),
        eq(processes.isActive, true),
        sql`NOT EXISTS (SELECT 1 FROM flavors rf WHERE rf.id = ${processes.flavorId} AND rf.is_active = false)`,
        sql`NOT EXISTS (SELECT 1 FROM products fp JOIN flavors ff ON ff.id = fp.flavor_id
          WHERE fp.id = ${processes.finishedProductId} AND ff.is_active = false)`,
      ));

    const byProcess = new Map<string, typeof rows>();
    for (const r of rows) {
      const arr = byProcess.get(r.processId) ?? [];
      arr.push(r);
      byProcess.set(r.processId, arr);
    }

    const report = [];
    for (const [processId, group] of Array.from(byProcess.entries())) {
      const lines = group
        .filter(g => g.materialId && Number(g.perUnit) > 0)
        .map(g => {
          const stock = Math.max(0, Number(g.stock)); // negative drift can't produce anything
          return {
            materialId: g.materialId!,
            title: g.materialTitle!,
            unit: g.materialUnit!,
            stock,
            perUnit: Number(g.perUnit),
            maxFromThis: Number(g.maxFromThis ?? 0),
          };
        })
        .sort((a, b) => a.maxFromThis - b.maxFromThis);

      report.push({
        processId,
        title: group[0].processTitle,
        unit: group[0].processUnit,
        // null = recipe has no usable BOM lines, so there is nothing to compute — that is
        // "recipe not set up", which is different from a hard 0 caused by an empty shelf.
        maxUnits: lines.length ? lines[0].maxFromThis : null,
        limiting: lines.length
          ? { materialId: lines[0].materialId, title: lines[0].title, unit: lines[0].unit, stock: lines[0].stock, perUnit: lines[0].perUnit }
          : null,
        lines,
      });
    }

    // Scarcest first — the recipes about to hit a wall are the ones staff need to see.
    return report.sort((a, b) => (a.maxUnits ?? Infinity) - (b.maxUnits ?? Infinity));
  }

  async getInventoryDashboard(mixPeriod?: string): Promise<{
    inventoryValue: number; totalMaterials: number; batchesLast30: number; casesLast30: number;
    flavorMix: { flavor: string; cases: number }[];
    brewMix: { flavor: string; gallons: number }[];
    monthly: Array<Record<string, string | number>>;
    monthlyFlavors: string[];
    brewMonthly: Array<Record<string, string | number>>;
    brewMonthlyFlavors: string[];
    negativeStock: { id: string; title: string; unit: string; stock: number }[];
  }> {
    // Dashboard counts and value cover active materials only — retired items with
    // leftover stock shouldn't inflate the numbers (negative-stock alerts still do,
    // since a wrong count is a wrong count either way).
    const allMats = await this.getMaterials();
    const mats = allMats.filter((m) => m.isActive);
    const inventoryValue = mats.reduce((s, m) => s + Number(m.stock) * Number(m.cost), 0);
    // Negative stock is almost always a delivery that was never marked received, or a
    // batch logged against the wrong recipe — either way it means the number is wrong and
    // someone should look. Silently clamping it hid the signal.
    const negativeStock = allMats
      .filter(m => Number(m.stock) < 0)
      .map(m => ({ id: m.id, title: m.title, unit: m.unit, stock: Number(m.stock) }))
      .sort((a, b) => a.stock - b.stock);

    const rows = await db
      .select({
        flavorName: flavors.name, title: processes.title, processUnit: processes.unit,
        units: productions.units, date: productions.date,
      })
      .from(productions)
      .innerJoin(processes, eq(productions.processId, processes.id))
      .leftJoin(flavors, eq(processes.flavorId, flavors.id));

    const now = new Date();
    const cutoff30 = new Date();
    cutoff30.setDate(cutoff30.getDate() - 30);

    // Flavor-mix window (owner, 2026-09-01): month = calendar month to date; Nd = last
    // N days; 12m = last 365; anything else = all time.
    let mixCutoff: Date | null = null;
    if (mixPeriod === 'month') {
      mixCutoff = new Date(now.getFullYear(), now.getMonth(), 1);
    } else if (mixPeriod && /^\d+$/.test(mixPeriod)) {
      mixCutoff = new Date(now.getTime() - Number(mixPeriod) * 86400_000);
    } else if (mixPeriod === '12m') {
      mixCutoff = new Date(now.getTime() - 365 * 86400_000);
    }

    // 12-month buckets, split per flavor so the chart can stack.
    const monthKeys: string[] = [];
    const monthLabels: string[] = [];
    const monthIdx = new Map<string, number>();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      monthIdx.set(key, monthKeys.length);
      monthKeys.push(key);
      monthLabels.push(d.toLocaleString('en-US', { month: 'short' }));
    }
    const monthlyByFlavor: Array<Map<string, number>> = monthKeys.map(() => new Map());
    const brewMonthlyByFlavor: Array<Map<string, number>> = monthKeys.map(() => new Map());
    const brewYearTotals = new Map<string, number>();

    const flavorMixMap = new Map<string, number>();
    const brewMixMap = new Map<string, number>();
    const flavorYearTotals = new Map<string, number>();
    let batchesLast30 = 0;
    let casesLast30 = 0;

    for (const r of rows) {
      // "Cases" = any recipe whose OUTPUT unit is a case — bottling today, canning next
      // month. Keying on the "Bottle:" title prefix made can batches invisible here.
      const isBottle = String(r.processUnit).toLowerCase().startsWith('case') || r.title.startsWith('Bottle:') || r.title.startsWith('Can:');
      const d = new Date(r.date);
      const units = Number(r.units);
      if (d >= cutoff30) {
        batchesLast30 += 1;
        if (isBottle) casesLast30 += units;
      }
      const flavor = r.flavorName ?? 'Unknown';
      // Gallons brewed = fermentation output, measured in gallons ('Brew:' recipes).
      const isBrew = String(r.processUnit).toLowerCase().startsWith('gallon') || r.title.startsWith('Brew:');
      if (isBrew) {
        if (!mixCutoff || d >= mixCutoff) brewMixMap.set(flavor, (brewMixMap.get(flavor) ?? 0) + units);
        const bk = d.getFullYear() + '-' + d.getMonth();
        const bi = monthIdx.get(bk);
        if (bi !== undefined) {
          brewMonthlyByFlavor[bi].set(flavor, (brewMonthlyByFlavor[bi].get(flavor) ?? 0) + units);
          brewYearTotals.set(flavor, (brewYearTotals.get(flavor) ?? 0) + units);
        }
      }
      if (!isBottle) continue;
      if (!mixCutoff || d >= mixCutoff) {
        flavorMixMap.set(flavor, (flavorMixMap.get(flavor) ?? 0) + units);
      }
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      const mi = monthIdx.get(key);
      if (mi !== undefined) {
        monthlyByFlavor[mi].set(flavor, (monthlyByFlavor[mi].get(flavor) ?? 0) + units);
        flavorYearTotals.set(flavor, (flavorYearTotals.get(flavor) ?? 0) + units);
      }
    }

    const flavorMix = Array.from(flavorMixMap.entries())
      .map(([flavor, cases]) => ({ flavor, cases: Math.round(cases) }))
      .sort((a, b) => b.cases - a.cases);
    const brewMix = Array.from(brewMixMap.entries())
      .map(([flavor, gallons]) => ({ flavor, gallons: Math.round(gallons) }))
      .sort((a, b) => b.gallons - a.gallons);

    // Stable stack order: biggest 12-month producers at the bottom of the stack.
    const monthlyFlavors = Array.from(flavorYearTotals.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([flavor]) => flavor);
    const monthly = monthKeys.map((_, i) => {
      const row: Record<string, string | number> = { month: monthLabels[i] };
      for (const flavor of monthlyFlavors) {
        row[flavor] = Math.round(monthlyByFlavor[i].get(flavor) ?? 0);
      }
      return row;
    });
    const brewMonthlyFlavors = Array.from(brewYearTotals.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([flavor]) => flavor);
    const brewMonthly = monthKeys.map((_, i) => {
      const row: Record<string, string | number> = { month: monthLabels[i] };
      for (const flavor of brewMonthlyFlavors) {
        row[flavor] = Math.round(brewMonthlyByFlavor[i].get(flavor) ?? 0);
      }
      return row;
    });

    return {
      inventoryValue,
      totalMaterials: mats.length,
      batchesLast30,
      casesLast30: Math.round(casesLast30),
      negativeStock,
      flavorMix,
      brewMix,
      monthly,
      monthlyFlavors,
      brewMonthly,
      brewMonthlyFlavors,
    };
  }

  // Helper function to attach multi-flavor data to retail products
  private async attachRetailProductFlavors<T extends RetailProduct>(
    products: T[]
  ): Promise<(T & { flavor: Flavor | null; flavors: Flavor[] })[]> {
    if (products.length === 0) {
      return [];
    }

    // Get all multi-flavor product IDs
    const multiFlavorProductIds = products
      .filter(p => p.productType === 'multi-flavor')
      .map(p => p.id);

    // Fetch multi-flavor associations if any exist
    let multiFlavorMap = new Map<string, Flavor[]>();
    if (multiFlavorProductIds.length > 0) {
      const multiFlavorResults = await db
        .select({
          retailProductId: retailProductFlavors.retailProductId,
          flavor: flavors,
        })
        .from(retailProductFlavors)
        .innerJoin(flavors, eq(retailProductFlavors.flavorId, flavors.id))
        .where(inArray(retailProductFlavors.retailProductId, multiFlavorProductIds))
        // Catalog display order (the flavors admin page manages it) — this is what
        // sequences the shop's flavor-wall cards and every flavor dropdown.
        .orderBy(asc(flavors.displayOrder), asc(flavors.name));

      // Build map of productId -> flavors[]
      for (const row of multiFlavorResults) {
        if (!multiFlavorMap.has(row.retailProductId)) {
          multiFlavorMap.set(row.retailProductId, []);
        }
        multiFlavorMap.get(row.retailProductId)!.push(row.flavor);
      }
    }

    // Merge results: single-flavor products get flavor + empty flavors[], multi-flavor get null + flavors[]
    return products.map(product => {
      const flavors = multiFlavorMap.get(product.id) || [];
      return {
        ...product,
        flavor: product.productType === 'multi-flavor' ? null : (product as any).flavor,
        flavors,
      };
    });
  }

  // NEW SCHEMA - Retail Product management implementation
  async getRetailProducts(includeInactive = false): Promise<(RetailProduct & { flavor: Flavor | null; flavors: Flavor[] })[]> {
    const query = db
      .select()
      .from(retailProducts)
      .leftJoin(flavors, eq(retailProducts.flavorId, flavors.id))
      .orderBy(retailProducts.displayOrder, retailProducts.unitType);

    const results = includeInactive 
      ? await query
      : await query.where(eq(retailProducts.isActive, true));

    // Map results to include both product and flavor data
    const productsWithFlavor = results.map(r => ({
      ...r.retail_products,
      flavor: r.flavors,
    }));

    return this.attachRetailProductFlavors(productsWithFlavor);
  }

  async getRetailProduct(id: string): Promise<(RetailProduct & { flavor: Flavor | null; flavors: Flavor[] }) | undefined> {
    const result = await db
      .select()
      .from(retailProducts)
      .leftJoin(flavors, eq(retailProducts.flavorId, flavors.id))
      .where(eq(retailProducts.id, id));

    if (!result[0]) return undefined;

    const productWithFlavor = {
      ...result[0].retail_products,
      flavor: result[0].flavors,
    };

    const enriched = await this.attachRetailProductFlavors([productWithFlavor]);
    return enriched[0];
  }

  async createRetailProduct(insertRetailProduct: InsertRetailProduct): Promise<RetailProduct> {
    const result = await db.insert(retailProducts).values(insertRetailProduct).returning();
    return result[0];
  }

  async updateRetailProduct(id: string, updates: Partial<InsertRetailProduct>): Promise<RetailProduct | undefined> {
    const result = await db
      .update(retailProducts)
      .set(updates)
      .where(eq(retailProducts.id, id))
      .returning();
    return result[0];
  }

  async deleteRetailProduct(id: string): Promise<void> {
    // Check if product is in any orders
    const orderItems = await db.select().from(retailOrderItemsV2).where(eq(retailOrderItemsV2.retailProductId, id)).limit(1);
    if (orderItems.length > 0) {
      throw new Error("Cannot delete product: it has been ordered by customers");
    }

    // Check if product is in any subscriptions
    const subscriptionItems = await db.select().from(retailSubscriptionItems).where(eq(retailSubscriptionItems.retailProductId, id)).limit(1);
    if (subscriptionItems.length > 0) {
      throw new Error("Cannot delete product: it is part of active subscriptions");
    }

    // Remove product from any carts (safe to do since carts are temporary)
    await db.delete(retailCartItems).where(eq(retailCartItems.retailProductId, id));

    // Delete the product
    await db.delete(retailProducts).where(eq(retailProducts.id, id));
  }

  /**
   * Set which flavors a retail product offers, for every flavor the editor can SEE.
   * Same rule as setWholesaleUnitTypeFlavors: a flavor switched off on the Flavors
   * page is hidden from every list, the Retail Products editor included, so a save
   * never mentions it — its link is kept, and switching the flavor back on returns
   * it to this product. One transaction; only removed links are deleted and only
   * new ones inserted.
   */
  async setRetailProductFlavors(productId: string, flavorIds: string[]): Promise<void> {
    await db.transaction(async (tx) => {
      const existing = await tx
        .select({ flavorId: retailProductFlavors.flavorId, isActive: flavors.isActive })
        .from(retailProductFlavors)
        .innerJoin(flavors, eq(retailProductFlavors.flavorId, flavors.id))
        .where(eq(retailProductFlavors.retailProductId, productId));

      const keep = new Set<string>(flavorIds);
      for (const link of existing) if (!link.isActive) keep.add(link.flavorId);
      const have = new Set(existing.map((link) => link.flavorId));

      const toRemove = existing.map((link) => link.flavorId).filter((id) => !keep.has(id));
      const toAdd = Array.from(keep).filter((id) => !have.has(id));

      if (toRemove.length > 0) {
        await tx.delete(retailProductFlavors).where(and(
          eq(retailProductFlavors.retailProductId, productId),
          inArray(retailProductFlavors.flavorId, toRemove),
        ));
      }
      if (toAdd.length > 0) {
        await tx.insert(retailProductFlavors).values(toAdd.map((flavorId) => ({ retailProductId: productId, flavorId })));
      }
    });
  }

  // NEW SCHEMA - Wholesale Unit Type management implementation
  async getWholesaleUnitTypes(includeInactive = false): Promise<WholesaleUnitType[]> {
    if (includeInactive) {
      return await db.select().from(wholesaleUnitTypes).orderBy(wholesaleUnitTypes.displayOrder);
    }
    return await db.select().from(wholesaleUnitTypes).where(eq(wholesaleUnitTypes.isActive, true)).orderBy(wholesaleUnitTypes.displayOrder);
  }

  async getWholesaleUnitType(id: string): Promise<WholesaleUnitType | undefined> {
    const result = await db.select().from(wholesaleUnitTypes).where(eq(wholesaleUnitTypes.id, id));
    return result[0];
  }

  async getWholesaleUnitTypeWithFlavors(id: string): Promise<(WholesaleUnitType & { flavors: Flavor[] }) | undefined> {
    const unitType = await this.getWholesaleUnitType(id);
    if (!unitType) return undefined;

    const flavorLinks = await db
      .select({ flavor: flavors })
      .from(wholesaleUnitTypeFlavors)
      .leftJoin(flavors, eq(wholesaleUnitTypeFlavors.flavorId, flavors.id))
      .where(eq(wholesaleUnitTypeFlavors.unitTypeId, id));

    return {
      ...unitType,
      flavors: flavorLinks.map(link => link.flavor!).filter(Boolean),
    };
  }

  async getAllWholesaleUnitTypesWithFlavors(): Promise<(WholesaleUnitType & { flavors: Flavor[] })[]> {
    const unitTypes = await this.getWholesaleUnitTypes(true);
    
    const unitTypesWithFlavors = await Promise.all(
      unitTypes.map(async (unitType) => {
        // Only ACTIVE flavors reach any catalogue — customer portal, guest form,
        // staff ordering, the units admin page (owner, 2026-09-23: a flavor
        // switched off on the Flavors page is off every display). The link row
        // stays, so switching the flavor back on brings it back everywhere.
        const links = await db
          .select({
            flavor: flavors
          })
          .from(wholesaleUnitTypeFlavors)
          .innerJoin(flavors, eq(wholesaleUnitTypeFlavors.flavorId, flavors.id))
          .where(and(eq(wholesaleUnitTypeFlavors.unitTypeId, unitType.id), eq(flavors.isActive, true)));

        return {
          ...unitType,
          flavors: links.map(link => link.flavor),
        };
      })
    );

    return unitTypesWithFlavors;
  }

  async createWholesaleUnitType(insertWholesaleUnitType: InsertWholesaleUnitType): Promise<WholesaleUnitType> {
    const result = await db.insert(wholesaleUnitTypes).values(insertWholesaleUnitType).returning();
    return result[0];
  }

  async updateWholesaleUnitType(id: string, updates: Partial<InsertWholesaleUnitType>): Promise<WholesaleUnitType | undefined> {
    const result = await db
      .update(wholesaleUnitTypes)
      .set(updates)
      .where(eq(wholesaleUnitTypes.id, id))
      .returning();
    return result[0];
  }

  async deleteWholesaleUnitType(id: string): Promise<void> {
    await db.delete(wholesaleUnitTypes).where(eq(wholesaleUnitTypes.id, id));
  }

  /**
   * Set which flavors a unit type offers, for every flavor the editor can SEE.
   *
   * A flavor switched off on the Flavors page is hidden from every catalogue,
   * the Wholesale Units editor included, so an editor's save never mentions it.
   * Its link is kept rather than dropped, so switching the flavor back on
   * returns it to the units it was on (review, 2026-09-23: a price-only edit
   * deleted Evergreen's links). The submitted list is authoritative for every
   * active flavor.
   *
   * One transaction; unchanged links keep their rows, only removed ones are
   * deleted and only new ones inserted. A bad id rolls the whole change back
   * instead of leaving the unit with no flavors.
   */
  async setWholesaleUnitTypeFlavors(unitTypeId: string, flavorIds: string[]): Promise<void> {
    await db.transaction(async (tx) => {
      const existing = await tx
        .select({ flavorId: wholesaleUnitTypeFlavors.flavorId, isActive: flavors.isActive })
        .from(wholesaleUnitTypeFlavors)
        .innerJoin(flavors, eq(wholesaleUnitTypeFlavors.flavorId, flavors.id))
        .where(eq(wholesaleUnitTypeFlavors.unitTypeId, unitTypeId));

      const keep = new Set<string>(flavorIds);
      for (const link of existing) if (!link.isActive) keep.add(link.flavorId);
      const have = new Set(existing.map((link) => link.flavorId));

      const toRemove = existing.map((link) => link.flavorId).filter((id) => !keep.has(id));
      const toAdd = Array.from(keep).filter((id) => !have.has(id));

      if (toRemove.length > 0) {
        await tx.delete(wholesaleUnitTypeFlavors).where(and(
          eq(wholesaleUnitTypeFlavors.unitTypeId, unitTypeId),
          inArray(wholesaleUnitTypeFlavors.flavorId, toRemove),
        ));
      }
      if (toAdd.length > 0) {
        await tx.insert(wholesaleUnitTypeFlavors).values(toAdd.map((flavorId) => ({ unitTypeId, flavorId })));
      }
    });
  }

  async getWholesaleCustomerPricing(customerId: string): Promise<WholesaleCustomerPricing[]> {
    return await db.select().from(wholesaleCustomerPricing).where(eq(wholesaleCustomerPricing.customerId, customerId));
  }

  // --- Per-location price overrides (owner, 2026-09-09) ---
  async getWholesaleLocationPricing(locationId: string): Promise<WholesaleLocationPricing[]> {
    return await db.select().from(wholesaleLocationPricing).where(eq(wholesaleLocationPricing.locationId, locationId));
  }

  // Every location override a customer has, across its locations: the pricing
  // dialog opens on the scope that holds pricing and says which others do
  // (owner, 2026-10-06).
  async getWholesaleLocationPricingForCustomer(customerId: string): Promise<WholesaleLocationPricing[]> {
    const rows = await db
      .select({ pricing: wholesaleLocationPricing })
      .from(wholesaleLocationPricing)
      .innerJoin(wholesaleLocations, eq(wholesaleLocations.id, wholesaleLocationPricing.locationId))
      .where(eq(wholesaleLocations.customerId, customerId));
    return rows.map((r) => r.pricing);
  }

  async setWholesaleLocationPrice(data: { locationId: string; unitTypeId: string; customPrice: string }): Promise<WholesaleLocationPricing> {
    const [row] = await db
      .insert(wholesaleLocationPricing)
      .values(data)
      .onConflictDoUpdate({
        target: [wholesaleLocationPricing.locationId, wholesaleLocationPricing.unitTypeId],
        set: { customPrice: data.customPrice },
      })
      .returning();
    return row;
  }

  async deleteWholesaleLocationPrice(id: string): Promise<void> {
    await db.delete(wholesaleLocationPricing).where(eq(wholesaleLocationPricing.id, id));
  }

  /**
   * THE price for one wholesale unit on one order: the delivery location's override
   * first, then the customer's, then the unit's list price. Every path that prices
   * an order line goes through this (portal, guest, staff entry, item edits).
   */
  async resolveWholesaleUnitPrice(customerId: string, locationId: string | null, unitTypeId: string): Promise<number> {
    if (locationId) {
      const [loc] = await db
        .select()
        .from(wholesaleLocationPricing)
        .where(and(eq(wholesaleLocationPricing.locationId, locationId), eq(wholesaleLocationPricing.unitTypeId, unitTypeId)));
      if (loc) return Number(loc.customPrice);
    }
    const cust = await this.getWholesaleCustomerPrice(customerId, unitTypeId);
    if (cust) return Number(cust.customPrice);
    const unitType = await this.getWholesaleUnitType(unitTypeId);
    return Number(unitType?.defaultPrice ?? 0);
  }

  async getWholesaleCustomerPrice(customerId: string, unitTypeId: string): Promise<WholesaleCustomerPricing | undefined> {
    const result = await db
      .select()
      .from(wholesaleCustomerPricing)
      .where(
        and(
          eq(wholesaleCustomerPricing.customerId, customerId),
          eq(wholesaleCustomerPricing.unitTypeId, unitTypeId)
        )
      );
    return result[0];
  }

  async setWholesaleCustomerPrice(pricing: InsertWholesaleCustomerPricing): Promise<WholesaleCustomerPricing> {
    const existing = await this.getWholesaleCustomerPrice(pricing.customerId, pricing.unitTypeId);
    if (existing) {
      const result = await db
        .update(wholesaleCustomerPricing)
        .set({ customPrice: pricing.customPrice })
        .where(eq(wholesaleCustomerPricing.id, existing.id))
        .returning();
      return result[0];
    } else {
      const result = await db.insert(wholesaleCustomerPricing).values(pricing).returning();
      return result[0];
    }
  }

  async deleteWholesaleCustomerPrice(id: string): Promise<void> {
    await db.delete(wholesaleCustomerPricing).where(eq(wholesaleCustomerPricing.id, id));
  }

  async getSubscriptionPlans(): Promise<SubscriptionPlan[]> {
    return await db.select().from(subscriptionPlans);
  }

  async getSubscriptionPlan(id: string): Promise<SubscriptionPlan | undefined> {
    const result = await db.select().from(subscriptionPlans).where(eq(subscriptionPlans.id, id));
    return result[0];
  }

  async createSubscriptionPlan(plan: InsertSubscriptionPlan): Promise<SubscriptionPlan> {
    const result = await db.insert(subscriptionPlans).values(plan).returning();
    return result[0];
  }

  /**
   * Re-key cart rows to a new session id. req.login() regenerates the session
   * (fixation protection), which orphaned the cart mid-checkout: the payment
   * webhook then saw an empty cart and could never build the order (Julia
   * Parker's keg, 2026-09-05). Call after any login that can happen with a cart.
   */
  async migrateCartToSession(oldSessionId: string, newSessionId: string): Promise<void> {
    if (!oldSessionId || !newSessionId || oldSessionId === newSessionId) return;
    await db.update(retailCartItems).set({ sessionId: newSessionId }).where(eq(retailCartItems.sessionId, oldSessionId));
    await db.update(cartItems).set({ sessionId: newSessionId }).where(eq(cartItems.sessionId, oldSessionId));
    // A payment intent created BEFORE the login snapshots the old session id on its
    // checkout-session row; the webhook later looks the cart up by that snapshot.
    // Re-key it too, or the cart moves and the webhook stares at the empty old id
    // (Larissa Molina's Mixed case, 2026-09-08).
    await db.update(retailCheckoutSessions).set({ sessionId: newSessionId }).where(eq(retailCheckoutSessions.sessionId, oldSessionId));
  }

  async getCartItems(sessionId: string, client?: any): Promise<CartItem[]> {
    if (client) {
      // Transaction-aware with row locking
      const result = await client.query(
        'SELECT * FROM cart_items WHERE session_id = $1 FOR UPDATE',
        [sessionId]
      );
      return result.rows.map((row: any) => ({
        id: row.id,
        sessionId: row.session_id,
        productId: row.product_id,
        quantity: row.quantity,
        isSubscription: row.is_subscription,
        subscriptionFrequency: row.subscription_frequency,
        createdAt: row.created_at,
      }));
    }
    return await db.select().from(cartItems).where(eq(cartItems.sessionId, sessionId));
  }

  async addToCart(item: InsertCartItem): Promise<CartItem> {
    // Check for existing item matching product, session, subscription status, and frequency
    const conditions = [
      eq(cartItems.sessionId, item.sessionId),
      eq(cartItems.productId, item.productId),
      eq(cartItems.isSubscription, item.isSubscription || false),
    ];

    // Only check frequency if it's a subscription
    if (item.isSubscription && item.subscriptionFrequency) {
      conditions.push(eq(cartItems.subscriptionFrequency, item.subscriptionFrequency));
    }

    const existing = await db
      .select()
      .from(cartItems)
      .where(and(...conditions));

    if (existing.length > 0) {
      const updated = await db
        .update(cartItems)
        .set({ quantity: existing[0].quantity + (item.quantity || 1) })
        .where(eq(cartItems.id, existing[0].id))
        .returning();
      return updated[0];
    }

    const result = await db.insert(cartItems).values(item).returning();
    return result[0];
  }

  async updateCartItemQuantity(id: string, quantity: number): Promise<CartItem | undefined> {
    const result = await db
      .update(cartItems)
      .set({ quantity })
      .where(eq(cartItems.id, id))
      .returning();
    return result[0];
  }

  async removeFromCart(id: string): Promise<void> {
    await db.delete(cartItems).where(eq(cartItems.id, id));
  }

  async clearCart(sessionId: string): Promise<void> {
    await db.delete(cartItems).where(eq(cartItems.sessionId, sessionId));
  }

  async getRetailCart(sessionId: string, client?: any): Promise<Array<RetailCartItem & { retailProduct: RetailProduct & { flavor: Flavor | null; flavors: Flavor[] } }>> {
    if (client) {
      // Transaction-aware with row locking - use raw SQL for cart items and products, then hydrate multi-flavor
      const result = await client.query(
        `SELECT 
          rc.*,
          rp.id as rp_id, rp.product_type, rp.product_name, rp.flavor_id, rp.unit_type, rp.unit_description,
          rp.price, rp.subscription_discount, rp.deposit, rp.product_image_url, rp.is_active as rp_is_active, rp.display_order,
          f.id as f_id, f.name as f_name, f.description as f_description, f.flavor_profile, f.ingredients, 
          f.primary_image_url, f.secondary_image_url, f.is_active as f_is_active, f.display_order as f_display_order
        FROM retail_cart_items rc
        INNER JOIN retail_products rp ON rc.retail_product_id = rp.id
        LEFT JOIN flavors f ON rp.flavor_id = f.id
        WHERE rc.session_id = $1
        FOR UPDATE OF rc`,
        [sessionId]
      );
      
      const baseCartItems = result.rows.map((row: any) => ({
        id: row.id,
        sessionId: row.session_id,
        retailProductId: row.retail_product_id,
        quantity: row.quantity,
        isSubscription: row.is_subscription,
        subscriptionFrequency: row.subscription_frequency,
        // The chosen flavor MUST ride along: this mapping feeds webhook order
        // creation, and omitting these stored every webhook order flavorless.
        selectedFlavorId: row.selected_flavor_id,
        splitFlavorId: row.split_flavor_id,
        retailProduct: {
          id: row.rp_id,
          productType: row.product_type || 'single-flavor',
          productName: row.product_name,
          flavorId: row.flavor_id,
          unitType: row.unit_type,
          unitDescription: row.unit_description,
          price: row.price,
          subscriptionDiscount: row.subscription_discount,
          deposit: row.deposit,
          productImageUrl: row.product_image_url,
          isActive: row.rp_is_active,
          displayOrder: row.display_order,
          flavor: row.f_id ? {
            id: row.f_id,
            name: row.f_name,
            description: row.f_description,
            flavorProfile: row.flavor_profile,
            ingredients: row.ingredients,
            primaryImageUrl: row.primary_image_url,
            secondaryImageUrl: row.secondary_image_url,
            isActive: row.f_is_active,
            displayOrder: row.f_display_order,
          } : null
        }
      }));

      // Hydrate multi-flavor products
      const products = baseCartItems.map((item: any) => item.retailProduct);
      const enrichedProducts = await this.attachRetailProductFlavors(products);
      
      return baseCartItems.map((item: any, index: number) => ({
        ...item,
        retailProduct: enrichedProducts[index]
      }));
    }
    
    const items = await db
      .select()
      .from(retailCartItems)
      .innerJoin(retailProducts, eq(retailCartItems.retailProductId, retailProducts.id))
      .leftJoin(flavors, eq(retailProducts.flavorId, flavors.id))
      .where(eq(retailCartItems.sessionId, sessionId));

    const cartItemsWithProducts = items.map(item => ({
      ...item.retail_cart_items,
      retailProduct: {
        ...item.retail_products,
        flavor: item.flavors
      }
    }));

    // Hydrate multi-flavor products
    const products = cartItemsWithProducts.map(item => item.retailProduct);
    const enrichedProducts = await this.attachRetailProductFlavors(products);

    return cartItemsWithProducts.map((item, index) => ({
      ...item,
      retailProduct: enrichedProducts[index]
    }));
  }

  async addRetailProductToCart(item: InsertRetailCartItem): Promise<RetailCartItem> {
    const conditions = [
      eq(retailCartItems.sessionId, item.sessionId),
      eq(retailCartItems.retailProductId, item.retailProductId),
      eq(retailCartItems.isSubscription, item.isSubscription || false),
    ];

    // For multi-flavor products, also match by selected flavor (and, for split
    // cases, the second flavor — a different split is a different line)
    if (item.selectedFlavorId) {
      conditions.push(eq(retailCartItems.selectedFlavorId, item.selectedFlavorId));
    }
    if (item.splitFlavorId) {
      conditions.push(eq(retailCartItems.splitFlavorId, item.splitFlavorId));
    } else {
      conditions.push(isNull(retailCartItems.splitFlavorId));
    }

    if (item.isSubscription && item.subscriptionFrequency) {
      conditions.push(eq(retailCartItems.subscriptionFrequency, item.subscriptionFrequency));
    }

    const existing = await db
      .select()
      .from(retailCartItems)
      .where(and(...conditions));

    if (existing.length > 0) {
      const updated = await db
        .update(retailCartItems)
        .set({ quantity: existing[0].quantity + (item.quantity || 1) })
        .where(eq(retailCartItems.id, existing[0].id))
        .returning();
      return updated[0];
    }

    const result = await db.insert(retailCartItems).values(item).returning();
    return result[0];
  }

  async updateRetailCartItemQuantity(id: string, quantity: number): Promise<RetailCartItem | undefined> {
    const result = await db
      .update(retailCartItems)
      .set({ quantity })
      .where(eq(retailCartItems.id, id))
      .returning();
    return result[0];
  }

  async removeRetailCartItem(id: string): Promise<void> {
    await db.delete(retailCartItems).where(eq(retailCartItems.id, id));
  }

  async clearRetailCart(sessionId: string): Promise<void> {
    await db.delete(retailCartItems).where(eq(retailCartItems.sessionId, sessionId));
  }

  // NEW SCHEMA - Retail Subscriptions
  async getRetailSubscriptionByStripeId(stripeSubscriptionId: string): Promise<RetailSubscription | undefined> {
    const result = await db.select().from(retailSubscriptions).where(eq(retailSubscriptions.stripeSubscriptionId, stripeSubscriptionId));
    return result[0];
  }

  async getRetailSubscriptionBySessionId(sessionId: string): Promise<RetailSubscription | undefined> {
    const result = await db.select().from(retailSubscriptions).where(eq(retailSubscriptions.stripeCheckoutSessionId, sessionId));
    return result[0];
  }

  async createRetailSubscription(subscription: InsertRetailSubscription): Promise<RetailSubscription> {
    const result = await db.insert(retailSubscriptions).values(subscription).returning();
    return result[0];
  }

  async updateRetailSubscriptionByStripeId(stripeSubscriptionId: string, updates: Partial<RetailSubscription>): Promise<RetailSubscription | undefined> {
    const result = await db
      .update(retailSubscriptions)
      .set(updates)
      .where(eq(retailSubscriptions.stripeSubscriptionId, stripeSubscriptionId))
      .returning();
    return result[0];
  }

  async getRetailSubscriptionItems(subscriptionId: string): Promise<Array<RetailSubscriptionItem & { retailProduct: RetailProduct & { flavor: Flavor } }>> {
    const results = await db
      .select({
        id: retailSubscriptionItems.id,
        subscriptionId: retailSubscriptionItems.subscriptionId,
        retailProductId: retailSubscriptionItems.retailProductId,
        quantity: retailSubscriptionItems.quantity,
        retailProduct: retailProducts,
        flavor: flavors,
      })
      .from(retailSubscriptionItems)
      .leftJoin(retailProducts, eq(retailSubscriptionItems.retailProductId, retailProducts.id))
      .leftJoin(flavors, eq(retailProducts.flavorId, flavors.id))
      .where(eq(retailSubscriptionItems.subscriptionId, subscriptionId));

    return results.map(r => ({
      id: r.id,
      subscriptionId: r.subscriptionId,
      retailProductId: r.retailProductId,
      quantity: r.quantity,
      retailProduct: {
        ...r.retailProduct!,
        flavor: r.flavor!,
      },
    }));
  }

  // Identical lines consolidate (owner, 2026-09-12): the same item added twice to
  // one parent is ONE line with the quantities summed, enforced here at the write
  // boundary so every caller (checkout, admin add-item, staff entry, renewals)
  // inherits it. The packing note is part of a line's identity because a split
  // case's composition lives there — two different splits must stay two lines.
  //
  // Each merge is ONE serialized operation: a transaction that takes a
  // parent-scoped advisory lock (so two adds to the same parent queue), then an
  // UPDATE whose increment happens in SQL (never read-then-write), then INSERT
  // only if nothing matched. Two simultaneous "+1"s therefore land as +2, and
  // two simultaneous first adds can't both insert.
  //
  // The AGREED PRICE is part of every identity: two lines of the same item at
  // different prices are different lines, and merging them would re-price one.
  async addRetailSubscriptionItem(item: InsertRetailSubscriptionItem): Promise<RetailSubscriptionItem> {
    const note = (item.notes ?? '').trim();
    const qty = item.quantity ?? 1;
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'retail_sub_items:' + item.subscriptionId}))`);
      // Under the lock, read-then-write is safe. If an EDIT path produced twin
      // rows (e.g. one line's flavor changed to match another), fold them into
      // the earliest row FIRST so the increment applies exactly once — an
      // unbounded UPDATE would bump every twin.
      const matches = await tx
        .select({ id: retailSubscriptionItems.id, quantity: retailSubscriptionItems.quantity })
        .from(retailSubscriptionItems)
        .where(and(
          eq(retailSubscriptionItems.subscriptionId, item.subscriptionId),
          eq(retailSubscriptionItems.retailProductId, item.retailProductId),
          sql`${retailSubscriptionItems.selectedFlavorId} IS NOT DISTINCT FROM ${item.selectedFlavorId ?? null}`,
          sql`${retailSubscriptionItems.unitPriceAtSignup} IS NOT DISTINCT FROM ${item.unitPriceAtSignup ?? null}::numeric`,
          sql`COALESCE(${retailSubscriptionItems.notes}, '') = ${note}`,
        ))
        .orderBy(retailSubscriptionItems.id)
        // Row locks, not just the parent advisory lock: a direct quantity edit or
        // delete on these rows (which takes no advisory lock) now waits for this
        // merge to commit instead of slipping in between the read and the write.
        .for('update');
      if (matches.length === 0) {
        const [row] = await tx
          .insert(retailSubscriptionItems)
          .values({ ...item, quantity: qty, notes: note || null })
          .returning();
        return row;
      }
      const [keep, ...twins] = matches;
      if (twins.length) await tx.delete(retailSubscriptionItems).where(inArray(retailSubscriptionItems.id, twins.map((t) => t.id)));
      const total = matches.reduce((sum, m) => sum + m.quantity, 0) + qty;
      const [updated] = await tx
        .update(retailSubscriptionItems)
        .set({ quantity: total })
        .where(eq(retailSubscriptionItems.id, keep.id))
        .returning();
      return updated;
    });
  }

  /** Same consolidation for order lines: (product, flavor, unit price, note).
   *  Pass `executor` to run inside a caller's transaction (an order edit holds
   *  the order row locked and recalculates totals in the same transaction). */
  async addRetailOrderItemV2(
    item: typeof retailOrderItemsV2.$inferInsert,
    executor?: Parameters<Parameters<typeof db.transaction>[0]>[0],
  ): Promise<typeof retailOrderItemsV2.$inferSelect> {
    const note = (item.notes ?? '').trim();
    const run = async (tx: NonNullable<typeof executor>) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'retail_order_items:' + item.orderId}))`);
      // The per-unit deposit is captured AS CHARGED: a free line (no-charge
      // order) carries none, otherwise today's catalogue figure — recorded on
      // the row so later edits never re-price it.
      let depositEach = item.depositEach;
      if (depositEach === undefined) {
        const [rp] = await tx.select({ deposit: retailProducts.deposit }).from(retailProducts).where(eq(retailProducts.id, item.retailProductId));
        depositEach = Number(item.unitPrice) === 0 ? '0.00' : String(rp?.deposit ?? '0.00');
      }
      const matches = await tx
        .select({ id: retailOrderItemsV2.id, quantity: retailOrderItemsV2.quantity })
        .from(retailOrderItemsV2)
        .where(and(
          eq(retailOrderItemsV2.orderId, item.orderId),
          eq(retailOrderItemsV2.retailProductId, item.retailProductId),
          sql`${retailOrderItemsV2.selectedFlavorId} IS NOT DISTINCT FROM ${item.selectedFlavorId ?? null}`,
          eq(retailOrderItemsV2.unitPrice, item.unitPrice),
          sql`${retailOrderItemsV2.depositEach} IS NOT DISTINCT FROM ${depositEach ?? null}::numeric`,
          sql`COALESCE(${retailOrderItemsV2.notes}, '') = ${note}`,
        ))
        .orderBy(retailOrderItemsV2.id)
        .for('update');
      if (matches.length === 0) {
        const [row] = await tx.insert(retailOrderItemsV2).values({ ...item, depositEach, notes: note || null }).returning();
        return row;
      }
      const [keep, ...twins] = matches;
      if (twins.length) await tx.delete(retailOrderItemsV2).where(inArray(retailOrderItemsV2.id, twins.map((t) => t.id)));
      const total = matches.reduce((sum, m) => sum + m.quantity, 0) + item.quantity;
      const [updated] = await tx.update(retailOrderItemsV2).set({ quantity: total }).where(eq(retailOrderItemsV2.id, keep.id)).returning();
      return updated;
    };
    return executor ? run(executor) : db.transaction(run);
  }

  async getWholesaleCustomers(): Promise<WholesaleCustomer[]> {
    return await db.select().from(wholesaleCustomers).orderBy(wholesaleCustomers.businessName);
  }

  async getWholesaleCustomer(id: string): Promise<WholesaleCustomer | undefined> {
    const result = await db.select().from(wholesaleCustomers).where(eq(wholesaleCustomers.id, id));
    return result[0];
  }

  async getWholesaleCustomerByEmail(email: string): Promise<WholesaleCustomer | undefined> {
    const result = await db.select().from(wholesaleCustomers).where(eq(wholesaleCustomers.email, email));
    return result[0];
  }

  async getWholesaleCustomerByAnyEmail(email: string): Promise<WholesaleCustomer | undefined> {
    // Check both the primary email field and the emails array (case-insensitive)
    const result = await db.select().from(wholesaleCustomers).where(
      or(
        sql`LOWER(${wholesaleCustomers.email}) = LOWER(${email})`,
        sql`LOWER(${email}) = ANY(SELECT LOWER(e) FROM unnest(${wholesaleCustomers.emails}) e)`
      )
    );
    return result[0];
  }

  async getWholesaleCustomerByUserId(userId: string): Promise<WholesaleCustomer | undefined> {
    // First check if user has wholesaleCustomerId set (new approach)
    const user = await db.select().from(users).where(eq(users.id, userId));
    if (user[0]?.wholesaleCustomerId) {
      const result = await db.select().from(wholesaleCustomers).where(eq(wholesaleCustomers.id, user[0].wholesaleCustomerId));
      return result[0];
    }
    // Fall back to old approach for backward compatibility
    const result = await db.select().from(wholesaleCustomers).where(eq(wholesaleCustomers.userId, userId));
    return result[0];
  }

  async createWholesaleCustomer(customer: InsertWholesaleCustomer): Promise<WholesaleCustomer> {
    const result = await db.insert(wholesaleCustomers).values(customer).returning();
    return result[0];
  }

  async updateWholesaleCustomer(id: string, updates: Partial<InsertWholesaleCustomer>): Promise<WholesaleCustomer | undefined> {
    const result = await db.update(wholesaleCustomers)
      .set(updates)
      .where(eq(wholesaleCustomers.id, id))
      .returning();
    return result[0];
  }

  async deleteWholesaleCustomer(id: string): Promise<void> {
    // Check if customer has any orders - if so, don't allow deletion
    const orders = await db.select({ id: wholesaleOrders.id })
      .from(wholesaleOrders)
      .where(eq(wholesaleOrders.customerId, id))
      .limit(1);
    
    if (orders.length > 0) {
      throw new Error("Cannot delete customer with existing orders. Please archive or reassign their orders first.");
    }
    
    // Delete associated pricing records
    await db.delete(wholesalePricing).where(eq(wholesalePricing.customerId, id));
    // Delete all associated locations
    await db.delete(wholesaleLocations).where(eq(wholesaleLocations.customerId, id));
    // Then delete the customer
    await db.delete(wholesaleCustomers).where(eq(wholesaleCustomers.id, id));
  }

  // Normalize phone numbers to format: (XXX) XXX-XXXX or just digits if not 10 digits
  private normalizePhone(phone: string | undefined | null): string {
    if (!phone) return '';
    // Remove all non-digit characters
    const digits = phone.replace(/\D/g, '');
    // Handle 11-digit numbers starting with 1 (US country code)
    const normalized = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
    // Format as (XXX) XXX-XXXX if exactly 10 digits
    if (normalized.length === 10) {
      return `(${normalized.slice(0, 3)}) ${normalized.slice(3, 6)}-${normalized.slice(6)}`;
    }
    // Return cleaned digits for non-standard lengths
    return normalized;
  }

  async importWholesaleCustomers(csvData: any[]): Promise<{ imported: number; failed: number; errors: string[]; locationsAdded: number; usersCreated: number }> {
    const results = {
      imported: 0,
      failed: 0,
      errors: [] as string[],
      locationsAdded: 0,
      usersCreated: 0,
    };

    // Group rows by businessName to support multiple locations/emails per customer
    const customerGroups = new Map<string, any[]>();
    for (const row of csvData) {
      const businessName = row.businessName?.trim();
      if (!businessName) {
        results.errors.push(`Row skipped: Missing business name`);
        results.failed++;
        continue;
      }
      
      if (!customerGroups.has(businessName)) {
        customerGroups.set(businessName, []);
      }
      customerGroups.get(businessName)!.push(row);
    }

    // Process each customer group
    for (const [businessName, rows] of customerGroups) {
      try {
        // First row contains the primary customer data
        const primaryRow = rows[0];
        
        // Collect all unique emails from all rows (preserve original casing, dedupe case-insensitively)
        const emailMap = new Map<string, string>(); // lowercase -> original
        for (const row of rows) {
          if (row.email?.trim()) {
            const email = row.email.trim();
            emailMap.set(email.toLowerCase(), email);
          }
          if (row.additionalEmails?.trim()) {
            const additionalEmailsList = row.additionalEmails
              .split('|')
              .map((e: string) => e.trim())
              .filter((e: string) => e.length > 0);
            additionalEmailsList.forEach((e: string) => emailMap.set(e.toLowerCase(), e));
          }
        }

        const emails = Array.from(emailMap.values());
        const primaryEmail = primaryRow.email?.trim() || emails[0];
        
        if (!primaryEmail) {
          results.errors.push(`${businessName}: No email address provided`);
          results.failed++;
          continue;
        }

        // Check if customer already exists by any email (case-insensitive)
        const existing = await this.getWholesaleCustomerByAnyEmail(primaryEmail);
        if (existing) {
          results.errors.push(`Customer with email ${primaryEmail} already exists (${businessName})`);
          results.failed++;
          continue;
        }

        // Create customer using primary row data
        const customerData: InsertWholesaleCustomer = {
          businessName: businessName,
          contactName: primaryRow.contactName?.trim() || '',
          email: primaryEmail,
          emails: emails,
          phone: this.normalizePhone(primaryRow.phone),
          // Opt-OUT, not opt-in: ACH is how wholesale pays, so an imported customer can pay
          // unless the CSV explicitly says "false". Previously a blank column silently
          // produced an account that could not pay its invoices online.
          allowOnlinePayment: !(
            primaryRow.allowOnlinePayment === 'false' || primaryRow.allowOnlinePayment === false
          ),
        };

        const newCustomer = await this.createWholesaleCustomer(customerData);

        // Create a user account for each unique email
        for (const email of emails) {
          try {
            // Check if user with this email already exists
            const existingUser = await db.select().from(users).where(eq(users.email, email));
            if (existingUser.length > 0) {
              // User exists - only link if not already linked to any customer
              if (!existingUser[0].wholesaleCustomerId) {
                await db.update(users)
                  .set({ 
                    wholesaleCustomerId: newCustomer.id,
                    role: 'wholesale_customer'
                  })
                  .where(eq(users.id, existingUser[0].id));
                results.usersCreated++;
              } else if (existingUser[0].wholesaleCustomerId !== newCustomer.id) {
                // User belongs to a different customer - skip with warning
                results.errors.push(`${businessName}: Email ${email} already belongs to another wholesale account`);
              }
              // If already linked to this customer, do nothing
            } else {
              // Create new user with UUID-based username to avoid collisions
              const uuid = crypto.randomUUID().slice(0, 8);
              const username = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '_') + '_' + uuid;
              await db.insert(users).values({
                username: username,
                email: email,
                role: 'wholesale_customer',
                wholesaleCustomerId: newCustomer.id,
              });
              results.usersCreated++;
            }
          } catch (userError: any) {
            results.errors.push(`${businessName}: Failed to create user for ${email}: ${userError.message}`);
          }
        }

        // Create locations from all rows that have location data
        // Also create a location from the primary row's address if provided
        for (const row of rows) {
          const locationFields = {
            locationName: row.locationName?.trim(),
            locationAddress: row.locationAddress?.trim(),
            locationCity: row.locationCity?.trim(),
            locationState: row.locationState?.trim(),
            locationZipCode: row.locationZipCode?.trim(),
          };
          
          const filledFields = Object.entries(locationFields).filter(([_, v]) => v);
          const hasLocationData = filledFields.length === 5;
          const hasPartialLocationData = filledFields.length > 0 && filledFields.length < 5;
          
          // Also support legacy 'address' field - create a "Main Location" from it
          const hasLegacyAddress = !hasLocationData && row === primaryRow && row.address?.trim();
          
          // Warn about partial location data
          if (hasPartialLocationData && !hasLegacyAddress) {
            const missingFields = Object.entries(locationFields)
              .filter(([_, v]) => !v)
              .map(([k]) => k);
            const locationIdentifier = locationFields.locationName || locationFields.locationAddress || 'row';
            results.errors.push(`${businessName} (${locationIdentifier}): Missing location fields: ${missingFields.join(', ')}`);
          }
          
          if (hasLocationData) {
            // Fall back to contactName/phone if locationContactName/Phone not provided
            const locContactName = row.locationContactName?.trim() || row.contactName?.trim() || null;
            const locContactPhone = row.locationContactPhone?.trim() || row.phone?.trim() || null;
            
            const locationData: InsertWholesaleLocation = {
              customerId: newCustomer.id,
              locationName: row.locationName.trim(),
              address: row.locationAddress.trim(),
              city: row.locationCity.trim(),
              state: row.locationState.trim().toUpperCase(),
              zipCode: row.locationZipCode.trim(),
              contactName: locContactName,
              contactPhone: this.normalizePhone(locContactPhone) || null,
            };

            await this.createWholesaleLocation(locationData);
            results.locationsAdded++;
          } else if (hasLegacyAddress) {
            // Create a "Main Location" from legacy address field
            // Store the full address as-is - staff can manually update structured fields later
            const fullAddress = row.address.trim();
            
            const locationData: InsertWholesaleLocation = {
              customerId: newCustomer.id,
              locationName: 'Main Location',
              address: fullAddress,
              city: '',
              state: '',
              zipCode: '',
              contactName: primaryRow.contactName?.trim() || null,
              contactPhone: this.normalizePhone(primaryRow.phone) || null,
            };

            await this.createWholesaleLocation(locationData);
            results.locationsAdded++;
          }
        }

        results.imported++;
      } catch (error: any) {
        results.errors.push(`${businessName}: ${error.message}`);
        results.failed++;
      }
    }

    return results;
  }

  async getWholesaleLocations(customerId: string): Promise<WholesaleLocation[]> {
    return await db
      .select()
      .from(wholesaleLocations)
      .where(eq(wholesaleLocations.customerId, customerId))
      .orderBy(wholesaleLocations.locationName);
  }

  async getWholesaleLocation(id: string): Promise<WholesaleLocation | undefined> {
    const result = await db.select().from(wholesaleLocations).where(eq(wholesaleLocations.id, id));
    return result[0];
  }

  async createWholesaleLocation(location: InsertWholesaleLocation): Promise<WholesaleLocation> {
    const result = await db.insert(wholesaleLocations).values(location).returning();
    return result[0];
  }

  async updateWholesaleLocation(id: string, updates: Partial<InsertWholesaleLocation> & { geocodedAt?: Date | null }): Promise<WholesaleLocation | undefined> {
    const result = await db
      .update(wholesaleLocations)
      .set(updates)
      .where(eq(wholesaleLocations.id, id))
      .returning();
    return result[0];
  }

  async deleteWholesaleLocation(id: string): Promise<void> {
    await db.delete(wholesaleLocations).where(eq(wholesaleLocations.id, id));
  }

  async getWholesaleOrders(options?: { limit?: number; offset?: number }): Promise<{ orders: Array<WholesaleOrder & { locationName: string | null; locationEmail: string | null; locationContactName: string | null; locationContactPhone: string | null }>; total: number }> {
    const whereClause = isNull(wholesaleOrders.deletedAt);

    const [countResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(wholesaleOrders)
      .where(whereClause);

    // Location rides along so lists can tell "Evergreens — 2nd & Pike" from
    // "Evergreens — Capitol Hill" without a per-order lookup.
    let query = db
      .select({
        order: wholesaleOrders,
        locationName: wholesaleLocations.locationName,
        locationEmail: wholesaleLocations.contactEmail,
        locationContactName: wholesaleLocations.contactName,
        locationContactPhone: wholesaleLocations.contactPhone,
      })
      .from(wholesaleOrders)
      .leftJoin(wholesaleLocations, eq(wholesaleOrders.locationId, wholesaleLocations.id))
      .where(whereClause)
      .orderBy(desc(wholesaleOrders.orderDate))
      .$dynamic();

    if (options?.limit !== undefined) {
      query = query.limit(options.limit);
    }
    if (options?.offset !== undefined) {
      query = query.offset(options.offset);
    }

    const rows = await query;
    return { orders: rows.map(r => ({ ...r.order, locationName: r.locationName, locationEmail: r.locationEmail, locationContactName: r.locationContactName, locationContactPhone: r.locationContactPhone })), total: countResult.count };
  }

  async getWholesaleOrder(id: string): Promise<WholesaleOrder | undefined> {
    const result = await db.select().from(wholesaleOrders).where(and(eq(wholesaleOrders.id, id), isNull(wholesaleOrders.deletedAt)));
    return result[0];
  }

  async createWholesaleOrder(order: InsertWholesaleOrder): Promise<WholesaleOrder> {
    // generateNextInvoiceNumber's advisory lock ends at its own COMMIT — before
    // this insert runs — so two simultaneous orders can be handed the same number.
    // Rather than restructure callers, absorb the (rare) collision here: regenerate
    // and retry on the unique violation.
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await db.insert(wholesaleOrders).values(order).returning();
        return result[0];
      } catch (e: any) {
        const isNumberCollision = e?.code === '23505' && String(e?.constraint ?? e?.message ?? '').includes('invoice_number');
        if (!isNumberCollision || attempt >= 3) throw e;
        const regenerated = await this.generateNextInvoiceNumber();
        console.warn(`[WHOLESALE] Invoice number collision on ${order.invoiceNumber} — retrying as ${regenerated}`);
        order = { ...order, invoiceNumber: regenerated };
      }
    }
  }

  /**
   * A wholesale order's status, and the finished-goods stock that goes with it, changed
   * together (review, 2026-12-24).
   *
   * They were two steps. The status was written and committed, and then the stock was
   * moved in a transaction of its own, by the status the request had asked for. A failure
   * between the two (a dropped database connection, a restart for a deploy) left an order
   * delivered with its cases still counted on the shelf, or walked back with them still
   * off it, and nothing came back to it: the request had answered with an error, and a
   * delivered stop with no saved route has already left the driver's list. Two opposite
   * taps could also write their statuses in one order and move the stock in the other.
   *
   * Now it is one transaction under the order's row lock (applyWholesaleOrderStock's): the
   * rule is asked of the order as it stands there, the status is written, and the stock is
   * taken (delivered, fulfilled) or put back (any other status) by that same status. All
   * of it is done or none of it. An order marked delivered with no delivery date on file
   * gets now as its date, and net-30 from it, in the same transaction (the Orders Board's
   * tap: today is the delivery date); one marked fulfilled gets who and when.
   *
   * This is the only way a status is written on a live order. Undefined when there is no
   * such order, and for one in the Deleted tab, whose status only putting it back changes;
   * a rule is asked first, so Driver Mode's can refuse a deleted order in its own words.
   * Throws WholesaleStatusChangeRefused when the rule says no, with nothing written.
   */
  async setWholesaleOrderStatus(id: string, status: string, userId?: string, mayChange?: WholesaleStatusRule): Promise<{ order: WholesaleOrder; stockWarnings: string[] } | undefined> {
    const noSuchOrder = new Error("no such wholesale order");
    try {
      const { warnings } = await this.applyWholesaleOrderStock(
        id,
        WHOLESALE_STOCK_OUT_STATUSES.includes(status) ? 'apply' : 'restore',
        userId,
        undefined,
        async (client, held) => {
          if (!held) throw noSuchOrder;
          const current: WholesaleOrderAsHeld = {
            status: held.status,
            fulfillmentMethod: held.fulfillment_method,
            deliveryDate: held.delivery_date ?? null,
            deleted: !!held.deleted_at,
          };
          if (mayChange && !mayChange(current)) throw new WholesaleStatusChangeRefused(current);
          if (current.deleted) throw noSuchOrder;
          // The time as drizzle writes a Date into these columns: the UTC wall time.
          const at = new Date().toISOString();
          await client.query('UPDATE wholesale_orders SET status = $2, updated_at = $3::timestamp WHERE id = $1', [id, status, at]);
          if (status === 'fulfilled') {
            await client.query('UPDATE wholesale_orders SET fulfilled_at = $2::timestamp, fulfilled_by_user_id = $3 WHERE id = $1', [id, at, userId ?? null]);
          }
          if (status === 'delivered' && !held.delivery_date) {
            await client.query("UPDATE wholesale_orders SET delivery_date = $2::timestamp, due_date = $2::timestamp + interval '30 days' WHERE id = $1", [id, at]);
          }
        },
      );
      const [order] = await db.select().from(wholesaleOrders).where(eq(wholesaleOrders.id, id));
      return order ? { order, stockWarnings: warnings } : undefined;
    } catch (error) {
      if (error === noSuchOrder) return undefined;
      throw error;
    }
  }

  async updateWholesaleOrderDeliveryDate(id: string, deliveryDate: Date | null): Promise<WholesaleOrder | undefined> {
    const result = await db
      .update(wholesaleOrders)
      .set({ deliveryDate, updatedAt: new Date() })
      .where(eq(wholesaleOrders.id, id))
      .returning();
    return result[0];
  }

  async getWholesaleOrdersByDeliveryDate(deliveryDate: Date): Promise<WholesaleOrder[]> {
    const startOfDay = new Date(deliveryDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(deliveryDate);
    endOfDay.setHours(23, 59, 59, 999);
    
    const result = await db
      .select()
      .from(wholesaleOrders)
      .where(
        and(
          sql`${wholesaleOrders.deliveryDate} >= ${startOfDay}`,
          sql`${wholesaleOrders.deliveryDate} <= ${endOfDay}`,
          // Pickups are collected at the brewery — they are not deliveries and must never
          // appear on the delivery report or a driver's route.
          sql`${wholesaleOrders.fulfillmentMethod} <> 'pickup'`,
          isNull(wholesaleOrders.deletedAt)
        )
      )
      .orderBy(wholesaleOrders.deliveryDate);
    return result;
  }

  async getWholesaleOrdersByDeliveryDateRange(startDate: Date, endDate: Date): Promise<WholesaleOrder[]> {
    // Client sends half-open range: [Monday 00:00, nextMonday 00:00)
    // This naturally includes all of Sunday without timezone-related shifts
    // Use exclusive upper bound (< instead of <=) to avoid spillover into next week
    const result = await db
      .select()
      .from(wholesaleOrders)
      .where(
        and(
          sql`${wholesaleOrders.deliveryDate} >= ${startDate}`,
          sql`${wholesaleOrders.deliveryDate} < ${endDate}`,
          // Pickups are collected at the brewery — not deliveries, so they stay off the
          // delivery report and out of route planning.
          sql`${wholesaleOrders.fulfillmentMethod} <> 'pickup'`,
          isNull(wholesaleOrders.deletedAt)
        )
      )
      .orderBy(wholesaleOrders.deliveryDate);
    return result;
  }

  async getWholesaleOrdersByCustomerId(customerId: string): Promise<Array<WholesaleOrder & { items: Array<WholesaleOrderItem & { productName: string | null; unitTypeName: string | null; flavorName: string | null }> }>> {
    const result = await db
      .select({
        order: wholesaleOrders,
        location: wholesaleLocations,
      })
      .from(wholesaleOrders)
      .leftJoin(wholesaleLocations, eq(wholesaleOrders.locationId, wholesaleLocations.id))
      .where(and(eq(wholesaleOrders.customerId, customerId), isNull(wholesaleOrders.deletedAt)))
      .orderBy(desc(wholesaleOrders.orderDate));

    const orderIds = result.map(row => row.order.id);

    // Batch-fetch all items for all orders in a single query (avoids N+1)
    const allItems = orderIds.length > 0
      ? await db
          .select({
            id: wholesaleOrderItems.id,
            orderId: wholesaleOrderItems.orderId,
            productId: wholesaleOrderItems.productId,
            // Orders are placed as unit type + flavor; productId is the legacy nullable
            // column. Without these two the customer can't be shown what they actually
            // bought, and "Reorder" has nothing to rebuild a cart from.
            unitTypeId: wholesaleOrderItems.unitTypeId,
            flavorId: wholesaleOrderItems.flavorId,
            unitTypeName: wholesaleUnitTypes.name,
            flavorName: flavors.name,
            quantity: wholesaleOrderItems.quantity,
            unitPrice: wholesaleOrderItems.unitPrice,
            productName: products.name,
          })
          .from(wholesaleOrderItems)
          .leftJoin(products, eq(wholesaleOrderItems.productId, products.id))
          .leftJoin(wholesaleUnitTypes, eq(wholesaleOrderItems.unitTypeId, wholesaleUnitTypes.id))
          .leftJoin(flavors, eq(wholesaleOrderItems.flavorId, flavors.id))
          .where(inArray(wholesaleOrderItems.orderId, orderIds))
      : [];

    // Group items by orderId
    const itemsByOrderId = new Map<string, typeof allItems>();
    for (const item of allItems) {
      const existing = itemsByOrderId.get(item.orderId) || [];
      existing.push(item);
      itemsByOrderId.set(item.orderId, existing);
    }

    const ordersWithItems = result.map((row) => {
      const order = row.order;
      const location = row.location;
      const items = itemsByOrderId.get(order.id) || [];

      return {
        ...order,
        location: location ? {
          locationName: location.locationName,
          address: location.address,
          city: location.city,
          state: location.state,
          zipCode: location.zipCode,
          contactName: location.contactName || undefined,
          contactPhone: location.contactPhone || undefined,
          // Invoice/receipt routing reads this; omitting it silently sent every
          // multi-location invoice to the account email (2026-09-02).
          contactEmail: (location as any).contactEmail || undefined,
        } : undefined,
        items: items.map((item) => ({
          ...item,
          productName: item.productName || 'Unknown Product',
        })),
      };
    });

    return ordersWithItems;
  }

  /**
   * Orders scheduled within [start, end) for the weekly brewery board, both channels.
   * Retail buckets by pickupDate, wholesale by deliveryDate — the field each is actually
   * scheduled on. Items carry human names so the board can show and total them. Cancelled
   * retail orders are excluded (nothing to prepare); soft-deleted rows are always excluded.
   */
  async getWeeklyBoardOrders(start: Date, end: Date, opts?: { allOpen?: boolean; completedOnly?: boolean }): Promise<{
    retail: Array<{ id: string; userId: string | null; orderNumber: string; customerName: string; pickupDate: Date | null; orderDate: Date; status: string; isSubscriptionOrder: boolean; totalAmount: string; notes: string | null; fulfillmentMethod: string; shipCity: string | null; shipState: string | null; shippingQuote: unknown; shippingLabels: unknown; items: Array<{ flavorName: string; unitDescription: string; quantity: number; notes: string | null }> }>;
    wholesale: Array<{ id: string; customerId: string; invoiceNumber: string; businessName: string; city: string | null; locationName: string | null; fulfillmentMethod: string; deliveryDate: Date | null; orderDate: Date; status: string; totalAmount: string; notes: string | null; items: Array<{ unitTypeName: string; flavorName: string; quantity: number }> }>;
  }> {
    // --- Retail (by pickupDate) ---
    // On the ACTIVE week (allOpen), open orders never fall off the board: anything not
    // yet fulfilled rides along whatever its pickup date says. At first that meant a date
    // that slipped past a prior week or was never set (owner decision 2026-08-30); since
    // 2026-12-16 it means a date in a LATER week too (owner: "leave all open orders on
    // the orders board", after a wholesale order moved to the next Monday left the board
    // and looked deleted). Weeks BEFORE the active one (completedOnly) show only finished
    // work, so an overdue order is never open on two weeks at once (owner, 2026-09-05).
    // Future weeks stay date-bucketed forecasts: an order for a later week shows there
    // as well as on the active week.
    const inWindow = and(gte(retailOrders.pickupDate, start), lt(retailOrders.pickupDate, end));
    const fulfilledInWindow = and(
      eq(retailOrders.status, 'fulfilled'),
      gte(retailOrders.fulfilledAt, start),
      lt(retailOrders.fulfilledAt, end),
    );
    const retailRows = await db
      .select()
      .from(retailOrders)
      .where(and(
        isNull(retailOrders.deletedAt),
        sql`${retailOrders.status} <> 'cancelled'`,
        opts?.completedOnly
          ? and(
              eq(retailOrders.status, 'fulfilled'),
              or(inWindow, fulfilledInWindow),
            )
          : opts?.allOpen
          ? or(
              inWindow,
              // Cancelled ones are already out, so this is every open order.
              sql`${retailOrders.status} <> 'fulfilled'`,
              // An order picked up during this week stays on this week's board no
              // matter what its pickup date says (date-less, slipped, or skewed) —
              // otherwise a backlog order vanished from the board entirely the
              // moment someone tapped it done (owner, 2026-09-01; widened 2026-09-02
              // after a slipped-date order disappeared on fulfill).
              fulfilledInWindow,
            )
          : inWindow,
      ))
      .orderBy(asc(retailOrders.pickupDate));

    const retailIds = retailRows.map(o => o.id);
    const retailItems = retailIds.length > 0
      ? await db
          .select({
            orderId: retailOrderItemsV2.orderId,
            quantity: retailOrderItemsV2.quantity,
            flavorName: flavors.name,
            unitDescription: retailProducts.unitDescription,
            notes: retailOrderItemsV2.notes,
          })
          .from(retailOrderItemsV2)
          .innerJoin(retailProducts, eq(retailProducts.id, retailOrderItemsV2.retailProductId))
          .leftJoin(flavors, eq(flavors.id, sql`COALESCE(${retailOrderItemsV2.selectedFlavorId}, ${retailProducts.flavorId})`))
          .where(inArray(retailOrderItemsV2.orderId, retailIds))
      : [];

    const retailItemsByOrder = new Map<string, Array<{ flavorName: string; unitDescription: string; quantity: number; notes: string | null }>>();
    for (const it of retailItems) {
      const arr = retailItemsByOrder.get(it.orderId) || [];
      arr.push({ flavorName: it.flavorName || 'Unknown', unitDescription: it.unitDescription || '', quantity: it.quantity, notes: it.notes ?? null });
      retailItemsByOrder.set(it.orderId, arr);
    }

    const retail = retailRows.map(o => ({
      id: o.id,
      userId: o.userId,
      orderNumber: o.orderNumber,
      customerName: o.customerName,
      pickupDate: o.pickupDate,
      orderDate: o.orderDate,
      status: o.status,
      isSubscriptionOrder: o.isSubscriptionOrder,
      totalAmount: o.totalAmount,
      notes: o.notes,
      // Shipped orders (owner, 2026-10-05) carry their destination and label state
      // so the board can show the Ship lane and the Monday batch buttons.
      fulfillmentMethod: o.fulfillmentMethod ?? 'pickup',
      shipCity: o.shipCity ?? null,
      shipState: o.shipState ?? null,
      shippingQuote: o.shippingQuote ?? null,
      shippingLabels: o.shippingLabels ?? null,
      items: retailItemsByOrder.get(o.id) || [],
    }));

    // --- Wholesale (by deliveryDate) ---
    const wsInWindow = and(gte(wholesaleOrders.deliveryDate, start), lt(wholesaleOrders.deliveryDate, end));
    // Delivered with no date on file, or delivered ahead of a date in a later week: the
    // order stays on the week it was completed in (updatedAt approximates the delivery
    // tap). Without the second half an order for next week that goes out early would
    // leave the board the moment someone tapped it delivered, as retail's once did.
    const wsDeliveredInWindow = and(
      sql`${wholesaleOrders.status} IN ('delivered', 'fulfilled')`,
      or(isNull(wholesaleOrders.deliveryDate), gte(wholesaleOrders.deliveryDate, end)),
      gte(wholesaleOrders.updatedAt, start),
      lt(wholesaleOrders.updatedAt, end),
    );
    const wholesaleRows = await db
      .select({ order: wholesaleOrders, businessName: wholesaleCustomers.businessName, city: wholesaleLocations.city, locationName: wholesaleLocations.locationName })
      .from(wholesaleOrders)
      .leftJoin(wholesaleCustomers, eq(wholesaleOrders.customerId, wholesaleCustomers.id))
      .leftJoin(wholesaleLocations, eq(wholesaleOrders.locationId, wholesaleLocations.id))
      .where(and(
        isNull(wholesaleOrders.deletedAt),
        // On the ACTIVE week every open wholesale order rides along whatever its delivery
        // date says: unset or already slipped past (owner, 2026-09-01; slipped dates added
        // 2026-09-02 to match retail), and since 2026-12-16 set for a later week too
        // (owner: "leave all open orders on the orders board"). Weeks BEFORE the active
        // one show only completed work (2026-09-05).
        opts?.completedOnly
          ? and(
              sql`${wholesaleOrders.status} IN ('delivered', 'fulfilled')`,
              or(wsInWindow, wsDeliveredInWindow),
            )
          : opts?.allOpen
          ? or(
              wsInWindow,
              sql`${wholesaleOrders.status} NOT IN ('delivered', 'fulfilled', 'cancelled')`,
              wsDeliveredInWindow,
            )
          : wsInWindow,
      ))
      .orderBy(asc(wholesaleOrders.deliveryDate));

    const wsIds = wholesaleRows.map(r => r.order.id);
    const wsItems = wsIds.length > 0
      ? await db
          .select({
            orderId: wholesaleOrderItems.orderId,
            quantity: wholesaleOrderItems.quantity,
            unitTypeName: wholesaleUnitTypes.name,
            flavorName: flavors.name,
          })
          .from(wholesaleOrderItems)
          .leftJoin(wholesaleUnitTypes, eq(wholesaleOrderItems.unitTypeId, wholesaleUnitTypes.id))
          .leftJoin(flavors, eq(wholesaleOrderItems.flavorId, flavors.id))
          .where(inArray(wholesaleOrderItems.orderId, wsIds))
      : [];

    const wsItemsByOrder = new Map<string, Array<{ unitTypeName: string; flavorName: string; quantity: number }>>();
    for (const it of wsItems) {
      const arr = wsItemsByOrder.get(it.orderId) || [];
      arr.push({ unitTypeName: it.unitTypeName || 'Item', flavorName: it.flavorName || 'Unknown', quantity: it.quantity });
      wsItemsByOrder.set(it.orderId, arr);
    }

    const wholesale = wholesaleRows.map(r => ({
      id: r.order.id,
      customerId: r.order.customerId,
      invoiceNumber: r.order.invoiceNumber,
      businessName: r.businessName || 'Unknown',
      city: r.city,
      locationName: r.locationName,
      fulfillmentMethod: r.order.fulfillmentMethod,
      deliveryDate: r.order.deliveryDate,
      orderDate: r.order.orderDate,
      status: r.order.status,
      totalAmount: r.order.totalAmount,
      notes: r.order.notes,
      items: wsItemsByOrder.get(r.order.id) || [],
    }));

    return { retail, wholesale };
  }

  async getWholesaleOrderAdjustments(orderId: string) {
    return await db
      .select()
      .from(wholesaleOrderAdjustments)
      .where(eq(wholesaleOrderAdjustments.orderId, orderId))
      .orderBy(asc(wholesaleOrderAdjustments.createdAt));
  }

  /**
   * Recompute an order's total as items subtotal + signed adjustments, and persist it.
   * The single writer for totalAmount whenever adjustments change — callers never send a
   * client-computed total. Returns the new total.
   */
  /**
   * The order editor's save as ONE transaction (owner, 2026-09-16 review): the
   * destination, PO, notes and the replaced lines commit together or not at all —
   * a rejected line used to leave a half-saved destination behind. Identical
   * lines are merged the way createWholesaleOrderItem merges them, and the total
   * is recomputed through the same sum as recomputeWholesaleOrderTotal so invoice
   * adjustments survive.
   *
   * Finished-goods stock is part of the same transaction (2026-12-21): when the lines
   * of a delivered order change, the shelf and the ledger move with them
   * (wholesaleStockFollowsLines), or none of the save is kept.
   */
  async saveWholesaleOrderEdit(orderId: string, edit: {
    fields?: { fulfillmentMethod?: 'delivery' | 'pickup'; locationId?: string | null; poNumber?: string | null; notes?: string | null };
    lines?: Array<{ unitTypeId: string; flavorId: string; quantity: number; unitPrice: string }>;
  }, userId?: string): Promise<{ order: WholesaleOrder | undefined } & WholesaleStockMove> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wholesale_order_items:' + orderId}))`);
      const held = edit.lines ? await this.holdWholesaleOrderLines(tx, orderId) : null;
      let stock: WholesaleStockMove = { stockMoved: [], stockWarnings: [] };
      if (edit.fields && Object.keys(edit.fields).length) {
        await tx.update(wholesaleOrders).set({ ...edit.fields, updatedAt: new Date() }).where(eq(wholesaleOrders.id, orderId));
      }
      if (edit.lines && held) {
        await tx.delete(wholesaleOrderItems).where(eq(wholesaleOrderItems.orderId, orderId));
        const merged = new Map<string, { unitTypeId: string; flavorId: string; quantity: number; unitPrice: string }>();
        for (const line of edit.lines) {
          const key = `${line.unitTypeId}|${line.flavorId}|${Number(line.unitPrice).toFixed(2)}`;
          const seen = merged.get(key);
          if (seen) seen.quantity += line.quantity;
          else merged.set(key, { ...line });
        }
        if (merged.size) {
          await tx.insert(wholesaleOrderItems).values(Array.from(merged.values()).map((line) => ({ orderId, ...line })));
        }
        await this.recomputeWholesaleOrderTotal(tx, orderId);
        stock = await this.wholesaleStockFollowsLines(tx, orderId, held, userId);
      }
      const [order] = await tx.select().from(wholesaleOrders).where(eq(wholesaleOrders.id, orderId));
      return { order, ...stock };
    });
  }

  /**
   * The invoice page's edit of one line, its quantity and/or unit price, as one
   * transaction: the line, the invoice total and, on a delivered order, the stock the new
   * quantity takes or gives back (wholesaleStockFollowsLines). It used to be two separate
   * writes with no lock. It takes the order editor's lock, so the two editors, and a fee
   * added or taken off the invoice, cannot write through each other. Undefined when the
   * order has no such line: the order editor replaces every line, so a line the invoice
   * page loaded may be gone by now.
   */
  async saveWholesaleOrderLineEdit(orderId: string, itemId: string, updates: { quantity?: number; unitPrice?: string }, userId?: string): Promise<({ totalAmount: string } & WholesaleStockMove) | undefined> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wholesale_order_items:' + orderId}))`);
      const held = await this.holdWholesaleOrderLines(tx, orderId);
      const [line] = await tx.update(wholesaleOrderItems).set(updates)
        .where(and(eq(wholesaleOrderItems.id, itemId), eq(wholesaleOrderItems.orderId, orderId)))
        .returning({ id: wholesaleOrderItems.id });
      if (!line) return undefined;
      const total = await this.recomputeWholesaleOrderTotal(tx, orderId);
      const stock = await this.wholesaleStockFollowsLines(tx, orderId, held, userId);
      return { totalAmount: total.toFixed(2), ...stock };
    });
  }

  /** What an order's lines take off the shelf as they stand, read inside the caller's transaction. */
  private async wholesaleLinesTake(tx: DbTx, orderId: string): Promise<WholesaleLinesTake> {
    const rows = (await tx.execute(sql`${sql.raw(WHOLESALE_LINE_PRODUCTS_SQL)} WHERE oi.order_id = ${orderId}`)).rows as Array<{ product_id: string | null; quantity: number; flavor_name: string; unit_name: string }>;
    const take: WholesaleLinesTake = { byProduct: new Map(), noProduct: new Map() };
    for (const row of rows) {
      const into = row.product_id ? take.byProduct : take.noProduct;
      const key = row.product_id ?? `${row.flavor_name} ${row.unit_name}`;
      into.set(key, (into.get(key) ?? 0) + Number(row.quantity));
    }
    return take;
  }

  /**
   * The first step of any change to an order's lines, inside the change's transaction:
   * hold the order's row, and read what its lines take off the shelf before they change.
   *
   * The row lock is the one applyWholesaleOrderStock takes before it reads the ledger, so
   * a Delivered tap (or a walk back) and a line edit run one after the other, never
   * through each other. Without it a delivery could take stock for the lines as they were
   * while the edit was replacing them, and nothing afterwards would bring the two together.
   * Deleting an order returns its stock and marks it deleted under this lock as well, in
   * one transaction (server/wholesale-deleted-orders.ts), so an edit comes wholly before
   * a delete or wholly after it.
   */
  private async holdWholesaleOrderLines(tx: DbTx, orderId: string): Promise<{ status: string | null; deleted: boolean; before: WholesaleLinesTake }> {
    const [row] = (await tx.execute(sql`SELECT status, deleted_at FROM wholesale_orders WHERE id = ${orderId} FOR UPDATE`)).rows as Array<{ status: string; deleted_at: unknown }>;
    return { status: row?.status ?? null, deleted: !!row?.deleted_at, before: await this.wholesaleLinesTake(tx, orderId) };
  }

  /**
   * Finished-goods stock follows a change to an order's lines (2026-12-21), in the
   * transaction that changed them. Until then only a status change moved stock: an
   * invoice delivered with 120 cases and corrected to 110 left the shelf 120 lower and the
   * ledger saying 120, and a later walk back returned 120.
   *
   * When the change alters what the lines take, and the order's stock is taken, the
   * order's ledger is brought to its lines. Each product moves by what the lines take now
   * less what the ledger says the order holds, with a ledger row for it, so afterwards the
   * two say the same, product by product. That is what walking the order back, editing it
   * and delivering it again would leave, in one step; and for an order whose ledger
   * matched its lines, which is every delivered order on the live database when this was
   * written, each product moves by exactly the edit's difference.
   *
   * "Its stock is taken" is the ledger's own answer first (a negative net, as
   * applyWholesaleOrderStock reads it). A status that says delivered counts too: a
   * delivered order can hold nothing (samples only, which have no finished-goods product,
   * or lines edited down to those) and must still take the cases added to it. An order
   * not yet delivered is left exactly as before: nothing moves until it is. Nor is stock
   * taken for a deleted order, which is applyWholesaleOrderStock's rule too.
   *
   * A change that leaves each product's quantity where it was (a price, the same cases
   * typed as two rows) moves nothing. Stock may go below zero, with a warning: the same
   * owner decision as for a delivery, since the cases have already left.
   */
  private async wholesaleStockFollowsLines(
    tx: DbTx,
    orderId: string,
    held: { status: string | null; deleted: boolean; before: WholesaleLinesTake },
    userId?: string,
  ): Promise<WholesaleStockMove> {
    const result: WholesaleStockMove = { stockMoved: [], stockWarnings: [] };
    const after = await this.wholesaleLinesTake(tx, orderId);
    const same = (a: Map<string, number>, b: Map<string, number>) => a.size === b.size && Array.from(a).every(([key, n]) => b.get(key) === n);
    const productsChanged = !same(held.before.byProduct, after.byProduct);
    if (!productsChanged && same(held.before.noProduct, after.noProduct)) return result;

    const ledger = (await tx.execute(sql`
      SELECT product_id, (-SUM(quantity))::int AS holds FROM inventory_adjustments
      WHERE order_id = ${orderId} AND order_type = 'wholesale' AND reason IN ('fulfillment', 'fulfillment-restore')
      GROUP BY product_id
    `)).rows as Array<{ product_id: string; holds: number }>;
    const holds = new Map(ledger.map((r) => [r.product_id, Number(r.holds)] as [string, number]));
    const taken = ledger.reduce((sum, r) => sum + Number(r.holds), 0) > 0
      || (!held.deleted && WHOLESALE_STOCK_OUT_STATUSES.includes(held.status ?? ''));
    if (!taken) return result;

    // A line with no finished-goods product is said out loud, as a delivery says it.
    for (const [label, quantity] of Array.from(after.noProduct)) {
      if (held.before.noProduct.get(label) !== quantity) result.stockWarnings.push(`${quantity}× ${label}: no finished-goods product — stock not adjusted`);
    }
    if (!productsChanged) return result;

    // More to leave the shelf is positive, cases coming back negative.
    const more = new Map<string, number>();
    for (const id of Array.from(new Set(Array.from(after.byProduct.keys()).concat(Array.from(holds.keys()))))) {
      const difference = (after.byProduct.get(id) ?? 0) - (holds.get(id) ?? 0);
      if (difference !== 0) more.set(id, difference);
    }
    if (more.size === 0) return result;

    // The products' rows are locked as a delivery locks them, then written from what was read.
    const ids = Array.from(more.keys());
    const shelf = await tx.select({ id: products.id, name: products.name, stock: products.stockQuantity })
      .from(products).where(inArray(products.id, ids)).for('update');
    const onShelf = new Map(shelf.map((p) => [p.id, p] as [string, typeof p]));
    for (const id of ids) {
      const difference = more.get(id)!;
      const product = onShelf.get(id);
      if (!product) {
        result.stockWarnings.push(`${id}: product row missing — stock not adjusted`);
        continue;
      }
      const next = product.stock - difference;
      await tx.update(products).set({ stockQuantity: next, inStock: next > 0 }).where(eq(products.id, id));
      await tx.insert(inventoryAdjustments).values({
        productId: id,
        quantity: -difference,
        reason: difference > 0 ? 'fulfillment' : 'fulfillment-restore',
        staffUserId: userId ?? null,
        orderId,
        orderType: 'wholesale',
        notes: `Order lines edited: the order held ${holds.get(id) ?? 0}, now holds ${after.byProduct.get(id) ?? 0}`,
      });
      if (difference > 0 && next < 0) {
        result.stockWarnings.push(`${product.name}: now ${next} on hand (had ${product.stock}, the change took ${difference} more)`);
      }
      result.stockMoved.push({ productId: id, name: product.name, quantity: -difference });
    }
    return result;
  }

  /** Remove every saved route that had this order as a stop (stops cascade). Returns how many. */
  async deleteRoutesContainingOrder(orderId: string): Promise<number> {
    const routeIds = await db
      .selectDistinct({ id: deliveryRouteStops.routeId })
      .from(deliveryRouteStops)
      .where(eq(deliveryRouteStops.wholesaleOrderId, orderId));
    if (routeIds.length === 0) return 0;
    await db.delete(deliveryRoutes).where(inArray(deliveryRoutes.id, routeIds.map((r) => r.id)));
    return routeIds.length;
  }

  /**
   * The one sum for an invoice total, lines plus signed adjustments, written inside the
   * caller's transaction. Whatever changes an order's lines or its adjustments holds the
   * order's lines lock (the advisory lock its callers take first) from before its change
   * until this has run, so a total is never worked out from lines or fees that another
   * change is in the middle of replacing.
   */
  private async recomputeWholesaleOrderTotal(tx: DbTx, orderId: string): Promise<number> {
    const [row] = (await tx.execute(sql`
      SELECT
        COALESCE((SELECT SUM(quantity * unit_price) FROM wholesale_order_items WHERE order_id = ${orderId}), 0)
        + COALESCE((SELECT SUM(amount) FROM wholesale_order_adjustments WHERE order_id = ${orderId}), 0)
        AS total
    `)).rows as Array<{ total: string }>;
    const total = Number(row.total);
    await tx.update(wholesaleOrders).set({ totalAmount: total.toFixed(2), updatedAt: new Date() }).where(eq(wholesaleOrders.id, orderId));
    return total;
  }

  /**
   * A fee or credit and the invoice total it changes are one transaction, under the lock
   * a change to the order's lines takes (2026-12-23). They were separate writes with no
   * lock, and a line edit now holds the order's row for as long as it runs: a fee removed
   * meanwhile summed the lines as they were, waited for the edit, and wrote that total
   * over the edit's, leaving the invoice total apart from its lines.
   */
  async createWholesaleOrderAdjustment(data: { orderId: string; label: string; amount: string; createdByUserId?: string | null }) {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wholesale_order_items:' + data.orderId}))`);
      const [created] = await tx.insert(wholesaleOrderAdjustments).values(data).returning();
      const total = await this.recomputeWholesaleOrderTotal(tx, data.orderId);
      return { adjustment: created, total };
    });
  }

  /** Taking a fee or credit off again: one transaction under the same lock, as adding it is. */
  async deleteWholesaleOrderAdjustment(id: string, orderId: string): Promise<number | null> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wholesale_order_items:' + orderId}))`);
      // Scoped to the order so a stray id can't delete another invoice's adjustment.
      const deleted = await tx
        .delete(wholesaleOrderAdjustments)
        .where(and(eq(wholesaleOrderAdjustments.id, id), eq(wholesaleOrderAdjustments.orderId, orderId)))
        .returning();
      if (deleted.length === 0) return null;
      return this.recomputeWholesaleOrderTotal(tx, orderId);
    });
  }

  async getWholesaleOrderWithDetails(id: string): Promise<{
    order: WholesaleOrder & { location?: { locationName: string; address: string; city: string; state: string; zipCode: string; contactName?: string; contactPhone?: string; contactEmail?: string; } };
    customer: WholesaleCustomer;
    items: Array<WholesaleOrderItem & { product: { name: string; flavor: string } }>;
  } | undefined> {
    const order = await this.getWholesaleOrder(id);
    if (!order) return undefined;

    const customer = await this.getWholesaleCustomer(order.customerId);
    if (!customer) return undefined;

    // Get location data if locationId exists
    let location;
    if (order.locationId) {
      location = await this.getWholesaleLocation(order.locationId);
    }

    const orderItems = await this.getWholesaleOrderItems(id);
    
    // Pre-fetch all unit types and flavors for efficiency
    const allUnitTypes = await this.getWholesaleUnitTypes();
    const allFlavors = await this.getFlavors();
    
    const itemsWithProducts = await Promise.all(
      orderItems.map(async (item) => {
        let productName = 'Unknown Product';
        let flavorName = '';
        
        // New system: use unitTypeId and flavorId
        if (item.unitTypeId && item.flavorId) {
          const unitType = allUnitTypes.find(ut => ut.id === item.unitTypeId);
          const flavor = allFlavors.find(f => f.id === item.flavorId);
          productName = unitType?.name || 'Unknown Unit Type';
          flavorName = flavor?.name || '';
        } 
        // Legacy fallback: use productId
        else if (item.productId) {
          const product = await this.getProduct(item.productId);
          if (product) {
            productName = product.name;
          }
        }
        
        return { 
          ...item, 
          product: { 
            name: productName, 
            flavor: flavorName 
          } 
        };
      })
    );

    return {
      order: {
        ...order,
        location: location ? {
          locationName: location.locationName,
          address: location.address,
          city: location.city,
          state: location.state,
          zipCode: location.zipCode,
          contactName: location.contactName || undefined,
          contactPhone: location.contactPhone || undefined,
        } : undefined,
      },
      customer,
      items: itemsWithProducts,
    };
  }

  async generateNextInvoiceNumber(): Promise<string> {
    const currentYear = new Date().getFullYear();
    const prefix = `INV-${currentYear}-`;

    // Uses the WebSocket `pool`, not `db`: the neon-http driver has no transaction
    // support, so this threw "No transactions support in neon-http driver" on EVERY
    // call — which meant no wholesale order, customer- or staff-created, could be
    // saved at all.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Advisory lock keyed on current year to serialize invoice number generation.
      await client.query('SELECT pg_advisory_xact_lock($1)', [currentYear]);

      const { rows } = await client.query(
        `SELECT invoice_number FROM wholesale_orders
          WHERE invoice_number LIKE $1
          ORDER BY invoice_number DESC
          LIMIT 1`,
        [prefix + '%'],
      );

      await client.query('COMMIT');

      if (rows.length === 0) {
        return `${prefix}0001`;
      }

      const match = String(rows[0].invoice_number).match(/INV-\d{4}-(\d{4})/);
      const nextNumber = match ? parseInt(match[1]) + 1 : 1;
      return `${prefix}${String(nextNumber).padStart(4, '0')}`;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async getWholesaleOrderItems(orderId: string): Promise<WholesaleOrderItem[]> {
    return await db.select().from(wholesaleOrderItems).where(eq(wholesaleOrderItems.orderId, orderId));
  }

  async getAllWholesaleOrderItems(): Promise<WholesaleOrderItem[]> {
    return await db.select().from(wholesaleOrderItems);
  }

  // Identical lines consolidate (owner, 2026-09-12): same unit + flavor on one
  // order = one line, quantities summed — a form with "Sunbreak x2" and
  // "Sunbreak x1" on separate rows lands as Sunbreak x3.
  // Identity = (unit type, legacy product, flavor, unit price): a legacy row
  // keyed by product_id must not fold into a unit-typed one, and a $20 line and
  // a $30 line of the same item are two lines. Serialized per order, increment
  // in SQL (see the retail helpers above).
  async createWholesaleOrderItem(item: InsertWholesaleOrderItem): Promise<WholesaleOrderItem> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'wholesale_order_items:' + item.orderId}))`);
      const matches = await tx
        .select({ id: wholesaleOrderItems.id, quantity: wholesaleOrderItems.quantity })
        .from(wholesaleOrderItems)
        .where(and(
          eq(wholesaleOrderItems.orderId, item.orderId),
          sql`${wholesaleOrderItems.unitTypeId} IS NOT DISTINCT FROM ${item.unitTypeId ?? null}`,
          sql`${wholesaleOrderItems.productId} IS NOT DISTINCT FROM ${(item as any).productId ?? null}`,
          sql`${wholesaleOrderItems.flavorId} IS NOT DISTINCT FROM ${item.flavorId ?? null}`,
          sql`${wholesaleOrderItems.unitPrice} = ${item.unitPrice}::numeric`,
        ))
        .orderBy(wholesaleOrderItems.id)
        .for('update');
      if (matches.length === 0) {
        const result = await tx.insert(wholesaleOrderItems).values(item).returning();
        return result[0];
      }
      const [keep, ...twins] = matches;
      if (twins.length) await tx.delete(wholesaleOrderItems).where(inArray(wholesaleOrderItems.id, twins.map((t) => t.id)));
      const total = matches.reduce((sum, m) => sum + m.quantity, 0) + item.quantity;
      const [updated] = await tx.update(wholesaleOrderItems).set({ quantity: total }).where(eq(wholesaleOrderItems.id, keep.id)).returning();
      return updated;
    });
  }

  async deleteWholesaleOrderItems(orderId: string): Promise<void> {
    await db.delete(wholesaleOrderItems).where(eq(wholesaleOrderItems.orderId, orderId));
  }

  // Deleting a whole order (a soft delete that keeps who did it) and putting one back
  // live in server/wholesale-deleted-orders.ts.

  async updateWholesaleOrder(id: string, updates: {
    totalAmount?: string;
    poNumber?: string | null;
    notes?: string | null;
    dueDate?: Date | null;
    paidAt?: Date | null;
    paidByUserId?: string | null;
    paymentInitiatedAt?: Date | null;
    paymentFailedAt?: Date | null;
    stripePaymentIntentId?: string | null;
    invoiceSentAt?: Date | null;
    // Address chosen for this order (guest form, or typed in a send dialog),
    // and whether it was a deliberate choice (only then does it override routing).
    contactEmail?: string | null;
    contactEmailChosen?: boolean;
    // Delivery <-> pickup after the fact; pickup carries a null location.
    fulfillmentMethod?: 'delivery' | 'pickup';
    locationId?: string | null;
  }): Promise<WholesaleOrder | undefined> {
    const result = await db
      .update(wholesaleOrders)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(wholesaleOrders.id, id))
      .returning();
    return result[0];
  }

  async getAllWholesalePricing(): Promise<WholesalePricing[]> {
    return await db.select().from(wholesalePricing);
  }

  async getWholesalePricing(customerId: string): Promise<WholesalePricing[]> {
    return await db.select().from(wholesalePricing).where(eq(wholesalePricing.customerId, customerId));
  }

  async getWholesalePrice(customerId: string, productTypeId: string): Promise<WholesalePricing | undefined> {
    const result = await db
      .select()
      .from(wholesalePricing)
      .where(
        and(
          eq(wholesalePricing.customerId, customerId),
          eq(wholesalePricing.productTypeId, productTypeId)
        )
      );
    return result[0];
  }

  async setWholesalePrice(pricing: InsertWholesalePricing): Promise<WholesalePricing> {
    const existing = await this.getWholesalePrice(pricing.customerId, pricing.productTypeId);
    if (existing) {
      const result = await db
        .update(wholesalePricing)
        .set({ customPrice: pricing.customPrice })
        .where(eq(wholesalePricing.id, existing.id))
        .returning();
      return result[0];
    } else {
      const result = await db.insert(wholesalePricing).values(pricing).returning();
      return result[0];
    }
  }

  async getProductTypes(): Promise<ProductType[]> {
    return await db.select().from(productTypes);
  }

  async createProductType(insertProductType: InsertProductType): Promise<ProductType> {
    const result = await db.insert(productTypes).values(insertProductType).returning();
    return result[0];
  }

  async updateProductType(id: string, updates: Partial<ProductType>): Promise<ProductType | undefined> {
    const result = await db
      .update(productTypes)
      .set(updates)
      .where(eq(productTypes.id, id))
      .returning();
    return result[0];
  }

  // ==================== ACCOUNTING MODULE IMPLEMENTATIONS ====================

  // Plaid Items
  async getPlaidItems(): Promise<PlaidItem[]> {
    return await db.select().from(plaidItems).orderBy(desc(plaidItems.createdAt));
  }

  async getPlaidItem(id: string): Promise<PlaidItem | undefined> {
    const result = await db.select().from(plaidItems).where(eq(plaidItems.id, id));
    return result[0];
  }

  async getPlaidItemByItemId(itemId: string): Promise<PlaidItem | undefined> {
    const result = await db.select().from(plaidItems).where(eq(plaidItems.itemId, itemId));
    return result[0];
  }

  async createPlaidItem(item: InsertPlaidItem): Promise<PlaidItem> {
    const result = await db.insert(plaidItems).values(item).returning();
    return result[0];
  }

  async updatePlaidItemCursor(id: string, cursor: string): Promise<void> {
    await db.update(plaidItems)
      .set({ cursor, lastSynced: new Date(), updatedAt: new Date() })
      .where(eq(plaidItems.id, id));
  }

  async deletePlaidItem(id: string): Promise<void> {
    await db.delete(plaidItems).where(eq(plaidItems.id, id));
  }

  // Plaid Accounts
  async getPlaidAccounts(plaidItemId: string): Promise<PlaidAccount[]> {
    return await db.select().from(plaidAccounts).where(eq(plaidAccounts.plaidItemId, plaidItemId));
  }

  async getAllPlaidAccounts(): Promise<PlaidAccount[]> {
    return await db.select().from(plaidAccounts);
  }

  async getPlaidAccount(id: string): Promise<PlaidAccount | undefined> {
    const result = await db.select().from(plaidAccounts).where(eq(plaidAccounts.id, id));
    return result[0];
  }

  async getPlaidAccountByAccountId(accountId: string): Promise<PlaidAccount | undefined> {
    const result = await db.select().from(plaidAccounts).where(eq(plaidAccounts.accountId, accountId));
    return result[0];
  }

  async createPlaidAccount(account: InsertPlaidAccount): Promise<PlaidAccount> {
    const result = await db.insert(plaidAccounts).values(account).returning();
    return result[0];
  }

  async updatePlaidAccountStatus(id: string, isActive: boolean): Promise<void> {
    await db.update(plaidAccounts).set({ isActive }).where(eq(plaidAccounts.id, id));
  }

  // Accounting Categories
  async getAccountingCategories(): Promise<AccountingCategory[]> {
    return await db.select().from(accountingCategories).orderBy(accountingCategories.displayOrder);
  }

  async getAccountingCategory(id: string): Promise<AccountingCategory | undefined> {
    const result = await db.select().from(accountingCategories).where(eq(accountingCategories.id, id));
    return result[0];
  }

  async createAccountingCategory(category: InsertAccountingCategory): Promise<AccountingCategory> {
    const result = await db.insert(accountingCategories).values(category).returning();
    return result[0];
  }

  async updateAccountingCategory(id: string, updates: Partial<InsertAccountingCategory>): Promise<AccountingCategory | undefined> {
    const result = await db.update(accountingCategories)
      .set(updates)
      .where(eq(accountingCategories.id, id))
      .returning();
    return result[0];
  }

  async deleteAccountingCategory(id: string): Promise<void> {
    await db.delete(accountingCategories).where(eq(accountingCategories.id, id));
  }

  async seedDefaultCategories(): Promise<void> {
    const existing = await this.getAccountingCategories();
    if (existing.length > 0) return;

    const defaultCategories: InsertAccountingCategory[] = [
      // Income categories
      { name: 'Membership Revenue', type: 'income', description: 'Revenue from membership fees', color: '#22c55e', displayOrder: 1, isDefault: true },
      { name: 'Seminar Revenue', type: 'income', description: 'Revenue from seminars and events', color: '#16a34a', displayOrder: 2, isDefault: true },
      { name: 'Equipment Sales', type: 'income', description: 'Revenue from equipment sales', color: '#15803d', displayOrder: 3, isDefault: true },
      // Expense categories
      { name: 'Rent', type: 'expense', description: 'Facility rent payments', color: '#ef4444', displayOrder: 10, isDefault: true },
      { name: 'Utilities', type: 'expense', description: 'Electricity, water, gas', color: '#dc2626', displayOrder: 11, isDefault: true },
      { name: 'Payroll', type: 'expense', description: 'Employee wages and salaries', color: '#b91c1c', displayOrder: 12, isDefault: true },
      { name: 'Equipment', type: 'expense', description: 'Equipment purchases and maintenance', color: '#991b1b', displayOrder: 13, isDefault: true },
      { name: 'Marketing', type: 'expense', description: 'Advertising and promotional expenses', color: '#7f1d1d', displayOrder: 14, isDefault: true },
      { name: 'Insurance', type: 'expense', description: 'Business insurance premiums', color: '#f97316', displayOrder: 15, isDefault: true },
      { name: 'Professional Services', type: 'expense', description: 'Legal, accounting, consulting', color: '#ea580c', displayOrder: 16, isDefault: true },
      // Transfer categories
      { name: 'Owner Distribution', type: 'transfer', description: 'Owner draws and distributions', color: '#6366f1', displayOrder: 20, isDefault: true },
      { name: 'Bank Transfer', type: 'transfer', description: 'Transfers between accounts', color: '#4f46e5', displayOrder: 21, isDefault: true },
    ];

    await db.insert(accountingCategories).values(defaultCategories);
  }

  // Accounting Transactions
  async getAccountingTransactions(filters?: {
    startDate?: Date;
    endDate?: Date;
    categoryId?: string;
    allocated?: boolean;
    search?: string;
    plaidAccountId?: string;
    limit?: number;
    offset?: number;
  }): Promise<Array<AccountingTransaction & { allocations: TransactionAllocation[] }>> {
    const conditions: any[] = [];

    if (filters?.startDate) {
      conditions.push(sql`${accountingTransactions.date} >= ${filters.startDate}`);
    }
    if (filters?.endDate) {
      conditions.push(sql`${accountingTransactions.date} <= ${filters.endDate}`);
    }
    if (filters?.plaidAccountId) {
      conditions.push(eq(accountingTransactions.plaidAccountId, filters.plaidAccountId));
    }
    if (filters?.search) {
      conditions.push(sql`LOWER(${accountingTransactions.name}) LIKE LOWER(${'%' + filters.search + '%'})`);
    }

    let query = db.select().from(accountingTransactions);
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as any;
    }
    query = query.orderBy(desc(accountingTransactions.date)) as any;

    if (filters?.limit) {
      query = query.limit(filters.limit) as any;
    }
    if (filters?.offset) {
      query = query.offset(filters.offset) as any;
    }

    const transactions = await query;

    // Get allocations for each transaction
    const transactionsWithAllocations = await Promise.all(
      transactions.map(async (tx: AccountingTransaction) => {
        const allocations = await this.getTransactionAllocations(tx.id);
        return { ...tx, allocations };
      })
    );

    // Filter by allocation status if specified
    if (filters?.allocated !== undefined) {
      return transactionsWithAllocations.filter(tx => 
        filters.allocated ? tx.allocations.length > 0 : tx.allocations.length === 0
      );
    }

    // Filter by category if specified
    if (filters?.categoryId) {
      return transactionsWithAllocations.filter(tx =>
        tx.allocations.some(a => a.categoryId === filters.categoryId)
      );
    }

    return transactionsWithAllocations;
  }

  async getAccountingTransaction(id: string): Promise<AccountingTransaction | undefined> {
    const result = await db.select().from(accountingTransactions).where(eq(accountingTransactions.id, id));
    return result[0];
  }

  async createAccountingTransaction(transaction: InsertAccountingTransaction): Promise<AccountingTransaction> {
    const result = await db.insert(accountingTransactions).values(transaction).returning();
    return result[0];
  }

  async createAccountingTransactions(transactions: InsertAccountingTransaction[]): Promise<AccountingTransaction[]> {
    if (transactions.length === 0) return [];
    const result = await db.insert(accountingTransactions).values(transactions).returning();
    return result;
  }

  async getAccountingTransactionByTransactionId(transactionId: string): Promise<AccountingTransaction | undefined> {
    const result = await db.select().from(accountingTransactions)
      .where(eq(accountingTransactions.transactionId, transactionId));
    return result[0];
  }

  // Transaction Allocations
  async getTransactionAllocations(transactionId: string): Promise<TransactionAllocation[]> {
    return await db.select().from(transactionAllocations)
      .where(eq(transactionAllocations.transactionId, transactionId));
  }

  async createTransactionAllocation(allocation: InsertTransactionAllocation): Promise<TransactionAllocation> {
    const result = await db.insert(transactionAllocations).values(allocation).returning();
    return result[0];
  }

  async deleteTransactionAllocations(transactionId: string): Promise<void> {
    await db.delete(transactionAllocations).where(eq(transactionAllocations.transactionId, transactionId));
  }

  // Plaid sync corrections. `modified` updates the stored row in place (amount,
  // date, name, pending state — banks revise these when a pending charge settles);
  // `removed` deletes the row and its allocations (Plaid removes a pending tx when
  // the posted version arrives under a new id). Ignoring both left the books
  // permanently holding stale and duplicate entries.
  async updateAccountingTransactionByTransactionId(transactionId: string, fields: {
    date?: Date; name?: string; merchantName?: string | null; amount?: string; category?: string | null; pending?: boolean;
  }): Promise<boolean> {
    // If the bank REVISED THE AMOUNT of an already-categorized transaction, the
    // existing allocations no longer sum to it — clear them so the transaction
    // returns to Unallocated and shows up for re-categorization, instead of
    // silently reporting the old allocated amount against the new total.
    if (fields.amount !== undefined) {
      const [existing] = await db
        .select({ id: accountingTransactions.id, amount: accountingTransactions.amount })
        .from(accountingTransactions)
        .where(eq(accountingTransactions.transactionId, transactionId));
      if (existing && Number(existing.amount) !== Number(fields.amount)) {
        const cleared = await db
          .delete(transactionAllocations)
          .where(eq(transactionAllocations.transactionId, existing.id))
          .returning({ id: transactionAllocations.id });
        if (cleared.length > 0) {
          console.warn(`[PLAID] Amount revised on ${transactionId} (${existing.amount} -> ${fields.amount}) — ${cleared.length} allocation(s) cleared for re-categorization`);
        }
      }
    }
    const result = await db
      .update(accountingTransactions)
      .set(fields)
      .where(eq(accountingTransactions.transactionId, transactionId))
      .returning({ id: accountingTransactions.id });
    return result.length > 0;
  }

  async deleteAccountingTransactionByTransactionId(transactionId: string): Promise<boolean> {
    const existing = await db
      .select({ id: accountingTransactions.id })
      .from(accountingTransactions)
      .where(eq(accountingTransactions.transactionId, transactionId));
    if (existing.length === 0) return false;
    await db.delete(transactionAllocations).where(eq(transactionAllocations.transactionId, existing[0].id));
    await db.delete(accountingTransactions).where(eq(accountingTransactions.id, existing[0].id));
    return true;
  }

  async bulkAllocateTransactions(transactionIds: string[], categoryId: string): Promise<void> {
    // Get all transactions to allocate
    const transactions = await db.select().from(accountingTransactions)
      .where(inArray(accountingTransactions.id, transactionIds));

    // Delete existing allocations
    await db.delete(transactionAllocations)
      .where(inArray(transactionAllocations.transactionId, transactionIds));

    // Create new allocations
    const allocations = transactions.map(tx => ({
      transactionId: tx.id,
      categoryId,
      amount: tx.amount,
    }));

    if (allocations.length > 0) {
      await db.insert(transactionAllocations).values(allocations);
    }
  }

  // Financial Summary
  async getFinancialSummary(startDate?: Date, endDate?: Date): Promise<{
    totalIncome: number;
    totalExpenses: number;
    netIncome: number;
    incomeByCategory: Array<{ categoryId: string | null; categoryName: string; amount: number }>;
    expensesByCategory: Array<{ categoryId: string | null; categoryName: string; amount: number }>;
    transfersByCategory: Array<{ categoryId: string | null; categoryName: string; amount: number }>;
    unallocatedIncome: number;
    unallocatedExpenses: number;
  }> {
    const transactions = await this.getAccountingTransactions({ startDate, endDate });
    const categories = await this.getAccountingCategories();

    const categoryMap = new Map(categories.map(c => [c.id, c]));

    let totalIncome = 0;
    let totalExpenses = 0;
    let unallocatedIncome = 0;
    let unallocatedExpenses = 0;

    const incomeByCategoryMap = new Map<string | null, number>();
    const expensesByCategoryMap = new Map<string | null, number>();
    const transfersByCategoryMap = new Map<string | null, number>();

    for (const tx of transactions) {
      const amount = Number(tx.amount);
      const isExpense = amount > 0; // Plaid convention: positive = expense

      if (tx.allocations.length === 0) {
        // Unallocated transaction
        if (isExpense) {
          totalExpenses += amount;
          unallocatedExpenses += amount;
          expensesByCategoryMap.set(null, (expensesByCategoryMap.get(null) || 0) + amount);
        } else {
          totalIncome += Math.abs(amount);
          unallocatedIncome += Math.abs(amount);
          incomeByCategoryMap.set(null, (incomeByCategoryMap.get(null) || 0) + Math.abs(amount));
        }
      } else {
        // Allocated transaction. Direction comes from the PARENT transaction, not
        // Math.abs of the allocation: a $20 refund (negative amount) categorized
        // with a $100 expense used to report $120 of spending instead of $80.
        // Allocation rows carry inconsistent signs historically (the split
        // endpoint stored whatever the client sent), so sign(tx) x |allocation|
        // is the convention-proof effective value.
        const txSign = amount > 0 ? 1 : amount < 0 ? -1 : 0;
        for (const allocation of tx.allocations) {
          const category = categoryMap.get(allocation.categoryId);
          const effective = txSign * Math.abs(Number(allocation.amount));

          if (category?.type === 'income') {
            // Credits are negative in the bank feed, so income = -effective.
            totalIncome += -effective;
            incomeByCategoryMap.set(allocation.categoryId, (incomeByCategoryMap.get(allocation.categoryId) || 0) + -effective);
          } else if (category?.type === 'expense') {
            totalExpenses += effective;
            expensesByCategoryMap.set(allocation.categoryId, (expensesByCategoryMap.get(allocation.categoryId) || 0) + effective);
          } else if (category?.type === 'transfer') {
            transfersByCategoryMap.set(allocation.categoryId, (transfersByCategoryMap.get(allocation.categoryId) || 0) + effective);
          }
        }
      }
    }

    const incomeByCategory = Array.from(incomeByCategoryMap.entries()).map(([categoryId, amount]) => ({
      categoryId,
      categoryName: categoryId ? categoryMap.get(categoryId)?.name || 'Unknown' : 'Unallocated',
      amount,
    }));

    const expensesByCategory = Array.from(expensesByCategoryMap.entries()).map(([categoryId, amount]) => ({
      categoryId,
      categoryName: categoryId ? categoryMap.get(categoryId)?.name || 'Unknown' : 'Unallocated',
      amount,
    }));

    const transfersByCategory = Array.from(transfersByCategoryMap.entries()).map(([categoryId, amount]) => ({
      categoryId,
      categoryName: categoryId ? categoryMap.get(categoryId)?.name || 'Unknown' : 'Unknown',
      amount,
    }));

    return {
      totalIncome,
      totalExpenses,
      netIncome: totalIncome - totalExpenses,
      incomeByCategory,
      expensesByCategory,
      transfersByCategory,
      unallocatedIncome,
      unallocatedExpenses,
    };
  }

  async seedData(): Promise<void> {
    const existingProducts = await this.getProducts();
    const existingCustomers = await this.getWholesaleCustomers();

    if (existingProducts.length === 0) {
      await db.insert(products).values([
      {
        name: "Island Hop",
        description: "It's hoppy, tropical, and fresh, and is a great option for someone craving a cold beer without the buzz. This blend is made with grapefruit and Cascade hops -- ingredients known to support the immune and cardiovascular systems. 0.5% ABV.",
        flavor: "hoppy tropical",
        ingredients: ["Organic green tea", "Grapefruit", "Cascade hops", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/IslandHop.jpg",
        inStock: true,
        stockQuantity: 150,
        lowStockThreshold: 50,
      },
      {
        name: "Hummingbrew",
        description: "This gorgeous bottle showcases the White Peony and English Breakfast teas that make our classic kombucha so tasty. This combo of black and white teas is known for their healing and immunity-boosting properties. 0.5% ABV.",
        flavor: "classic tea",
        ingredients: ["White Peony tea", "English Breakfast tea", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/Hummingbrew.jpg",
        inStock: true,
        stockQuantity: 200,
        lowStockThreshold: 50,
      },
      {
        name: "Mist",
        description: "Brewed with rose petals, giving it a pinkish color that shines through our new clear bottles. Natural energy booster Earl Grey is known for enhancing digestion and reducing stress. 0.5% ABV.",
        flavor: "floral earl grey",
        ingredients: ["Earl Grey tea", "Rose petals", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/Mist.jpg",
        inStock: true,
        stockQuantity: 175,
        lowStockThreshold: 50,
      },
      {
        name: "Northzest",
        description: "It's Lemon Zest with a slight kick! Our Northzest brew is citrusy, spicy, and tart. Metabolism-boosting cayenne pairs with energizing black tea, creating a blend good for both mind and body. 0.5% ABV.",
        flavor: "citrus spicy",
        ingredients: ["Black tea", "Lemon zest", "Cayenne pepper", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/Northzest.jpg",
        inStock: true,
        stockQuantity: 160,
        lowStockThreshold: 50,
      },
      {
        name: "Bonfire",
        description: "A warm, spiced, and earthy brew. We've added an ancient medicinal herb, ashwagandha, which is an adaptogen that is believed to have natural healing properties for both mind and body. 0.5% ABV.",
        flavor: "warm spiced",
        ingredients: ["Black tea", "Ashwagandha", "Warming spices", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/Bonfire.jpg",
        inStock: true,
        stockQuantity: 140,
        lowStockThreshold: 50,
      },
      {
        name: "Sunbreak",
        description: "Our best seller is bright, spicy, and juicy, and features powerful ashwaganda and medicinal herbs known to support digestive and brain health. 0.5% ABV.",
        flavor: "bright spicy",
        ingredients: ["Black tea", "Ashwagandha", "Medicinal herbs", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/Sunbreak.jpg",
        inStock: true,
        stockQuantity: 220,
        lowStockThreshold: 50,
      },
      {
        name: "Wildberry",
        description: "This blend includes goji berries in addition to the blueberries and hibiscus flavors that have made it a crowd favorite. It's tart and fruity, and hard to believe there is zero fruit juice. 0.5% ABV.",
        flavor: "berry",
        ingredients: ["Black tea", "Goji berries", "Blueberries", "Hibiscus", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/Wildberry.jpg",
        inStock: true,
        stockQuantity: 190,
        lowStockThreshold: 50,
      },
      {
        name: "Evergreen",
        description: "Steeped with Matcha, it's dry, light, and crisp, and unlike anything else available. Matcha lovers will go nuts for this brew! 0.5% ABV.",
        flavor: "matcha",
        ingredients: ["Green tea", "Matcha", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/Evergreen.jpg",
        inStock: true,
        stockQuantity: 165,
        lowStockThreshold: 50,
      },
      {
        name: "Mixed Case",
        description: "Can't decide on just one flavor? Get the best of all our brews with our Mixed Case! This variety pack includes 12 bottles featuring a selection of our most popular flavors. Perfect for trying new favorites or sharing with friends. Makes a great gift! 0.5% ABV.",
        flavor: "variety pack",
        ingredients: ["Assorted flavors", "Organic teas", "Raw cane sugar", "Live cultures"],
        retailPrice: "3.33",
        wholesalePrice: "2.50",
        imageUrl: "/products/MixedCase.jpg",
        imageUrls: ["/products/MixedCase.jpg"],
        inStock: true,
        stockQuantity: 100,
        lowStockThreshold: 30,
      },
    ]);
    }

    // Subscription plans seeding disabled - plans already exist in database
    if (false) {
      await db.insert(subscriptionPlans).values([
        {
          name: "Weekly Fresh",
          frequency: "weekly",
          bottleCount: 6,
          price: "32.99",
          savings: "Save 8%",
          benefits: [
            "6 bottles delivered weekly",
            "Mix and match any flavors",
            "Free local pickup",
            "Pause or cancel anytime",
          ],
        },
        {
          name: "Monthly Bundle",
          frequency: "monthly",
          bottleCount: 24,
          price: "119.99",
          savings: "Save 17%",
          benefits: [
            "24 bottles delivered monthly",
            "Choose your flavor mix",
            "Priority pickup times",
            "Exclusive subscriber flavors",
            "Pause or cancel anytime",
          ],
        },
        {
          name: "Bi-Weekly Select",
          frequency: "monthly",
          bottleCount: 12,
          price: "64.99",
          savings: "Save 10%",
          benefits: [
            "12 bottles every 2 weeks",
            "Flexible flavor selection",
            "Free local pickup",
            "Easy subscription management",
            "Pause or cancel anytime",
          ],
        },
      ]);
    }

    // Sample wholesale customers removed - use CSV import or manual creation for real data
    if (false && existingCustomers.length === 0) {
      const customerResults = await db.insert(wholesaleCustomers).values([
      {
        businessName: "Green Valley Cafe",
        contactName: "Sarah Johnson",
        email: "sarah@greenvalleycafe.com",
        phone: "(555) 123-4567",
      },
      {
        businessName: "Wellness Studio",
        contactName: "Michael Chen",
        email: "michael@wellnessstudio.com",
        phone: "(555) 234-5678",
      },
    ]).returning();

      // Create locations for each customer
      await db.insert(wholesaleLocations).values([
        {
          customerId: customerResults[0].id,
          locationName: "Main Location",
          address: "123 Main St",
          city: "Portland",
          state: "OR",
          zipCode: "97201",
        },
        {
          customerId: customerResults[1].id,
          locationName: "Main Location",
          address: "456 Oak Ave",
          city: "Portland",
          state: "OR",
          zipCode: "97202",
        },
      ]);

      await db.insert(wholesaleOrders).values([
        {
          customerId: customerResults[0].id,
          invoiceNumber: "INV-2026-0001",
          status: "delivered",
          totalAmount: "210.00",
          notes: "Regular weekly order",
        },
        {
          customerId: customerResults[1].id,
          invoiceNumber: "INV-2026-0002",
          status: "pending",
          totalAmount: "157.50",
          notes: null,
        },
      ]);
    }
  }

  async getRetailCustomers(searchQuery?: string): Promise<Array<{
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phoneNumber: string;
    subscriptionCount: number;
    activeSubscriptionCount: number;
  }>> {
    let query = db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
        phoneNumber: users.phoneNumber,
        subscriptionCount: sql<number>`COUNT(${retailSubscriptions.id})::int`,
        activeSubscriptionCount: sql<number>`SUM(CASE WHEN ${retailSubscriptions.status} = 'active' THEN 1 ELSE 0 END)::int`,
      })
      .from(users)
      .leftJoin(retailSubscriptions, eq(retailSubscriptions.userId, users.id))
      .where(eq(users.role, 'user'))
      .groupBy(users.id, users.firstName, users.lastName, users.email, users.phoneNumber)
      .orderBy(users.lastName, users.firstName);

    // Apply search filter if provided
    if (searchQuery && searchQuery.trim()) {
      const searchTerm = `%${searchQuery.trim().toLowerCase()}%`;
      query = db
        .select({
          id: users.id,
          firstName: users.firstName,
          lastName: users.lastName,
          email: users.email,
          phoneNumber: users.phoneNumber,
          subscriptionCount: sql<number>`COUNT(${retailSubscriptions.id})::int`,
          activeSubscriptionCount: sql<number>`SUM(CASE WHEN ${retailSubscriptions.status} = 'active' THEN 1 ELSE 0 END)::int`,
        })
        .from(users)
        .leftJoin(retailSubscriptions, eq(retailSubscriptions.userId, users.id))
        .where(
          and(
            eq(users.role, 'user'),
            sql`(
              LOWER(${users.firstName}) LIKE ${searchTerm} OR 
              LOWER(${users.lastName}) LIKE ${searchTerm} OR 
              LOWER(${users.email}) LIKE ${searchTerm} OR
              LOWER(${users.phoneNumber}) LIKE ${searchTerm}
            )`
          )
        )
        .groupBy(users.id, users.firstName, users.lastName, users.email, users.phoneNumber)
        .orderBy(users.lastName, users.firstName);
    }

    const results = await query;
    
    return results.map(r => ({
      id: r.id,
      firstName: r.firstName || '',
      lastName: r.lastName || '',
      email: r.email || '',
      phoneNumber: r.phoneNumber || '',
      subscriptionCount: r.subscriptionCount || 0,
      activeSubscriptionCount: r.activeSubscriptionCount || 0,
    }));
  }

  async createRetailCheckoutSession(session: InsertRetailCheckoutSession): Promise<RetailCheckoutSession> {
    const result = await db.insert(retailCheckoutSessions).values(session).returning();
    return result[0];
  }

  async getRetailCheckoutSessionByPaymentIntent(paymentIntentId: string): Promise<RetailCheckoutSession | undefined> {
    const result = await db.select().from(retailCheckoutSessions).where(eq(retailCheckoutSessions.paymentIntentId, paymentIntentId));
    return result[0];
  }

  async deleteRetailCheckoutSession(id: string): Promise<void> {
    await db.delete(retailCheckoutSessions).where(eq(retailCheckoutSessions.id, id));
  }

  async getRetailOrders(options?: { limit?: number; offset?: number; status?: string }): Promise<{ orders: RetailOrder[]; total: number }> {
    const conditions = [isNull(retailOrders.deletedAt)];
    if (options?.status) {
      conditions.push(eq(retailOrders.status, options.status));
    }
    const whereClause = and(...conditions);

    const [countResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(retailOrders)
      .where(whereClause);

    let query = db.select().from(retailOrders).where(whereClause).orderBy(desc(retailOrders.orderDate)).$dynamic();

    if (options?.limit !== undefined) {
      query = query.limit(options.limit);
    }
    if (options?.offset !== undefined) {
      query = query.offset(options.offset);
    }

    const orders = await query;
    return { orders, total: countResult.count };
  }

  async getRetailOrderCounts(): Promise<Record<string, number>> {
    const result = await db
      .select({
        status: retailOrders.status,
        count: sql<number>`count(*)::int`,
      })
      .from(retailOrders)
      .where(isNull(retailOrders.deletedAt))
      .groupBy(retailOrders.status);

    const counts: Record<string, number> = {};
    for (const row of result) {
      counts[row.status] = row.count;
    }
    return counts;
  }

  async getRetailOrder(id: string): Promise<RetailOrder | undefined> {
    const result = await db.select().from(retailOrders).where(and(eq(retailOrders.id, id), isNull(retailOrders.deletedAt)));
    return result[0];
  }

  async getRetailOrdersByUserId(userId: string): Promise<RetailOrder[]> {
    return await db.select().from(retailOrders).where(and(eq(retailOrders.userId, userId), isNull(retailOrders.deletedAt))).orderBy(desc(retailOrders.orderDate));
  }

  async getRetailOrderWithDetails(id: string): Promise<{
    order: RetailOrder;
    items: Array<RetailOrderItem & { product: Product }>;
  } | undefined> {
    const order = await this.getRetailOrder(id);
    if (!order) return undefined;

    const items = await db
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
      .where(eq(retailOrderItems.orderId, id));

    return {
      order,
      items: items.map(item => ({
        id: item.id,
        orderId: item.orderId,
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        product: item.product,
      })),
    };
  }

  // `items` is the legacy item table only, unchanged for older readers; `lines`
  // is every line on the order, both tables, named for the customer.
  async getRetailOrdersWithDetailsByUserId(userId: string): Promise<Array<{
    order: RetailOrder;
    items: Array<RetailOrderItem & { product: Product }>;
    lines: CustomerOrderLine[];
  }>> {
    const orders = await this.getRetailOrdersByUserId(userId);
    
    if (orders.length === 0) return [];

    const orderIds = orders.map(o => o.id);
    
    const allItems = await db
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
      .where(sql`${retailOrderItems.orderId} = ANY(ARRAY[${sql.join(orderIds.map(id => sql`${id}::text`), sql`, `)}])`);

    const itemsByOrderId = allItems.reduce((acc, item) => {
      if (!acc[item.orderId]) {
        acc[item.orderId] = [];
      }
      acc[item.orderId].push({
        id: item.id,
        orderId: item.orderId,
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        product: item.product,
      });
      return acc;
    }, {} as Record<string, Array<RetailOrderItem & { product: Product }>>);

    // The current item table (everything the shop and subscriptions create). A
    // line is called by its product's name, or by its flavor on a single-flavor
    // product (those have no name), with the flavor chosen on a multi-flavor
    // product beneath. A split case files under Mixed with the pair in its note.
    const v2Lines = await db
      .select({
        id: retailOrderItemsV2.id,
        orderId: retailOrderItemsV2.orderId,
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
      .where(inArray(retailOrderItemsV2.orderId, orderIds));

    const linesByOrderId = new Map<string, CustomerOrderLine[]>();
    const addLine = (orderId: string, line: CustomerOrderLine) => {
      const lines = linesByOrderId.get(orderId);
      if (lines) lines.push(line);
      else linesByOrderId.set(orderId, [line]);
    };
    for (const item of allItems) {
      addLine(item.orderId, {
        id: item.id,
        productName: item.product.name,
        flavorName: null,
        notes: null,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
      });
    }
    for (const line of v2Lines) {
      addLine(line.orderId, {
        id: line.id,
        productName: line.productName || line.flavorName || line.unitDescription,
        flavorName: line.productName ? line.flavorName : null,
        notes: /^Split:/.test(line.notes ?? '') ? line.notes : null,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
      });
    }

    return orders.map(order => ({
      order,
      items: itemsByOrderId[order.id] || [],
      lines: linesByOrderId.get(order.id) || [],
    }));
  }

  async createRetailOrder(order: InsertRetailOrder): Promise<RetailOrder> {
    const result = await db.insert(retailOrders).values(order).returning();
    return result[0];
  }

  async createRetailOrderItem(item: InsertRetailOrderItem): Promise<RetailOrderItem> {
    const result = await db.insert(retailOrderItems).values(item).returning();
    return result[0];
  }

  async updateRetailOrderStatus(id: string, status: string, userId?: string, mayChange?: RetailStatusRule): Promise<RetailOrder | undefined> {
    if (status === 'fulfilled' && userId) {
      const stockWarnings: string[] = [];
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // The caller's rule, on the order as it is now, with the row held until this commits.
        if (mayChange && !(await holdRetailOrderFor(client, id, mayChange))) {
          await client.query('COMMIT');
          return undefined;
        }
        await mustNotBeMidCancellation(client, id);

        // Claim the transition FIRST, atomically: only the request that actually
        // flips the order to fulfilled deducts stock. A double-tap, a retry, or two
        // staff acting at once serialize on this row lock — the loser matches zero
        // rows and skips deduction entirely (repeated fulfillment used to deduct
        // repeatedly).
        const claim = await client.query(
          `UPDATE retail_orders
           SET status = 'fulfilled', fulfilled_at = now(), fulfilled_by_user_id = $2, updated_at = now()
           WHERE id = $1 AND deleted_at IS NULL AND status <> 'fulfilled'
           RETURNING id`,
          [id, userId]
        );
        if (claim.rows.length === 0) {
          await client.query('COMMIT');
          return await this.getRetailOrder(id);
        }

        const orderItems = await db
          .select()
          .from(retailOrderItems)
          .where(eq(retailOrderItems.orderId, id));

        if (orderItems.length > 0) {
          // Batch-lock all product rows at once (avoids N individual SELECT FOR UPDATE queries)
          const productIds = orderItems.map(i => i.productId);
          const stockResult = await client.query(
            'SELECT id, stock_quantity FROM products WHERE id = ANY($1::text[]) FOR UPDATE',
            [productIds]
          );

          const stockMap = new Map(stockResult.rows.map((r: any) => [r.id, r.stock_quantity]));

          // Validate stock and apply updates
          for (const item of orderItems) {
            const currentStock = stockMap.get(item.productId);
            if (currentStock === undefined) {
              stockWarnings.push(`Product ${item.productId} not found — stock not adjusted`);
              continue;
            }

            // Negative stock is allowed by design (owner: warn, don't block — the pickup
            // already happened). The dashboard's below-zero flag holds it until the count.
            const newStock = currentStock - item.quantity;
            if (newStock < 0) {
              stockWarnings.push(`Stock below zero: product ${item.productId} at ${newStock}`);
            }

            await client.query(
              'UPDATE products SET stock_quantity = $1, in_stock = $2 WHERE id = $3',
              [newStock, newStock > 0, item.productId]
            );

            await client.query(
              `INSERT INTO inventory_adjustments
              (product_id, quantity, reason, staff_user_id, order_id, order_type)
              VALUES ($1, $2, $3, $4, $5, $6)`,
              [item.productId, -item.quantity, 'fulfillment', userId, id, 'retail']
            );
          }
        }

        // v2 order items (everything the current shop and all subscriptions create).
        // The finished-goods target resolves by the item's FLAVOR plus the container
        // of the product's finished-goods link, so one multi-flavor case product
        // deducts the right per-flavor stock (owner, 2026-09-03). Legacy per-flavor
        // products resolve to the exact same row they always did; rows with no flavor
        // at all fall back to the direct link. Items with no link (e.g. kegs)
        // intentionally decrement nothing, and Mixed stays untracked by design.
        const v2Result = await client.query(
          `SELECT oi.quantity,
                  f.name AS flavor_name,
                  CASE WHEN COALESCE(oi.selected_flavor_id, rp.flavor_id) IS NULL
                       THEN rp.finished_product_id ELSE fp.id END AS target_id
           FROM retail_order_items_v2 oi
           JOIN retail_products rp ON rp.id = oi.retail_product_id
           LEFT JOIN products anchor ON anchor.id = rp.finished_product_id
           LEFT JOIN flavors f ON f.id = COALESCE(oi.selected_flavor_id, rp.flavor_id)
           LEFT JOIN LATERAL (
             SELECT p.id FROM products p
             WHERE p.container = COALESCE(rp.container, anchor.container)
               AND p.flavor_id = COALESCE(oi.selected_flavor_id, rp.flavor_id)
             LIMIT 1
           ) fp ON true
           WHERE oi.order_id = $1
             AND (rp.finished_product_id IS NOT NULL OR rp.container IS NOT NULL)`,
          [id]
        );

        const v2Rows = v2Result.rows.filter((r: any) => {
          if (r.target_id) return true;
          if (r.flavor_name !== 'Mixed') {
            stockWarnings.push(`No finished-goods product for ${r.flavor_name ?? 'unknown flavor'} — stock not adjusted`);
          }
          return false;
        });

        if (v2Rows.length > 0) {
          const v2ProductIds = Array.from(new Set(v2Rows.map((r: any) => r.target_id)));
          const v2Stock = await client.query(
            'SELECT id, stock_quantity FROM products WHERE id = ANY($1::text[]) FOR UPDATE',
            [v2ProductIds]
          );
          const v2StockMap = new Map(v2Stock.rows.map((r: any) => [r.id, r.stock_quantity]));

          // Aggregate first: an order can contain several lines backed by the same
          // finished-goods product, and validating each in isolation would let the
          // combined quantity overdraw stock.
          const needed = new Map<string, number>();
          for (const row of v2Rows) {
            needed.set(row.target_id, (needed.get(row.target_id) ?? 0) + row.quantity);
          }

          for (const [productId, quantity] of Array.from(needed.entries())) {
            const currentStock = v2StockMap.get(productId);
            if (currentStock === undefined) {
              stockWarnings.push(`Finished-goods product ${productId} not found — stock not adjusted`);
              continue;
            }
            const newStock = currentStock - quantity;
            if (newStock < 0) {
              stockWarnings.push(`Stock below zero: product ${productId} at ${newStock}`);
            }

            await client.query(
              'UPDATE products SET stock_quantity = $1, in_stock = $2 WHERE id = $3',
              [newStock, newStock > 0, productId]
            );

            await client.query(
              `INSERT INTO inventory_adjustments
              (product_id, quantity, reason, staff_user_id, order_id, order_type)
              VALUES ($1, $2, $3, $4, $5, $6)`,
              [productId, -quantity, 'fulfillment', userId, id, 'retail']
            );
          }
        }

        // (Status already flipped by the claiming UPDATE at the top.)
        await client.query('COMMIT');

        const updatedOrder: any = await this.getRetailOrder(id);
        if (updatedOrder && stockWarnings.length) updatedOrder.stockWarnings = stockWarnings;
        return updatedOrder;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } else {
      // Non-fulfilled transitions. Walking an order back OUT of fulfilled restores
      // its stock by reversing this order's net fulfillment ledger — without this,
      // an unfulfill/refulfill cycle deducted twice. The ledger (not the recipe of
      // the moment) is the source of truth, mirroring the wholesale apply/restore.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // The caller's rule, on the order as it is now, with the row held until this commits.
        if (mayChange && !(await holdRetailOrderFor(client, id, mayChange))) {
          await client.query('COMMIT');
          return undefined;
        }
        await mustNotBeMidCancellation(client, id);
        const result = await client.query(
          `UPDATE retail_orders ro
           SET status = $1, updated_at = now(),
               -- Leaving Fulfilled un-fulfils it: the stamp and who set it go too
               -- (owner, 2026-10-22), or a pending order would still say "Fulfilled:".
               fulfilled_at = NULL, fulfilled_by_user_id = NULL,
               -- Cancelling from the status box refunds nothing: what the order had been
               -- paid is written down, so it reads as still held (PAID_AS_CANCELLED).
               amount_paid = CASE WHEN $1::text = 'cancelled' THEN ${PAID_AS_CANCELLED('ro')} ELSE ro.amount_paid END
           FROM (SELECT status AS old_status FROM retail_orders WHERE id = $2 AND deleted_at IS NULL FOR UPDATE) prev
           WHERE ro.id = $2 AND ro.deleted_at IS NULL
           RETURNING ro.*, prev.old_status`,
          [status, id]
        );
        const row = result.rows[0];
        if (row && row.old_status === 'fulfilled' && status !== 'fulfilled') {
          // Every ledger row tied to this order is stock it moved: the fulfilment
          // deductions, earlier reversals, and a cancel-with-refund's restore, which
          // writes its own reason. Netting only the first two over-restored an order
          // that had been cancelled with a refund, re-fulfilled, and walked back
          // (owner, 2026-10-22: statuses can move freely now, so that path is real).
          const { rows: nets } = await client.query(
            `SELECT product_id, SUM(quantity)::int AS net
             FROM inventory_adjustments
             WHERE order_id = $1 AND order_type = 'retail'
             GROUP BY product_id HAVING SUM(quantity) <> 0`,
            [id]
          );
          for (const n of nets) {
            await client.query(
              `UPDATE products SET stock_quantity = stock_quantity - $1, in_stock = (stock_quantity - $1) > 0 WHERE id = $2`,
              [n.net, n.product_id]
            );
            await client.query(
              `INSERT INTO inventory_adjustments (product_id, quantity, reason, staff_user_id, order_id, order_type)
               VALUES ($1, $2, 'fulfillment_reversal', $3, $4, 'retail')`,
              [n.product_id, -n.net, userId ?? null, id]
            );
          }
        }
        await client.query('COMMIT');
        if (!row) return undefined;
        const { old_status: _oldStatus, ...order } = row;
        return await this.getRetailOrder(id) ?? (order as any);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  }

  async cancelRetailOrderWithInventoryRestore(id: string, staffUserId: string, reason: string): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // The order's row first, held until this commits, and the rule asked of the order as
      // it stands under that lock (review, 2026-12-24). The route's own check is made on
      // an earlier read. An order being marked fulfilled at that moment had its stock taken
      // off after the ledger below was read, and was then set to cancelled and refunded
      // with the stock still off the shelf. Fulfilment takes this lock before it touches
      // stock (updateRetailOrderStatus), so one of the two now waits for the other. A
      // cancellation that comes second is refused here: a fulfilled order isn't cancelled
      // from here, and an order already cancelled is not cancelled, or refunded, a second
      // time. A change of status that comes second is refused while the cancellation is
      // still waiting for its refund (mustNotBeMidCancellation).
      const { rows: [current] } = await client.query(
        `SELECT status FROM retail_orders WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      if (!current) throw new RetailCancelRefused("not_found");
      if (current.status === "cancelled" || current.status === "fulfilled") throw new RetailCancelRefused(current.status);

      // Give back exactly what this order still holds, by its ledger: every
      // inventory_adjustments row tied to the order, netted per product. Fulfilment
      // took stock; walking the order back to Pending already gave it back; an
      // earlier cancel restored it. Restoring by "was it ever fulfilled" gave a
      // reopened order's stock back twice (reviewer, 2026-10-22: 10 → 9 → 10 → 11).
      // Legacy and v2 lines both land in the ledger when fulfilled, so one query
      // covers both.
      const { rows: held } = await client.query(
        `SELECT product_id, SUM(quantity)::int AS net
         FROM inventory_adjustments
         WHERE order_id = $1 AND order_type = 'retail'
         GROUP BY product_id HAVING SUM(quantity) < 0`,
        [id]
      );
      for (const h of held) {
        const quantity = -h.net;
        await client.query(
          `INSERT INTO inventory_adjustments
          (product_id, quantity, reason, staff_user_id, order_id, order_type)
          VALUES ($1, $2, $3, $4, $5, $6)`,
          [h.product_id, quantity, reason, staffUserId, id, 'retail']
        );
        await client.query(
          `UPDATE products
           SET stock_quantity = stock_quantity + $1,
               in_stock = CASE WHEN stock_quantity + $1 > 0 THEN true ELSE in_stock END
           WHERE id = $2`,
          [quantity, h.product_id]
        );
      }

      // Update order status to cancelled. What it had been paid is written down with it
      // (PAID_AS_CANCELLED): the refund that follows brings the figure down when Stripe
      // accepts it, and a refund that is never made leaves the money showing as held.
      await client.query(
        `UPDATE retail_orders SET status = $1, updated_at = $2, amount_paid = ${PAID_AS_CANCELLED('retail_orders')} WHERE id = $3 AND deleted_at IS NULL`,
        ['cancelled', new Date(), id]
      );

      // This is the cancellation with a refund to follow, and nothing else calls it. With
      // the order goes the word that its refund was asked for and is not confirmed, in this
      // transaction: it holds the order as it is until the refund's fate is on its record,
      // whatever becomes of the request that is cancelling it (server/cancel-money-lock.ts).
      await cancelRefundAskedFor(client, id);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async generateNextOrderNumber(client?: any): Promise<string> {
    const currentYear = new Date().getFullYear();
    
    if (client) {
      // 🔒 Use PostgreSQL advisory lock to prevent concurrent number generation
      // Lock ID: hash of "retail_order_number" string for uniqueness
      const lockId = 123456789; // Arbitrary but consistent number for order generation
      await client.query('SELECT pg_advisory_xact_lock($1)', [lockId]);
      
      // Soft-deleted orders KEEP their number (the unique constraint doesn't care
      // about deleted_at), so the max must include them. Excluding them made the
      // generator re-issue RO-2026-0001 after that order was deleted — every
      // webhook order creation then hit the unique constraint and rolled back.
      const result = await client.query(
        `SELECT order_number FROM retail_orders
         WHERE order_number LIKE $1
         ORDER BY order_number DESC
         LIMIT 1`,
        [`RO-${currentYear}-%`]
      );
      
      if (result.rows.length === 0) {
        return `RO-${currentYear}-0001`;
      }
      
      const lastOrder = result.rows[0].order_number;
      const match = lastOrder.match(/RO-\d{4}-(\d{4})/);
      const nextNumber = match ? parseInt(match[1]) + 1 : 1;
      return `RO-${currentYear}-${String(nextNumber).padStart(4, '0')}`;
    } else {
      // Same rule as the locked branch: deleted orders keep their number.
      const result = await db
        .select()
        .from(retailOrders)
        .where(sql`${retailOrders.orderNumber} LIKE ${`RO-${currentYear}-%`}`)
        .orderBy(desc(retailOrders.orderNumber));
      
      if (result.length === 0) {
        return `RO-${currentYear}-0001`;
      }
      
      const lastOrder = result[0].orderNumber;
      const match = lastOrder.match(/RO-\d{4}-(\d{4})/);
      const nextNumber = match ? parseInt(match[1]) + 1 : 1;
      return `RO-${currentYear}-${String(nextNumber).padStart(4, '0')}`;
    }
  }

  /**
   * Move finished-goods stock for a wholesale order. 'apply' when it is marked delivered:
   * that is when the cases leave the shelf (owner, 2026-08-31; packaged is only staging).
   * 'restore' when it's walked back or deleted. Putting a deleted order back calls neither
   * (server/wholesale-deleted-orders.ts).
   *
   * Idempotent via the ledger: the net of this order's fulfillment rows says whether its
   * stock is currently taken, so repeated board taps can't double-count.
   *
   * Lines resolve to a product by (flavor, container) through the unit type; anything
   * unresolvable becomes a warning, never a silent skip. Stock MAY GO NEGATIVE by design
   * (owner decision: warn, don't block — the physical world already happened); warnings
   * surface on the board and the dashboard flags negatives until the monthly count
   * reconciles them.
   *
   * `inSameTransaction` is for what must stand or fall with the stock move: deleting the
   * order does its own write there (review, 2026-12-21: the stock went back in one
   * transaction and the order was marked deleted in another, so a failure between the two
   * left a live order with its stock returned, and a "mark delivered" landing between them
   * left a deleted order holding stock). It runs on every path, under the order's row
   * lock, just before the commit; if it throws, the stock move is rolled back with it.
   *
   * Stock is never taken for a deleted order: 'apply' on one does nothing and says so.
   *
   * `onceHeld` is for what decides whether the stock moves at all: a change of the order's
   * status asks its rule and writes the status there (setWholesaleOrderStatus). It runs as
   * soon as the row is held, with the row as it stands, before the ledger is read; if it
   * throws, nothing is written.
   */
  async applyWholesaleOrderStock(orderId: string, action: 'apply' | 'restore', userId?: string, inSameTransaction?: (client: StockTransactionClient) => Promise<void>, onceHeld?: (client: StockTransactionClient, held: WholesaleOrderRowHeld | undefined) => Promise<void>): Promise<{ changed: boolean; warnings: string[] }> {
    const warnings: string[] = [];
    const client = await pool.connect();
    const commit = async () => {
      if (inSameTransaction) await inSameTransaction(client);
      await client.query('COMMIT');
    };
    try {
      await client.query('BEGIN');
      // Lock the ORDER ROW before reading the ledger: two concurrent calls could
      // both see a zero net (neither had inserted yet), pass the idempotency
      // check, and each deduct. Serializing on the order row makes the second
      // caller wait, re-read the ledger the first one committed, and no-op.
      const locked = await client.query('SELECT status, fulfillment_method, delivery_date, deleted_at FROM wholesale_orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (onceHeld) await onceHeld(client, locked.rows[0]);
      if (action === 'apply' && locked.rows[0]?.deleted_at) {
        await commit();
        return { changed: false, warnings: ['This order has been deleted, so no stock was taken for it.'] };
      }
      const netRes = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS net FROM inventory_adjustments
         WHERE order_id = $1 AND order_type = 'wholesale' AND reason IN ('fulfillment', 'fulfillment-restore')`,
        [orderId]
      );
      const applied = netRes.rows[0].net < 0;
      if ((action === 'apply') === applied) {
        await commit();
        return { changed: false, warnings };
      }

      if (action === 'apply') {
        const lines = await client.query(`${WHOLESALE_LINE_PRODUCTS_SQL} WHERE oi.order_id = $1`, [orderId]);
        const needed = new Map<string, number>();
        const label = new Map<string, string>();
        for (const row of lines.rows) {
          if (!row.product_id) {
            warnings.push(`${row.quantity}× ${row.flavor_name} ${row.unit_name}: no finished-goods product — stock not adjusted`);
            continue;
          }
          needed.set(row.product_id, (needed.get(row.product_id) ?? 0) + row.quantity);
          label.set(row.product_id, row.product_name || `${row.flavor_name} ${row.unit_name}`);
        }
        if (needed.size === 0) {
          await commit();
          return { changed: false, warnings };
        }
        const ids = Array.from(needed.keys());
        const stock = await client.query('SELECT id, stock_quantity FROM products WHERE id = ANY($1::text[]) FOR UPDATE', [ids]);
        const stockMap = new Map<string, number>(stock.rows.map((r: any) => [r.id, r.stock_quantity]));
        for (const [productId, qty] of Array.from(needed.entries())) {
          const cur = stockMap.get(productId);
          if (cur === undefined) {
            warnings.push(`${label.get(productId)}: product row missing — stock not adjusted`);
            continue;
          }
          const next = cur - qty;
          if (next < 0) warnings.push(`${label.get(productId)}: now ${next} on hand (had ${cur}, order took ${qty})`);
          await client.query('UPDATE products SET stock_quantity = $1, in_stock = $2 WHERE id = $3', [next, next > 0, productId]);
          await client.query(
            `INSERT INTO inventory_adjustments (product_id, quantity, reason, staff_user_id, order_id, order_type)
             VALUES ($1, $2, 'fulfillment', $3, $4, 'wholesale')`,
            [productId, -qty, userId ?? null, orderId]
          );
        }
      } else {
        const rows = await client.query(
          `SELECT product_id, -SUM(quantity)::int AS qty FROM inventory_adjustments
           WHERE order_id = $1 AND order_type = 'wholesale' AND reason IN ('fulfillment', 'fulfillment-restore')
           GROUP BY product_id HAVING SUM(quantity) <> 0`,
          [orderId]
        );
        for (const row of rows.rows) {
          await client.query(
            `UPDATE products SET stock_quantity = stock_quantity + $1,
               in_stock = (stock_quantity + $1) > 0 WHERE id = $2`,
            [row.qty, row.product_id]
          );
          await client.query(
            `INSERT INTO inventory_adjustments (product_id, quantity, reason, staff_user_id, order_id, order_type)
             VALUES ($1, $2, 'fulfillment-restore', $3, $4, 'wholesale')`,
            [row.product_id, row.qty, userId ?? null, orderId]
          );
        }
      }
      await commit();
      return { changed: true, warnings };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // Migration: Backfill existing subscriptions into subscription_items table
  async migrateSubscriptionsToItems(dryRun: boolean = false): Promise<{ migrated: number; skipped: number }> {
    console.log(`[MIGRATION] Starting migration${dryRun ? ' (DRY RUN)' : ''}...`);
    
    return await pool.connect().then(async (client) => {
      let migrated = 0;
      let skipped = 0;

      try {
        // Start transaction
        await client.query('BEGIN');
        console.log('[MIGRATION] Transaction started');

        // Get all subscriptions with a product_id
        const result = await client.query(`
          SELECT id, product_id
          FROM subscriptions
          WHERE product_id IS NOT NULL
        `);
        
        const subsToMigrate = result.rows;
        console.log(`[MIGRATION] Found ${subsToMigrate.length} subscriptions with product_id`);

        for (const sub of subsToMigrate) {
          // Check if this subscription already has items
          const existingItems = await client.query(`
            SELECT id
            FROM subscription_items
            WHERE subscription_id = $1
          `, [sub.id]);

          if (existingItems.rows.length > 0) {
            console.log(`[MIGRATION] Skipping subscription ${sub.id} - already has ${existingItems.rows.length} items`);
            skipped++;
            continue;
          }

          // Create subscription item from legacy product_id
          if (!dryRun) {
            await client.query(`
              INSERT INTO subscription_items (subscription_id, product_id, quantity)
              VALUES ($1, $2, $3)
            `, [sub.id, sub.product_id, 1]);
            console.log(`[MIGRATION] Migrated subscription ${sub.id} - added product ${sub.product_id}`);
          } else {
            console.log(`[MIGRATION] [DRY RUN] Would migrate subscription ${sub.id} - product ${sub.product_id}`);
          }
          migrated++;
        }

        if (dryRun) {
          // Rollback dry run
          await client.query('ROLLBACK');
          console.log('[MIGRATION] [DRY RUN] Transaction rolled back');
        } else {
          // Commit real migration
          await client.query('COMMIT');
          console.log('[MIGRATION] Transaction committed');
        }

        console.log(`[MIGRATION] Complete: ${migrated} ${dryRun ? 'would be migrated' : 'migrated'}, ${skipped} skipped`);
        return { migrated, skipped };
      } catch (error) {
        // Rollback on error
        await client.query('ROLLBACK');
        console.error('[MIGRATION] Transaction rolled back due to error:', error);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async createPasswordResetToken(userId: string, token: string, expiresAt: Date): Promise<void> {
    await db.insert(passwordResetTokens).values({
      userId,
      token,
      expiresAt,
    });
  }

  async getPasswordResetToken(token: string): Promise<{ id: string; userId: string; expiresAt: Date; used: boolean } | undefined> {
    const result = await db.select({
      id: passwordResetTokens.id,
      userId: passwordResetTokens.userId,
      expiresAt: passwordResetTokens.expiresAt,
      used: passwordResetTokens.used,
    })
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.token, token));
    return result[0];
  }

  async markPasswordResetTokenAsUsed(token: string): Promise<void> {
    await db.update(passwordResetTokens)
      .set({ used: true, usedAt: new Date() })
      .where(eq(passwordResetTokens.token, token));
  }

  async updateUserPassword(userId: string, hashedPassword: string): Promise<void> {
    await db.update(users)
      .set({ password: hashedPassword })
      .where(eq(users.id, userId));
  }

  async getUserByEmail(email: string): Promise<User | undefined> {
    const result = await db.select().from(users).where(sql`LOWER(${users.email}) = LOWER(${email})`);
    return result[0];
  }

  // CRM - Lead management methods
  async getLeads(filters?: { status?: string; priorityLevel?: string; assignedToUserId?: string }): Promise<Lead[]> {
    let query = db.select().from(leads);
    
    const conditions = [];
    if (filters?.status) {
      conditions.push(eq(leads.status, filters.status));
    }
    if (filters?.priorityLevel) {
      conditions.push(eq(leads.priorityLevel, filters.priorityLevel));
    }
    if (filters?.assignedToUserId) {
      conditions.push(eq(leads.assignedToUserId, filters.assignedToUserId));
    }
    
    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as any;
    }
    
    const result = await query.orderBy(desc(leads.createdAt));
    return result;
  }

  async getLead(id: string): Promise<Lead | undefined> {
    const result = await db.select().from(leads).where(eq(leads.id, id));
    return result[0];
  }

  async createLead(lead: InsertLead): Promise<Lead> {
    const result = await db.insert(leads).values(lead).returning();
    return result[0];
  }

  async updateLead(id: string, updates: Partial<InsertLead>): Promise<Lead | undefined> {
    const result = await db
      .update(leads)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(leads.id, id))
      .returning();
    return result[0];
  }

  async deleteLead(id: string): Promise<void> {
    await db.delete(leads).where(eq(leads.id, id));
  }

  async searchLeads(query: string): Promise<Lead[]> {
    const result = await db
      .select()
      .from(leads)
      .where(
        or(
          sql`LOWER(${leads.businessName}) LIKE LOWER(${'%' + query + '%'})`,
          sql`LOWER(${leads.contactName}) LIKE LOWER(${'%' + query + '%'})`,
          sql`LOWER(${leads.email}) LIKE LOWER(${'%' + query + '%'})`,
          sql`LOWER(${leads.phone}) LIKE LOWER(${'%' + query + '%'})`,
          sql`${leads.zipCode} LIKE ${'%' + query + '%'}`
        )
      )
      .orderBy(desc(leads.createdAt));
    return result;
  }

  // A lead with a street but no pin (or a pin from before its city was known)
  // gets placed by Geocode All, the same as a store location (owner, 2026-10-05:
  // a lead tagged for a visit is a route stop).
  async getLeadsNeedingGeocode(): Promise<Lead[]> {
    return db
      .select()
      .from(leads)
      .where(sql`coalesce(${leads.address}, '') <> ''
        AND (${leads.latitude} IS NULL OR ${leads.longitude} IS NULL OR coalesce(${leads.city}, '') = '')`);
  }

  /** The leads tagged for the week that starts on `monday` ("YYYY-MM-DD"). */
  async getLeadsForVisitWeek(monday: string): Promise<Lead[]> {
    return db.select().from(leads).where(eq(leads.visitWeek, monday)).orderBy(leads.businessName);
  }

  // CRM - Touch point management methods
  async getLeadTouchPoints(leadId: string): Promise<LeadTouchPoint[]> {
    const result = await db
      .select()
      .from(leadTouchPoints)
      .where(eq(leadTouchPoints.leadId, leadId))
      .orderBy(desc(leadTouchPoints.createdAt));
    return result;
  }

  async createLeadTouchPoint(touchPoint: InsertLeadTouchPoint): Promise<LeadTouchPoint> {
    const result = await db.insert(leadTouchPoints).values(touchPoint).returning();
    
    // Update the lead's updatedAt timestamp
    await db
      .update(leads)
      .set({ updatedAt: new Date() })
      .where(eq(leads.id, touchPoint.leadId));

    return result[0];
  }

  /**
   * The driver's Visited (owner, 2026-10-05): the lead is stamped and a touch
   * point goes into its history in one transaction, and the lead remembers
   * which touch point, so Undo takes back exactly that one. A lead already
   * visited stays as it is — a second tap adds nothing (review, 2026-10-06).
   */
  async markLeadVisited(leadId: string, createdByUserId: string, notes: string | null, subject: string = VISIT_TOUCH_POINT_SUBJECT): Promise<Lead | undefined> {
    return db.transaction(async (tx) => {
      const [lead] = await tx.select().from(leads).where(eq(leads.id, leadId)).for("update");
      if (!lead) return undefined;
      if (lead.visitedAt) return lead;
      const [touchPoint] = await tx
        .insert(leadTouchPoints)
        .values({ leadId, type: "meeting", subject, notes, createdByUserId })
        .returning();
      const [updated] = await tx
        .update(leads)
        .set({ visitedAt: new Date(), visitTouchPointId: touchPoint.id, updatedAt: new Date() })
        .where(eq(leads.id, leadId))
        .returning();
      return updated;
    });
  }

  /** Undo a visit: only the touch point that visit wrote goes, and only once. */
  async undoLeadVisit(leadId: string): Promise<Lead | undefined> {
    return db.transaction(async (tx) => {
      const [lead] = await tx.select().from(leads).where(eq(leads.id, leadId)).for("update");
      if (!lead) return undefined;
      if (!lead.visitedAt) return lead;
      if (lead.visitTouchPointId) {
        await tx.delete(leadTouchPoints).where(eq(leadTouchPoints.id, lead.visitTouchPointId));
      }
      const [updated] = await tx
        .update(leads)
        .set({ visitedAt: null, visitTouchPointId: null, updatedAt: new Date() })
        .where(eq(leads.id, leadId))
        .returning();
      return updated;
    });
  }

  async getRecentTouchPoints(limit: number = 10): Promise<Array<LeadTouchPoint & { leadBusinessName: string; createdByName: string }>> {
    const result = await db
      .select({
        id: leadTouchPoints.id,
        leadId: leadTouchPoints.leadId,
        type: leadTouchPoints.type,
        subject: leadTouchPoints.subject,
        notes: leadTouchPoints.notes,
        createdByUserId: leadTouchPoints.createdByUserId,
        createdAt: leadTouchPoints.createdAt,
        leadBusinessName: leads.businessName,
        createdByName: sql<string>`${users.firstName} || ' ' || ${users.lastName}`,
      })
      .from(leadTouchPoints)
      .innerJoin(leads, eq(leadTouchPoints.leadId, leads.id))
      .innerJoin(users, eq(leadTouchPoints.createdByUserId, users.id))
      .orderBy(desc(leadTouchPoints.createdAt))
      .limit(limit);
    
    return result;
  }

  // DELIVERY ROUTE OPTIMIZATION - Delivery Stops (custom non-order stops)
  async getDeliveryStops(): Promise<DeliveryStop[]> {
    const result = await db.select().from(deliveryStops).orderBy(desc(deliveryStops.createdAt));
    return result;
  }

  async getDeliveryStop(id: string): Promise<DeliveryStop | undefined> {
    const result = await db.select().from(deliveryStops).where(eq(deliveryStops.id, id));
    return result[0];
  }

  async createDeliveryStop(stop: InsertDeliveryStop): Promise<DeliveryStop> {
    const result = await db.insert(deliveryStops).values(stop).returning();
    return result[0];
  }

  async updateDeliveryStop(id: string, updates: Partial<InsertDeliveryStop>): Promise<DeliveryStop | undefined> {
    const result = await db
      .update(deliveryStops)
      .set(updates)
      .where(eq(deliveryStops.id, id))
      .returning();
    return result[0];
  }

  async deleteDeliveryStop(id: string): Promise<void> {
    // Saved routes may reference this stop; clear those rows first or the FK makes
    // the delete fail — which surfaced as an X button that "did nothing".
    await db.delete(deliveryRouteStops).where(eq(deliveryRouteStops.deliveryStopId, id));
    await db.delete(deliveryStops).where(eq(deliveryStops.id, id));
  }

  // DELIVERY ROUTE OPTIMIZATION - Delivery Routes
  async getDeliveryRoutes(): Promise<DeliveryRoute[]> {
    const result = await db.select().from(deliveryRoutes).orderBy(desc(deliveryRoutes.generatedAt));
    return result;
  }

  async getDeliveryRoute(id: string): Promise<DeliveryRoute | undefined> {
    const result = await db.select().from(deliveryRoutes).where(eq(deliveryRoutes.id, id));
    return result[0];
  }

  async createDeliveryRoute(route: InsertDeliveryRoute): Promise<DeliveryRoute> {
    const result = await db.insert(deliveryRoutes).values(route).returning();
    return result[0];
  }

  async deleteDeliveryRoute(id: string): Promise<void> {
    await db.delete(deliveryRoutes).where(eq(deliveryRoutes.id, id));
  }

  // DELIVERY ROUTE OPTIMIZATION - Route Stops
  async getDeliveryRouteStops(routeId: string): Promise<DeliveryRouteStop[]> {
    const result = await db
      .select()
      .from(deliveryRouteStops)
      .where(eq(deliveryRouteStops.routeId, routeId))
      .orderBy(deliveryRouteStops.stopOrder);
    return result;
  }

  async createDeliveryRouteStop(stop: InsertDeliveryRouteStop): Promise<DeliveryRouteStop> {
    const result = await db.insert(deliveryRouteStops).values(stop).returning();
    return result[0];
  }

  // DELIVERY ROUTE OPTIMIZATION - Geocoding
  // No pin yet, or a pin computed from an incomplete address (street with no city or
  // ZIP — a guess that landed nine legacy stores across the country). Geocoding fills
  // the blanks in, so a row leaves this set once it has been placed properly.
  async getWholesaleLocationsNeedingGeocode(): Promise<WholesaleLocation[]> {
    const result = await db
      .select()
      .from(wholesaleLocations)
      .where(sql`${wholesaleLocations.latitude} IS NULL OR ${wholesaleLocations.longitude} IS NULL
        OR coalesce(${wholesaleLocations.city}, '') = '' OR coalesce(${wholesaleLocations.zipCode}, '') = ''`);
    return result;
  }

  // ADMIN TASKS - Recurring task management
  async getAdminTasks(includeInactive: boolean = false): Promise<AdminTask[]> {
    if (includeInactive) {
      return await db.select().from(adminTasks).orderBy(adminTasks.displayOrder, adminTasks.createdAt);
    }
    return await db
      .select()
      .from(adminTasks)
      .where(eq(adminTasks.isActive, true))
      .orderBy(adminTasks.displayOrder, adminTasks.createdAt);
  }

  async getAdminTask(id: string): Promise<AdminTask | undefined> {
    const result = await db.select().from(adminTasks).where(eq(adminTasks.id, id));
    return result[0];
  }

  async createAdminTask(task: InsertAdminTask): Promise<AdminTask> {
    const result = await db.insert(adminTasks).values(task).returning();
    return result[0];
  }

  async updateAdminTask(id: string, updates: Partial<InsertAdminTask>): Promise<AdminTask | undefined> {
    const result = await db
      .update(adminTasks)
      .set(updates)
      .where(eq(adminTasks.id, id))
      .returning();
    return result[0];
  }

  async deleteAdminTask(id: string): Promise<void> {
    await db.delete(adminTasks).where(eq(adminTasks.id, id));
  }

  // ADMIN TASK COMPLETIONS - Track completed tasks
  async getAdminTaskCompletions(taskId: string, startDate?: Date, endDate?: Date): Promise<AdminTaskCompletion[]> {
    const conditions = [eq(adminTaskCompletions.taskId, taskId)];
    if (startDate) {
      conditions.push(sql`${adminTaskCompletions.instanceDate} >= ${startDate}`);
    }
    if (endDate) {
      conditions.push(sql`${adminTaskCompletions.instanceDate} <= ${endDate}`);
    }
    return await db
      .select()
      .from(adminTaskCompletions)
      .where(and(...conditions))
      .orderBy(desc(adminTaskCompletions.completedAt));
  }

  async getAdminTaskCompletionsByDate(instanceDate: Date): Promise<AdminTaskCompletion[]> {
    const startOfDay = new Date(instanceDate);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(instanceDate);
    endOfDay.setHours(23, 59, 59, 999);
    
    return await db
      .select()
      .from(adminTaskCompletions)
      .where(and(
        sql`${adminTaskCompletions.instanceDate} >= ${startOfDay}`,
        sql`${adminTaskCompletions.instanceDate} <= ${endOfDay}`
      ));
  }

  async getAdminTaskCompletionsByDateRange(startDate: Date, endDate: Date): Promise<(AdminTaskCompletion & { completedByUser?: { firstName: string | null; lastName: string | null } })[]> {
    const rangeStart = new Date(startDate);
    rangeStart.setHours(0, 0, 0, 0);
    const rangeEnd = new Date(endDate);
    rangeEnd.setHours(23, 59, 59, 999);

    // The checklist shows "Completed by <name>" — join the user or it reads "Unknown".
    const rows = await db
      .select({
        completion: adminTaskCompletions,
        firstName: users.firstName,
        lastName: users.lastName,
      })
      .from(adminTaskCompletions)
      .leftJoin(users, eq(adminTaskCompletions.completedByUserId, users.id))
      .where(and(
        sql`${adminTaskCompletions.instanceDate} >= ${rangeStart}`,
        sql`${adminTaskCompletions.instanceDate} <= ${rangeEnd}`
      ));
    return rows.map((r) => ({
      ...r.completion,
      completedByUser: r.firstName || r.lastName ? { firstName: r.firstName, lastName: r.lastName } : undefined,
    }));
  }

  async createAdminTaskCompletion(completion: InsertAdminTaskCompletion): Promise<AdminTaskCompletion> {
    const result = await db.insert(adminTaskCompletions).values(completion).returning();
    return result[0];
  }

  async deleteAdminTaskCompletion(id: string): Promise<void> {
    await db.delete(adminTaskCompletions).where(eq(adminTaskCompletions.id, id));
  }
}

export const storage = new PostgresStorage();
