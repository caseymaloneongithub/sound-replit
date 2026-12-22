/**
 * The Keg Deposits tab on Retail Orders (owner, 2026-12-09: "Can you add a tab for keg
 * deposits here?"). Deposits still held come first, the longest out at the top;
 * returned ones follow, newest first. A keg coming back opens one dialog: the deposit
 * goes back to the card that paid the order, or is recorded as returned another way,
 * by a refund already made in Stripe once that has gone through, or in cash
 * (server/keg-deposits.ts). A staff login reads the tab without the button: returning a
 * deposit is money, an admin's (owner, 2026-12-10 and 2026-12-14).
 */
import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { formatInTimeZone } from "date-fns-tz";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { refundErrorToast } from "@/lib/refund-errors";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { RetailCustomerLink } from "@/components/customers/customer-link";

type KegDeposit = {
  orderId: string;
  orderNumber: string;
  /** The shop account the order was placed from, when there was one. */
  userId?: string | null;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  status: string;
  orderDate: string;
  pickupDate: string | null;
  fulfilledAt: string | null;
  depositAmount: string;
  paidByCard: boolean;
  kegs: Array<{ quantity: number; flavorName: string | null; unitDescription: string }>;
  kegCount: number;
  returnedAt: string | null;
  returnedBy: string | null;
  returnedHow: "card" | "stripe" | "other" | null;
  refundInProgress: boolean;
  /** A refund of this deposit to the card that Stripe accepted and failed afterwards. */
  cardRefundFailed: { amount: string; at: string } | null;
  outsideRefunds: Array<{ amount: string; at: string; status: string }>;
  /** The Stripe refunds that have gone through cover the deposit. */
  coveredInStripe: boolean;
};
type HandBackWay = "cash" | "stripe";
type DepositList = { deposits: KegDeposit[]; total: number };

const RETURNED_PAGE = 25;
const ZONE = PICKUP_POLICY.timezone;

const dollars = (n: string | number) => `$${Number(n).toFixed(2)}`;
const brewDay = (at: string | Date) => formatInTimeZone(new Date(at), ZONE, "yyyy-MM-dd");
/** "Sep 29", or "Sep 29, 2025" outside this year, on the brewery's calendar. */
function shortDate(at: string): string {
  const sameYear = brewDay(at).slice(0, 4) === brewDay(new Date()).slice(0, 4);
  return formatInTimeZone(new Date(at), ZONE, sameYear ? "MMM d" : "MMM d, yyyy");
}
/** Whole calendar days at the brewery from `at` to today. */
function daysSince(at: string): number {
  const utc = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((utc(brewDay(new Date())) - utc(brewDay(at))) / 86_400_000);
}
function daysOut(at: string): string {
  const n = daysSince(at);
  return n === 0 ? "Today" : `${n} ${n === 1 ? "day" : "days"} out`;
}
const kegWord = (n: number) => `${n} ${n === 1 ? "keg" : "kegs"}`;
function flavorsOf(d: KegDeposit): string {
  if (d.kegs.length === 0) return "Keg";
  return d.kegs.map((k) => `${k.quantity > 1 ? `${k.quantity} ` : ""}${k.flavorName ?? "Keg"}`).join(", ");
}
const pickedUp = (d: KegDeposit) => d.status === "fulfilled";
const invalidateRetailOrders = () =>
  queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("/api/retail/orders") });

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-2xl font-bold leading-none tabular-nums">{value}</div>
        <div className="text-xs text-muted-foreground mt-1">{label}</div>
      </CardContent>
    </Card>
  );
}

function CustomerCell({ d }: { d: KegDeposit }) {
  return (
    <TableCell>
      <div className="font-medium"><RetailCustomerLink userId={d.userId} email={d.customerEmail}>{d.customerName}</RetailCustomerLink></div>
      <div className="text-xs text-muted-foreground break-all">{d.customerEmail}</div>
      {d.customerPhone && <div className="text-xs text-muted-foreground whitespace-nowrap">{d.customerPhone}</div>}
    </TableCell>
  );
}

function KegsCell({ d }: { d: KegDeposit }) {
  return (
    <TableCell>
      <div>{flavorsOf(d)}</div>
      <div className="text-xs text-muted-foreground">{kegWord(d.kegCount || 1)}</div>
    </TableCell>
  );
}

/** When the kegs went out, or that they haven't yet: [main line, detail line]. */
function pickupLines(d: KegDeposit): [string, string | null] {
  if (pickedUp(d)) return d.fulfilledAt ? [shortDate(d.fulfilledAt), daysOut(d.fulfilledAt)] : ["Picked up", null];
  return ["Not yet", d.pickupDate ? `Pickup ${shortDate(d.pickupDate)}` : null];
}

/** What staff should know before returning it: a card refund that failed, a Stripe-dashboard refund, or one of the app's still going through. */
function DepositFlags({ d, className = "" }: { d: KegDeposit; className?: string }) {
  if (d.outsideRefunds.length === 0 && !d.refundInProgress && !d.cardRefundFailed) return null;
  return (
    <div className={className}>
      {d.cardRefundFailed && (
        <div className="text-xs text-red-700 dark:text-red-400" data-testid={`text-keg-card-refund-failed-${d.orderId}`}>
          Card refund failed {shortDate(d.cardRefundFailed.at)}
        </div>
      )}
      {d.outsideRefunds.map((r, i) => (
        <div key={i} className="text-xs text-amber-700 dark:text-amber-400">
          {r.status === "pending"
            ? `${dollars(r.amount)} Stripe refund started ${shortDate(r.at)}, not through yet`
            : `${dollars(r.amount)} refunded in Stripe ${shortDate(r.at)}`}
        </div>
      ))}
      {d.refundInProgress && <div className="text-xs text-muted-foreground">Refund going through</div>}
    </div>
  );
}

const howReturned = (d: KegDeposit) =>
  d.returnedHow === "card" ? "Refunded to card"
    : d.returnedHow !== "stripe" ? "Handed back another way"
      : d.coveredInStripe ? "Refunded in Stripe" : "Recorded as refunded in Stripe";
const stripeRefundPending = (d: KegDeposit) => d.outsideRefunds.some((r) => r.status === "pending");
/** A refund made in Stripe, as it stands: one still on its way hasn't reached the customer and can fail. */
const outsideRefundLine = (r: KegDeposit["outsideRefunds"][number]) =>
  r.status === "pending"
    ? `A ${dollars(r.amount)} refund started in Stripe on ${shortDate(r.at)} hasn't gone through yet`
    : `${dollars(r.amount)} was refunded on this order in Stripe on ${shortDate(r.at)}`;

/**
 * A deposit recorded as returned by a refund made in Stripe that the customer doesn't
 * have: the refund failed after it was recorded, or was recorded before it went through.
 * Not on a cancelled order: its cancellation refunded whatever Stripe still held.
 */
function StripeRefundShort({ d }: { d: KegDeposit }) {
  if (d.returnedHow !== "stripe" || d.coveredInStripe || d.status === "cancelled") return null;
  return (
    <div className="text-xs text-red-700 dark:text-red-400 whitespace-normal" data-testid={`text-keg-refund-short-${d.orderId}`}>
      {stripeRefundPending(d)
        ? "Its Stripe refund isn't through yet."
        : "Its Stripe refund failed. The customer hasn't had this deposit back."}
    </div>
  );
}

/** One deposit on a phone, where the table would push the button off screen. */
function PhoneRow({ d, children }: { d: KegDeposit; children: ReactNode }) {
  return (
    <li className="p-4 space-y-1.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium"><RetailCustomerLink userId={d.userId} email={d.customerEmail}>{d.customerName}</RetailCustomerLink></div>
          <div className="text-xs text-muted-foreground break-all">{d.customerEmail}</div>
          {d.customerPhone && <div className="text-xs text-muted-foreground">{d.customerPhone}</div>}
        </div>
        <div className="font-semibold tabular-nums shrink-0">{dollars(d.depositAmount)}</div>
      </div>
      <div className="text-sm">
        #{d.orderNumber} · {flavorsOf(d)} <span className="text-muted-foreground">({kegWord(d.kegCount || 1)})</span>
      </div>
      {children}
    </li>
  );
}

export function KegDepositsPanel({ canReturn }: { canReturn: boolean }) {
  const [returnedPage, setReturnedPage] = useState(1);
  const [returning, setReturning] = useState<KegDeposit | null>(null);

  const held = useQuery<DepositList>({ queryKey: ["/api/retail/orders/deposits?which=held"] });
  const returned = useQuery<DepositList>({
    queryKey: [`/api/retail/orders/deposits?which=returned&limit=${RETURNED_PAGE}&offset=${(returnedPage - 1) * RETURNED_PAGE}`],
  });

  if (held.isLoading) {
    return (
      <div className="flex items-center justify-center py-12 gap-2">
        <Loader2 className="w-6 h-6 animate-spin" />
        <span className="text-muted-foreground">Loading keg deposits...</span>
      </div>
    );
  }
  if (held.isError) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-muted-foreground">
          {apiErrorMessage(held.error, "Couldn't load the keg deposits.")}
        </CardContent>
      </Card>
    );
  }

  const heldList = held.data?.deposits ?? [];
  const out = heldList.filter(pickedUp);
  const kegsOut = out.reduce((n, d) => n + (d.kegCount || 1), 0);
  const heldTotal = heldList.reduce((s, d) => s + Number(d.depositAmount), 0);
  const firstOut = out.find((d) => d.fulfilledAt);
  const longest = firstOut ? daysSince(firstOut.fulfilledAt!) : null;
  const returnedList = returned.data?.deposits ?? [];
  const returnedPages = Math.max(1, Math.ceil((returned.data?.total ?? 0) / RETURNED_PAGE));
  const returnButton = (d: KegDeposit, where: "phone" | "table") => (
    <Button size="sm" variant="outline" className={where === "phone" ? "w-full" : ""} onClick={() => setReturning(d)} data-testid={`button-keg-returned-${where}-${d.orderId}`}>
      Keg returned
    </Button>
  );

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <StatCard label="Kegs out with customers" value={String(kegsOut)} />
        <StatCard label="Deposits held" value={dollars(heldTotal)} />
        <StatCard label="Out the longest" value={longest == null ? "None" : `${longest} ${longest === 1 ? "day" : "days"}`} />
      </div>

      <section className="space-y-3">
        <h3 className="font-semibold text-lg">Deposits held</h3>
        {!canReturn && heldList.length > 0 && (
          <p className="text-sm text-muted-foreground" data-testid="text-keg-return-admin">
            When a keg comes back, an admin returns its deposit.
          </p>
        )}
        {heldList.length === 0 ? (
          <Card>
            <CardContent className="py-10 text-center text-muted-foreground">No keg deposits are held right now.</CardContent>
          </Card>
        ) : (
          <Card>
            <ul className="divide-y sm:hidden">
              {heldList.map((d) => {
                const [when, detail] = pickupLines(d);
                const line = pickedUp(d) ? (d.fulfilledAt ? `Picked up ${when}` : "Picked up") : "Not picked up yet";
                return (
                  <PhoneRow key={d.orderId} d={d}>
                    <div className="text-sm text-muted-foreground">{detail ? `${line} · ${detail}` : line}</div>
                    <DepositFlags d={d} />
                    {canReturn && <div className="pt-1">{returnButton(d, "phone")}</div>}
                  </PhoneRow>
                );
              })}
            </ul>
            <div className="hidden sm:block overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Customer</TableHead>
                    <TableHead>Order</TableHead>
                    <TableHead>Kegs</TableHead>
                    <TableHead>Picked up</TableHead>
                    <TableHead className="text-right">Deposit</TableHead>
                    {canReturn && <TableHead className="text-right"><span className="sr-only">Return</span></TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {heldList.map((d) => {
                    const [when, detail] = pickupLines(d);
                    return (
                      <TableRow key={d.orderId} data-testid={`row-keg-deposit-${d.orderId}`}>
                        <CustomerCell d={d} />
                        <TableCell className="font-medium whitespace-nowrap">#{d.orderNumber}</TableCell>
                        <KegsCell d={d} />
                        <TableCell className="whitespace-nowrap">
                          <div>{when}</div>
                          {detail && <div className="text-xs text-muted-foreground">{detail}</div>}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="font-semibold tabular-nums">{dollars(d.depositAmount)}</div>
                          <DepositFlags d={d} className="whitespace-nowrap" />
                        </TableCell>
                        {canReturn && <TableCell className="text-right">{returnButton(d, "table")}</TableCell>}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </Card>
        )}
      </section>

      <section className="space-y-3">
        <h3 className="font-semibold text-lg">Returned</h3>
        {returned.isLoading ? (
          <div className="flex items-center gap-2 text-muted-foreground py-6"><Loader2 className="w-4 h-4 animate-spin" /> Loading...</div>
        ) : returnedList.length === 0 ? (
          <Card>
            <CardContent className="py-10 text-center text-muted-foreground">No deposits returned yet.</CardContent>
          </Card>
        ) : (
          <>
            <Card>
              <ul className="divide-y sm:hidden">
                {returnedList.map((d) => (
                  <PhoneRow key={d.orderId} d={d}>
                    <div className="text-sm text-muted-foreground">
                      Returned {shortDate(d.returnedAt!)}{d.returnedBy ? ` by ${d.returnedBy}` : ""} · {howReturned(d)}
                    </div>
                    <StripeRefundShort d={d} />
                  </PhoneRow>
                ))}
              </ul>
              <div className="hidden sm:block overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Customer</TableHead>
                      <TableHead>Order</TableHead>
                      <TableHead>Kegs</TableHead>
                      <TableHead>Returned</TableHead>
                      <TableHead className="text-right">Deposit</TableHead>
                      <TableHead>How</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {returnedList.map((d) => (
                      <TableRow key={d.orderId} data-testid={`row-keg-returned-${d.orderId}`}>
                        <CustomerCell d={d} />
                        <TableCell className="font-medium whitespace-nowrap">#{d.orderNumber}</TableCell>
                        <KegsCell d={d} />
                        <TableCell className="whitespace-nowrap">
                          <div>{shortDate(d.returnedAt!)}</div>
                          {d.returnedBy && <div className="text-xs text-muted-foreground">by {d.returnedBy}</div>}
                        </TableCell>
                        <TableCell className="text-right font-semibold tabular-nums">{dollars(d.depositAmount)}</TableCell>
                        <TableCell>
                          <div className="whitespace-nowrap">{howReturned(d)}</div>
                          <StripeRefundShort d={d} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </Card>
            {returnedPages > 1 && (
              <div className="flex items-center justify-end gap-2 text-sm">
                <Button size="sm" variant="outline" disabled={returnedPage <= 1} onClick={() => setReturnedPage((p) => p - 1)}>Newer</Button>
                <span className="text-muted-foreground tabular-nums">Page {returnedPage} of {returnedPages}</span>
                <Button size="sm" variant="outline" disabled={returnedPage >= returnedPages} onClick={() => setReturnedPage((p) => p + 1)}>Older</Button>
              </div>
            )}
          </>
        )}
      </section>

      {canReturn && <ReturnDepositDialog deposit={returning} onClose={() => setReturning(null)} />}
    </div>
  );
}

function ReturnDepositDialog({ deposit, onClose }: { deposit: KegDeposit | null; onClose: () => void }) {
  const { toast } = useToast();
  // Kept while the dialog closes, so its text doesn't blank out mid-animation.
  const [shown, setShown] = useState<KegDeposit | null>(null);
  if (deposit && deposit !== shown) setShown(deposit);
  const d = deposit ?? shown;

  const refund = useMutation({
    mutationFn: async (orderId: string) => apiRequest("POST", `/api/retail/orders/${orderId}/refund-deposit`),
    onSuccess: (res: any) => {
      invalidateRetailOrders();
      onClose();
      // The server may have finished an EARLIER refund that hadn't been recorded,
      // rather than this one: say which.
      toast({
        title: res?.reconciled ? `Earlier ${res.kind === "deposit" ? "deposit" : "overpayment"} refund completed` : "Deposit refunded",
        description: res?.message || `${dollars(res?.amount ?? 0)} went back to the card.`,
      });
    },
    onError: (e) => {
      invalidateRetailOrders();
      toast({ ...refundErrorToast(e), variant: "destructive" });
    },
  });
  // How it went back is kept: cash already handed over is left out of a later
  // cancellation's refund, and a Stripe refund counts only once it has gone through.
  const handedBack = useMutation({
    mutationFn: async ({ orderId, how }: { orderId: string; how: HandBackWay }) =>
      apiRequest("POST", `/api/retail/orders/${orderId}/deposit-handed-back`, { how }),
    onSuccess: (res: any) => {
      invalidateRetailOrders();
      onClose();
      toast({
        title: "Deposit recorded as returned",
        description: res?.how === "stripe"
          ? `${dollars(res?.amount ?? 0)} on #${res?.orderNumber ?? ""}, by the refund made in Stripe. Nothing more was refunded.`
          : `${dollars(res?.amount ?? 0)} on #${res?.orderNumber ?? ""}. No card was refunded.`,
      });
    },
    onError: (e) => {
      invalidateRetailOrders();
      toast({ title: "Couldn't record it", description: apiErrorMessage(e, "Couldn't record the deposit as returned."), variant: "destructive" });
    },
  });
  const busy = refund.isPending || handedBack.isPending;
  const recording = (how: HandBackWay) => handedBack.isPending && handedBack.variables?.how === how;

  return (
    <Dialog open={!!deposit} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-md">
        {d && (
          <>
            <DialogHeader>
              <DialogTitle>Return the deposit on #{d.orderNumber}</DialogTitle>
              <DialogDescription>
                {d.customerName}: {kegWord(d.kegCount || 1)}, {flavorsOf(d)}. Deposit {dollars(d.depositAmount)}.
              </DialogDescription>
            </DialogHeader>

            {d.cardRefundFailed && (
              <p className="text-sm rounded-md border border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-200 px-3 py-2" data-testid="text-keg-card-refund-failed">
                A {dollars(d.cardRefundFailed.amount)} refund of this deposit to the card failed on {shortDate(d.cardRefundFailed.at)}, so the customer hasn't had it back.
                {" "}Stripe may refuse another refund to that card: if it does, hand the deposit back another way and record that below.
              </p>
            )}

            {d.outsideRefunds.length > 0 && (
              <p className="text-sm rounded-md border border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 px-3 py-2" data-testid="text-keg-outside-refunds">
                {d.outsideRefunds.map(outsideRefundLine).join(". ")}.
                {" "}
                {d.coveredInStripe
                  ? "If that was this deposit, record it as refunded in Stripe rather than refunding it again."
                  : stripeRefundPending(d)
                    ? "If that is this deposit, don't refund it again. Wait until it has gone through, then record it here: it can still fail."
                    : "That is less than this deposit."}
              </p>
            )}

            {d.refundInProgress && (
              <p className="text-sm rounded-md border px-3 py-2 text-muted-foreground">
                An earlier refund on this order is still going through. Refund to card finishes that one first, and the deposit can be returned after it.
              </p>
            )}

            {d.paidByCard ? (
              <div className="space-y-4 text-sm">
                <div className="space-y-2">
                  <p>Goes back to the card that paid the order. The customer gets an email.</p>
                  <Button className="w-full" disabled={busy} onClick={() => refund.mutate(d.orderId)} data-testid="button-refund-keg-deposit">
                    {refund.isPending ? "Refunding..." : `Refund ${dollars(d.depositAmount)} to card`}
                  </Button>
                </div>
                {d.coveredInStripe && (
                  <div className="space-y-2 border-t pt-4">
                    <p className="text-muted-foreground">
                      Already refunded in Stripe? This records the deposit as returned by that refund and refunds nothing more.
                    </p>
                    <Button variant="outline" className="w-full" disabled={busy} onClick={() => handedBack.mutate({ orderId: d.orderId, how: "stripe" })} data-testid="button-deposit-refunded-in-stripe">
                      {recording("stripe") ? "Recording..." : "Record as refunded in Stripe"}
                    </Button>
                  </div>
                )}
                <div className="space-y-2 border-t pt-4">
                  <p className="text-muted-foreground">
                    Handed back in cash, or another way that didn't go through Stripe? This records the deposit as returned and refunds nothing.
                  </p>
                  <Button variant="outline" className="w-full" disabled={busy} onClick={() => handedBack.mutate({ orderId: d.orderId, how: "cash" })} data-testid="button-deposit-handed-back">
                    {recording("cash") ? "Recording..." : "Record as handed back"}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-2 text-sm">
                <p>
                  This order wasn't paid by card through the site, so there's no card to refund. Hand back the {dollars(d.depositAmount)} in person, then record it here.
                </p>
                <Button className="w-full" disabled={busy} onClick={() => handedBack.mutate({ orderId: d.orderId, how: "cash" })} data-testid="button-deposit-handed-back">
                  {recording("cash") ? "Recording..." : "Record as handed back"}
                </Button>
              </div>
            )}

            <DialogFooter>
              <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
