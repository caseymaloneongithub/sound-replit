/**
 * Deleted wholesale orders, as the Deleted tab on Wholesale Orders reads them and as
 * server/wholesale-deleted-orders.ts sends them (owner, 2026-12-21). Admins only.
 * Times are ISO strings, calendar days are "YYYY-MM-DD" on the brewery's calendar.
 */

/**
 * The statuses at which a wholesale order's stock has left the shelf. Stock is taken when
 * an order is marked delivered (owner, 2026-08-31) and put back when it is walked back or
 * deleted; packaged is only staging.
 */
export const WHOLESALE_STOCK_OUT_STATUSES = ["delivered", "fulfilled"];

/** The status an order that had been delivered comes back at when deleting it put its stock back. */
export const WHOLESALE_STATUS_BEFORE_STOCK_LEAVES = "packaged";

/**
 * Whether an order with this status is still open work. The Orders Board carries every
 * open wholesale order on its active week, whatever the order's date
 * (storage.getWeeklyBoardOrders), so an order that is put back open is on the board again.
 */
export const isOpenWholesaleStatus = (status: string) => !["delivered", "fulfilled", "cancelled"].includes(status);

/** How a deleted order comes back if it is put back now. */
export type ComesBack = {
  /** The status it will have. */
  status: string;
  /**
   * It had been delivered, and deleting it put the stock it had taken back on the shelf.
   * Putting it back takes no stock, so `status` is the step before stock leaves, and
   * marking it delivered again takes the stock out.
   */
  stockWentBack: boolean;
  /**
   * Set when the overdue reminders would follow it again: its invoice was emailed, it is
   * unpaid with a due date, and the account has reminders on. `nextDay` is the day the next
   * reminder would be emailed to the customer, `atNextRun` that this is the very next run.
   */
  reminders: null | { dueDate: string; daysOverdue: number; nextDay: string; atNextRun: boolean };
};

export type DeletedWholesaleOrder = {
  id: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  locationName: string | null;
  fulfillmentMethod: string;
  orderDate: string;
  deliveryDate: string | null;
  totalAmount: string;
  poNumber: string | null;
  notes: string | null;
  /** The status it had when it was deleted. */
  status: string;
  /** "processing" is a bank payment that had been started and neither settled nor failed. */
  payment: "paid" | "processing" | "unpaid";
  paidAt: string | null;
  deletedAt: string;
  /** Who deleted it. Null when that was not recorded: it was deleted before deleters were kept. */
  deletedBy: string | null;
  lines: Array<{ id: string; name: string; quantity: number; unitPrice: string }>;
  /** Fees and credits on the invoice: with the lines they add up to the total. */
  adjustments: Array<{ id: string; label: string; amount: string }>;
  comesBack: ComesBack;
};

export type DeletedWholesaleOrders = {
  /** Newest deletion first. */
  orders: DeletedWholesaleOrder[];
  /**
   * False while the database has no column to keep the deleter in
   * (scripts/migrate-wholesale-order-deleted-by.sql has not been run): an order deleted
   * now records nobody.
   */
  deleterRecorded: boolean;
};

/** What putting an order back did. */
export type PutBackResult = {
  id: string;
  invoiceNumber: string;
  /** The status it had while deleted; `comesBack.status` is the one it has now. */
  statusWhenDeleted: string;
  payment: DeletedWholesaleOrder["payment"];
  comesBack: ComesBack;
};
