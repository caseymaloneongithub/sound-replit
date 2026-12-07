import cron from 'node-cron';
import { recordEvent } from './ops-events';
import Stripe from 'stripe';
import { db } from './db';
import { pool, storage } from './storage';
import { retailOrders, retailOrderItemsV2, retailSubscriptions, retailSubscriptionItems, retailProducts, flavors, users } from '../shared/schema';
import { eq, ne, and, lte, sql, gte, lt, or, isNull, inArray } from 'drizzle-orm';
import { normalizeToAllowedPickupDay, getBillingDateForPickup, PICKUP_POLICY, addPickupDays } from '../shared/pickup-policy';
import { frequencyToDays } from '../shared/subscription-frequency';
import { getBaseUrl } from './app-url';

/** A processing lock older than this is treated as stranded and reclaimed. */
const STALE_LOCK_MINUTES = 30;

/**
 * The price to charge for a subscription line.
 *
 * Prefers the price locked in at signup so a catalogue edit never silently
 * re-prices an existing subscriber. Falls back to the current discounted price for
 * rows created before unitPriceAtSignup existed.
 */
export function resolveUnitPrice(item: {
  unitPriceAtSignup?: string | null;
  retailProduct: { price: string; subscriptionDiscount?: string | number | null } | null;
}): number {
  if (item.unitPriceAtSignup != null) {
    const locked = parseFloat(String(item.unitPriceAtSignup));
    if (Number.isFinite(locked)) return locked;
  }
  if (!item.retailProduct) return 0;
  const basePrice = parseFloat(item.retailProduct.price);
  const discount = item.retailProduct.subscriptionDiscount ? Number(item.retailProduct.subscriptionDiscount) : 0;
  return basePrice * (1 - discount / 100);
}
import {
  sendBillingReminderEmail,
  sendSubscriptionChargeConfirmationEmail,
  sendPaymentFailureEmail,
  sendStaffPaymentFailureNotification,
  sendRetailOrderAdminNotification,
} from './email';
import { addDays, startOfDay, endOfDay } from 'date-fns';

const stripe = process.env.STRIPE_SECRET_KEY 
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2025-10-29.clover' })
  : null;

const MAX_RETRY_ATTEMPTS = 3;

/**
 * The flavor a subscription line is for, as a person would name it: a split case
 * by its note ("Blueberry Mint / Ginger"), otherwise the chosen flavor, otherwise
 * the product's own flavor (a single-flavor product has nothing to choose).
 * `names` maps flavor id → name for every id the lines can reference.
 */
export function subscriptionLineFlavorLabel(
  item: { notes?: string | null; selectedFlavorId?: string | null; retailProduct?: { flavorId?: string | null } | null },
  names: Map<string, string>,
): string | undefined {
  const note = String(item.notes ?? '');
  if (/^Split: /.test(note)) return note.replace(/^Split: /, '');
  const chosen = item.selectedFlavorId ?? item.retailProduct?.flavorId ?? null;
  return chosen ? names.get(chosen) : undefined;
}

/**
 * Finalize retail subscription charge by creating order
 * Can be called from both cron (synchronous) and webhooks (asynchronous)
 */
export async function finalizeRetailSubscriptionCharge(paymentIntentId: string): Promise<boolean> {
  try {
    if (!stripe) {
      console.error('[BILLING] Stripe not configured');
      return false;
    }

    // Check if order already exists (idempotency)
    const existing = await db
      .select()
      .from(retailOrders)
      .where(eq(retailOrders.stripePaymentIntentId, paymentIntentId))
      .limit(1);

    if (existing.length > 0) {
      // Finalization is AUTHORITATIVE: a completed first charge must leave the
      // subscription billable even when a racing timeout handler parked it
      // AFTER the order was created — later webhook deliveries land here, so
      // this early return also repairs any downgraded status.
      await db.update(retailSubscriptions)
        .set({ status: 'active', billingStatus: 'active' })
        .where(and(
          eq(retailSubscriptions.lastPaymentIntentId, paymentIntentId),
          eq(retailSubscriptions.status, 'pending'),
          eq(retailSubscriptions.billingStatus, 'first_charge_uncertain'),
        ));
      console.log(`[BILLING] Order already exists for PaymentIntent ${paymentIntentId}, skipping`);
      return true;
    }

    // Get payment intent from Stripe
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge']
    });
    
    if (paymentIntent.status !== 'succeeded') {
      console.warn(`[BILLING] PaymentIntent ${paymentIntentId} status is ${paymentIntent.status}, cannot finalize`);
      return false;
    }

    const retailSubscriptionId = paymentIntent.metadata.retailSubscriptionId;
    if (!retailSubscriptionId) {
      console.error(`[BILLING] No retailSubscriptionId in PaymentIntent ${paymentIntentId} metadata`);
      return false;
    }

    // Get retail subscription
    const [sub] = await db
      .select()
      .from(retailSubscriptions)
      .where(eq(retailSubscriptions.id, retailSubscriptionId));

    if (!sub) {
      console.error(`[BILLING] Retail subscription ${retailSubscriptionId} not found`);
      return false;
    }

    // Get subscription items with product and flavor info
    const items = await db
      .select({
        id: retailSubscriptionItems.id,
        subscriptionId: retailSubscriptionItems.subscriptionId,
        retailProductId: retailSubscriptionItems.retailProductId,
        selectedFlavorId: retailSubscriptionItems.selectedFlavorId,
        quantity: retailSubscriptionItems.quantity,
        unitPriceAtSignup: retailSubscriptionItems.unitPriceAtSignup,
        notes: retailSubscriptionItems.notes,
        retailProduct: retailProducts,
      })
      .from(retailSubscriptionItems)
      .leftJoin(retailProducts, eq(retailSubscriptionItems.retailProductId, retailProducts.id))
      .where(eq(retailSubscriptionItems.subscriptionId, sub.id));

    // Extract payment amounts from metadata
    const subtotal = parseFloat(paymentIntent.metadata.subtotal || '0');
    const taxAmount = parseFloat(paymentIntent.metadata.taxAmount || '0');
    const totalAmount = parseFloat(paymentIntent.metadata.totalAmount || '0');

    // Calculate the next charge/pickup dates before opening the transaction.
    //
    // Advance from the SCHEDULED pickup, not from now — a billing run that fires late
    // must not push every subsequent pickup later. (Semantics adopted from the parallel
    // date-drift fix on main.)
    //
    // frequencyToDays throws on non-canonical values, and at this point the customer's
    // card is ALREADY CHARGED — throwing here would strand a paid charge with no order,
    // permanently, since every retry hits the same throw. Fall back to 28 days and log
    // loudly instead: a wrong cadence is staff-recoverable; a charge with no order is
    // the exact failure state this function exists to prevent.
    let daysUntilNext: number;
    try {
      daysUntilNext = frequencyToDays(sub.subscriptionFrequency);
    } catch {
      console.error(`🚨 [BILLING] Subscription ${sub.id} has unrecognized frequency "${sub.subscriptionFrequency}" — falling back to 28 days. Fix the subscription row.`);
      daysUntilNext = 28;
    }

    // A SIGNUP charge is not a renewal (owner, 2026-08-31): the customer pays now and
    // picks up NOW — the schedule checkout wrote (next cycle, one frequency out) already
    // points at cycle two and must NOT advance again, or the first pickup lands a full
    // cycle away and the next charge two cycles away (how Kirk got an Oct pickup for an
    // Aug order).
    const isFirstOrder = paymentIntent.metadata.type === 'retail_subscription_first_order';
    const orderPickupDate = isFirstOrder
      ? normalizeToAllowedPickupDay(new Date())
      : (sub.nextDeliveryDate || new Date());
    // Calendar days in Seattle (addPickupDays): on this UTC host, adding days as
    // milliseconds across a daylight-saving change landed a Thursday pickup on
    // Wednesday (review, 2026-10-09).
    const normalizedNextPickupDate = isFirstOrder
      ? (sub.nextDeliveryDate ?? addPickupDays(new Date(), daysUntilNext))
      : addPickupDays(sub.nextDeliveryDate || new Date(), daysUntilNext);
    // Billing happens on Monday of the pickup week
    const nextBillingDate = isFirstOrder && sub.nextChargeAt
      ? sub.nextChargeAt
      : getBillingDateForPickup(normalizedNextPickupDate);

    // The customer's card is ALREADY charged at this point, so the order, its line
    // items and the subscription's date advance must all land together. Previously
    // these were three separate statements: a crash between them left a charged
    // customer with an empty order and a subscription that would bill again.
    //
    // Uses the WebSocket pool (not the neon-http `db`) because we need a real
    // interactive transaction plus an advisory lock — the order number was
    // previously derived from count(*) in two places with inconsistent deleted_at
    // filtering, which could collide and throw AFTER the charge.
    // A code for the first order (owner, 2026-12-07): the charge already had it taken off
    // (metadata discountAmount); the order records it as one-time orders do. Renewals
    // never carry one.
    const firstDiscount = isFirstOrder && sub.firstCouponId ? Number(paymentIntent.metadata.discountAmount ?? 0) : 0;
    const withCoupon = firstDiscount > 0;

    const orderClient = await pool.connect();
    let orderNumber: string;
    try {
      await orderClient.query('BEGIN');

      // Serialize order-number generation for the duration of this transaction
      await orderClient.query('SELECT pg_advisory_xact_lock($1)', [123456789]);

      // Idempotency, re-checked INSIDE the lock. The billing run finalizes a
      // charge the moment Stripe confirms it, and Stripe's payment_intent.succeeded
      // webhook lands a second later and finalizes the same charge. The second
      // caller passed the check above (no order yet), waited here for the first
      // to commit, then hit the unique index on the payment intent, reported
      // "incomplete", and raised a Site Event alert on every billing day (the
      // Oct 12 alerts). Now it sees the first caller's order and is done.
      const already = await orderClient.query(
        `SELECT id FROM retail_orders WHERE stripe_payment_intent_id = $1 LIMIT 1`,
        [paymentIntentId]
      );
      if (already.rowCount) {
        await orderClient.query('ROLLBACK');
        console.log(`[BILLING] Order already exists for PaymentIntent ${paymentIntentId} (finalized by the other caller), skipping`);
        return true;
      }

      // Numbering considers ALL rows, soft-deleted included: order_number is globally
      // unique, so a soft-deleted order keeps its number reserved. Filtering deleted_at
      // here meant that whenever the highest-numbered order was soft-deleted, the next
      // billing run re-minted its number and the INSERT below failed — after the charge.
      // MAX over the numeric part (not lexicographic ORDER BY) so RO-1000000 sorts right.
      const lastNumber = await orderClient.query(
        `SELECT MAX(CAST(SUBSTRING(order_number FROM 4) AS bigint)) AS last_seq
         FROM retail_orders
         WHERE order_number ~ '^RO-[0-9]+$'`
      );
      const lastSeq = Number(lastNumber.rows[0]?.last_seq ?? 0);
      orderNumber = `RO-${String(lastSeq + 1).padStart(6, '0')}`;

      const inserted = await orderClient.query(
        `INSERT INTO retail_orders
           (order_number, customer_name, customer_email, customer_phone, status,
            subtotal, tax_amount, total_amount, stripe_payment_intent_id,
            is_subscription_order, user_id, pickup_date,
            coupon_id, coupon_code, coupon_kind, coupon_value, coupon_product_ids, discount_amount)
         VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8,true,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING id`,
        [
          orderNumber,
          sub.customerName,
          sub.customerEmail,
          sub.customerPhone,
          subtotal.toFixed(2),
          taxAmount.toFixed(2),
          totalAmount.toFixed(2),
          paymentIntentId,
          sub.userId,
          orderPickupDate, // the pickup this charge pays for (signup = now, renewal = scheduled)
          withCoupon ? sub.firstCouponId : null,
          withCoupon ? sub.firstCouponCode : null,
          withCoupon ? sub.firstCouponKind : null,
          withCoupon ? sub.firstCouponValue : null,
          withCoupon ? (sub.firstCouponProductIds ?? null) : null,
          firstDiscount.toFixed(2),
        ]
      );
      const newOrderId = inserted.rows[0].id;

      for (const item of items) {
        if (!item.retailProduct) continue;

        const unitPrice = resolveUnitPrice(item);

        // Identical lines consolidate (same rule as storage.addRetailOrderItemV2,
        // done here on the order's own transaction client).
        const params = [newOrderId, item.retailProductId, item.selectedFlavorId, item.quantity, unitPrice.toFixed(2), item.notes ?? null];
        const merged = await orderClient.query(
          `UPDATE retail_order_items_v2 SET quantity = quantity + $4
           WHERE order_id = $1 AND retail_product_id = $2
             AND selected_flavor_id IS NOT DISTINCT FROM $3
             AND unit_price = $5 AND COALESCE(notes,'') = COALESCE($6,'')
           RETURNING id`,
          params
        );
        if (merged.rowCount === 0) {
          await orderClient.query(
            `INSERT INTO retail_order_items_v2
               (order_id, retail_product_id, selected_flavor_id, quantity, unit_price, notes)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            params
          );
        }
      }

      await orderClient.query(
        `UPDATE retail_subscriptions
         SET next_charge_at = $1, next_delivery_date = $2, billing_status = 'active',
             retry_count = 0, last_payment_intent_id = $3, last_refunded_at = NULL,
             processing_lock = false, processing_locked_at = NULL,
             -- A charge finalizing proves the money moved: a signup parked as
             -- 'pending' after an AMBIGUOUS first-charge failure (timeout after
             -- success) becomes a normal active subscription here.
             status = CASE WHEN status = 'pending' THEN 'active' ELSE status END
         WHERE id = $4`,
        [nextBillingDate, normalizedNextPickupDate, paymentIntentId, sub.id]
      );

      await orderClient.query('COMMIT');
    } catch (txError) {
      await orderClient.query('ROLLBACK').catch(() => {});
      throw txError;
    } finally {
      orderClient.release();
    }

    console.log(`[BILLING] ✅ Finalized retail subscription charge ${sub.id} - Order ${orderNumber} created`);

    // What each line IS, for both emails below: a split case is named by its note
    // ("Blueberry Mint / Ginger"), otherwise the chosen flavor, otherwise the
    // product's own flavor (a single-flavor product has no selection to make).
    // Without the last two, staff saw "Product" or the same generic name for
    // different flavors (review, 2026-09-21).
    const flavorIds = Array.from(new Set(items.flatMap((item) => [item.selectedFlavorId, item.retailProduct?.flavorId]).filter((id): id is string => !!id)));
    // The order is COMMITTED by now: a failed lookup here must not report the
    // billing as failed (a retry would skip the emails again). Fall back to
    // product names and let the emails go out.
    const flavorNames = new Map<string, string>();
    if (flavorIds.length) {
      try {
        const rows = await db.select({ id: flavors.id, name: flavors.name }).from(flavors).where(inArray(flavors.id, flavorIds));
        for (const r of rows) flavorNames.set(r.id, r.name);
      } catch (lookupError: any) {
        console.error(`[BILLING] Order ${orderNumber} created, but flavor names couldn't be read for its emails: ${lookupError?.message}`);
      }
    }
    const flavorLabelFor = (item: (typeof items)[number]) => subscriptionLineFlavorLabel(item, flavorNames);

    // Send charge confirmation email with pickup instructions
    try {
      // The pickup this charge pays for (signup = now, renewal = the scheduled date)
      const pickupDate = orderPickupDate;

      // Build subscription items with product and flavor names for the email
      const subscriptionItemsForEmail = await Promise.all(items.map(async (item) => {
        if (!item.retailProduct) {
          return null;
        }

        const flavorName = flavorLabelFor(item);

        const basePrice = parseFloat(item.retailProduct.price);
        const discount = item.retailProduct.subscriptionDiscount ? Number(item.retailProduct.subscriptionDiscount) : 0;
        const unitPrice = basePrice * (1 - discount / 100);
        const itemTotal = unitPrice * item.quantity;
        
        return {
          productName: item.retailProduct.productName || 'Product',
          quantity: item.quantity,
          flavorName,
          price: `$${itemTotal.toFixed(2)}`,
        };
      }));
      
      const validItems = subscriptionItemsForEmail.filter((item): item is NonNullable<typeof item> => item !== null);
      
      if (sub.customerEmail && validItems.length > 0) {
        await sendSubscriptionChargeConfirmationEmail({
          customerEmail: sub.customerEmail,
          customerName: sub.customerName,
          pickupDate: new Date(pickupDate),
          subscriptionItems: validItems,
          totalAmount: totalAmount,
          orderNumber,
        });
      }
    } catch (emailError) {
      // Log but don't fail the billing process if email fails
      console.error(`[BILLING] Failed to send confirmation email for subscription ${sub.id}:`, emailError);
    }

    // Admins hear about every subscription order the way they hear about a site
    // checkout (owner, 2026-09-21): the first order as "New Subscription", each
    // charge after it as "Subscription Renewal", with the pickup it pays for.
    // Only the cart-checkout path emailed admins before, so renewals were silent.
    try {
      const adminEmails = await storage.getNotificationEmails();
      if (adminEmails.length > 0) {
        // Same shape as the checkout notification: "Flavor - 12 x 16oz bottles".
        const orderItems = items
          .filter((item) => item.retailProduct)
          .map((item) => {
            const flavorLabel = flavorLabelFor(item) ?? item.retailProduct!.productName;
            const pkg = item.retailProduct!.unitDescription;
            return {
              productName: flavorLabel ? `${flavorLabel} - ${pkg}` : pkg,
              quantity: item.quantity,
              unitPrice: resolveUnitPrice(item).toFixed(2),
            };
          });
        await sendRetailOrderAdminNotification({
          adminEmails,
          customerName: sub.customerName,
          customerEmail: sub.customerEmail,
          orderNumber,
          orderDate: new Date(),
          orderItems,
          subtotal,
          discount: withCoupon ? { code: sub.firstCouponCode ?? 'coupon', amount: firstDiscount } : undefined,
          taxAmount: taxAmount > 0 ? taxAmount : undefined,
          total: totalAmount,
          orderType: isFirstOrder ? 'subscription' : 'renewal',
          pickupDate: orderPickupDate,
        });
      }
    } catch (emailError) {
      console.error(`[BILLING] Failed to send admin notification for order ${orderNumber}:`, emailError);
    }

    return true;
  } catch (error: any) {
    // The card may already have been charged at this point, so this is the highest
    // priority failure state in the whole system. The retry is safe: nextChargeAt was
    // not advanced, the lock is released by the caller's finally, and the idempotency
    // key makes Stripe return the SAME PaymentIntent rather than charging again.
    console.error(
      `[BILLING] 🚨 FAILED TO FINALIZE a charge for PaymentIntent ${paymentIntentId}. ` +
        `The customer may have been charged WITHOUT an order being created. ` +
        `It will be retried on the next billing run.`,
      error
    );
    return false;
  }
}

/**
 * Process retail subscription billing
 */
async function processRetailSubscriptionBilling(subscription: any, items: any[]) {
  if (!stripe) {
    console.error('[BILLING] Stripe not configured');
    return false;
  }

  // Calculate amounts from retail products
  const TAX_RATE = 0.1035;
  let subtotal = 0;
  
  for (const item of items) {
    if (!item.retailProduct) continue;
    subtotal += resolveUnitPrice(item) * item.quantity;
  }

  const taxAmount = subtotal * TAX_RATE;
  const totalAmount = subtotal + taxAmount;
  
  const amountInCents = Math.round(totalAmount * 100);

  // Derived from the BILLING PERIOD, never from Date.now(): if the response to a
  // charge is lost (timeout/5xx/process restart), the retry presents the same key
  // and Stripe returns the original PaymentIntent instead of charging again.
  // Note billing also runs on every server start, so restarts are a real retry path.
  const idempotencyKey = `retailsub_${subscription.id}_${
    subscription.nextChargeAt instanceof Date
      ? subscription.nextChargeAt.toISOString()
      : String(subscription.nextChargeAt)
  }`;

  // Migrated subscriptions start with no Stripe ids on the row: the customer record
  // appears when they first open the billing portal (saved on the USER), and the card
  // they add lives on that customer. Resolve both here and remember them on the
  // subscription so this lookup runs once. No card yet -> throw the same shape as a
  // decline, so the existing dunning email + 2/4/7-day retry backoff take over.
  if (!subscription.stripeCustomerId && subscription.userId) {
    const [owner] = await db.select().from(users).where(eq(users.id, subscription.userId)).limit(1);
    if (owner?.stripeCustomerId) subscription.stripeCustomerId = owner.stripeCustomerId;
  }
  if (subscription.stripeCustomerId) {
    try {
      const cust: any = await stripe.customers.retrieve(subscription.stripeCustomerId);
      let currentDefault = cust?.invoice_settings?.default_payment_method ?? null;
      if (currentDefault && typeof currentDefault !== 'string') currentDefault = currentDefault.id;
      if (!currentDefault && !subscription.stripePaymentMethodId) {
        // No type filter: portal-saved cards often arrive as type 'link', and ACH
        // would be us_bank_account — any of them can carry an off-session charge.
        const pms = await stripe.paymentMethods.list({ customer: subscription.stripeCustomerId, limit: 10 });
        currentDefault = pms.data.find((pm) => pm.card || pm.link || pm.us_bank_account)?.id ?? null;
      }
      // The customer's CURRENT default wins over the card stored at signup: a
      // replaced card updates the Stripe default, but the subscription kept
      // explicitly charging the old id forever (declining after expiry even
      // though a good card was on file).
      if (currentDefault && currentDefault !== subscription.stripePaymentMethodId) {
        console.log(`[BILLING] Subscription ${subscription.id} switching to the customer's current card ${currentDefault} (was ${subscription.stripePaymentMethodId ?? 'none'})`);
        subscription.stripePaymentMethodId = currentDefault;
      }
    } catch (e: any) {
      console.warn(`[BILLING] Payment-method lookup failed for ${subscription.id}: ${e.message}`);
    }
  }
  if (subscription.stripeCustomerId || subscription.stripePaymentMethodId) {
    await db.update(retailSubscriptions)
      .set({
        ...(subscription.stripeCustomerId ? { stripeCustomerId: subscription.stripeCustomerId } : {}),
        ...(subscription.stripePaymentMethodId ? { stripePaymentMethodId: subscription.stripePaymentMethodId } : {}),
      })
      .where(eq(retailSubscriptions.id, subscription.id));
  }

  try {
    if (!subscription.stripeCustomerId || !subscription.stripePaymentMethodId) {
      const err: any = new Error('No payment method on file — the customer needs to add a card in My Account');
      err.type = 'StripeCardError';
      err.code = 'no_payment_method';
      throw err;
    }

    // Create PaymentIntent
    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountInCents,
      currency: 'usd',
      customer: subscription.stripeCustomerId,
      payment_method: subscription.stripePaymentMethodId,
      off_session: true,
      confirm: true,
      metadata: {
        retailSubscriptionId: subscription.id,
        type: 'retail_subscription_renewal',
        subtotal: subtotal.toFixed(2),
        taxAmount: taxAmount.toFixed(2),
        totalAmount: totalAmount.toFixed(2),
      },
    }, { idempotencyKey });

    // Handle payment states
    if (paymentIntent.status === 'succeeded') {
      return await finalizeRetailSubscriptionCharge(paymentIntent.id);
    } else if (paymentIntent.status === 'requires_action') {
      await db
        .update(retailSubscriptions)
        .set({
          billingStatus: 'awaiting_auth',
          lastPaymentIntentId: paymentIntent.id,
          processingLock: false,
        })
        .where(eq(retailSubscriptions.id, subscription.id));

      console.warn(`[BILLING] ⚠️ Customer authentication required for retail subscription ${subscription.id}`);
      return false;
    } else if (paymentIntent.status === 'processing') {
      await db
        .update(retailSubscriptions)
        .set({
          billingStatus: 'awaiting_confirmation',
          lastPaymentIntentId: paymentIntent.id,
          processingLock: false,
        })
        .where(eq(retailSubscriptions.id, subscription.id));

      return false;
    } else {
      await db
        .update(retailSubscriptions)
        .set({
          lastPaymentIntentId: paymentIntent.id,
          processingLock: false,
        })
        .where(eq(retailSubscriptions.id, subscription.id));
      
      return false;
    }
  } catch (error: any) {
    console.error(`[BILLING] Failed to charge retail subscription ${subscription.id}:`, error.message);

    const newRetryCount = subscription.retryCount + 1;
    const exhausted = newRetryCount >= MAX_RETRY_ATTEMPTS;

    // A StripeCardError is a DEFINITIVE decline — Stripe processed the request and
    // refused it, so no money moved. So is Stripe refusing the saved card itself
    // (StripeInvalidRequestError about the PaymentMethod: detached, or never
    // attached to the customer — Kirk Miller, 2026-10-12): no charge was made,
    // and retrying the same card can never succeed. Backing off mints a new
    // idempotency key, so once the customer saves a new card the next attempt
    // picks it up (the default-card lookup above) instead of replaying the
    // refused request. Anything else (timeout, connection reset, 5xx) is
    // AMBIGUOUS: the charge may well have succeeded and we simply lost the reply.
    const cardUnusable = error?.type === 'StripeInvalidRequestError' && /payment ?method/i.test(error?.message ?? '');
    const isDefiniteDecline = error?.type === 'StripeCardError' || cardUnusable;
    // The customer gets a sentence about what happened, written to them. What to do
    // about it is the email's own steps. Stripe's wording is passed on only for a
    // decline, which Stripe writes for the cardholder ("Your card was declined.");
    // its other errors are about our request, and the no-card message thrown above
    // is written for staff (owner, 2026-12-01).
    const customerCause: 'no-card' | 'card' | 'our-side' = error?.code === 'no_payment_method'
      ? 'no-card'
      : (cardUnusable || error?.type === 'StripeCardError') ? 'card' : 'our-side';
    const customerReason = customerCause === 'no-card'
      ? "We don't have a card on file for your subscription."
      : cardUnusable
        ? 'The card we have on file can no longer be charged.'
        : customerCause === 'card'
          ? (error?.message || 'Your card was declined.')
          : 'Something went wrong on our side, not with your card.';

    // Only back off for definite declines. The idempotency key is derived from
    // nextChargeAt, so moving that date mints a NEW key — which is correct for a
    // fresh attempt after a decline, but would DOUBLE-CHARGE on an ambiguous
    // failure. Leaving the date untouched makes the next run reuse the same key,
    // and Stripe returns the original PaymentIntent instead of charging again.
    let retryAt: Date | undefined;
    if (isDefiniteDecline && !exhausted) {
      const backoffDays = Math.min(2 ** newRetryCount, 7); // 2, 4, then 7 days
      retryAt = new Date();
      retryAt.setDate(retryAt.getDate() + backoffDays);
      console.log(`[BILLING] Card declined for ${subscription.id} — retry ${newRetryCount}/${MAX_RETRY_ATTEMPTS} scheduled in ${backoffDays} day(s)`);
    } else if (!isDefiniteDecline) {
      console.warn(`[BILLING] ⚠️ Ambiguous failure for ${subscription.id} (${error?.type ?? 'unknown'}) — keeping nextChargeAt so the retry reuses the same idempotency key and cannot double-charge`);
    }

    await db
      .update(retailSubscriptions)
      .set({
        retryCount: newRetryCount,
        billingStatus: exhausted ? 'retrying' : 'active',
        lastPaymentIntentId: error.payment_intent?.id || null,
        processingLock: false,
        processingLockedAt: null,
        status: exhausted ? 'paused' : subscription.status,
        ...(retryAt ? { nextChargeAt: retryAt } : {}),
      })
      .where(eq(retailSubscriptions.id, subscription.id));

    // Tell someone. These templates already existed but were never wired up, so a
    // customer's card could fail three times and the subscription pause itself,
    // with nobody — customer or owner — ever being told.
    try {
      const subscriptionItems = items
        .filter((i) => i.retailProduct)
        .map((i) => ({
          productName: i.retailProduct!.productName || i.retailProduct!.unitDescription || 'Kombucha',
          quantity: i.quantity,
        }));

      if (subscription.customerEmail) {
        await sendPaymentFailureEmail({
          customerEmail: subscription.customerEmail,
          customerName: subscription.customerName || 'there',
          subscriptionItems,
          amount: totalAmount,
          errorMessage: customerReason,
          // Straight to the subscription: its card sits under Subscriptions.
          accountUrl: `${getBaseUrl()}/my-account?tab=subscriptions`,
          // Set only for a decline that still has tries left; anything else that
          // is not paused is tried again at the next daily run.
          retryOn: retryAt ?? null,
          paused: exhausted,
          cause: customerCause,
        });
      }

      await sendStaffPaymentFailureNotification({
        customerEmail: subscription.customerEmail || '(unknown)',
        customerName: subscription.customerName || '(unknown)',
        subscriptionItems,
        amount: totalAmount,
        errorMessage: `${error?.message || 'Payment failed'} (attempt ${newRetryCount}/${MAX_RETRY_ATTEMPTS}${exhausted ? ' — SUBSCRIPTION PAUSED' : ''})`,
      });
    } catch (emailError) {
      console.error(`[BILLING] Failed to send payment-failure notification for ${subscription.id}:`, emailError);
    }

    if (exhausted) {
      console.error(`[BILLING] 🚨 Retail subscription ${subscription.id} PAUSED after ${MAX_RETRY_ATTEMPTS} failed attempts — needs staff action to resume (POST /api/retail-subscriptions/:id/reset-billing)`);
    }

    return false;
  }
}

/**
 * Settle every earlier payment attempt on a subscription before a fresh charge
 * (reviewer, 2026-10-15: "Staff Retry can charge a customer twice"). A staff
 * retry mints a new idempotency key, so anything still open from the last
 * attempt would be charged on top of: a PaymentIntent still `processing` with
 * Stripe, one waiting on the customer's authentication, or one that succeeded
 * while our reply was lost and that no webhook has finalized yet (staging has
 * no webhooks at all). So, for every PaymentIntent of this subscription Stripe
 * still knows about -- the last one recorded, plus any created for it since the
 * unresolved billing cycle began (its nextChargeAt; a failure never moves that
 * past the attempt) or in the last PRIOR_ATTEMPT_WINDOW_DAYS, whichever reaches
 * further back, because a lost reply records no id and a retry may come months
 * later (review, 2026-10-16):
 *   succeeded, no order yet   finalize it; that IS the charge, nothing new is made
 *   processing / on hold      refuse; it settles on its own
 *   open, not confirmed       cancel it, so it can never complete behind a new one
 *   canceled, or booked       nothing open
 * Any doubt -- Stripe unreachable, a cancel that didn't take -- refuses too: an
 * unknown outcome is not a safe one to charge over.
 */
const PRIOR_ATTEMPT_WINDOW_DAYS = 30;
/** More PaymentIntents than this in the window and the check can't vouch for them all. */
const PRIOR_ATTEMPT_LIST_CAP = 500;

type PriorAttempts =
  | { outcome: 'clear' }
  | { outcome: 'finalized'; paymentIntentId: string }
  | { outcome: 'blocked'; message: string };

const describeIntent = (pi: Stripe.PaymentIntent) =>
  `$${(pi.amount / 100).toFixed(2)} payment from ${new Date(pi.created * 1000).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' })}`;

async function settleOnePriorAttempt(pi: Stripe.PaymentIntent): Promise<PriorAttempts | null> {
  switch (pi.status) {
    case 'succeeded': {
      const [order] = await db
        .select({ id: retailOrders.id })
        .from(retailOrders)
        .where(eq(retailOrders.stripePaymentIntentId, pi.id))
        .limit(1);
      if (order) return null; // paid and booked: nothing open
      console.warn(`[BILLING] ${pi.id} (${describeIntent(pi)}) succeeded but has no order — finalizing it instead of charging again`);
      return (await finalizeRetailSubscriptionCharge(pi.id))
        ? { outcome: 'finalized', paymentIntentId: pi.id }
        : { outcome: 'blocked', message: `A ${describeIntent(pi)} already went through, but its order couldn't be created — see the server log before charging again.` };
    }
    case 'processing':
    case 'requires_capture':
      return {
        outcome: 'blocked',
        message: `A ${describeIntent(pi)} is still ${pi.status === 'processing' ? 'processing' : 'on hold'} with Stripe. It settles on its own; retry after it does, if it fails.`,
      };
    case 'requires_payment_method':
    case 'requires_confirmation':
    case 'requires_action': {
      // No money has moved, and nothing in this app will ever confirm it — but
      // Stripe would still take a confirmation. Cancel it so it can't.
      try {
        await stripe!.paymentIntents.cancel(pi.id);
        console.log(`[BILLING] Canceled open ${pi.id} (${pi.status}, ${describeIntent(pi)}) ahead of a fresh charge`);
        return null;
      } catch (cancelError: any) {
        // It moved on while we looked: where did it land?
        const now = await stripe!.paymentIntents.retrieve(pi.id);
        if (now.status === 'canceled') return null;
        if (now.status === 'succeeded' || now.status === 'processing' || now.status === 'requires_capture') return settleOnePriorAttempt(now);
        return { outcome: 'blocked', message: `An earlier ${describeIntent(pi)} is still open with Stripe (${now.status}) and couldn't be canceled: ${cancelError?.message ?? 'unknown error'}` };
      }
    }
    default: // canceled
      return null;
  }
}

async function settlePriorAttempts(sub: { id: string; stripeCustomerId: string | null; lastPaymentIntentId: string | null; nextChargeAt: Date | null }): Promise<PriorAttempts> {
  if (!stripe) return { outcome: 'blocked', message: "Billing isn't configured" };
  const candidates = new Map<string, Stripe.PaymentIntent>();
  try {
    if (sub.lastPaymentIntentId) {
      try {
        candidates.set(sub.lastPaymentIntentId, await stripe.paymentIntents.retrieve(sub.lastPaymentIntentId));
      } catch (e: any) {
        // An id these keys don't know (a live id on staging's test keys) can't be charged here either.
        if (e?.code !== 'resource_missing') throw e;
      }
    }
    if (sub.stripeCustomerId) {
      // From a day before the unresolved cycle's charge date, or 30 days back,
      // whichever is earlier: an attempt for a cycle is never created before its
      // charge date, and the 30 days catch a stray attempt from a cycle since moved.
      const windowStart = Date.now() - PRIOR_ATTEMPT_WINDOW_DAYS * 86400_000;
      const cycleAt = sub.nextChargeAt ? new Date(sub.nextChargeAt).getTime() : NaN;
      const cycleStart = Number.isFinite(cycleAt) ? cycleAt - 86400_000 : windowStart;
      const since = Math.floor(Math.min(windowStart, cycleStart) / 1000);
      const recent = await stripe.paymentIntents
        .list({ customer: sub.stripeCustomerId, created: { gte: since }, limit: 100 })
        .autoPagingToArray({ limit: PRIOR_ATTEMPT_LIST_CAP });
      if (recent.length >= PRIOR_ATTEMPT_LIST_CAP) {
        return { outcome: 'blocked', message: 'Too many payment records to check this subscription against Stripe — look it over in the Stripe dashboard before charging again.' };
      }
      for (const pi of recent) candidates.set(pi.id, pi);
    }
  } catch (e: any) {
    console.error(`[BILLING] Couldn't check ${sub.id}'s earlier payment attempts with Stripe:`, e?.message ?? e);
    return { outcome: 'blocked', message: "Couldn't confirm with Stripe whether an earlier payment is still open — try again in a minute." };
  }
  // This subscription's only, oldest first: a charge that went through is
  // finalized before a later stray attempt is canceled.
  const ours = Array.from(candidates.values())
    .filter((pi) => pi.metadata?.retailSubscriptionId === sub.id)
    .sort((a, b) => a.created - b.created);
  for (const pi of ours) {
    try {
      const settled = await settleOnePriorAttempt(pi);
      if (settled) return settled;
    } catch (e: any) {
      console.error(`[BILLING] Couldn't settle ${pi.id} for ${sub.id}:`, e?.message ?? e);
      return { outcome: 'blocked', message: `Couldn't settle an earlier ${describeIntent(pi)} with Stripe — try again in a minute.` };
    }
  }
  return { outcome: 'clear' };
}

/**
 * A charge on this subscription failed and is still the one to retry. A failed
 * attempt still counting toward the pause leaves billingStatus 'active' with
 * retryCount > 0; staff may retry those too (owner, 2026-10-12).
 */
const hasFailedCharge = (sub: { billingStatus: string; retryCount: number }, byStaff: boolean) =>
  ['retrying', 'payment_failed', 'awaiting_auth'].includes(sub.billingStatus) || (byStaff && sub.retryCount > 0);

/**
 * An immediate retry after a failed payment ("I fixed my card, charge it now"),
 * asked for by the customer on My Account or by staff. It is a FRESH attempt
 * with a new idempotency key, made safe against double-charges by what comes
 * first: the processing lock, settlePriorAttempts() settling whatever earlier
 * attempts left open (or refusing), and one compare-and-set claim of the cycle.
 * retryCount is deliberately kept — repeated failed retries still march toward
 * the pause. The two callers differ only in which subscriptions they may retry
 * (hasFailedCharge) and in the words of the reply.
 */
export async function chargeSubscriptionNow(subscriptionId: string, options: { byStaff?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
  if (!stripe) return { ok: false, message: "Billing isn't configured" };
  const [sub] = await db.select().from(retailSubscriptions).where(eq(retailSubscriptions.id, subscriptionId));
  if (!sub) return { ok: false, message: 'Subscription not found' };
  if (sub.status === 'cancelled') return { ok: false, message: 'This subscription is cancelled' };
  if (!hasFailedCharge(sub, !!options.byStaff)) {
    return { ok: false, message: 'There is no failed payment to retry on this subscription' };
  }
  const lock = await db.update(retailSubscriptions)
    .set({ processingLock: true, processingLockedAt: new Date() })
    .where(and(eq(retailSubscriptions.id, subscriptionId), eq(retailSubscriptions.processingLock, false)))
    .returning({ id: retailSubscriptions.id });
  if (lock.length === 0) return { ok: false, message: 'A payment attempt is already in progress — check back in a minute' };
  const who = options.byStaff ? 'Staff' : 'Customer';
  try {
    // The row as it is now that this attempt holds the lock. The webhook's
    // finalize does not wait for this lock: it may have booked the failed payment
    // since the read above, and then there is nothing left to retry — a fresh
    // charge now would bill the next cycle on top (review, 2026-10-16).
    const [current] = await db.select().from(retailSubscriptions).where(eq(retailSubscriptions.id, subscriptionId));
    if (!current || current.status === 'cancelled') return { ok: false, message: 'This subscription is cancelled' };
    if (!hasFailedCharge(current, !!options.byStaff)) {
      console.log(`[BILLING] ${who}-initiated retry for ${subscriptionId}: nothing left to retry (billing ${current.billingStatus}, retries ${current.retryCount})`);
      return {
        ok: false,
        message: current.billingStatus === 'awaiting_confirmation'
          ? 'That payment is still processing with Stripe — there is nothing to retry yet.'
          : 'That payment has since gone through — there is nothing to retry.',
      };
    }
    // Nothing fresh starts over an earlier attempt that is still open.
    const prior = await settlePriorAttempts(current);
    if (prior.outcome === 'finalized') {
      // Finalizing booked the order and reset the retries, but it lifts only a
      // 'pending' signup: a subscription paused by exhausted retries would stay
      // paused with nothing wrong any more. The retry's point was to get it
      // billing again, so lift the pause as a fresh charge would have (review, 2026-10-16).
      await db.update(retailSubscriptions)
        .set({ status: 'active', billingStatus: 'active' })
        .where(and(eq(retailSubscriptions.id, subscriptionId), ne(retailSubscriptions.status, 'cancelled')));
      console.log(`[BILLING] ${who}-initiated retry for ${subscriptionId}: ${prior.paymentIntentId} had already succeeded — finalized it, nothing new charged`);
      return {
        ok: true,
        message: options.byStaff
          ? 'The earlier charge had already gone through — its order is created and the schedule moved on. Nothing new was charged.'
          : 'That payment had already gone through — your next case is on the schedule.',
      };
    }
    if (prior.outcome === 'blocked') {
      console.warn(`[BILLING] ${who}-initiated retry for ${subscriptionId} refused: ${prior.message}`);
      return { ok: false, message: prior.message };
    }
    const items = await db
      .select({
        id: retailSubscriptionItems.id,
        subscriptionId: retailSubscriptionItems.subscriptionId,
        retailProductId: retailSubscriptionItems.retailProductId,
        selectedFlavorId: retailSubscriptionItems.selectedFlavorId,
        quantity: retailSubscriptionItems.quantity,
        unitPriceAtSignup: retailSubscriptionItems.unitPriceAtSignup,
        notes: retailSubscriptionItems.notes,
        retailProduct: retailProducts,
      })
      .from(retailSubscriptionItems)
      .leftJoin(retailProducts, eq(retailSubscriptionItems.retailProductId, retailProducts.id))
      .where(eq(retailSubscriptionItems.subscriptionId, subscriptionId));
    if (items.length === 0) return { ok: false, message: 'This subscription has no items' };
    // Claim the failed cycle in ONE compare-and-set against the row as read under
    // the lock: back to active, so the charge and its bookkeeping run the normal
    // path, and re-keyed to now. A retry asks for a NEW attempt: the last
    // attempt's key carries Stripe's refusal (a detached card, a decline), and
    // re-presenting it replays that refusal even after the customer saved a new
    // card. A new key can't double an open attempt — settlePriorAttempts above
    // finalized or canceled every earlier one, or refused to get this far — and
    // it can't double a cycle the webhook booked while that ran: finalizing
    // moves nextChargeAt and resets the retries, so the row no longer matches,
    // nothing is claimed, and no key is minted. What remains is the moment
    // between this claim and Stripe accepting the charge.
    //
    // The customer's own retry is re-keyed too (owner, 2026-12-01). It used to
    // keep nextChargeAt, and with it the key of the request Stripe had just
    // refused: with a new card Stripe rejected the changed request ("Keys for
    // idempotent requests can only be used with the same parameters"), with the
    // same card it replayed the stored decline, and "Try payment again" could
    // not succeed for about a day. Everything above that makes a new key safe
    // is the same whoever asks: the processing lock, the settling of earlier
    // attempts, and this compare-and-set.
    const nextChargeAt = new Date();
    const claimed = await db.update(retailSubscriptions)
      .set({ status: 'active', billingStatus: 'active', nextChargeAt })
      .where(and(
        eq(retailSubscriptions.id, subscriptionId),
        eq(retailSubscriptions.processingLock, true),
        eq(retailSubscriptions.status, current.status),
        eq(retailSubscriptions.billingStatus, current.billingStatus),
        eq(retailSubscriptions.retryCount, current.retryCount),
        current.nextChargeAt ? eq(retailSubscriptions.nextChargeAt, current.nextChargeAt) : isNull(retailSubscriptions.nextChargeAt),
        current.lastPaymentIntentId
          ? eq(retailSubscriptions.lastPaymentIntentId, current.lastPaymentIntentId)
          : isNull(retailSubscriptions.lastPaymentIntentId),
      ))
      .returning({ id: retailSubscriptions.id });
    if (claimed.length === 0) {
      console.warn(`[BILLING] ${who}-initiated retry for ${subscriptionId} refused: the subscription changed while its earlier attempts were being checked`);
      return { ok: false, message: 'This subscription changed while the earlier payment was being checked — a payment may have just gone through. Look at it again before charging.' };
    }
    console.log(`[BILLING] ${who}-initiated retry for ${subscriptionId}`);
    const ok = await processRetailSubscriptionBilling({ ...current, status: 'active', billingStatus: 'active', nextChargeAt }, items);
    return ok
      ? { ok: true, message: options.byStaff ? 'Charged — the order is created and the schedule moved on.' : 'Payment went through — your next case is on the schedule.' }
      : { ok: false, message: options.byStaff ? "The charge didn't go through — the failure email says why." : "The charge didn't go through — double-check your payment method and try again." };
  } finally {
    await db.update(retailSubscriptions)
      .set({ processingLock: false, processingLockedAt: null })
      .where(eq(retailSubscriptions.id, subscriptionId));
  }
}

export async function runDailyBilling() {
  console.log('[BILLING] Starting daily billing process...');

  try {
    const now = new Date();

    // Reclaim stale locks BEFORE selecting work. A lock is only meant to last for the
    // duration of one charge; anything older was stranded by a crash or a swallowed
    // error. Because the due-query excludes locked rows, a stranded lock silently
    // removes the subscription from billing forever — two were stuck this way for
    // five months before this reaper existed.
    const staleLockCutoff = new Date(now.getTime() - STALE_LOCK_MINUTES * 60 * 1000);
    const reclaimed = await db
      .update(retailSubscriptions)
      .set({ processingLock: false, processingLockedAt: null })
      .where(
        and(
          eq(retailSubscriptions.processingLock, true),
          or(
            isNull(retailSubscriptions.processingLockedAt),
            lt(retailSubscriptions.processingLockedAt, staleLockCutoff)
          )
        )
      )
      .returning({ id: retailSubscriptions.id, lockedAt: retailSubscriptions.processingLockedAt });

    if (reclaimed.length > 0) {
      console.warn(
        `[BILLING] ⚠️ Reclaimed ${reclaimed.length} stale processing lock(s) — these subscriptions were stuck and not billing: ${reclaimed
          .map((r) => r.id)
          .join(', ')}`
      );
    }

    // Find all retail subscriptions that are due for billing
    const dueRetailSubscriptions = await db
      .select()
      .from(retailSubscriptions)
      .where(
        and(
          eq(retailSubscriptions.billingType, 'local_managed'),
          eq(retailSubscriptions.status, 'active'),
          eq(retailSubscriptions.billingStatus, 'active'),
          lte(retailSubscriptions.nextChargeAt, now),
          eq(retailSubscriptions.processingLock, false)
        )
      );

    console.log(`[BILLING] Found ${dueRetailSubscriptions.length} subscriptions due for billing`);

    if (dueRetailSubscriptions.length === 0) {
      console.log('[BILLING] No subscriptions to process');
      return;
    }

    // Per-run tallies so a silent failure is visible in the summary below.
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;

    // Process each retail subscription
    for (const subscription of dueRetailSubscriptions) {
      // Tracked so the `finally` only releases a lock this iteration actually took.
      let lockAcquired = false;
      try {
        // Atomically acquire lock
        const lockResult = await db
          .update(retailSubscriptions)
          .set({ processingLock: true, processingLockedAt: new Date() })
          .where(
            and(
              eq(retailSubscriptions.id, subscription.id),
              eq(retailSubscriptions.processingLock, false),
              eq(retailSubscriptions.status, 'active'),
              eq(retailSubscriptions.billingStatus, 'active'),
              lte(retailSubscriptions.nextChargeAt, now)
            )
          )
          .returning({ id: retailSubscriptions.id });

        if (lockResult.length === 0) {
          console.log(`[BILLING] Retail subscription ${subscription.id} already being processed, skipping`);
          skipped++;
          continue;
        }
        lockAcquired = true;

        // Get subscription items with retail products
        const items = await db
          .select({
            id: retailSubscriptionItems.id,
            subscriptionId: retailSubscriptionItems.subscriptionId,
            retailProductId: retailSubscriptionItems.retailProductId,
            selectedFlavorId: retailSubscriptionItems.selectedFlavorId,
            quantity: retailSubscriptionItems.quantity,
            // The price agreed at signup MUST ride along: resolveUnitPrice prefers
            // it, but this select used to omit it, so every renewal silently
            // re-priced at the current catalog — a catalog price change changed
            // what customers were charged mid-subscription.
            unitPriceAtSignup: retailSubscriptionItems.unitPriceAtSignup,
            notes: retailSubscriptionItems.notes,
            retailProduct: retailProducts,
          })
          .from(retailSubscriptionItems)
          .leftJoin(retailProducts, eq(retailSubscriptionItems.retailProductId, retailProducts.id))
          .where(eq(retailSubscriptionItems.subscriptionId, subscription.id));

        if (items.length === 0) {
          console.warn(`[BILLING] Retail subscription ${subscription.id} has no items, skipping`);
          skipped++;
          continue;
        }

        // Process the billing
        const ok = await processRetailSubscriptionBilling(subscription, items);
        if (ok) succeeded++;
        else failed++;
      } catch (error) {
        failed++;
        console.error(`[BILLING] Error processing retail subscription ${subscription.id}:`, error);
      } finally {
        // ALWAYS release the lock. Previously a swallowed error inside
        // finalizeRetailSubscriptionCharge left processingLock=true forever, and the
        // due-subscription query excludes locked rows — so the subscription silently
        // stopped billing with no alert. (Two live subscriptions were stranded this
        // way since February.) Releasing is safe: the success path already sets it
        // false, and re-setting false is a no-op.
        if (lockAcquired) {
          try {
            await db
              .update(retailSubscriptions)
              .set({ processingLock: false, processingLockedAt: null })
              .where(eq(retailSubscriptions.id, subscription.id));
          } catch (releaseError) {
            console.error(`[BILLING] ⚠️ FAILED TO RELEASE LOCK for ${subscription.id} — it will not bill again until cleared:`, releaseError);
          }
        }
      }
    }

    // Single summary line per run. Previously every outcome was buried in per-item
    // logs, so a run where everything failed looked identical to a quiet one — the
    // owner's only signal was noticing orders had stopped appearing.
    const summary = `[BILLING] Run summary — due: ${dueRetailSubscriptions.length}, charged: ${succeeded}, failed: ${failed}, skipped: ${skipped}, stale locks reclaimed: ${reclaimed.length}`;
    if (failed > 0 || reclaimed.length > 0) {
      console.warn(`${summary}  ⚠️ NEEDS ATTENTION`);
    } else {
      console.log(summary);
    }
    // A run that charged nobody is not an event worth a line every morning;
    // a run with failures is an alert.
    if (dueRetailSubscriptions.length > 0) {
      void recordEvent({
        severity: failed > 0 ? 'alert' : 'info',
        kind: 'billing.run',
        message: `Subscription billing: ${succeeded} charged, ${failed} failed, ${skipped} skipped of ${dueRetailSubscriptions.length} due${reclaimed.length ? `, ${reclaimed.length} stale lock(s) reclaimed` : ''}`,
        detail: { due: dueRetailSubscriptions.length, charged: succeeded, failed, skipped, reclaimed: reclaimed.length },
      });
    }

    console.log('[BILLING] Daily billing process completed');
  } catch (error: any) {
    console.error('[BILLING] 🚨 Fatal error in daily billing process — NO subscriptions were billed this run:', error);
    void recordEvent({ severity: 'alert', kind: 'billing.fatal', message: `Daily billing did not run: ${error?.message ?? error}` });
  }
}

/**
 * Send billing reminder emails to subscribers whose billing is due in 2 days
 * Uses UTC timestamps consistently via millisecond arithmetic to avoid timezone issues
 */
export async function sendBillingReminders() {
  console.log('[BILLING REMINDERS] Checking for subscriptions due in ~2 days...');

  try {
    const nowMs = Date.now();
    const MS_PER_DAY = 24 * 60 * 60 * 1000;
    
    // Use millisecond arithmetic to avoid any timezone drift from date-fns
    // Subscriptions due between 48 and 72 hours from now (in UTC)
    const reminderWindowStart = new Date(nowMs + (2 * MS_PER_DAY)); // 48 hours from now
    const reminderWindowEnd = new Date(nowMs + (3 * MS_PER_DAY));   // 72 hours from now

    // Find active subscriptions that:
    // - Are locally managed
    // - Are active status
    // - Have active billing status  
    // - Are NOT locked for processing
    // - Have nextChargeAt within our reminder window
    const upcomingSubscriptions = await db
      .select()
      .from(retailSubscriptions)
      .where(
        and(
          eq(retailSubscriptions.billingType, 'local_managed'),
          eq(retailSubscriptions.status, 'active'),
          eq(retailSubscriptions.billingStatus, 'active'),
          eq(retailSubscriptions.processingLock, false),
          gte(retailSubscriptions.nextChargeAt, reminderWindowStart),
          lt(retailSubscriptions.nextChargeAt, reminderWindowEnd)
        )
      );

    console.log(`[BILLING REMINDERS] Found ${upcomingSubscriptions.length} subscriptions due in 2 days`);

    if (upcomingSubscriptions.length === 0) {
      console.log('[BILLING REMINDERS] No reminders to send');
      return;
    }

    const TAX_RATE = 0.1035;

    // Basic email validation regex
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    for (const subscription of upcomingSubscriptions) {
      try {
        // Validate customer email exists and is valid
        if (!subscription.customerEmail || typeof subscription.customerEmail !== 'string') {
          console.warn(`[BILLING REMINDERS] Subscription ${subscription.id} has no customer email, skipping`);
          continue;
        }
        
        if (!emailRegex.test(subscription.customerEmail)) {
          console.warn(`[BILLING REMINDERS] Subscription ${subscription.id} has invalid email format: ${subscription.customerEmail}, skipping`);
          continue;
        }

        // Get subscription items with product and flavor info
        const items = await db
          .select({
            id: retailSubscriptionItems.id,
            quantity: retailSubscriptionItems.quantity,
            selectedFlavorId: retailSubscriptionItems.selectedFlavorId,
            notes: retailSubscriptionItems.notes,
            retailProduct: retailProducts,
          })
          .from(retailSubscriptionItems)
          .leftJoin(retailProducts, eq(retailSubscriptionItems.retailProductId, retailProducts.id))
          .where(eq(retailSubscriptionItems.subscriptionId, subscription.id));

        if (items.length === 0) {
          console.warn(`[BILLING REMINDERS] Subscription ${subscription.id} has no items, skipping`);
          continue;
        }

        // Calculate estimated total
        let subtotal = 0;
        const subscriptionItems: Array<{ productName: string; quantity: number; price: string }> = [];

        for (const item of items) {
          if (!item.retailProduct) continue;
          
          const basePrice = parseFloat(item.retailProduct.price);
          const discount = item.retailProduct.subscriptionDiscount ? Number(item.retailProduct.subscriptionDiscount) : 0;
          const unitPrice = basePrice * (1 - discount / 100);
          const lineTotal = unitPrice * item.quantity;
          subtotal += lineTotal;

          // Get flavor name if it's a multi-flavor product. Split cases show their
          // two flavors from the packing note instead of a bare "Mixed".
          let productName = item.retailProduct.productName || item.retailProduct.unitType;
          if (/^Split: /.test(item.notes ?? '')) {
            productName = `${item.retailProduct.productName || item.retailProduct.unitType} - ${item.notes!.replace(/^Split: /, '')}`;
          } else if (item.selectedFlavorId) {
            const [flavor] = await db
              .select()
              .from(flavors)
              .where(eq(flavors.id, item.selectedFlavorId));
            if (flavor) {
              productName = `${item.retailProduct.productName || item.retailProduct.unitType} - ${flavor.name}`;
            }
          }

          subscriptionItems.push({
            productName,
            quantity: item.quantity,
            price: `$${unitPrice.toFixed(2)}`
          });
        }

        const taxAmount = subtotal * TAX_RATE;
        const estimatedTotal = subtotal + taxAmount;

        // Send the reminder email
        await sendBillingReminderEmail({
          customerEmail: subscription.customerEmail,
          customerName: subscription.customerName,
          billingDate: subscription.nextChargeAt!,
          subscriptionItems,
          estimatedTotal
        });

        console.log(`[BILLING REMINDERS] ✅ Sent reminder to ${subscription.customerEmail}`);
      } catch (error) {
        console.error(`[BILLING REMINDERS] Error sending reminder for subscription ${subscription.id}:`, error);
        // Continue with other subscriptions even if one fails
      }
    }

    console.log('[BILLING REMINDERS] Finished sending reminders');
  } catch (error) {
    console.error('[BILLING REMINDERS] Fatal error:', error);
  }
}

// Schedule daily billing at 4:00 AM Pacific Time
export function startBillingCron() {
  console.log('[BILLING] Scheduling daily billing cron job for 4:00 AM');
  console.log('[BILLING] Scheduling billing reminder cron job for 9:00 AM');
  
  // Run billing at 4:00 AM Pacific. The timezone MUST be pinned: nextChargeAt is
  // computed as Monday 04:00 Pacific, so an unpinned (UTC) schedule fires ~17h early
  // and sees charges as not-yet-due.
  cron.schedule('0 4 * * *', async () => {
    console.log('[BILLING] Cron triggered at 4:00 AM Pacific');
    await runDailyBilling();
  }, { timezone: PICKUP_POLICY.timezone });

  // Run billing reminders at 9:00 AM every day (2 days before billing)
  cron.schedule('0 9 * * *', async () => {
    console.log('[BILLING REMINDERS] Cron triggered at 9:00 AM Pacific');
    await sendBillingReminders();
  }, { timezone: PICKUP_POLICY.timezone });

  // Also run on startup to catch any missed billings
  setTimeout(async () => {
    console.log('[BILLING] Running initial billing check on startup');
    await runDailyBilling();
  }, 5000); // 5 second delay to let server fully initialize
}
