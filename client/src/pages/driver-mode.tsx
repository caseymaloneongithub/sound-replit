import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import { addDays, format } from "date-fns";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { useSharedDeliveryDate } from "@/components/staff/deliveries-tabs";
import { useStayCurrent } from "@/lib/page-build";
import { mapsLink, type MapsLink } from "@/lib/maps-links";
import {
  Navigation, Check, ChevronLeft, ChevronRight, Loader2, MapPinned, Undo2, LayoutDashboard, Route as RouteIcon,
} from "lucide-react";

/**
 * Driver mode (owner, 2026-09-22): the delivery day on a phone. The saved
 * route's stops in drive order — or the day's deliveries when no route has
 * been optimized — each with a Navigate button that hands off to Google
 * Maps, what to unload, who to ask for, and a Delivered button. Installs to
 * the home screen from the site's manifest, so it works on Android today and
 * an iPhone the same way; a store-listed app can wrap this same page later.
 */

interface DriverLine { label: string; quantity: number }

interface DriverStop {
  key: string;
  // A visit (owner, 2026-10-05) is a sales call on a lead tagged for this week.
  // "retail" (owner, 2026-12-22) is a retail order driven to the customer's door.
  type: "order" | "custom" | "visit" | "retail";
  id: string;
  name: string;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  distanceFromPrevious: number | null;
  durationFromPrevious: number | null;
  routed: boolean;
  // The address moved (or lost its pin) since the route was built: Navigate
  // goes to the CURRENT address, but the drive order and legs are stale.
  addressChanged: boolean;
  // order stops
  invoiceNumber?: string;
  contactName?: string | null;
  contactPhone?: string | null;
  deliveryInstructions?: string | null;
  // Our own notes for this store, written by staff under Customers → location.
  driverNotes?: string | null;
  orderNotes?: string | null;
  poNumber?: string | null;
  status?: string;
  paid?: boolean;
  total?: number;
  lines?: DriverLine[];
  cases?: number;
  // retail orders on the day
  orderNumber?: string;
  delivered?: boolean;
  due?: number;
  // custom stops and visits
  notes?: string | null;
  // visits
  visited?: boolean;
}

interface DriverDay {
  date: string;
  // The build of the pages the server is serving; null in development.
  pageBuild?: string | null;
  route: {
    id: string;
    totalDistanceMeters: number | null;
    totalDurationSeconds: number | null;
    start: { label: string };
    end: { label: string };
    generatedAt: string | null;
    generatedBy: string | null;
  } | null;
  stops: DriverStop[];
  // deliveries and delivered count wholesale orders and retail orders together.
  summary: { deliveries: number; delivered: number; cases: number; visits: number; visited: number; retailOrders?: number };
}

/** A delivery that has been made: a wholesale order delivered, a retail order fulfilled. */
const isDelivered = (s: DriverStop) => (s.type === "order" ? s.status === "delivered" : s.type === "retail" ? !!s.delivered : false);

/**
 * Why a tap did not go through. A request that never reached the server (a dead spot on
 * the road) fails in the browser's own words, "Failed to fetch" or "Load failed", which
 * tell a driver nothing. The day reloads once the signal is back and shows where the
 * stop really stands.
 */
const tapError = (e: unknown, serverSaid: string) =>
  e instanceof TypeError ? "No connection. Try again when you have signal." : serverSaid;

const miles = (m: number) => `${(m / 1609.34).toFixed(1)} mi`;
const minutes = (s: number) => {
  const total = Math.round(s / 60);
  return total >= 60 ? `${Math.floor(total / 60)}h ${total % 60}m` : `${total} min`;
};

/** Where Google Maps should take the driver: the pin when we have one, the
 *  typed address otherwise. */
const destinationOf = (stop: DriverStop): string | null =>
  stop.latitude != null && stop.longitude != null
    ? `${stop.latitude},${stop.longitude}`
    : stop.address
      ? stop.address
      : null;

/** Directions from wherever the phone is, straight into the Google Maps app
 *  where the platform allows it (see lib/maps-links). */
const navigateLink = (stop: DriverStop): MapsLink | null => {
  const destination = destinationOf(stop);
  return destination ? mapsLink(destination) : null;
};

/** The remaining stops as one trip. A Maps URL opened in a mobile BROWSER
 *  honors only three waypoints plus the destination (the app takes nine), and
 *  the browser is where the link lands when the app isn't installed — so the
 *  day is handed over four stops at a time. */
const TRIP_BATCH = 4;
const remainingTrip = (stops: DriverStop[]): { link: MapsLink; count: number; total: number } | null => {
  const points = stops.map(destinationOf).filter((d): d is string => !!d);
  if (points.length === 0) return null;
  const batch = points.slice(0, TRIP_BATCH);
  const destination = batch[batch.length - 1];
  const waypoints = batch.slice(0, -1);
  return { link: mapsLink(destination, waypoints), count: batch.length, total: points.length };
};

/** Custom stops have no order to mark; "done" lives on this phone, per day. */
function useLocalDone(dateKey: string) {
  const storageKey = `driver-done:${dateKey}`;
  const [done, setDone] = useState<Record<string, boolean>>({});
  useEffect(() => {
    try { setDone(JSON.parse(localStorage.getItem(storageKey) || "{}")); } catch { setDone({}); }
  }, [storageKey]);
  const toggle = (id: string) => {
    setDone((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* private mode etc. */ }
      return next;
    });
  };
  return { done, toggle };
}

export default function DriverMode() {
  const { toast } = useToast();
  // A staff login marks deliveries (owner, 2026-12-10); a sales visit is marked by an admin.
  const { user } = useAuth();
  const isAdmin = user?.role === "admin" || user?.role === "super_admin";
  const [selectedDate, setSelectedDate] = useSharedDeliveryDate();
  // The calendar day as the driver sees it. The UTC date is already tomorrow
  // from 5 p.m. Pacific, which loaded the next day's stops under "Today".
  const dateKey = format(selectedDate, "yyyy-MM-dd");
  const { done: localDone, toggle: toggleLocalDone } = useLocalDone(dateKey);
  // Both directions ask first (owner, 2026-09-22: "add a confirmation to undo
  // a delivery") — a stray tap must not move stock either way.
  const [confirming, setConfirming] = useState<{ stop: DriverStop; action: "delivered" | "undo" | "visited" | "unvisit" } | null>(null);

  const { data: day, isLoading, isError, error, dataUpdatedAt } = useQuery<DriverDay>({
    queryKey: ["/api/driver/day", dateKey],
    // The office may re-optimize or re-schedule while the van is out.
    refetchInterval: 60_000,
  });

  // The tap shows at once (owner, 2026-09-22: "doesn't refresh fast enough"):
  // the day's cache is updated optimistically for the day the tap was made on,
  // the server is told, and the real day is reloaded afterwards. A failure
  // puts the card back and says so.
  type StatusVars = { orderId: string; status: "delivered" | "packaged"; day: string };
  const setStatus = useMutation({
    mutationFn: async ({ orderId, status }: StatusVars) =>
      apiRequest("PATCH", `/api/wholesale/orders/${orderId}`, { status }),
    onMutate: async ({ orderId, status, day }) => {
      const queryKey = ["/api/driver/day", day];
      await queryClient.cancelQueries({ queryKey });
      const before = queryClient.getQueryData<DriverDay>(queryKey);
      if (before) {
        const stops = before.stops.map((s) => (s.type === "order" && s.id === orderId ? { ...s, status } : s));
        queryClient.setQueryData<DriverDay>(queryKey, {
          ...before,
          stops,
          summary: { ...before.summary, delivered: stops.filter(isDelivered).length },
        });
      }
      return { queryKey, before };
    },
    onError: (e: any, _vars, context) => {
      if (context?.before) queryClient.setQueryData(context.queryKey, context.before);
      toast({ title: "Couldn't update the order", description: tapError(e, e.message), variant: "destructive" });
    },
    onSuccess: (data: any, { status }) => {
      const warnings: string[] = Array.isArray(data?.stockWarnings) ? data.stockWarnings : [];
      toast({
        title: status === "delivered" ? "Delivered" : "Delivery undone",
        description: warnings.length ? warnings.join(" ") : undefined,
        variant: warnings.length ? "destructive" : undefined,
      });
    },
    onSettled: () => {
      // Every loaded day, not just the one on screen: the driver may have moved
      // to another day while the save was in flight.
      queryClient.invalidateQueries({ queryKey: ["/api/driver/day"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/orders"] });
    },
  });

  // A retail order on the day (owner, 2026-12-22): Delivered marks it fulfilled, which
  // takes its stock off the shelf, and Undo puts it back to pending. No email goes to
  // the customer either way. The same optimistic pattern as a wholesale delivery.
  type RetailVars = { orderId: string; delivered: boolean; day: string };
  const setRetailDelivered = useMutation({
    mutationFn: async ({ orderId, delivered }: RetailVars) =>
      apiRequest("PATCH", `/api/retail/orders/${orderId}/status`, { status: delivered ? "fulfilled" : "pending" }),
    onMutate: async ({ orderId, delivered, day }) => {
      const queryKey = ["/api/driver/day", day];
      await queryClient.cancelQueries({ queryKey });
      const before = queryClient.getQueryData<DriverDay>(queryKey);
      if (before) {
        const stops = before.stops.map((s) =>
          s.type === "retail" && s.id === orderId ? { ...s, delivered, status: delivered ? "fulfilled" : "pending" } : s);
        queryClient.setQueryData<DriverDay>(queryKey, {
          ...before,
          stops,
          summary: { ...before.summary, delivered: stops.filter(isDelivered).length },
        });
      }
      return { queryKey, before };
    },
    onError: (e: unknown, _vars, context) => {
      if (context?.before) queryClient.setQueryData(context.queryKey, context.before);
      toast({ title: "Couldn't update the order", description: tapError(e, apiErrorMessage(e, "Try again in a moment.")), variant: "destructive" });
    },
    onSuccess: (_data, { delivered }) => {
      toast({ title: delivered ? "Delivered" : "Delivery undone" });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/driver/day"] });
      queryClient.invalidateQueries({ queryKey: ["/api/retail/orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/delivery/retail"] });
    },
  });

  // A visit's Visited and Undo (owner, 2026-10-05) are recorded on the lead:
  // when it happened, and a touch point in its history. Same optimistic
  // pattern as deliveries, with the Leads page reloaded as well.
  type VisitVars = { leadId: string; visited: boolean; day: string };
  const setVisited = useMutation({
    mutationFn: async ({ leadId, visited, day }: VisitVars) =>
      visited
        ? apiRequest("POST", `/api/crm/leads/${leadId}/visited`, { date: day })
        : apiRequest("DELETE", `/api/crm/leads/${leadId}/visited`),
    onMutate: async ({ leadId, visited, day }) => {
      const queryKey = ["/api/driver/day", day];
      await queryClient.cancelQueries({ queryKey });
      const before = queryClient.getQueryData<DriverDay>(queryKey);
      if (before) {
        const stops = before.stops.map((s) => (s.type === "visit" && s.id === leadId ? { ...s, visited } : s));
        queryClient.setQueryData<DriverDay>(queryKey, {
          ...before,
          stops,
          summary: { ...before.summary, visited: stops.filter((s) => s.type === "visit" && s.visited).length },
        });
      }
      return { queryKey, before };
    },
    onError: (e: any, _vars, context) => {
      if (context?.before) queryClient.setQueryData(context.queryKey, context.before);
      toast({ title: "Couldn't update the visit", description: tapError(e, e.message), variant: "destructive" });
    },
    onSuccess: (_data, { visited }) => {
      toast({ title: visited ? "Visited" : "Visit undone" });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/driver/day"] });
      queryClient.invalidateQueries({ queryKey: ["/api/crm/leads"] });
    },
  });

  // A page opened before a deploy runs the code it was loaded with: on 2026-12-22 that
  // was a Driver Mode with no Delivered button on retail stops. It reloads itself when
  // the server names a newer build, but not under a prompt or a save.
  const outOfDate = useStayCurrent(
    day?.pageBuild,
    dataUpdatedAt,
    !!confirming || setStatus.isPending || setRetailDelivered.isPending || setVisited.isPending,
  );

  const stops = day?.stops ?? [];
  const stopDone = (s: DriverStop) =>
    s.type === "order" || s.type === "retail" ? isDelivered(s) : s.type === "visit" ? !!s.visited : !!localDone[s.id];
  const remaining = useMemo(() => stops.filter((s) => !stopDone(s)), [stops, localDone]);
  const trip = useMemo(() => remainingTrip(remaining), [remaining]);
  const isToday = dateKey === format(new Date(), "yyyy-MM-dd");

  return (
    <div className="min-h-screen bg-background text-foreground pb-24">
      {/* Top bar: the day, progress, and the way back to the rest of the portal. */}
      <header className="sticky top-0 z-20 border-b bg-card/95 backdrop-blur px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <Button variant="ghost" size="icon" onClick={() => setSelectedDate(addDays(selectedDate, -1))} aria-label="Previous day" data-testid="button-prev-day">
            <ChevronLeft className="w-5 h-5" />
          </Button>
          <div className="text-center min-w-0">
            <div className="font-semibold leading-tight" data-testid="text-driver-date">
              {isToday ? "Today · " : ""}{format(selectedDate, "EEE, MMM d")}
            </div>
            {day && (
              <div className="text-xs text-muted-foreground" data-testid="text-driver-progress">
                {day.summary.delivered} of {day.summary.deliveries} delivered · {day.summary.cases} cases
                {day.summary.visits ? ` · ${day.summary.visited} of ${day.summary.visits} visited` : ""}
              </div>
            )}
          </div>
          <Button variant="ghost" size="icon" onClick={() => setSelectedDate(addDays(selectedDate, 1))} aria-label="Next day" data-testid="button-next-day">
            <ChevronRight className="w-5 h-5" />
          </Button>
        </div>
      </header>

      <main className="px-3 py-3 space-y-3 max-w-xl mx-auto">
        {outOfDate && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950 dark:border-amber-800 px-3 py-2 text-sm flex items-center justify-between gap-3" data-testid="notice-out-of-date">
            <span>A newer version of this page is ready.</span>
            <Button variant="outline" className="h-11 shrink-0" onClick={() => window.location.reload()} data-testid="button-reload-page">
              Reload
            </Button>
          </div>
        )}
        {isLoading ? (
          <div className="flex items-center gap-2 p-6 text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" /> Loading the day…</div>
        ) : isError && !day ? (
          <p className="p-6 text-destructive">Couldn't load the day: {(error as any)?.message}</p>
        ) : !day ? null : (
          <>
            {/* A refresh that fails (a dead spot on the road) keeps the day as it was last
                loaded: the addresses, the notes and what to unload are needed most there. */}
            {isError && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950 dark:border-amber-800 px-3 py-2 text-sm" data-testid="notice-day-not-refreshed">
                Couldn't refresh the day. Showing it as of {format(new Date(dataUpdatedAt), "h:mm a")}.
              </div>
            )}
            {/* Route line: what this list is and where it came from. */}
            <div className="rounded-lg border bg-card px-3 py-2 text-sm" data-testid="text-route-status">
              {day.route ? (
                <>
                  <div className="flex items-center gap-2 font-medium"><RouteIcon className="w-4 h-4 text-cedar" /> Optimized route
                    {day.route.totalDistanceMeters != null && day.route.totalDurationSeconds != null && (
                      <span className="text-muted-foreground font-normal">· {miles(day.route.totalDistanceMeters)} · {minutes(day.route.totalDurationSeconds)}</span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground mt-0.5">
                    {day.route.start.label} → {day.route.end.label}
                    {day.route.generatedAt ? ` · saved ${format(new Date(day.route.generatedAt), "MMM d, h:mm a")}` : ""}
                    {day.route.generatedBy ? ` by ${day.route.generatedBy}` : ""}
                  </div>
                </>
              ) : stops.length > 0 ? (
                <div className="text-muted-foreground">
                  No route has been optimized for this day, so stops are in no particular order.{" "}
                  <Link href={`/staff-portal/wholesale/delivery-routes?date=${dateKey}`} className="underline">Optimize it on the Routes page</Link>.
                </div>
              ) : (
                <div className="text-muted-foreground" data-testid="text-no-stops">No deliveries scheduled for this day.</div>
              )}
            </div>

            {trip && remaining.length > 1 && (
              <Button asChild variant="outline" className="w-full h-11" data-testid="button-open-trip">
                <a href={trip.link.href} target={trip.link.external ? "_blank" : undefined} rel="noopener noreferrer">
                  <MapPinned className="w-4 h-4 mr-2" />
                  {trip.count < trip.total ? `Open next ${trip.count} stops in Google Maps` : `Open all ${trip.count} remaining stops in Google Maps`}
                </a>
              </Button>
            )}

            <ol className="space-y-3">
              {stops.map((stop, index) => {
                const isDone = stopDone(stop);
                const nav = navigateLink(stop);
                return (
                  <li key={stop.key} className={`rounded-xl border bg-card shadow-sm overflow-hidden ${isDone ? "opacity-70" : ""}`} data-testid={`stop-${stop.key}`}>
                    <div className="p-3 space-y-2">
                      <div className="flex items-start gap-3">
                        <div className={`shrink-0 w-9 h-9 rounded-full flex items-center justify-center font-semibold ${isDone ? "bg-green-600 text-white" : "bg-primary text-primary-foreground"}`} aria-label={isDone ? "Done" : `Stop ${index + 1}`}>
                          {isDone ? <Check className="w-5 h-5" /> : index + 1}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold leading-snug" data-testid={`text-stop-name-${stop.key}`}>{stop.name}</div>
                          {stop.address ? (
                            <div className="text-sm text-muted-foreground">{stop.address}</div>
                          ) : (
                            <div className="text-sm text-destructive">No address on file</div>
                          )}
                          <div className="flex flex-wrap gap-1.5 mt-1.5">
                            {stop.distanceFromPrevious != null && stop.durationFromPrevious != null && (
                              <Badge variant="outline" className="font-normal">+{miles(stop.distanceFromPrevious)} · {minutes(stop.durationFromPrevious)}</Badge>
                            )}
                            {!stop.routed && day.route && <Badge variant="secondary" className="font-normal">Added after the route was built</Badge>}
                            {stop.addressChanged && (
                              <Badge variant="outline" className="font-normal whitespace-normal text-left border-amber-400 text-amber-800 dark:text-amber-300" data-testid={`badge-address-changed-${stop.key}`}>
                                Address changed since the route was built — re-optimize
                              </Badge>
                            )}
                            {stop.type === "order" && (
                              <Badge variant={stop.paid ? "secondary" : "outline"} className={stop.paid ? "font-normal" : "font-normal border-amber-400 text-amber-800 dark:text-amber-300"}>
                                {stop.paid ? "Paid" : "Unpaid"}
                              </Badge>
                            )}
                            {stop.type === "retail" && (
                              <>
                                <Badge variant="secondary" className="font-normal" data-testid={`badge-retail-${stop.key}`}>
                                  Retail order{stop.orderNumber ? ` #${stop.orderNumber}` : ""}
                                </Badge>
                                <Badge
                                  variant={stop.paid ? "secondary" : "outline"}
                                  className={stop.paid ? "font-normal" : "font-normal border-amber-400 text-amber-800 dark:text-amber-300"}
                                  data-testid={`badge-retail-paid-${stop.key}`}
                                >
                                  {stop.paid ? "Paid" : `$${(stop.due ?? 0).toFixed(2)} due`}
                                </Badge>
                              </>
                            )}
                            {stop.poNumber && <Badge variant="outline" className="font-normal">PO {stop.poNumber}</Badge>}
                            {stop.type === "custom" && <Badge variant="secondary" className="font-normal">Stop</Badge>}
                            {stop.type === "visit" && <Badge className="font-normal bg-cedar text-white hover:bg-cedar">Visit</Badge>}
                          </div>
                          {stop.type === "retail" && stop.contactPhone && (
                            <div className="text-sm" data-testid={`text-retail-phone-${stop.key}`}>
                              {/* Padded so a thumb can hit it; a link, not a Call button. */}
                              <a href={`tel:${stop.contactPhone}`} className="underline inline-block py-2">{stop.contactPhone}</a>
                            </div>
                          )}
                          {stop.type === "visit" && (stop.contactName || stop.contactPhone) && (
                            <div className="text-sm mt-1" data-testid={`text-visit-contact-${stop.key}`}>
                              {stop.contactName ? `Ask for ${stop.contactName}` : ""}
                              {stop.contactName && stop.contactPhone ? " · " : ""}
                              {stop.contactPhone ? <a href={`tel:${stop.contactPhone}`} className="underline">{stop.contactPhone}</a> : null}
                            </div>
                          )}
                        </div>
                      </div>

                      {(stop.type === "order" || stop.type === "retail") && stop.lines && stop.lines.length > 0 && (
                        <ul className="text-sm rounded-md bg-muted/60 px-3 py-2 space-y-0.5" data-testid={`list-lines-${stop.key}`}>
                          {stop.lines.map((line, i) => (
                            <li key={i} className="flex justify-between gap-3">
                              <span className="min-w-0">{line.label}</span>
                              <span className="font-semibold tabular-nums">×{line.quantity}</span>
                            </li>
                          ))}
                          {/* A retail order's lines are not all cases, so it has no total. */}
                          {stop.type === "order" && (
                            <li className="flex justify-between gap-3 border-t pt-1 mt-1 text-muted-foreground">
                              <span>Total</span><span className="font-semibold tabular-nums">{stop.cases} case{stop.cases === 1 ? "" : "s"}</span>
                            </li>
                          )}
                        </ul>
                      )}

                      {stop.driverNotes && (
                        <p className="text-sm rounded-md border border-cedar/40 bg-cedar/10 px-3 py-2 whitespace-pre-line" data-testid={`text-driver-notes-${stop.key}`}>
                          <span className="font-medium">Our notes:</span> {stop.driverNotes}
                        </p>
                      )}
                      {stop.deliveryInstructions && (
                        <p className="text-sm rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950 dark:border-amber-800 px-3 py-2 whitespace-pre-line" data-testid={`text-instructions-${stop.key}`}>
                          <span className="font-medium">Customer's instructions:</span> {stop.deliveryInstructions}
                        </p>
                      )}
                      {stop.orderNotes && (
                        <p className="text-sm text-muted-foreground"><span className="font-medium text-foreground">Order note:</span> {stop.orderNotes}</p>
                      )}
                      {stop.notes && (
                        <p className="text-sm text-muted-foreground">{stop.notes}</p>
                      )}

                      {/* Navigate and Delivered only — no Call button (owner, 2026-09-22). */}
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        {nav ? (
                          <Button asChild className="h-12" data-testid={`button-navigate-${stop.key}`}>
                            <a href={nav.href} target={nav.external ? "_blank" : undefined} rel="noopener noreferrer"><Navigation className="w-4 h-4 mr-1.5" /> Navigate</a>
                          </Button>
                        ) : (
                          <Button className="h-12" disabled>Navigate</Button>
                        )}
                        {stop.type === "order" || stop.type === "retail" ? (
                          isDone ? (
                            <Button variant="outline" className="h-12" disabled={setStatus.isPending || setRetailDelivered.isPending}
                              onClick={() => setConfirming({ stop, action: "undo" })} data-testid={`button-undo-${stop.key}`}>
                              <Undo2 className="w-4 h-4 mr-1.5" /> Undo
                            </Button>
                          ) : (
                            <Button className="h-12 bg-green-700 hover:bg-green-800 text-white" disabled={setStatus.isPending || setRetailDelivered.isPending}
                              onClick={() => setConfirming({ stop, action: "delivered" })} data-testid={`button-delivered-${stop.key}`}>
                              <Check className="w-4 h-4 mr-1.5" /> Delivered
                            </Button>
                          )
                        ) : stop.type === "visit" ? (
                          !isAdmin ? (
                            <span className="self-center text-sm text-muted-foreground" data-testid={`text-visit-${stop.key}`}>{isDone ? "Visited" : "Sales visit"}</span>
                          ) : isDone ? (
                            <Button variant="outline" className="h-12" disabled={setVisited.isPending}
                              onClick={() => setConfirming({ stop, action: "unvisit" })} data-testid={`button-unvisit-${stop.key}`}>
                              <Undo2 className="w-4 h-4 mr-1.5" /> Undo
                            </Button>
                          ) : (
                            <Button className="h-12 bg-green-700 hover:bg-green-800 text-white" disabled={setVisited.isPending}
                              onClick={() => setConfirming({ stop, action: "visited" })} data-testid={`button-visited-${stop.key}`}>
                              <Check className="w-4 h-4 mr-1.5" /> Visited
                            </Button>
                          )
                        ) : (
                          <Button variant={isDone ? "outline" : "secondary"} className="h-12" onClick={() => toggleLocalDone(stop.id)} data-testid={`button-done-${stop.key}`}>
                            <Check className="w-4 h-4 mr-1.5" /> {isDone ? "Undo" : "Done"}
                          </Button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </main>

      {/* Bottom bar: back to the portal, and the install hint the first time. */}
      <nav className="fixed bottom-0 inset-x-0 z-20 border-t bg-card/95 backdrop-blur px-3 py-2 flex items-center justify-between gap-2 text-sm">
        <Link href="/staff-portal/orders-board" className="inline-flex items-center gap-1.5 text-muted-foreground" data-testid="link-staff-portal">
          <LayoutDashboard className="w-4 h-4" /> Staff portal
        </Link>
        <span className="text-xs text-muted-foreground text-right">
          Add to home screen for a full-screen app
        </span>
      </nav>

      <AlertDialog open={!!confirming} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming?.action === "undo" ? "Undo this delivery?"
                : confirming?.action === "visited" ? "Mark visited?"
                : confirming?.action === "unvisit" ? "Undo this visit?"
                : "Mark delivered?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirming?.stop.name}{confirming?.stop.cases ? ` — ${confirming.stop.cases} case${confirming.stop.cases === 1 ? "" : "s"}` : ""}.{" "}
              {confirming?.action === "undo"
                ? confirming.stop.type === "retail"
                  ? "The order goes back to pending and its stock returns to the shelf."
                  : "The order goes back to packaged and its stock returns to the shelf."
                : confirming?.action === "visited"
                  ? "The visit goes into the lead's history on the Leads page."
                  : confirming?.action === "unvisit"
                    ? "The visit comes back out of the lead's history."
                    : "The order is marked delivered and its stock comes off the shelf."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-11" data-testid="button-cancel-confirm">Keep as is</AlertDialogCancel>
            <AlertDialogAction
              className={confirming?.action === "undo" || confirming?.action === "unvisit" ? "h-11" : "h-11 bg-green-700 hover:bg-green-800"}
              onClick={() => {
                if (confirming?.action === "visited" || confirming?.action === "unvisit") {
                  setVisited.mutate({ leadId: confirming.stop.id, visited: confirming.action === "visited", day: dateKey });
                } else if (confirming?.stop.type === "retail") {
                  setRetailDelivered.mutate({ orderId: confirming.stop.id, delivered: confirming.action === "delivered", day: dateKey });
                } else if (confirming) {
                  setStatus.mutate({ orderId: confirming.stop.id, status: confirming.action === "undo" ? "packaged" : "delivered", day: dateKey });
                }
                setConfirming(null);
              }}
              data-testid={confirming?.action === "undo" ? "button-confirm-undo"
                : confirming?.action === "visited" ? "button-confirm-visited"
                : confirming?.action === "unvisit" ? "button-confirm-unvisit"
                : "button-confirm-delivered"}
            >
              {confirming?.action === "undo" ? "Undo delivery"
                : confirming?.action === "visited" ? "Visited"
                : confirming?.action === "unvisit" ? "Undo visit"
                : "Delivered"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
