import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { usePendingLinkRequests } from "@/components/staff/contact-requests-panel";
import { useQuery, useMutation, keepPreviousData } from "@tanstack/react-query";
import { formatInTimeZone } from "date-fns-tz";
import { ChevronLeft, ChevronRight, RefreshCw, Printer, FileSpreadsheet, Tags } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { PICKUP_POLICY } from "@shared/pickup-policy";
import { RetailCustomerLink, WholesaleCustomerLink } from "@/components/customers/customer-link";

const TZ = PICKUP_POLICY.timezone;

type BoardItem = { label: string; quantity: number; note?: string | null };
type BoardShipping = {
  destination: string;
  boxes: Array<{ name: string; cans: number }>;
  service: string | null;
  labels: Array<{ trackingNumber: string; trackingUrl: string | null; boxName: string }>;
  shipDate: string | null;
};
type BoardOrder = {
  id: string;
  kind: "retail" | "wholesale";
  // Retail: pickup at the brewery or ship (owner, 2026-10-05). Wholesale: delivery or pickup.
  fulfillment: "pickup" | "ship" | "delivery";
  shipping: BoardShipping | null;
  // Whose order it is: the wholesale customer, or the shop account a retail order was
  // placed from (none when it was placed without signing in).
  customer?: { kind: "retail" | "wholesale"; id: string } | null;
  title: string;
  reference: string;
  tag: string | null;
  scheduledDate: string;
  // Open and dated after the week on show: on the board because every open order is
  // (owner, 2026-12-16), listed apart with its date.
  later?: boolean;
  status: string;
  total: string;
  notes?: string | null;
  items: BoardItem[];
};
/** The name on a row: for an admin, the way to that customer's page. Plain for everyone else. */
function BoardName({ o, children }: { o: BoardOrder; children: ReactNode }) {
  if (!o.customer) return <>{children}</>;
  return o.customer.kind === "wholesale"
    ? <WholesaleCustomerLink id={o.customer.id}>{children}</WholesaleCustomerLink>
    : <RetailCustomerLink userId={o.customer.id}>{children}</RetailCustomerLink>;
}

type BoardData = {
  // offset: weeks from the calendar week holding today. activeMondayISO: the Monday of the
  // week the board shows by default.
  week: { mondayISO: string; startISO: string; endISO: string; offset: number; activeMondayISO: string };
  orders: BoardOrder[];
  totals: { retail: BoardItem[]; wholesale: BoardItem[] };
  stock?: Record<string, { quantity: number; productId: string } | null>;
  catalog?: Record<string, Array<{ flavor: string; quantity: number; productId: string }>>;
  flavorOrder?: string[];
  bootId?: string;
  counts: { retail: number; wholesale: number };
};

// Status progression per channel. Tapping the button advances to `next`; a status with
// no next is done. Wholesale taps go STRAIGHT to delivered (owner, 2026-09-01) — the
// packaged middle step was one tap too many on the board; an order already sitting at
// packaged still advances to delivered.
// Shipped retail orders (owner, 2026-10-05) have their own lane: pending → packed →
// shipped. The last tap buys the carrier label(s) and marks the order fulfilled
// (stock deducts), the same terminal state as a pickup.
// A retail order put on a delivery day (owner, 2026-12-22) is driven to the customer:
// one tap marks it delivered, from wherever it stands. It has no ready-for-pickup step,
// which would email the customer that the order is waiting at the brewery.
type FlowKey = "retail" | "ship" | "delivery" | "wholesale";
const FLOW: Record<FlowKey, { next: Record<string, string>; labels: Record<string, string>; endpoint: (id: string) => string }> = {
  retail: {
    next: { pending: "ready_for_pickup", ready_for_pickup: "fulfilled" },
    labels: { pending: "Pending", ready_for_pickup: "Ready", fulfilled: "Picked up" },
    endpoint: (id) => `/api/retail/orders/${id}/status`,
  },
  ship: {
    next: { pending: "packed", packed: "fulfilled" },
    labels: { pending: "Pending", packed: "Packed", fulfilled: "Shipped" },
    endpoint: (id) => `/api/retail/orders/${id}/status`,
  },
  delivery: {
    next: { pending: "fulfilled", ready_for_pickup: "fulfilled", packed: "fulfilled" },
    labels: { pending: "Pending", ready_for_pickup: "Ready", packed: "Packed", fulfilled: "Delivered" },
    endpoint: (id) => `/api/retail/orders/${id}/status`,
  },
  wholesale: {
    next: { pending: "delivered", packaged: "delivered" },
    labels: { pending: "Pending", packaged: "Packaged", delivered: "Delivered" },
    endpoint: (id) => `/api/wholesale/orders/${id}`,
  },
};

function flowKey(o: BoardOrder): FlowKey {
  if (o.kind !== "retail") return o.kind;
  return o.fulfillment === "ship" ? "ship" : o.fulfillment === "delivery" ? "delivery" : "retail";
}

function nextStatus(o: BoardOrder): string | null {
  return FLOW[flowKey(o)].next[o.status] ?? null;
}

function statusLabel(o: BoardOrder): string {
  return FLOW[flowKey(o)].labels[o.status] ?? o.status;
}

// Two-letter column codes so headers never collide; the full name lives in the
// tooltip. Unmapped flavors fall back to their first two letters.
const FLAVOR_ABBR: Record<string, string> = {
  Evergreen: "EV",
  Hummingbrew: "HU",
  Mist: "MI",
  Bonfire: "BO",
  Northzest: "NZ",
  Wildberry: "WB",
  Sunbreak: "SB",
  "Island Hop": "IH",
  Mixed: "MX",
};
function flavorAbbr(flavor: string): string {
  return FLAVOR_ABBR[flavor] ?? flavor.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase();
}

// Units the board gives no columns and no table (owner, 2026-12-17: "For now, can we
// remove samples from this table. Add samples in the notes column.", then: "Maybe just
// one line at the top for how many sample cases we need."). On the pack sheet, what an
// order holds of such a unit is written in its Notes. "To prepare this week" says in one
// line how many the open orders still need, in the words given here. A unit is known by
// its name as the board shows it, whatever its capitals. "For now": empty this list and
// Samples has its columns and its table back.
const NOTES_ONLY_UNITS = new Map([["samples", "Sample cases needed"]]);
const isNotesOnlyUnit = (unit: string) => NOTES_ONLY_UNITS.has(unit.trim().toLowerCase());

export default function OrdersBoard() {
  const { toast } = useToast();
  const { user } = useAuth();
  // A staff login marks orders ready and fulfilled and sets shelf counts (owner,
  // 2026-12-10); buying labels is an admin's.
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  // The week on show. Nothing picked is the ACTIVE week, and the server says which that
  // is at every refresh: the calendar week holding today, and from SATURDAY morning the
  // coming one (the weekend is prep time for the coming Monday-week, so "Today" lands
  // there and this week's leftovers ride along).
  // The page used to work that out itself, once, when it loaded. Left open on the wall
  // since Friday, it went on asking for the week just ended, which shows finished work
  // only, so every open order left the board for the weekend. Left open since the
  // weekend, it asked for a later week from Monday (review, 2026-12-16).
  // A week someone moves to is kept by its Monday's date, so it stays that week as the
  // days go by. Once it is the active week, the board is following again.
  const [pickedMonday, setPickedMonday] = useState<string | null>(null);

  const { data, isLoading, isFetching, dataUpdatedAt, refetch } = useQuery<BoardData>({
    queryKey: ["/api/staff/orders-board", pickedMonday ?? "active"],
    queryFn: () => apiRequest("GET", `/api/staff/orders-board?week=${pickedMonday ?? "active"}`),
    // The week on show stays up while another one loads.
    placeholderData: keepPreviousData,
    // No copy of a week is kept once the board has moved off it. A kept copy of the active
    // week still said which week was active when it was fetched: coming back to it after
    // Saturday or Monday had passed put the old week up again, and the week buttons
    // stepped from it.
    gcTime: 0,
    // Auto-refresh: the board is meant to be left open on a wall tablet, so it pulls fresh
    // orders on its own without anyone touching it.
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  const activeMonday = data?.week.activeMondayISO ?? null;
  // The server's own answer for a picked week says when it has become the active one.
  const pickedIsActive = !!pickedMonday && data?.week.mondayISO === pickedMonday && data.week.activeMondayISO === pickedMonday;
  useEffect(() => {
    if (pickedIsActive) setPickedMonday(null);
  }, [pickedIsActive]);
  // Weeks from the calendar week holding today, as the server counted them for the week on
  // show: what the week is called. Requests name a week by its Monday, never by this count,
  // which means another week once Monday comes.
  const weekOffset = data?.week.offset ?? 0;
  const shownMonday = data?.week.mondayISO ?? "active";
  // A week on from the one asked for (the active one when none is picked), so two quick
  // taps move two weeks whether or not the first has loaded.
  const moveWeeks = (weeks: number) =>
    setPickedMonday((picked) => {
      const from = picked ?? activeMonday;
      if (!from) return picked;
      const to = new Date(Date.parse(`${from}T12:00:00Z`) + weeks * 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      return to === activeMonday ? null : to;
    });

  const advance = useMutation({
    mutationFn: async (o: BoardOrder) => {
      const next = nextStatus(o);
      if (!next) return;
      // Shipping an order = buying its label(s); that route also marks it fulfilled.
      if (flowKey(o) === "ship" && next === "fulfilled") {
        return apiRequest("POST", `/api/staff/shipping/orders/${o.id}/labels`, {});
      }
      return apiRequest("PATCH", FLOW[flowKey(o)].endpoint(o.id), { status: next });
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/staff/orders-board"] });
      if (data?.labels?.length) {
        toast({ title: "Label bought", description: `${data.labels.length} label${data.labels.length === 1 ? "" : "s"} — tracking ${data.labels.map((l: any) => l.trackingNumber).join(", ")}` });
      }
      // Delivery moves finished-goods stock; if that drove anything below zero (or a
      // line had no product to draw from), say so — but never block the tap.
      if (data?.stockWarnings?.length) {
        toast({ title: "Stock heads-up", description: data.stockWarnings.join(" · ") });
      }
    },
    onError: (e: any) => {
      // The order may have changed under the row since the board last loaded: put on a
      // delivery day, say, where "Ready" no longer applies. Show it as it stands now.
      queryClient.invalidateQueries({ queryKey: ["/api/staff/orders-board"] });
      toast({ title: "Couldn't update", description: apiErrorMessage(e, "The order couldn't be updated. Try again in a moment."), variant: "destructive" });
    },
  });

  // A deploy restarts the server and changes bootId; a long-open tablet is running
  // the OLD JavaScript at that point, so reload once to pick up the new build —
  // no more hard-refreshing the board after deploys.
  const bootIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!data?.bootId) return;
    if (bootIdRef.current === null) {
      bootIdRef.current = data.bootId;
    } else if (bootIdRef.current !== data.bootId) {
      window.location.reload();
    }
  }, [data?.bootId]);

  // Monday batch (owner, 2026-10-05): buy every open label in the week's batch at once,
  // then print them as one 4x6 PDF on the Dymo and import the sticker CSV.
  // The request names the orders, the ones the button counted when it was pressed, so
  // the labels bought are the ones this card says and no others. It used to name the week
  // and leave the picking to the server, which took every open shipment due by that
  // week's end: on next week's board "Buy 1 label" also bought the labels still open
  // from this week, marked those orders shipped and emailed their customers (review,
  // 2026-12-17).
  const shipBatch = useMutation({
    mutationFn: async (orderIds: string[]) => apiRequest("POST", "/api/staff/shipping/batch/labels", { orderIds }),
    onSuccess: (r: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/staff/orders-board"] });
      const failed = (r?.failed ?? []) as Array<{ orderNumber: string; message: string }>;
      toast({
        title: failed.length ? `Labels bought for ${r.bought.length} of ${r.total}` : `Labels bought for ${r.bought.length} order${r.bought.length === 1 ? "" : "s"}`,
        description: failed.length ? failed.map((f) => (f.orderNumber ? `#${f.orderNumber}: ` : "") + f.message).join(" · ") : "Download the PDF and print it on the label printer.",
        variant: failed.length ? "destructive" : undefined,
      });
    },
    onError: (e: any) => toast({ title: "Batch failed", description: apiErrorMessage(e, "The batch couldn't be started. Try again in a moment."), variant: "destructive" }),
  });
  // The batch is the week on show. An order shipping in a later week is on the active
  // board, listed apart, and not in this batch: its label is bought from its own row, or
  // from its own week's board.
  const shipOrders = (data?.orders ?? []).filter((o) => o.kind === "retail" && o.fulfillment === "ship" && !o.later);
  const openShipOrders = shipOrders.filter((o) => nextStatus(o) !== null);
  const openShip = openShipOrders.length;
  const labelled = shipOrders.filter((o) => (o.shipping?.labels.length ?? 0) > 0).length;

  const week = data?.week;
  const pickedNoon = pickedMonday ? Date.parse(`${pickedMonday}T12:00:00Z`) : NaN;
  const weekLabel = week
    ? `${formatInTimeZone(new Date(week.startISO), TZ, "MMM d")} – ${formatInTimeZone(new Date(new Date(week.endISO).getTime() - 1), TZ, "MMM d")}`
    : Number.isNaN(pickedNoon)
      ? ""
      : `${formatInTimeZone(new Date(pickedNoon), "UTC", "MMM d")} – ${formatInTimeZone(new Date(pickedNoon + 6 * 24 * 60 * 60 * 1000), "UTC", "MMM d")}`;
  // Until the server has answered, a picked week goes by its dates and the active week by
  // this device's own guess at it (the weekend looks ahead). A label only: never what is
  // asked for.
  const weekName = !week
    ? (pickedMonday ? weekLabel : Number(formatInTimeZone(new Date(), TZ, "i")) >= 6 ? "Next week" : "This week")
    : weekOffset === 0 ? "This week" : weekOffset === 1 ? "Next week" : weekOffset === -1 ? "Last week" : weekLabel;

  const { data: pendingRequests } = usePendingLinkRequests();
  const pendingCount = pendingRequests?.length ?? 0;

  const allOrders = data?.orders ?? [];
  const laterCount = allOrders.filter((o) => o.later).length;

  return (
    <StaffLayout>
      <div className="p-4 sm:p-6 max-w-full mx-auto space-y-5">
        {pendingCount > 0 && (
          <Link href="/staff-portal/wholesale/customers" className="block rounded-md border bg-muted/50 px-4 py-3 text-base hover:bg-muted" data-testid="banner-contact-requests">
            <span className="font-semibold">{pendingCount} {pendingCount === 1 ? "person is" : "people are"} waiting to be connected to a store.</span>{" "}
            <span className="text-muted-foreground">Tap to review — approving also releases any order they built.</span>
          </Link>
        )}
        {/* Week navigation — large touch targets for a tablet */}
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold" data-testid="text-board-title">Orders Board</h1>
            <p className="text-lg text-muted-foreground">
              {weekName}{week && weekOffset !== 0 && weekLabel && weekName !== weekLabel ? ` · ${weekLabel}` : ""}
            </p>
            <div className="flex items-center gap-4 text-sm text-muted-foreground mt-1">
              <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-sky-500" />Retail pickup</span>
              <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-emerald-500" />Retail shipping</span>
              {/* Shown only while the board holds one, so the line stays short. */}
              {(data?.orders ?? []).some((o) => flowKey(o) === "delivery") && (
                <span className="flex items-center gap-1.5" data-testid="legend-retail-delivery"><span className="w-3 h-3 rounded-sm bg-orange-500" />Retail delivery</span>
              )}
              <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-violet-500" />Wholesale delivery</span>
              <span className="text-sm" data-testid="text-updated">
                {dataUpdatedAt ? `Updated ${formatInTimeZone(new Date(dataUpdatedAt), TZ, "h:mm a")}` : ""}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon" onClick={() => moveWeeks(-1)} data-testid="button-prev-week" aria-label="Previous week">
              <ChevronLeft className="h-6 w-6" />
            </Button>
            <Button variant={pickedMonday === null ? "secondary" : "outline"} size="sm" className="px-4" onClick={() => setPickedMonday(null)} data-testid="button-this-week">
              Today
            </Button>
            <Button variant="outline" size="icon" onClick={() => moveWeeks(1)} data-testid="button-next-week" aria-label="Next week">
              <ChevronRight className="h-6 w-6" />
            </Button>
            <Button variant="ghost" size="icon" onClick={() => refetch()} aria-label="Refresh now" data-testid="button-refresh">
              <RefreshCw className={`h-5 w-5 ${isFetching ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </div>

        {/* Monday shipping batch — only when the week has shipped orders */}
        {isAdmin && shipOrders.length > 0 && (
          <Card data-testid="card-ship-batch">
            <CardContent className="pt-5 flex flex-wrap items-center gap-3">
              <div className="flex-1 min-w-[12rem]">
                <h2 className="text-lg font-semibold">Shipping batch</h2>
                <p className="text-sm text-muted-foreground">
                  {shipOrders.length} order{shipOrders.length === 1 ? "" : "s"} ship{shipOrders.length === 1 ? "s" : ""} this week · {openShip} still to label · {labelled} labelled
                </p>
              </div>
              <Button onClick={() => shipBatch.mutate(openShipOrders.map((o) => o.id))} disabled={openShip === 0 || shipBatch.isPending} className="gap-2" data-testid="button-buy-labels">
                <Tags className="h-4 w-4" />{shipBatch.isPending ? "Buying labels…" : `Buy ${openShip} label${openShip === 1 ? "" : "s"}`}
              </Button>
              {labelled > 0 ? (
                <Button asChild variant="outline" className="gap-2" data-testid="button-labels-pdf">
                  <a href={`/api/staff/shipping/batch/labels.pdf?week=${shownMonday}`} target="_blank" rel="noreferrer"><Printer className="h-4 w-4" />Labels PDF (4×6)</a>
                </Button>
              ) : (
                <Button variant="outline" className="gap-2" disabled data-testid="button-labels-pdf"><Printer className="h-4 w-4" />Labels PDF (4×6)</Button>
              )}
              <Button asChild variant="outline" className="gap-2" data-testid="button-stickers-csv">
                <a href={`/api/staff/shipping/batch/stickers.csv?week=${shownMonday}`}><FileSpreadsheet className="h-4 w-4" />Stickers CSV</a>
              </Button>
            </CardContent>
          </Card>
        )}

        {/* Production summary — "what to make this week" */}
        <Card>
          <CardContent className="pt-6">
            <h2 className="text-xl font-semibold mb-3">To prepare this week</h2>
            {laterCount > 0 && (
              <p className="-mt-2 mb-3 text-sm text-muted-foreground" data-testid="text-prep-later">
                Counts every open order, including {laterCount} for {laterCount === 1 ? "a later week" : "later weeks"}.
              </p>
            )}
            {isLoading ? (
              <p className="text-muted-foreground">Loading…</p>
            ) : (data?.totals.retail.length ?? 0) + (data?.totals.wholesale.length ?? 0) + Object.keys(data?.catalog ?? {}).length === 0 ? (
              <p className="text-muted-foreground">Nothing scheduled this week.</p>
            ) : (
              <PrepGrid retail={data!.totals.retail} wholesale={data!.totals.wholesale} stock={data!.stock ?? {}} catalog={data!.catalog ?? {}} flavorOrder={data!.flavorOrder ?? []} />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="pt-5">
            {isLoading ? (
              <p className="text-muted-foreground py-8">Loading…</p>
            ) : allOrders.length === 0 ? (
              <p className="text-center text-muted-foreground py-12 text-lg">No orders scheduled for {weekName.toLowerCase()}.</p>
            ) : (
              <BoardSheet
                orders={allOrders}
                flavorOrder={data?.flavorOrder ?? []}
                stock={data?.stock ?? {}}
                catalog={data?.catalog ?? {}}
                onAdvance={(o) => advance.mutate(o)}
                advancing={advance.isPending}
                canBuyLabels={isAdmin}
              />
            )}
          </CardContent>
        </Card>
      </div>
    </StaffLayout>
  );
}

// Channel reads by colour on the order cell: a coloured left edge, same coding as the
// legend (sky = retail pickup, violet = wholesale delivery).
const CHANNEL_EDGE: Record<FlowKey, string> = {
  retail: "border-l-4 border-l-sky-500",
  ship: "border-l-4 border-l-emerald-500",
  delivery: "border-l-4 border-l-orange-500",
  wholesale: "border-l-4 border-l-violet-500",
};

// Button colour tracks the CURRENT stage, so the action reads at a glance:
// amber = not started yet (get it going), green = last step (send it out the door).
function advanceButtonClass(status: string): string {
  return status === "pending"
    ? "bg-amber-500 hover:bg-amber-600 text-amber-950"
    : "bg-green-600 hover:bg-green-700 text-white";
}

/**
 * The whole week as one pack-sheet spreadsheet (owner, 2026-09-01, modeled on the
 * crew's old Excel): one row per order; columns sectioned by unit type, then flavor
 * (short codes from the old sheet); Total and editable In Stock rows at the bottom.
 * Samples have no columns: what an order holds of them is written in its Notes
 * (NOTES_ONLY_UNITS).
 * Item labels arrive as "Flavor — Unit".
 */
function BoardSheet({ orders, flavorOrder, stock, catalog, onAdvance, advancing, canBuyLabels }: {
  orders: BoardOrder[];
  flavorOrder: string[];
  stock: Record<string, { quantity: number; productId: string } | null>;
  catalog: Record<string, Array<{ flavor: string; quantity: number; productId: string }>>;
  onAdvance: (o: BoardOrder) => void;
  advancing: boolean;
  /** Shipping a packed order buys its label, which a staff login can't. */
  canBuyLabels: boolean;
}) {
  const parse = (label: string) => {
    const idx = label.lastIndexOf(" — ");
    return idx === -1
      ? { flavor: label, unit: "Other" }
      : { flavor: label.slice(0, idx), unit: label.slice(idx + 3) };
  };

  // Column model: unit -> flavor -> weekly total, from the visible orders…
  const unitTotals = new Map<string, Map<string, number>>();
  for (const o of orders) {
    for (const it of o.items) {
      const { flavor, unit } = parse(it.label);
      if (isNotesOnlyUnit(unit)) continue;
      const flavors = unitTotals.get(unit) ?? new Map<string, number>();
      flavors.set(flavor, (flavors.get(flavor) ?? 0) + it.quantity);
      unitTotals.set(unit, flavors);
    }
  }
  // …plus every catalog flavor (zeros included) for units that have SOME activity —
  // an all-zero unit section is noise, an all-zero flavor column is signal.
  for (const [unit, flavors] of Array.from(unitTotals.entries())) {
    for (const entry of catalog[unit] ?? []) {
      if (!flavors.has(entry.flavor)) flavors.set(entry.flavor, 0);
    }
  }

  // One flavor order shared by every section: the catalog display order (the same
  // order the flavors admin manages); unknown names sort last alphabetically.
  const flavorSet = new Set<string>();
  for (const flavors of Array.from(unitTotals.values())) {
    for (const flavor of Array.from(flavors.keys())) flavorSet.add(flavor);
  }
  const rank = (fl: string) => { const i = flavorOrder.indexOf(fl); return i === -1 ? 999 : i; };
  const flavorRank = Array.from(flavorSet).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

  // Every section carries the FULL flavor set in the same order (like the old
  // Excel: MIX shows under kegs too, just empty) so sections stay comparable.
  const sections = Array.from(unitTotals.entries())
    .map(([unit, flavors]) => ({
      unit,
      flavors: flavorRank.map((flavor) => ({ flavor, total: flavors.get(flavor) ?? 0, offered: flavors.has(flavor) })),
      sectionTotal: Array.from(flavors.values()).reduce((a, b) => a + b, 0),
    }))
    .sort((a, b) => b.sectionTotal - a.sectionTotal);

  const qtyFor = (o: BoardOrder, unit: string, flavor: string) =>
    o.items.reduce((sum, it) => {
      const p = parse(it.label);
      return p.unit === unit && p.flavor === flavor ? sum + it.quantity : sum;
    }, 0);

  const rows = [...orders].sort((a, b) =>
    new Date(a.scheduledDate).getTime() - new Date(b.scheduledDate).getTime() || a.title.localeCompare(b.title));
  // Open work on top, finished work below — the shelf only has to cover what's OPEN.
  // Every open order is on the active week (owner, 2026-12-16). The ones for a later
  // week come after this week's, under their own heading and with their date; they
  // count in the open subtotal like the rest, since the shelf has to cover them too.
  const nowRows = rows.filter((o) => nextStatus(o) !== null && !o.later);
  const laterRows = rows.filter((o) => nextStatus(o) !== null && o.later);
  const openRows = [...nowRows, ...laterRows];
  // Finished rows group by channel — wholesale deliveries together, then retail
  // pickups (matching the section title's order) — instead of interleaving by date.
  // Stable sort keeps the date/title order within each group.
  const doneRows = rows
    .filter((o) => nextStatus(o) === null)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "wholesale" ? -1 : 1));
  const sumFor = (list: BoardOrder[], unit: string, flavor: string) =>
    list.reduce((sum, o) => sum + qtyFor(o, unit, flavor), 0);

  const flavorColCount = sections.reduce((a, s) => a + s.flavors.length, 0);
  const fullSpan = 2 + flavorColCount + 1;

  const notesFor = (o: BoardOrder) =>
    [o.notes, ...o.items.map((it) => it.note)].filter(Boolean).join(" · ");

  // What an order holds of the units kept out of the columns, as its Notes say it:
  // "Samples: 2 Sunbreak, 1 Mixed". A line per unit, flavors in the sheet's own order.
  const notesOnlyLines = (o: BoardOrder) => {
    const byUnit = new Map<string, Map<string, number>>();
    for (const it of o.items) {
      const { flavor, unit } = parse(it.label);
      if (!isNotesOnlyUnit(unit)) continue;
      const flavors = byUnit.get(unit) ?? new Map<string, number>();
      flavors.set(flavor, (flavors.get(flavor) ?? 0) + it.quantity);
      byUnit.set(unit, flavors);
    }
    return Array.from(byUnit.entries()).flatMap(([unit, flavors]) => {
      const counts = Array.from(flavors.entries())
        .filter(([, n]) => n > 0)
        .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
        .map(([flavor, n]) => `${n} ${flavor}`);
      return counts.length > 0 ? [`${unit}: ${counts.join(", ")}`] : [];
    });
  };
  // An order's Notes cell. What it holds of those units comes first and in full, in the
  // sheet's own ink, since it is something to pack. The order's own notes follow, cut
  // at two lines as before.
  const notesCell = (o: BoardOrder) => {
    const lines = notesOnlyLines(o);
    return (
      <>
        {lines.length > 0 && (
          <span className="block font-medium text-foreground" data-testid={`text-notes-units-${o.id}`}>
            {lines.map((line) => <span key={line} className="block">{line}</span>)}
          </span>
        )}
        <span className="line-clamp-2" title={notesFor(o)}>{notesFor(o)}</span>
      </>
    );
  };

  const dash = (n: number) => (n > 0 ? n : "");

  return (
    <div className="overflow-x-auto" data-testid="board-sheet">
      <table className="w-full table-fixed text-sm border-separate border-spacing-0">
        <colgroup>
          <col className="w-44" />
          <col className="w-24" />
          {sections.flatMap((s2) => s2.flavors.map((f) => <col key={`${s2.unit}|${f.flavor}`} />))}
          <col className="w-40" />
        </colgroup>
        <thead>
          <tr>
            <th className="border-b" colSpan={2}></th>
            {sections.map((s) => (
              <th
                key={s.unit}
                colSpan={s.flavors.length}
                className="px-2 py-1.5 text-center text-xs font-bold uppercase tracking-wider border-b border-l-2 bg-muted/50"
                data-testid={`section-${s.unit}`}
              >
                {s.unit}
              </th>
            ))}
            <th className="border-b border-l-2"></th>
          </tr>
          <tr className="text-xs text-muted-foreground">
            <th className="text-left font-medium py-1.5 pr-2 border-b">Order</th>
            <th className="py-1.5 pr-3 border-b"></th>
            {sections.map((s) =>
              s.flavors.map((f, i) => (
                <th
                  key={`${s.unit}|${f.flavor}`}
                  title={f.flavor}
                  className={`px-1 py-1.5 text-center font-semibold border-b ${i === 0 ? "border-l-2" : "border-l border-border/40"}`}
                >
                  {flavorAbbr(f.flavor)}
                </th>
              ))
            )}
            <th className="px-2 py-1.5 text-left font-medium border-b border-l-2">Notes</th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {nowRows.length > 0 && (
            <tr>
              <td colSpan={fullSpan} className="pt-3 pb-1 pl-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Open orders</td>
            </tr>
          )}
          {openRows.flatMap((o, i) => {
            const next = nextStatus(o);
            const done = next === null;
            const waitsForLabel = !canBuyLabels && flowKey(o) === "ship" && next === "fulfilled";
            const row = (
              <tr key={`${o.kind}-${o.id}`} className={done ? "opacity-50" : ""} data-testid={`order-${o.id}`}>
                <td className={`py-1.5 pr-2 pl-2 border-b ${CHANNEL_EDGE[flowKey(o)]}`}>
                  {(() => {
                    const sep = o.title.indexOf(" — ");
                    const name = sep === -1 ? o.title : o.title.slice(0, sep);
                    const loc = sep === -1 ? null : o.title.slice(sep + 3);
                    return (
                      <>
                        <span className="text-xs font-medium"><BoardName o={o}>{name}</BoardName></span>
                        {loc && <span className="block text-[11px] text-muted-foreground">{loc}</span>}
                        {/* A later week's order says which day it is for; a shipped one's tag
                            already does, and so does a retail delivery's. The day is the stored
                            date's UTC calendar date, as on the server: a bare date read in
                            Pacific time is the day before. */}
                        {o.later && flowKey(o) !== "ship" && flowKey(o) !== "delivery" && (
                          <span className="block text-[11px] font-semibold" data-testid={`text-later-date-${o.id}`}>
                            {formatInTimeZone(new Date(o.scheduledDate), "UTC", "EEE, MMM d")}
                          </span>
                        )}
                        {/* City tags are noise here; keep only tags that change handling. */}
                        {o.tag && (o.kind === "retail" || o.tag === "Pickup at brewery") && (
                          <span className="block text-[11px] text-muted-foreground">{o.tag}</span>
                        )}
                        {o.shipping && (
                          <span className="block text-[11px] text-muted-foreground" data-testid={`text-ship-${o.id}`}>
                            → {o.shipping.destination} · {o.shipping.boxes.map((b) => b.name).join(" + ") || "boxes TBD"}
                          </span>
                        )}
                      </>
                    );
                  })()}
                </td>
                <td className="py-1.5 pr-3 border-b whitespace-nowrap">
                  {done || waitsForLabel ? (
                    <span className="text-xs text-muted-foreground">{statusLabel(o)}{waitsForLabel ? ", label from an admin" : ""}</span>
                  ) : (
                    <Button
                      size="sm"
                      className={`h-7 px-2 text-[11px] ${advanceButtonClass(o.status)}`}
                      onClick={() => onAdvance(o)}
                      disabled={advancing}
                      title={`${statusLabel(o)} → Mark ${FLOW[flowKey(o)].labels[next!]}`}
                      data-testid={`button-advance-${o.id}`}
                    >
                      → {FLOW[flowKey(o)].labels[next!]}
                    </Button>
                  )}
                </td>
                {sections.map((s) =>
                  s.flavors.map((f, i) => {
                    const n = qtyFor(o, s.unit, f.flavor);
                    return (
                      <td key={`${s.unit}|${f.flavor}`} className={`px-1 py-1.5 text-center border-b ${i === 0 ? "border-l-2" : "border-l border-border/40"}`}>
                        {dash(n)}
                      </td>
                    );
                  })
                )}
                <td className="px-2 py-1.5 border-b border-l-2 text-xs text-muted-foreground">
                  {notesCell(o)}
                </td>
              </tr>
            );
            // The first later-week order carries the heading for all of them.
            return i === nowRows.length && laterRows.length > 0
              ? [
                  <tr key="later-heading">
                    <td colSpan={fullSpan} className="pt-4 pb-1 pl-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground" data-testid="heading-later">
                      Open orders for a later week ({laterRows.length})
                    </td>
                  </tr>,
                  row,
                ]
              : [row];
          })}
          {/* The yellow totals row from the old sheet — OPEN work only, since that's
              what still has to leave the shelf. */}
          <tr className="font-bold bg-amber-100 dark:bg-amber-950/40">
            <td className="py-2 pr-2 pl-2" colSpan={2}>Open subtotal</td>
            {sections.map((s) =>
              s.flavors.map((f, i) => {
                const n = sumFor(openRows, s.unit, f.flavor);
                return (
                  <td key={`${s.unit}|${f.flavor}`} className={`px-1 py-2 text-center ${i === 0 ? "border-l-2" : "border-l border-border/40"}`}>
                    {!f.offered ? "" : n > 0 ? n : "—"}
                  </td>
                );
              })
            )}
            <td className="border-l-2"></td>
          </tr>
          <tr className="text-muted-foreground">
            <td className="py-2 pr-2 pl-2" colSpan={2}>In Stock</td>
            {sections.map((s) =>
              s.flavors.map((f, i) => {
                const catalogEntry = (catalog[s.unit] ?? []).find((e) => e.flavor === f.flavor);
                const entry = stock[`${f.flavor} — ${s.unit}`] ?? (catalogEntry ? { quantity: catalogEntry.quantity, productId: catalogEntry.productId } : null);
                const openNeed = sumFor(openRows, s.unit, f.flavor);
                const short = entry != null && entry.quantity < openNeed;
                return (
                  <td key={`${s.unit}|${f.flavor}`} className={`px-1 py-2 text-center ${i === 0 ? "border-l-2" : "border-l border-border/40"} ${short ? "text-destructive font-semibold" : ""}`}>
                    {entry ? <StockCell productId={entry.productId} quantity={entry.quantity} /> : f.offered ? "—" : ""}
                  </td>
                );
              })
            )}
            <td className="border-l-2"></td>
          </tr>

          {doneRows.length > 0 && (
            <>
              <tr>
                <td colSpan={fullSpan} className="pt-4 pb-1 pl-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Delivered, shipped &amp; picked up ({doneRows.length})
                </td>
              </tr>
              {doneRows.map((o) => (
                <tr key={`${o.kind}-${o.id}`} className="opacity-50" data-testid={`order-${o.id}`}>
                  <td className={`py-1.5 pr-2 pl-2 border-b ${CHANNEL_EDGE[flowKey(o)]}`}>
                    <span className="text-xs font-medium"><BoardName o={o}>{o.title.split(" — ")[0]}</BoardName></span>
                    {o.title.includes(" — ") && <span className="block text-[11px] text-muted-foreground">{o.title.slice(o.title.indexOf(" — ") + 3)}</span>}
                  </td>
                  <td className="py-1.5 pr-3 border-b whitespace-nowrap">
                    <span className="text-xs text-muted-foreground">{statusLabel(o)}</span>
                    {o.shipping?.labels.length ? (
                      <span className="block text-[11px] text-muted-foreground">
                        {o.shipping.labels.map((l, i) => (
                          <span key={l.trackingNumber}>{i > 0 ? ", " : ""}{l.trackingUrl ? <a href={l.trackingUrl} target="_blank" rel="noreferrer" className="underline">{l.trackingNumber}</a> : l.trackingNumber}</span>
                        ))}
                      </span>
                    ) : null}
                  </td>
                  {sections.map((s) =>
                    s.flavors.map((f, i) => (
                      <td key={`${s.unit}|${f.flavor}`} className={`px-1 py-1.5 text-center border-b ${i === 0 ? "border-l-2" : "border-l border-border/40"}`}>
                        {dash(qtyFor(o, s.unit, f.flavor))}
                      </td>
                    ))
                  )}
                  <td className="px-2 py-1.5 border-b border-l-2 text-xs text-muted-foreground">
                    {notesCell(o)}
                  </td>
                </tr>
              ))}
              <tr className="font-semibold text-muted-foreground">
                <td className="py-2 pr-2 pl-2" colSpan={2}>Delivered subtotal</td>
                {sections.map((s) =>
                  s.flavors.map((f, i) => {
                    const n = sumFor(doneRows, s.unit, f.flavor);
                    return (
                      <td key={`${s.unit}|${f.flavor}`} className={`px-1 py-2 text-center ${i === 0 ? "border-l-2" : "border-l border-border/40"}`}>
                        {!f.offered ? "" : n > 0 ? n : "—"}
                      </td>
                    );
                  })
                )}
                <td className="border-l-2"></td>
              </tr>
            </>
          )}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The prepare-this-week pack sheet: one table PER UNIT TYPE, flavor columns,
 * Wholesale / Retail / Total rows, and In Stock (shelf count) under the total —
 * red when the shelf can't cover the week. Item labels arrive as "Flavor — Unit".
 * Samples get no table: one line above the tables says how many the open orders
 * still need (NOTES_ONLY_UNITS).
 */
function PrepGrid({ retail, wholesale, stock, catalog, flavorOrder }: { retail: BoardItem[]; wholesale: BoardItem[]; stock: Record<string, { quantity: number; productId: string } | null>; catalog: Record<string, Array<{ flavor: string; quantity: number; productId: string }>>; flavorOrder: string[] }) {
  // Full flavor names when they fit, 2-letter abbreviations when they don't
  // (owner, 2026-09-11): table-fixed + nowrap headers OVERLAP instead of
  // scrolling once ~7+ columns share a tablet width. Measured, not a fixed
  // breakpoint, because the column count varies with the week's catalog.
  const prepRef = useRef<HTMLDivElement | null>(null);
  const [prepWidth, setPrepWidth] = useState(0);
  useEffect(() => {
    if (!prepRef.current) return;
    const ro = new ResizeObserver((entries) => setPrepWidth(entries[0].contentRect.width));
    ro.observe(prepRef.current);
    return () => ro.disconnect();
  }, []);
  // Widest realistic header ("Hummingbrew") at text-sm plus px-3 padding.
  const FULL_NAME_COL = 110;
  const LABEL_COL = 112; // the w-28 row-label column

  const parse = (label: string) => {
    const idx = label.lastIndexOf(" — ");
    return idx === -1
      ? { flavor: label, unit: "Other" }
      : { flavor: label.slice(0, idx), unit: label.slice(idx + 3) };
  };

  // unit -> flavor -> { wholesale, retail, stock, productId }
  const units = new Map<string, Map<string, { wholesale: number; retail: number; stock: number | null; productId: string | null }>>();
  // The units that get no table (NOTES_ONLY_UNITS): unit -> flavor -> how many the
  // open orders hold, for the one line above the tables.
  const noTable = new Map<string, Map<string, number>>();
  const add = (items: BoardItem[], channel: "wholesale" | "retail") => {
    for (const it of items) {
      const { flavor, unit } = parse(it.label);
      if (isNotesOnlyUnit(unit)) {
        const held = noTable.get(unit) ?? new Map<string, number>();
        held.set(flavor, (held.get(flavor) ?? 0) + it.quantity);
        noTable.set(unit, held);
        continue;
      }
      const flavors = units.get(unit) ?? new Map();
      const cell = flavors.get(flavor) ?? { wholesale: 0, retail: 0, stock: null, productId: null };
      cell[channel] += it.quantity;
      const entry = stock[it.label];
      if (cell.stock === null && entry != null) { cell.stock = entry.quantity; cell.productId = entry.productId; }
      flavors.set(flavor, cell);
      units.set(unit, flavors);
    }
  };
  add(wholesale, "wholesale");
  add(retail, "retail");

  // Every sellable unit ALWAYS gets a table, orders or not (owner, 2026-09-11 —
  // reversing the earlier "an all-zero unit table is noise" rule): the grid
  // doubles as the stock readout, and keg inventory was invisible exactly when
  // nothing was on order. The catalog carries every unit type with a container.
  for (const unit of Object.keys(catalog)) {
    if (!units.has(unit) && !isNotesOnlyUnit(unit)) units.set(unit, new Map());
  }

  // Every flavor shows, zeros included.
  for (const [unit, flavors] of Array.from(units.entries())) {
    for (const entry of catalog[unit] ?? []) {
      if (!flavors.has(entry.flavor)) {
        flavors.set(entry.flavor, { wholesale: 0, retail: 0, stock: entry.quantity, productId: entry.productId });
      }
    }
  }

  // ONE flavor order for every table: catalog display order, full flavor set in each
  // table so the same flavor sits in the same column and the columns line up.
  const present = new Set<string>();
  for (const flavors of Array.from(units.values())) {
    for (const flavor of Array.from(flavors.keys())) present.add(flavor);
  }
  const rank = (fl: string) => { const i = flavorOrder.indexOf(fl); return i === -1 ? 999 : i; };
  const orderedFlavors = Array.from(present).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

  // One line for each unit with no table: how many the open orders still need. The
  // flavors are named only when they are not all Mixed. Nothing needed, no line.
  const neededLines = Array.from(noTable.entries()).flatMap(([unit, held]) => {
    const counts = Array.from(held.entries())
      .filter(([, n]) => n > 0)
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
    const total = counts.reduce((sum, [, n]) => sum + n, 0);
    if (total <= 0) return [];
    return [{
      unit,
      label: NOTES_ONLY_UNITS.get(unit.trim().toLowerCase()) ?? `${unit} needed`,
      total,
      detail: counts.every(([flavor]) => flavor === "Mixed") ? "" : counts.map(([flavor, n]) => `${n} ${flavor}`).join(", "),
    }];
  });

  const unitGroups = Array.from(units.entries())
    .map(([unit, flavors]) => ({
      unit,
      // `offered` = this unit actually sells the flavor (activity or catalog);
      // a padding column added purely for alignment renders BLANK, not dashed —
      // there is no such thing as a Mixed keg.
      columns: orderedFlavors.map((flavor) => {
        const cell = flavors.get(flavor) ?? { wholesale: 0, retail: 0, stock: null, productId: null };
        return { flavor, ...cell, total: cell.wholesale + cell.retail, offered: flavors.has(flavor) };
      }),
    }))
    .sort((a, b) =>
      b.columns.reduce((sum, c) => sum + c.total, 0) - a.columns.reduce((sum, c) => sum + c.total, 0)
      || a.unit.localeCompare(b.unit)
    );

  const dash = (n: number) => (n > 0 ? n : "—");

  return (
    <div className="space-y-6" ref={prepRef}>
      {neededLines.map((line) => (
        <p key={line.unit} className="text-lg" data-testid={`text-needed-${line.unit}`}>
          {line.label}: <span className="font-bold tabular-nums">{line.total}</span>
          {line.detail && <span className="text-muted-foreground"> ({line.detail})</span>}
        </p>
      ))}
      {unitGroups.map((g) => {
        const sum = (key: "wholesale" | "retail" | "total") => g.columns.reduce((acc, c) => acc + c[key], 0);
        const stockSum = g.columns.every((c) => c.stock === null)
          ? null
          : g.columns.reduce((acc, c) => acc + (c.stock ?? 0), 0);
        // +1 column for "All". Until the first measurement lands (width 0),
        // abbreviate — a flash of overlap is worse than a flash of initials.
        const useAbbr = prepWidth < LABEL_COL + (g.columns.length + 1) * FULL_NAME_COL;
        return (
          <div key={g.unit} className="overflow-x-auto" data-testid={`prep-table-${g.unit}`}>
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">{g.unit}</div>
            <table className="w-full text-sm border-separate border-spacing-0 table-fixed">
              <thead>
                <tr>
                  <th className="text-left font-medium text-muted-foreground py-2 pr-3 border-b w-28"></th>
                  {g.columns.map((c) => (
                    <th
                      key={c.flavor}
                      title={useAbbr ? c.flavor : undefined}
                      className="px-3 py-2 text-center font-medium border-b whitespace-nowrap"
                    >
                      {useAbbr ? flavorAbbr(c.flavor) : c.flavor}
                    </th>
                  ))}
                  <th className="px-3 py-2 text-center font-semibold border-b">All</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                <tr>
                  <td className="py-2 pr-3 font-medium whitespace-nowrap">
                    <span className="inline-block w-2 h-2 rounded-full bg-violet-500 mr-2" aria-hidden />Wholesale
                  </td>
                  {g.columns.map((c, i) => (
                    <td key={i} className="px-3 py-2 text-center text-lg">{c.offered ? dash(c.wholesale) : ""}</td>
                  ))}
                  <td className="px-3 py-2 text-center text-lg font-semibold">{dash(sum("wholesale"))}</td>
                </tr>
                <tr>
                  <td className="py-2 pr-3 font-medium whitespace-nowrap">
                    <span className="inline-block w-2 h-2 rounded-full bg-sky-500 mr-2" aria-hidden />Retail
                  </td>
                  {g.columns.map((c, i) => (
                    <td key={i} className="px-3 py-2 text-center text-lg">{c.offered ? dash(c.retail) : ""}</td>
                  ))}
                  <td className="px-3 py-2 text-center text-lg font-semibold">{dash(sum("retail"))}</td>
                </tr>
                <tr className="font-bold">
                  <td className="py-2 pr-3 border-t">Total</td>
                  {g.columns.map((c, i) => (
                    <td key={i} className="px-3 py-2 text-center text-lg border-t">{c.offered ? dash(c.total) : ""}</td>
                  ))}
                  <td className="px-3 py-2 text-center text-lg border-t">{sum("total")}</td>
                </tr>
                <tr className="text-muted-foreground">
                  <td className="py-2 pr-3 whitespace-nowrap">In Stock</td>
                  {g.columns.map((c, i) => {
                    // Ordered with no finished-goods item to draw from: a red 0,
                    // the same as a tracked shortage. (This was an amber "none!"
                    // shout during the pre-canning window when cans were orderable
                    // ahead of their first run — retired 2026-09-11, canning is
                    // live.) Mixed stays exempt: mixed cases are packed from the
                    // per-flavor stocks and never have their own stock row.
                    const orderedNoItem = c.offered && c.total > 0 && c.productId === null && c.stock === null && c.flavor !== "Mixed";
                    return (
                      <td
                        key={i}
                        className={`px-3 py-2 text-center text-lg ${(c.stock !== null && c.stock < c.total) || orderedNoItem ? "text-destructive font-semibold" : ""}`}
                        title={orderedNoItem ? "No finished-goods item yet — it appears here once the first count is entered" : undefined}
                      >
                        {c.productId ? <StockCell productId={c.productId} quantity={c.stock ?? 0} /> : (!c.offered ? "" : orderedNoItem ? 0 : c.stock === null ? "—" : c.stock)}
                      </td>
                    );
                  })}
                  <td className={`px-3 py-2 text-center text-lg ${stockSum !== null && stockSum < sum("total") ? "text-destructive font-semibold" : ""}`}>
                    {stockSum === null ? "—" : stockSum}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

// In-place shelf-count editing on the board (same field the inventory dashboard
// edits). Tap the number, type the count, save — big targets for the wall tablet.
function StockCell({ productId, quantity }: { productId: string; quantity: number }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(quantity));
  const save = useMutation({
    mutationFn: async () => {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) throw new Error("bad value");
      return apiRequest("PATCH", `/api/inventory/${productId}`, { stockQuantity: Math.round(n) });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/staff/orders-board"] });
      queryClient.invalidateQueries({ queryKey: ["/api/inventory/finished-goods"] });
      setEditing(false);
    },
  });
  if (editing) {
    return (
      <input
        autoFocus
        inputMode="numeric"
        className="w-14 rounded border bg-background px-1 py-0.5 text-center tabular-nums"
        value={value}
        onChange={(e) => setValue(e.target.value.replace(/[^0-9]/g, ""))}
        onBlur={() => save.mutate()}
        onKeyDown={(e) => {
          if (e.key === "Enter") save.mutate();
          if (e.key === "Escape") { setEditing(false); setValue(String(quantity)); }
        }}
        data-testid={`board-stock-input-${productId}`}
      />
    );
  }
  return (
    <button
      type="button"
      onClick={() => { setValue(String(quantity)); setEditing(true); }}
      className="underline decoration-dotted underline-offset-4 hover:text-primary tabular-nums"
      title="Tap to set the count"
      data-testid={`board-stock-${productId}`}
    >
      {quantity}
    </button>
  );
}
