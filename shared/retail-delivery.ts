/**
 * A retail order that is driven to the customer instead of picked up (owner, 2026-12-22:
 * "i want to have the option to add retail orders to deliveries and add an address and
 * notes if necessary").
 *
 * An order is put on a delivery day from Deliveries & Routes. From then on it is one of
 * that day's stops: the route goes to it, Driver Mode shows it and marks it delivered,
 * the packet prints it. Taking it off the day makes it a pickup order again.
 *
 * Where it is kept. The order's own row holds all of it, in columns it already had:
 *
 * - fulfillment_method is 'delivery', next to 'pickup' and 'ship'. Everything that asks
 *   "does this order ship?" says no, so a delivery is packed and fulfilled like a pickup.
 * - The address is in the ship-to columns (ship_address1, ship_address2, ship_city,
 *   ship_state, ship_zip): where the order goes.
 * - The day is the order's scheduled day (pickup_date), as a pickup day or a ship day
 *   is, so the orders board and the customer's account file it under the right day.
 * - The rest of what a delivery needs is the record below, kept in shipping_quote. A
 *   shipped order keeps its carrier quote in that column and an order is never both, so
 *   whoever reads the column asks the fulfillment method first.
 *
 * Everything that reads or writes this goes through here and server/retail-deliveries.ts.
 */
import { formatInTimeZone } from "date-fns-tz";
import { PICKUP_POLICY } from "./pickup-policy";

export const RETAIL_DELIVERY = "delivery" as const;

/** What shipping_quote holds on a delivery order. */
export type RetailDeliveryRecord = {
  kind: "local_delivery";
  /** For the driver. Staff see it; the customer does not. */
  notes: string | null;
  /** Where the address is on the map, or null when it couldn't be placed. */
  latitude: number | null;
  longitude: number | null;
  geocodedAt: string | null;
  /**
   * The order's day before it was first put on a delivery day (null when it had none):
   * what taking it off deliveries gives back.
   */
  pickupDateBefore: string | null;
  addedByUserId: string | null;
  addedAt: string;
};

/** The delivery record in a shipping_quote value, or null when it holds something else. */
export function readDeliveryRecord(value: unknown): RetailDeliveryRecord | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<RetailDeliveryRecord>;
  if (v.kind !== "local_delivery") return null;
  const coordinate = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : null);
  const latitude = coordinate(v.latitude);
  const longitude = coordinate(v.longitude);
  const placed = latitude != null && longitude != null;
  return {
    kind: "local_delivery",
    notes: typeof v.notes === "string" && v.notes.trim() ? v.notes : null,
    latitude: placed ? latitude : null,
    longitude: placed ? longitude : null,
    geocodedAt: placed && typeof v.geocodedAt === "string" ? v.geocodedAt : null,
    pickupDateBefore: typeof v.pickupDateBefore === "string" ? v.pickupDateBefore : null,
    addedByUserId: typeof v.addedByUserId === "string" ? v.addedByUserId : null,
    addedAt: typeof v.addedAt === "string" ? v.addedAt : new Date(0).toISOString(),
  };
}

export type DeliveryAddress = {
  address1: string;
  address2: string | null;
  city: string;
  state: string;
  zip: string;
};

const part = (s: string | null | undefined) => (s ?? "").trim();

/** "1234 Market St, Apt 2, Seattle": the address as a stop shows it. */
export function deliveryAddressLine(a: Partial<DeliveryAddress>): string {
  return [part(a.address1), part(a.address2), part(a.city)].filter(Boolean).join(", ");
}

/** The whole address on one line, state and ZIP included: what a map search takes. */
export function deliveryAddressFull(a: Partial<DeliveryAddress>): string {
  const stateZip = [part(a.state), part(a.zip)].filter(Boolean).join(" ");
  return [part(a.address1), part(a.address2), part(a.city), stateZip].filter(Boolean).join(", ");
}

/** Do two addresses name the same place, as far as the map pin is concerned? */
export function sameDeliveryPlace(a: Partial<DeliveryAddress>, b: Partial<DeliveryAddress>): boolean {
  const key = (x: Partial<DeliveryAddress>) =>
    [x.address1, x.city, x.state, x.zip].map((s) => part(s).toLowerCase().replace(/\s+/g, " ")).join("|");
  return key(a) === key(b);
}

/**
 * The calendar day a retail order is set for, as YYYY-MM-DD. A delivery day is stored
 * the way a pickup day is now: midnight in Seattle on that day (pickupDayFromYMD). Older
 * pickup days were stored as midnight on the device that picked them, or as a bare date
 * (00:00 UTC). All of those are on the hour between 00:00 and 10:00 UTC of the day meant,
 * so such a value is read as its UTC date: read in Pacific time, a day picked in Arizona
 * is the evening before. Anything else carries a time of day and is read in Pacific
 * time. The sales export's rule (pickedDay in server/sales-export.ts).
 */
export function retailScheduledDay(pickupDate: Date | string | null | undefined): string | null {
  if (!pickupDate) return null;
  const at = new Date(pickupDate);
  if (Number.isNaN(at.getTime())) return null;
  const onTheHour = at.getUTCMinutes() === 0 && at.getUTCSeconds() === 0 && at.getUTCMilliseconds() === 0;
  return onTheHour && at.getUTCHours() <= 10
    ? at.toISOString().slice(0, 10)
    : formatInTimeZone(at, PICKUP_POLICY.timezone, "yyyy-MM-dd");
}

/** A YYYY-MM-DD day in words ("Wed, Dec 23"). Read at noon UTC, so no time zone moves it. */
export function dayInWords(ymd: string, pattern = "EEE, MMM d"): string {
  const at = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(at.getTime()) ? ymd : formatInTimeZone(at, "UTC", pattern);
}

/** The statuses an order can be put on a delivery day in: open, whatever its step. */
export const RETAIL_OPEN_STATUSES = ["pending", "ready_for_pickup", "packed"] as const;
export const isRetailOpen = (status: string) => (RETAIL_OPEN_STATUSES as readonly string[]).includes(status);

export type RetailDeliveryLine = { label: string; quantity: number };

/** One retail order on a delivery day, as the delivery pages and Driver Mode read it. */
export type RetailDelivery = DeliveryAddress & {
  /** The retail order's id. */
  id: string;
  orderNumber: string;
  /** The shop account it was placed from; null when it was placed without signing in. */
  userId: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string | null;
  /** YYYY-MM-DD. */
  day: string;
  status: string;
  delivered: boolean;
  addressLine: string;
  /** The driver's notes. */
  notes: string | null;
  /** The order's own notes. */
  orderNotes: string | null;
  latitude: number | null;
  longitude: number | null;
  total: number;
  /** Still to be collected: what the order owes less what has been paid. */
  due: number;
  isSubscriptionOrder: boolean;
  lines: RetailDeliveryLine[];
};

/** An open retail order that can be put on a delivery day, for the picker. */
export type RetailDeliveryCandidate = {
  id: string;
  orderNumber: string;
  userId: string | null;
  customerName: string;
  status: string;
  /** The day it is set for now (YYYY-MM-DD), if any. */
  scheduledDay: string | null;
  /** True when it is on a delivery day already (scheduledDay). */
  delivery: boolean;
  /** The driver's notes it has already. */
  notes: string | null;
  lines: RetailDeliveryLine[];
  /**
   * An address to start from: the order's own when it has one, else where this
   * customer's last delivery went, else the address on their account.
   */
  suggested: (DeliveryAddress & { from: "order" | "last_delivery" | "account" }) | null;
};

/** What saving a delivery answers with. */
export type RetailDeliverySaved = {
  delivery: RetailDelivery;
  /** False when the map service couldn't place the address: it is saved, but no route goes there yet. */
  placed: boolean;
  /** How many saved routes were cleared because the stop moved (another day, or another address). */
  routesCleared: number;
};
