import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { CalendarIcon, Route, Plus, X, RefreshCw, ArrowLeftRight, Loader2, GripVertical, Flag } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { DeliveriesTabs, useSharedDeliveryDate } from "@/components/staff/deliveries-tabs";
import { visitWeekLabel } from "@shared/lead-visits";
import { format } from "date-fns";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { AddressAutofillFields } from "@/components/address-autofill";
import { WholesaleCustomerLink } from "@/components/customers/customer-link";
import { RetailDeliveriesCard, useRetailDeliveries } from "@/components/delivery/retail-deliveries";

interface DeliveryStop {
  id: string;
  name: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  notes?: string;
  latitude?: string;
  longitude?: string;
  geocodedAt?: string;
}

interface EnrichedOrder {
  id: string;
  customerId: string;
  deliveryDate: string;
  status: string;
  totalAmount: string;
  customer?: {
    businessName: string;
  };
  location?: {
    locationName?: string;
    address: string;
    city: string;
    latitude?: string;
    longitude?: string;
  };
}

// A lead tagged for a visit this week (owner, 2026-10-05), on offer as a stop.
interface VisitOption {
  id: string;
  businessName: string;
  contactName: string | null;
  phone: string | null;
  address: string | null;
  geocoded: boolean;
  visitedAt: string | null;
}

interface OptimizedStop {
  id: string;
  latitude: number;
  longitude: number;
  name: string;
  address: string;
  // "retail" is a retail order put on the day (owner, 2026-12-22).
  type: "order" | "custom" | "visit" | "retail";
  stopOrder: number;
  distanceFromPrevious?: number;
  durationFromPrevious?: number;
  // The stop the route was asked to go to first (owner, 2026-12-17).
  firstStop?: boolean;
}

// A stop named the way the server names it: its kind and its id.
type StopRef = { type: OptimizedStop["type"]; id: string };
const sameStop = (a: StopRef | null | undefined, b: StopRef) => !!a && a.type === b.type && a.id === b.id;
// What one press of Optimize asks for: the day, and what was ticked, typed and tagged on
// the page at that moment.
type OptimizeAsk = {
  day: string;
  customStopIds: string[];
  visitLeadIds: string[];
  startAddress: string;
  endAddress: string;
  firstStop: StopRef | null;
};

interface OptimizedRouteResponse {
  success: boolean;
  route?: {
    id: string;
    routeDate: string;
    totalDistanceMeters: number;
    totalDurationSeconds: number;
  };
  stops: OptimizedStop[];
  totalDuration: number;
  totalDistance: number;
  geometry?: {
    type: string;
    coordinates: number[][];
  };
  // Route endpoints — the brewery unless a custom address was set.
  start?: { label: string; latitude: number; longitude: number };
  end?: { label: string; latitude: number; longitude: number };
  // Who saved this route and when — the same route shows on every computer.
  generatedAt?: string | null;
  generatedBy?: string | null;
  message?: string;
}

const deliveryStopSchema = z.object({
  name: z.string().min(1, "Name is required"),
  address: z.string().min(1, "Address is required"),
  city: z.string().min(1, "City is required"),
  state: z.string().default("WA"),
  zipCode: z.string().min(5, "Zip code is required"),
  notes: z.string().optional(),
});

type DeliveryStopFormData = z.infer<typeof deliveryStopSchema>;

// Preset end point: some route days finish at the airport instead of the brewery.
// Free text like everything else — the server geocodes it on Optimize.
const SEATAC_ADDRESS = "Seattle-Tacoma International Airport";

function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes} min`;
}

function formatDistance(meters: number): string {
  const miles = meters / 1609.34;
  return `${miles.toFixed(1)} mi`;
}

/** The tag on a stop's row: pressed on the one stop the route goes to first. */
function FirstStopToggle({ pressed, onToggle, testId }: { pressed: boolean; onToggle: () => void; testId: string }) {
  return (
    <Button
      type="button"
      variant={pressed ? "default" : "outline"}
      size="sm"
      className="h-7 px-2 text-xs shrink-0"
      aria-pressed={pressed}
      title={pressed ? "The route goes here first. Press to clear." : "Go here first, then to the other stops in the best order"}
      onClick={onToggle}
      data-testid={testId}
    >
      <Flag className="h-3 w-3 mr-1" aria-hidden />
      First stop
    </Button>
  );
}

export default function DeliveryRoutes() {
  const [selectedDate, setSelectedDate] = useSharedDeliveryDate();
  const [selectedCustomStops, setSelectedCustomStops] = useState<string[]>([]);
  // Visits (owner, 2026-10-05): the week's tagged leads, picked onto this day's
  // route the way custom stops are.
  const [selectedVisits, setSelectedVisits] = useState<string[]>([]);
  const [isAddStopOpen, setIsAddStopOpen] = useState(false);
  // Blank = brewery; anything typed here is geocoded server-side on Optimize.
  const [startAddress, setStartAddress] = useState("");
  const [endAddress, setEndAddress] = useState("");
  // One stop can be tagged as the first of the day (owner, 2026-12-17): the
  // route then runs start, that stop, the other stops in the best order, end.
  // Like Start and End it applies at the next Optimize. Unlike them it is
  // saved with the route, so it shows on every computer and a Re-optimize
  // keeps it until someone clears it.
  const [firstStop, setFirstStop] = useState<StopRef | null>(null);

  // The day's saved route comes from the server (owner, 2026-09-22): a route
  // optimized, reversed or reordered on one computer is what every other
  // computer — and this one after a reload — sees for that day. Each mutation
  // below writes its response into this cache so the two never disagree.
  // The calendar day as the person sees it — not the UTC date, which is already
  // tomorrow from 5 p.m. Pacific and made an evening visit plan the wrong day.
  const dateKey = format(selectedDate, "yyyy-MM-dd");
  const routeKeyFor = (day: string) => ["/api/delivery/routes/for-date", day];
  const {
    data: savedRoute,
    isLoading: savedRouteLoading,
    isError: savedRouteFailed,
    refetch: refetchSavedRoute,
  } = useQuery<OptimizedRouteResponse & { route: OptimizedRouteResponse["route"] | null }>({
    queryKey: routeKeyFor(dateKey),
  });
  // The displayed route IS the selected day's cache entry — derived, not
  // copied into state. While another day is still loading there is no route
  // on screen, so Reverse and drag can't act on the previous day's route and
  // file the result under the new one (review, 2026-09-22).
  const optimizedRoute: OptimizedRouteResponse | null = savedRoute?.route ? savedRoute : null;
  // A saved route's picked visits and custom stops come back ticked, so a
  // Re-optimize keeps them; a day with no route starts with nothing ticked.
  // restoredFrom says what the ticks and the tag were last set from: the day,
  // and its saved route (none when the day has no route yet).
  const restoreKey = `${dateKey}|${savedRoute?.route?.id ?? ""}`;
  const [restoredFrom, setRestoredFrom] = useState<string | null>(null);
  useEffect(() => {
    const stops = savedRoute?.route ? savedRoute.stops : [];
    setSelectedVisits(stops.filter((s) => s.type === "visit").map((s) => String(s.id)));
    setSelectedCustomStops(stops.filter((s) => s.type === "custom").map((s) => String(s.id)));
    const tagged = stops.find((s) => s.firstStop);
    setFirstStop(tagged ? { type: tagged.type, id: String(tagged.id) } : null);
    setRestoredFrom(restoreKey);
  }, [savedRoute?.route?.id, dateKey]);
  // Optimize builds a new route from what is ticked and tagged on this page
  // and saves it over the day's route. So it waits for two things: the
  // server's answer on what is saved for the day, and that answer put back
  // into the ticks and the tag (the effect above, which runs a moment after
  // the answer lands). The button used to come on as soon as the day's
  // deliveries had loaded: pressed before the saved route arrived, it sent no
  // first stop, no visits and no custom stops, and the route built from that
  // replaced the saved one (review, 2026-12-17). A check that failed keeps it
  // off too, since the day may well have a route.
  const savedRouteKnown = savedRoute !== undefined;
  const readyToOptimize = savedRouteKnown && restoredFrom === restoreKey;
  // No answer yet and none refused: still being asked, or waiting to be (the
  // browser is offline). The button says so rather than sit greyed out unexplained.
  const savedRoutePending = !savedRouteKnown && !savedRouteFailed;
  // A mutation's result is filed under the day it was REQUESTED for (not the
  // day selected when it finishes), after any fetch for that day still in
  // flight is cancelled — otherwise a reverse started for Tuesday showed up
  // under Wednesday, and an older fetch finishing late put the previous route
  // back (review, 2026-09-22). A response with no route (nothing to optimize)
  // says nothing about what's saved, so that day is refetched instead.
  const rememberRoute = async (day: string, data: OptimizedRouteResponse) => {
    const queryKey = routeKeyFor(day);
    await queryClient.cancelQueries({ queryKey });
    if (data.route) queryClient.setQueryData(queryKey, data);
    else queryClient.invalidateQueries({ queryKey });
  };

  // Static map with numbered pins matching the stop list. Uses the public (pk.)
  // browser token; the packet PDF builds the same map server-side.
  const mapboxToken = import.meta.env.VITE_MAPBOX_ACCESS_TOKEN as string | undefined;
  const routeMapUrl = (() => {
    if (!mapboxToken || !optimizedRoute?.stops?.length) return null;
    const startPin = optimizedRoute.start
      ? `pin-s-embassy+1f2937(${optimizedRoute.start.longitude},${optimizedRoute.start.latitude})`
      : `pin-s-warehouse+1f2937(-122.3894,47.6694)`;
    const endPin = optimizedRoute.end
      ? `pin-s-embassy+1f2937(${optimizedRoute.end.longitude},${optimizedRoute.end.latitude})`
      : null;
    const pins = [
      startPin,
      ...optimizedRoute.stops.map((s, i) => `pin-l-${i + 1}+b45309(${s.longitude},${s.latitude})`),
      ...(endPin && endPin !== startPin ? [endPin] : []),
    ].join(",");
    return `https://api.mapbox.com/styles/v1/mapbox/streets-v12/static/${pins}/auto/1000x560@2x?padding=60&access_token=${mapboxToken}`;
  })();
  const { toast } = useToast();

  const form = useForm<DeliveryStopFormData>({
    resolver: zodResolver(deliveryStopSchema),
    defaultValues: {
      name: "",
      address: "",
      city: "",
      state: "WA",
      zipCode: "",
      notes: "",
    },
  });

  // What the server last answered, or nothing yet: a day with no deliveries is an
  // empty list, and a list that could not be read is not (review, 2026-12-21).
  const {
    data: deliveryOrdersRead,
    isLoading: ordersLoading,
    isError: ordersFailed,
    refetch: refetchOrders,
  } = useQuery<EnrichedOrder[]>({
    queryKey: ["/api/delivery/orders", dateKey],
    queryFn: async () => {
      const response = await fetch(
        `/api/delivery/orders/${dateKey}`
      );
      if (!response.ok) throw new Error("Failed to fetch delivery orders");
      return response.json();
    },
    // The app default is staleTime: Infinity — an order entered after this page loaded
    // never appeared until a full reload. Keep the day's list live.
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });
  const deliveryOrders = deliveryOrdersRead ?? [];

  // Retail orders put on this day (owner, 2026-12-22). One still to go that has a map
  // pin is a stop the next Optimize routes, with no box to tick, like a wholesale order.
  const { data: retailRead } = useRetailDeliveries(dateKey);
  const retailToRoute = (retailRead ?? []).filter((d) => !d.delivered && d.latitude != null && d.longitude != null);
  const retailOpenCount = (retailRead ?? []).filter((d) => !d.delivered).length;

  // Day's demand vs finished-goods stock — surfaces shortages BEFORE the route is built.
  const { data: stockCheck } = useQuery<{ rows: Array<{ label: string; needed: number; inStock: number | null; short: boolean }>; shortages: number }>({
    queryKey: ["/api/delivery/stock-check", dateKey],
    queryFn: async () => {
      const response = await fetch(`/api/delivery/stock-check/${dateKey}`);
      if (!response.ok) throw new Error("Failed to check stock");
      return response.json();
    },
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });

  const {
    data: customStopsRead,
    isLoading: stopsLoading,
    isError: stopsFailed,
    refetch: refetchStops,
  } = useQuery<DeliveryStop[]>({
    queryKey: ["/api/delivery/stops"],
  });
  const customStops = customStopsRead ?? [];

  // The leads tagged for this day's week, on offer as stops.
  const {
    data: visitsData,
    isLoading: visitsLoading,
    isError: visitsFailed,
    refetch: refetchVisits,
  } = useQuery<{ week: string; visits: VisitOption[] }>({
    queryKey: ["/api/delivery/visits", dateKey],
    queryFn: async () => {
      const response = await fetch(`/api/delivery/visits/${dateKey}`);
      if (!response.ok) throw new Error("Failed to fetch the week's visits");
      return response.json();
    },
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const visits = visitsData?.visits ?? [];

  const { data: facility } = useQuery<{
    address: string;
    city: string;
    state: string;
    zipCode: string;
    latitude: number;
    longitude: number;
  }>({
    queryKey: ["/api/delivery/facility"],
  });

  const createStopMutation = useMutation({
    mutationFn: async (data: DeliveryStopFormData) => {
      return apiRequest("POST", "/api/delivery/stops", data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/delivery/stops"] });
      setIsAddStopOpen(false);
      form.reset();
      toast({ title: "Stop added successfully" });
    },
    onError: (error: Error) => {
      toast({
        title: "Error adding stop",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const deleteStopMutation = useMutation({
    mutationFn: async (id: string) => {
      return apiRequest("DELETE", `/api/delivery/stops/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/delivery/stops"] });
      toast({ title: "Stop deleted" });
    },
    onError: (e: any) => {
      toast({ title: "Couldn't delete stop", description: e.message, variant: "destructive" });
    },
  });

  const geocodeAllMutation = useMutation({
    mutationFn: async () => {
      return apiRequest("POST", "/api/delivery/geocode-all");
    },
    onSuccess: (data: { geocoded: number; failed: number }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/delivery/orders"] });
      // Geocode All places leads too, so the week's visits learn their pins.
      queryClient.invalidateQueries({ queryKey: ["/api/delivery/visits"] });
      toast({
        title: "Geocoding complete",
        description: `Geocoded ${data.geocoded} locations, ${data.failed} failed`,
      });
    },
  });

  // The request is what the button's press handed over, not whatever this page
  // holds by the time it runs.
  const optimizeRouteMutation = useMutation({
    mutationFn: async ({ day, ...ask }: OptimizeAsk) => {
      const response = await apiRequest("POST", `/api/delivery/optimize/${day}`, ask);
      return response as OptimizedRouteResponse;
    },
    onSuccess: async (data, { day }) => {
      await rememberRoute(day, data);
      if (data.stops.length === 0) {
        toast({
          title: "No stops to optimize",
          description: "No geocoded delivery locations found for this date",
          variant: "destructive",
        });
      } else {
        toast({
          title: "Route optimized!",
          description: `Total distance: ${formatDistance(data.totalDistance)}, Duration: ${formatDuration(data.totalDuration)}`,
        });
      }
    },
    onError: (error: Error) => {
      toast({
        title: "Optimization failed",
        // The server's reason in plain words, not the status code and raw JSON.
        description: apiErrorMessage(error, "The route couldn't be optimized. Try again in a moment."),
        variant: "destructive",
      });
    },
  });

  const reverseMutation = useMutation({
    mutationFn: async ({ routeId }: { routeId: string; day: string }) =>
      (await apiRequest("POST", `/api/delivery/routes/${routeId}/reverse`, {})) as OptimizedRouteResponse,
    onSuccess: async (data, { day }) => {
      await rememberRoute(day, data);
      toast({
        title: "Route reversed",
        description: `Now ${formatDistance(data.totalDistance)}, ${formatDuration(data.totalDuration)} the other way around`,
      });
    },
    onError: (error: Error) => {
      toast({ title: "Couldn't reverse", description: error.message, variant: "destructive" });
    },
  });

  const reorderMutation = useMutation({
    mutationFn: async ({ routeId, order }: { routeId: string; order: string[]; day: string }) =>
      (await apiRequest("POST", `/api/delivery/routes/${routeId}/reorder`, { order })) as OptimizedRouteResponse,
    onSuccess: async (data, { day }) => {
      await rememberRoute(day, data);
      toast({
        title: "Route reordered",
        description: `Now ${formatDistance(data.totalDistance)}, ${formatDuration(data.totalDuration)}`,
      });
    },
    onError: (error: Error) => {
      toast({ title: "Couldn't reorder", description: error.message, variant: "destructive" });
    },
  });

  // Drag a stop card onto another to move it there; drive times recompute server-side.
  const dragIndexRef = useRef<number | null>(null);
  const dropOnIndex = (target: number) => {
    const from = dragIndexRef.current;
    dragIndexRef.current = null;
    if (from === null || from === target || !optimizedRoute?.route?.id) return;
    const ids = optimizedRoute.stops.map((s) => String(s.id));
    const [moved] = ids.splice(from, 1);
    ids.splice(target, 0, moved);
    reorderMutation.mutate({ routeId: optimizedRoute.route.id, order: ids, day: dateKey });
  };

  // Per-stop ETAs: leave time + minutes-per-stop dwell, applied cumulatively down
  // the route. The global value is the default; any stop can override its own.
  const [departTime, setDepartTime] = useState("08:00");
  const [stopMinutes, setStopMinutes] = useState(10);
  const [dwellOverrides, setDwellOverrides] = useState<Record<string, number>>({});
  const dwellFor = (stopId: string) => dwellOverrides[stopId] ?? stopMinutes;
  const etaFor = (index: number): string | null => {
    if (!optimizedRoute) return null;
    const [h, m] = departTime.split(":").map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    let seconds = h * 3600 + m * 60;
    for (let i = 0; i <= index; i++) {
      seconds += optimizedRoute.stops[i]?.durationFromPrevious ?? 0;
      if (i < index) seconds += dwellFor(String(optimizedRoute.stops[i].id)) * 60;
    }
    const d = new Date();
    d.setHours(0, Math.round(seconds / 60), 0, 0);
    return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  };

  // Delivered orders (shipped separately, or dropped before a re-optimize) are
  // listed for the record but never routed — the same rule as the server's
  // optimize (owner, 2026-10-07).
  const openDeliveries = deliveryOrders.filter((o) => o.status !== 'delivered');
  const deliveredAlready = deliveryOrders.filter((o) => o.status === 'delivered');
  const ordersWithGeocode = openDeliveries.filter(
    (o) => o.location?.latitude && o.location?.longitude
  );
  const ordersWithoutGeocode = openDeliveries.filter(
    (o) => !o.location?.latitude || !o.location?.longitude
  );

  const onSubmitStop = (data: DeliveryStopFormData) => {
    createStopMutation.mutate(data);
  };

  // Unticking the stop tagged as first takes the tag with it.
  const toggleCustomStop = (stopId: string) => {
    if (selectedCustomStops.includes(stopId) && sameStop(firstStop, { type: "custom", id: stopId })) setFirstStop(null);
    setSelectedCustomStops((prev) =>
      prev.includes(stopId)
        ? prev.filter((id) => id !== stopId)
        : [...prev, stopId]
    );
  };
  const toggleVisit = (leadId: string) => {
    if (selectedVisits.includes(leadId) && sameStop(firstStop, { type: "visit", id: leadId })) setFirstStop(null);
    setSelectedVisits((prev) => (prev.includes(leadId) ? prev.filter((id) => id !== leadId) : [...prev, leadId]));
  };
  const toggleFirstStop = (stop: StopRef) => setFirstStop((prev) => (sameStop(prev, stop) ? null : stop));

  // The tag counts only while it sits on a stop Optimize would route: an open
  // delivery with a pin, or a ticked visit or custom stop with one. Its name
  // comes from the day's lists. Until the list it belongs to has been read,
  // nothing on this page can say the stop is gone, so the tag is kept and the
  // saved route's name stands in: the server checks the tag against the day's
  // stops either way.
  const firstStopName = (() => {
    if (!firstStop) return null;
    if (firstStop.type === "order") {
      const order = ordersWithGeocode.find((o) => o.id === firstStop.id);
      if (!order) return null;
      const store = order.location?.locationName && order.location.locationName !== "Main Location"
        ? ` — ${order.location.locationName}`
        : "";
      return `${order.customer?.businessName || "Unknown"}${store}`;
    }
    if (firstStop.type === "retail") {
      return retailToRoute.find((d) => d.id === firstStop.id)?.customerName ?? null;
    }
    if (firstStop.type === "visit") {
      const visit = visits.find((v) => v.id === firstStop.id && v.geocoded);
      return visit && selectedVisits.includes(visit.id) ? visit.businessName : null;
    }
    const custom = customStops.find((s) => s.id === firstStop.id && s.latitude && s.longitude);
    return custom && selectedCustomStops.includes(custom.id) ? custom.name : null;
  })();
  // "Read" is an answer from the server, whatever it took to get one. A list
  // that is still loading has none, and neither has one whose request failed
  // or is waiting for a connection. Only the loading case used to count: a
  // failed list read as an empty one, the tag was dropped, and Optimize (still
  // on, with the saved route's own ticks put back) saved the day's route
  // without its first stop (review, 2026-12-21).
  const firstStopListRead = !firstStop
    ? true
    : firstStop.type === "order"
      ? deliveryOrdersRead !== undefined
      : firstStop.type === "retail"
        ? retailRead !== undefined
        : firstStop.type === "visit" ? visitsData !== undefined : customStopsRead !== undefined;
  const activeFirstStop = firstStop && (firstStopName != null || !firstStopListRead) ? firstStop : null;
  const firstStopLabel = firstStopName
    ?? (activeFirstStop
      ? optimizedRoute?.stops.find((s) => sameStop(activeFirstStop, { type: s.type, id: String(s.id) }))?.name ?? null
      : null);
  // Does the route on screen go to the tagged stop first because it was asked to?
  const routeFirst = optimizedRoute?.stops[0];
  const firstStopApplied = !!activeFirstStop && !!routeFirst?.firstStop
    && sameStop(activeFirstStop, { type: routeFirst.type, id: String(routeFirst.id) });

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12">
        <DeliveriesTabs />
        <div className="flex items-center justify-between mb-8">
          <div>
            <h1
              className="text-4xl font-bold mb-2"
              style={{ fontFamily: "var(--font-heading)" }}
            >
              Delivery Route Optimization
            </h1>
            <p className="text-muted-foreground">
              Optimize delivery routes to minimize drive time
            </p>
          </div>
          <div className="flex items-center gap-4">
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  className="justify-start text-left font-normal"
                  data-testid="button-select-delivery-date"
                >
                  <CalendarIcon className="mr-2 h-4 w-4" />
                  {format(selectedDate, "PPP")}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-0" align="end">
                <Calendar
                  mode="single"
                  selected={selectedDate}
                  onSelect={(date) => date && setSelectedDate(date)}
                  initialFocus
                />
              </PopoverContent>
            </Popover>

            <Button
              onClick={() => optimizeRouteMutation.mutate({
                day: dateKey,
                customStopIds: selectedCustomStops,
                visitLeadIds: selectedVisits,
                startAddress,
                endAddress,
                firstStop: activeFirstStop,
              })}
              disabled={optimizeRouteMutation.isPending || !readyToOptimize || (ordersWithGeocode.length === 0 && retailToRoute.length === 0 && selectedVisits.length === 0 && selectedCustomStops.length === 0)}
              data-testid="button-optimize-route"
            >
              <Route className="mr-2 h-4 w-4" />
              {optimizeRouteMutation.isPending ? "Optimizing..." : savedRoutePending ? "Checking saved route..." : optimizedRoute?.route ? "Re-optimize Route" : "Optimize Route"}
            </Button>
          </div>
        </div>

        {savedRouteFailed && !savedRouteKnown && (
          <div
            className="mb-6 flex flex-wrap items-center gap-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300"
            data-testid="text-route-load-failed"
          >
            <span className="min-w-[16rem] flex-1">
              Couldn't check whether this day already has a saved route, so Optimize Route is off. A route built now
              would replace a saved one, with its first stop and the visits and custom stops picked for it.
            </span>
            <Button type="button" variant="outline" size="sm" onClick={() => refetchSavedRoute()} data-testid="button-retry-saved-route">
              Try again
            </Button>
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-3">
          <div className="lg:col-span-2 space-y-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  Route Start/End Points
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <p className="text-sm font-medium mb-1">Start</p>
                    <Input
                      value={startAddress}
                      onChange={(e) => setStartAddress(e.target.value)}
                      placeholder="Ballard Facility (default)"
                      data-testid="input-route-start"
                    />
                  </div>
                  <div>
                    <p className="text-sm font-medium mb-1">End</p>
                    <Input
                      value={endAddress}
                      onChange={(e) => setEndAddress(e.target.value)}
                      placeholder="Ballard Facility (default)"
                      data-testid="input-route-end"
                    />
                    <div className="flex gap-2 mt-2">
                      <Button
                        type="button"
                        variant={endAddress === "" ? "secondary" : "outline"}
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() => setEndAddress("")}
                        data-testid="button-end-brewery"
                      >
                        Brewery
                      </Button>
                      <Button
                        type="button"
                        variant={endAddress === SEATAC_ADDRESS ? "secondary" : "outline"}
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() => setEndAddress(SEATAC_ADDRESS)}
                        data-testid="button-end-seatac"
                      >
                        Sea-Tac Airport
                      </Button>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" data-testid="text-first-stop">
                  <Flag className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  {activeFirstStop && firstStopLabel ? (
                    <>
                      <span>
                        <span className="font-medium">First stop:</span> {firstStopLabel}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setFirstStop(null)}
                        data-testid="button-clear-first-stop"
                      >
                        Clear
                      </Button>
                      <span className="basis-full text-muted-foreground">
                        The route goes there straight from the start, then to the other stops in the best order.
                        {!firstStopApplied && " Applies the next time you hit Optimize Route."}
                      </span>
                    </>
                  ) : routeFirst?.firstStop ? (
                    <span className="text-muted-foreground">
                      No first stop tagged. The route below was built to go to {routeFirst.name} first; optimize again to
                      build it without.
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      No first stop tagged. To go to one stop before the others, press First stop on its row.
                    </span>
                  )}
                </div>
                {facility && (
                  <p className="text-sm text-muted-foreground">
                    Leave blank to use the brewery: {facility.address}, {facility.city}, {facility.state}{" "}
                    {facility.zipCode}. Applies the next time you hit Optimize Route.
                  </p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <div>
                    <CardTitle className="flex items-center gap-2">
                      Deliveries for {format(selectedDate, "MMMM d, yyyy")}
                    </CardTitle>
                    <CardDescription data-testid="text-deliveries-summary">
                      {openDeliveries.length} {openDeliveries.length === 1 ? 'delivery' : 'deliveries'} to route
                      {deliveredAlready.length > 0 && ` · ${deliveredAlready.length} already delivered`}
                    </CardDescription>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => geocodeAllMutation.mutate()}
                    disabled={geocodeAllMutation.isPending}
                    data-testid="button-geocode-all"
                  >
                    <RefreshCw className={`mr-2 h-4 w-4 ${geocodeAllMutation.isPending ? "animate-spin" : ""}`} />
                    Geocode All
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {ordersLoading ? (
                  <div className="text-center py-8 text-muted-foreground">
                    Loading deliveries...
                  </div>
                ) : deliveryOrdersRead === undefined ? (
                  // Not the same as a day with none: say so, and offer another go.
                  <div className="flex flex-col items-center gap-3 py-8 text-center text-sm text-muted-foreground" data-testid="text-orders-load-failed">
                    <span>
                      {ordersFailed
                        ? "Couldn't load this day's deliveries."
                        : "Waiting for a connection to load this day's deliveries."}
                    </span>
                    <Button type="button" variant="outline" size="sm" onClick={() => refetchOrders()} data-testid="button-retry-orders">
                      Try again
                    </Button>
                  </div>
                ) : deliveryOrders.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground">
                    No deliveries scheduled for this date
                  </div>
                ) : (
                  <div className="space-y-4">
                    {ordersWithoutGeocode.length > 0 && (
                      <div className="bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 rounded-md p-3 mb-4">
                        <p className="text-sm text-amber-700 dark:text-amber-300">
                          {ordersWithoutGeocode.length} location(s) need geocoding before route optimization.
                          Click "Geocode All" to process them.
                        </p>
                      </div>
                    )}
                    {openDeliveries.map((order) => (
                      <div
                        key={order.id}
                        className="flex flex-wrap items-center justify-between gap-2 p-3 border rounded-md"
                        data-testid={`delivery-order-${order.id}`}
                      >
                        <div className="flex items-center gap-3">
                          <div>
                            <p className="font-medium">
                              <WholesaleCustomerLink id={order.customer ? order.customerId : null}>{order.customer?.businessName || "Unknown"}</WholesaleCustomerLink>
                              {order.location?.locationName && order.location.locationName !== "Main Location" && (
                                <span className="font-normal text-muted-foreground"> — {order.location.locationName}</span>
                              )}
                            </p>
                            {order.location && (
                              <p className="text-sm text-muted-foreground">
                                {order.location.address}, {order.location.city}
                              </p>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            variant={order.location?.latitude ? "default" : "secondary"}
                          >
                            {order.location?.latitude ? "Geocoded" : "Needs Geocoding"}
                          </Badge>
                          <Badge variant="outline">${Number(order.totalAmount).toFixed(2)}</Badge>
                          {order.location?.latitude && order.location?.longitude && (
                            <FirstStopToggle
                              pressed={sameStop(activeFirstStop, { type: "order", id: order.id })}
                              onToggle={() => toggleFirstStop({ type: "order", id: order.id })}
                              testId={`button-first-stop-order-${order.id}`}
                            />
                          )}
                        </div>
                      </div>
                    ))}
                    {deliveredAlready.length > 0 && (
                      <div className="pt-3 border-t space-y-2" data-testid="section-delivered-already">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          Already delivered — not routed
                        </p>
                        {deliveredAlready.map((order) => (
                          <div
                            key={order.id}
                            className="flex items-center justify-between px-3 py-2 rounded-md bg-muted/40 text-sm text-muted-foreground"
                            data-testid={`delivered-order-${order.id}`}
                          >
                            <span>
                              <WholesaleCustomerLink id={order.customer ? order.customerId : null}>{order.customer?.businessName || "Unknown"}</WholesaleCustomerLink>
                              {order.location?.locationName && order.location.locationName !== "Main Location" && ` — ${order.location.locationName}`}
                            </span>
                            <Badge variant="outline">Delivered</Badge>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>

            <RetailDeliveriesCard
              day={dateKey}
              routedIds={optimizedRoute ? new Set(optimizedRoute.stops.filter((s) => s.type === "retail").map((s) => String(s.id))) : null}
              firstStopToggle={(orderId) => (
                <FirstStopToggle
                  pressed={sameStop(activeFirstStop, { type: "retail", id: orderId })}
                  onToggle={() => toggleFirstStop({ type: "retail", id: orderId })}
                  testId={`button-first-stop-retail-${orderId}`}
                />
              )}
            />

            {savedRouteLoading && !optimizedRoute && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="text-route-loading">
                <Loader2 className="w-4 h-4 animate-spin" /> Checking for a saved route…
              </div>
            )}

            {optimizedRoute && optimizedRoute.stops.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    Optimized Route
                  </CardTitle>
                  {optimizedRoute.generatedAt && (
                    <p className="text-xs text-muted-foreground" data-testid="text-route-provenance">
                      Saved {format(new Date(optimizedRoute.generatedAt), "MMM d 'at' h:mm a")}
                      {optimizedRoute.generatedBy ? ` by ${optimizedRoute.generatedBy}` : ""} — the same route on every computer.
                      Reverse and drag changes are saved too; Re-optimize starts over.
                    </p>
                  )}
                  <CardDescription>
                    Total: {formatDistance(optimizedRoute.totalDistance)} -{" "}
                    {formatDuration(optimizedRoute.totalDuration)}
                    {optimizedRoute.route?.id && (
                      <>
                        <Button
                          variant="outline"
                          size="sm"
                          className="ml-3"
                          onClick={() => window.open(`/api/delivery/routes/${optimizedRoute.route!.id}/packet`, "_blank")}
                          data-testid="button-print-packet"
                        >
                          Print delivery packet
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="ml-2"
                          disabled={reverseMutation.isPending}
                          onClick={() => reverseMutation.mutate({ routeId: optimizedRoute.route!.id, day: dateKey })}
                          data-testid="button-reverse-route"
                        >
                          {reverseMutation.isPending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <ArrowLeftRight className="w-4 h-4 mr-1" />}
                          Reverse route
                        </Button>
                      </>
                    )}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {/* ETA controls: leave time + minutes per stop feed the per-stop ETAs */}
                  <div className="flex flex-wrap items-center gap-4 mb-4 text-sm">
                    <label className="flex items-center gap-2">
                      <span className="text-muted-foreground">Leave at</span>
                      <Input type="time" value={departTime} onChange={(e) => setDepartTime(e.target.value)}
                        className="w-28 h-8" data-testid="input-depart-time" />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-muted-foreground">Time per stop</span>
                      <Input type="number" min={0} max={120} value={stopMinutes}
                        onChange={(e) => setStopMinutes(Math.max(0, Number(e.target.value) || 0))}
                        className="w-20 h-8" data-testid="input-stop-minutes" />
                      <span className="text-muted-foreground">min</span>
                    </label>
                    <span className="text-muted-foreground">
                      {optimizedRoute.end && optimizedRoute.end.label !== "Ballard Facility" ? "At end point" : "Back at facility"} ~{(() => {
                        const dwellTotal = optimizedRoute.stops.reduce((s, st) => s + dwellFor(String(st.id)) * 60, 0);
                        const total = optimizedRoute.totalDuration + dwellTotal;
                        const [h, m] = departTime.split(":").map(Number);
                        const d = new Date(); d.setHours(0, Math.round((h * 3600 + m * 60 + total) / 60), 0, 0);
                        return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
                      })()}
                    </span>
                    <span className="text-xs text-muted-foreground">Drag stops to reorder — times recalculate.</span>
                  </div>
                  {routeMapUrl && (
                    <img
                      src={routeMapUrl}
                      alt="Route map with numbered stops"
                      className="w-full rounded-md border mb-4"
                      loading="lazy"
                      data-testid="img-route-map"
                    />
                  )}
                  <div className="space-y-3">
                    <div className="flex items-center gap-3 p-3 bg-primary/5 rounded-md">
                      <div className="w-8 h-8 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-sm font-bold">
                        S
                      </div>
                      <div>
                        <p className="font-medium">Start: {optimizedRoute.start?.label ?? "Ballard Facility"}</p>
                        {(!optimizedRoute.start || optimizedRoute.start.label === "Ballard Facility") && (
                          <p className="text-sm text-muted-foreground">
                            {facility?.address}
                          </p>
                        )}
                      </div>
                    </div>

                    {optimizedRoute.stops.map((stop, index) => (
                      <div
                        key={stop.id}
                        className={`flex items-center gap-3 p-3 border rounded-md cursor-grab active:cursor-grabbing ${reorderMutation.isPending ? "opacity-60" : ""}`}
                        draggable
                        onDragStart={() => { dragIndexRef.current = index; }}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={(e) => { e.preventDefault(); dropOnIndex(index); }}
                        data-testid={`optimized-stop-${index}`}
                      >
                        <GripVertical className="w-4 h-4 text-muted-foreground shrink-0" aria-hidden />
                        <div className="w-8 h-8 rounded-full bg-muted text-foreground flex items-center justify-center text-sm font-bold">
                          {index + 1}
                        </div>
                        <div className="flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <p className="font-medium">{stop.name}</p>
                            {stop.firstStop && index === 0 && (
                              <Badge variant="secondary" className="gap-1 font-normal" data-testid="badge-first-stop">
                                <Flag className="h-3 w-3" aria-hidden />
                                First stop
                              </Badge>
                            )}
                          </div>
                          <p className="text-sm text-muted-foreground">
                            {stop.address}
                          </p>
                          {etaFor(index) && (
                            <p className="text-sm font-medium text-foreground/80 flex items-center gap-1.5" data-testid={`eta-${index}`}>
                              ETA {etaFor(index)} ·
                              <Input
                                type="number"
                                min={0}
                                max={120}
                                value={dwellFor(String(stop.id))}
                                onChange={(e) => setDwellOverrides((prev) => ({ ...prev, [String(stop.id)]: Math.max(0, Number(e.target.value) || 0) }))}
                                onClick={(e) => e.stopPropagation()}
                                draggable={false}
                                onDragStart={(e) => { e.preventDefault(); e.stopPropagation(); }}
                                className="h-6 w-14 px-1 text-sm text-center inline-block"
                                data-testid={`input-dwell-${index}`}
                              />
                              min stop
                            </p>
                          )}
                        </div>
                        <div className="text-right text-sm">
                          {stop.distanceFromPrevious && (
                            <p className="text-muted-foreground">
                              +{formatDistance(stop.distanceFromPrevious)}
                            </p>
                          )}
                          {stop.durationFromPrevious && (
                            <p className="text-muted-foreground">
                              +{formatDuration(stop.durationFromPrevious)}
                            </p>
                          )}
                        </div>
                        <Badge variant={stop.type === "order" || stop.type === "retail" ? "default" : "outline"}>
                          {stop.type === "order" ? "Delivery" : stop.type === "retail" ? "Retail" : stop.type === "visit" ? "Visit" : "Custom"}
                        </Badge>
                      </div>
                    ))}

                    <div className="flex items-center gap-3 p-3 bg-primary/5 rounded-md">
                      <div className="w-8 h-8 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-sm font-bold">
                        E
                      </div>
                      <div>
                        <p className="font-medium">End: {optimizedRoute.end?.label ?? "Ballard Facility"}</p>
                        {(!optimizedRoute.end || optimizedRoute.end.label === "Ballard Facility") && (
                          <p className="text-sm text-muted-foreground">
                            {facility?.address}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>

          <div className="space-y-6">
            {stockCheck && stockCheck.rows.length > 0 && (
              <Card className={stockCheck.shortages > 0 ? "border-red-300 dark:border-red-800" : ""} data-testid="card-stock-check">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    Stock Check
                    {stockCheck.shortages > 0 ? (
                      <Badge variant="destructive">{stockCheck.shortages} short</Badge>
                    ) : (
                      <Badge className="bg-green-600 hover:bg-green-600">Covered</Badge>
                    )}
                  </CardTitle>
                  <CardDescription>
                    {stockCheck.shortages > 0
                      ? "The shelf can't cover this day yet — pack or brew before the run."
                      : "Everything on this day's orders is on the shelf."}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="space-y-1.5">
                    {stockCheck.rows.map((r) => (
                      <div key={r.label} className="flex items-center justify-between text-sm" data-testid={`stock-row-${r.label}`}>
                        <span className={r.short ? "text-red-700 dark:text-red-400 font-medium" : ""}>{r.label}</span>
                        <span className={r.short ? "text-red-700 dark:text-red-400 font-medium tabular-nums" : "text-muted-foreground tabular-nums"}>
                          {r.needed} needed · {r.inStock == null ? "not tracked" : `${r.inStock} on hand`}
                          {r.short && ` · short ${r.needed - (r.inStock ?? 0)}`}
                        </span>
                      </div>
                    ))}
                  </div>
                </CardContent>
              </Card>
            )}
            <Card data-testid="card-visits">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  Visits this week
                </CardTitle>
                <CardDescription>
                  Leads tagged for the week of {visitsData ? visitWeekLabel(visitsData.week) : "…"} — tick one to make it a stop
                </CardDescription>
              </CardHeader>
              <CardContent>
                {visitsLoading ? (
                  <div className="text-center py-4 text-muted-foreground text-sm">
                    Loading...
                  </div>
                ) : visitsData === undefined ? (
                  <div className="flex flex-col items-center gap-3 py-4 text-center text-sm text-muted-foreground" data-testid="text-visits-load-failed">
                    <span>
                      {visitsFailed
                        ? `Couldn't load this week's visits.${selectedVisits.length > 0 ? " The ones picked for this day's route stay picked." : ""}`
                        : "Waiting for a connection to load this week's visits."}
                    </span>
                    <Button type="button" variant="outline" size="sm" onClick={() => refetchVisits()} data-testid="button-retry-visits">
                      Try again
                    </Button>
                  </div>
                ) : visits.length === 0 ? (
                  <div className="text-center py-4 text-muted-foreground text-sm">
                    No leads tagged for this week. Tag one from the Leads page.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {visits.map((visit) => (
                      <div
                        key={visit.id}
                        className="flex items-start gap-2 p-2 border rounded-md"
                        data-testid={`visit-${visit.id}`}
                      >
                        <Checkbox
                          id={`visit-${visit.id}`}
                          checked={selectedVisits.includes(visit.id)}
                          disabled={!visit.geocoded}
                          onCheckedChange={() => toggleVisit(visit.id)}
                          data-testid={`checkbox-visit-${visit.id}`}
                        />
                        <div className="flex-1 min-w-0">
                          <label htmlFor={`visit-${visit.id}`} className="font-medium text-sm cursor-pointer">
                            {visit.businessName}
                          </label>
                          <p className="text-xs text-muted-foreground truncate">
                            {visit.address ?? "No address on the lead"}
                            {visit.contactName ? ` · ${visit.contactName}` : ""}
                          </p>
                        </div>
                        {selectedVisits.includes(visit.id) && visit.geocoded && (
                          <FirstStopToggle
                            pressed={sameStop(activeFirstStop, { type: "visit", id: visit.id })}
                            onToggle={() => toggleFirstStop({ type: "visit", id: visit.id })}
                            testId={`button-first-stop-visit-${visit.id}`}
                          />
                        )}
                        {visit.visitedAt ? (
                          <Badge variant="secondary" className="font-normal">Visited</Badge>
                        ) : !visit.address ? (
                          <Badge variant="secondary" className="font-normal">Needs address</Badge>
                        ) : !visit.geocoded ? (
                          <Badge variant="secondary" className="font-normal">Needs geocoding</Badge>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2">
                    Custom Stops
                  </CardTitle>
                  <Dialog open={isAddStopOpen} onOpenChange={setIsAddStopOpen}>
                    <DialogTrigger asChild>
                      <Button size="sm" data-testid="button-add-custom-stop">
                        <Plus className="h-4 w-4" />
                      </Button>
                    </DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Add Custom Stop</DialogTitle>
                        <DialogDescription>
                          Add a non-order delivery location (e.g., bank, supplier)
                        </DialogDescription>
                      </DialogHeader>
                      <Form {...form}>
                        <form onSubmit={form.handleSubmit(onSubmitStop)} className="space-y-4">
                          <FormField
                            control={form.control}
                            name="name"
                            render={({ field }) => (
                              <FormItem>
                                <FormLabel>Name</FormLabel>
                                <FormControl>
                                  <Input
                                    placeholder="e.g., US Bank Ballard"
                                    {...field}
                                    data-testid="input-stop-name"
                                  />
                                </FormControl>
                                <FormMessage />
                              </FormItem>
                            )}
                          />
                          <AddressAutofillFields
                            addressValue={form.watch("address")}
                            cityValue={form.watch("city")}
                            stateValue={form.watch("state")}
                            zipCodeValue={form.watch("zipCode")}
                            onAddressChange={(val) => form.setValue("address", val, { shouldDirty: true, shouldValidate: true })}
                            onCityChange={(val) => form.setValue("city", val, { shouldDirty: true, shouldValidate: true })}
                            onStateChange={(val) => form.setValue("state", val, { shouldDirty: true, shouldValidate: true })}
                            onZipCodeChange={(val) => form.setValue("zipCode", val, { shouldDirty: true, shouldValidate: true })}
                            addressPlaceholder="Start typing an address..."
                            cityPlaceholder="Seattle"
                            statePlaceholder="WA"
                            zipPlaceholder="98107"
                            addressTestId="input-stop-address"
                            cityTestId="input-stop-city"
                            stateTestId="input-stop-state"
                            zipTestId="input-stop-zip"
                            addressError={form.formState.errors.address?.message}
                            cityError={form.formState.errors.city?.message}
                            stateError={form.formState.errors.state?.message}
                            zipError={form.formState.errors.zipCode?.message}
                          />
                          <FormField
                            control={form.control}
                            name="notes"
                            render={({ field }) => (
                              <FormItem>
                                <FormLabel>Notes (optional)</FormLabel>
                                <FormControl>
                                  <Textarea
                                    placeholder="Any special instructions..."
                                    {...field}
                                    data-testid="input-stop-notes"
                                  />
                                </FormControl>
                                <FormMessage />
                              </FormItem>
                            )}
                          />
                          <DialogFooter>
                            <Button
                              type="submit"
                              disabled={createStopMutation.isPending}
                              data-testid="button-save-stop"
                            >
                              {createStopMutation.isPending ? "Adding..." : "Add Stop"}
                            </Button>
                          </DialogFooter>
                        </form>
                      </Form>
                    </DialogContent>
                  </Dialog>
                </div>
                <CardDescription>
                  Include non-order stops in route optimization
                </CardDescription>
              </CardHeader>
              <CardContent>
                {stopsLoading ? (
                  <div className="text-center py-4 text-muted-foreground">
                    Loading...
                  </div>
                ) : customStopsRead === undefined ? (
                  <div className="flex flex-col items-center gap-3 py-4 text-center text-sm text-muted-foreground" data-testid="text-stops-load-failed">
                    <span>
                      {stopsFailed
                        ? `Couldn't load the custom stops.${selectedCustomStops.length > 0 ? " The ones picked for this day's route stay picked." : ""}`
                        : "Waiting for a connection to load the custom stops."}
                    </span>
                    <Button type="button" variant="outline" size="sm" onClick={() => refetchStops()} data-testid="button-retry-stops">
                      Try again
                    </Button>
                  </div>
                ) : customStops.length === 0 ? (
                  <div className="text-center py-4 text-muted-foreground text-sm">
                    No custom stops added yet
                  </div>
                ) : (
                  <div className="space-y-2">
                    {customStops.map((stop) => (
                      <div
                        key={stop.id}
                        className="flex items-start gap-2 p-2 border rounded-md"
                        data-testid={`custom-stop-${stop.id}`}
                      >
                        <Checkbox
                          id={stop.id}
                          checked={selectedCustomStops.includes(stop.id)}
                          onCheckedChange={() => toggleCustomStop(stop.id)}
                          data-testid={`checkbox-stop-${stop.id}`}
                        />
                        <div className="flex-1 min-w-0">
                          <label
                            htmlFor={stop.id}
                            className="font-medium text-sm cursor-pointer"
                          >
                            {stop.name}
                          </label>
                          <p className="text-xs text-muted-foreground truncate">
                            {stop.address}, {stop.city}
                          </p>
                        </div>
                        {selectedCustomStops.includes(stop.id) && stop.latitude && stop.longitude && (
                          <FirstStopToggle
                            pressed={sameStop(activeFirstStop, { type: "custom", id: stop.id })}
                            onToggle={() => toggleFirstStop({ type: "custom", id: stop.id })}
                            testId={`button-first-stop-custom-${stop.id}`}
                          />
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6"
                          onClick={() => deleteStopMutation.mutate(stop.id)}
                          data-testid={`button-delete-stop-${stop.id}`}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  Summary
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Delivery Orders:</span>
                    <span className="font-medium" data-testid="text-summary-open">{openDeliveries.length}</span>
                  </div>
                  {deliveredAlready.length > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Already Delivered:</span>
                      <span className="font-medium" data-testid="text-summary-delivered">{deliveredAlready.length}</span>
                    </div>
                  )}
                  {retailOpenCount > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Retail Orders:</span>
                      <span className="font-medium" data-testid="text-summary-retail">{retailOpenCount}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Ready for Routing:</span>
                    <span className="font-medium" data-testid="text-summary-ready">{ordersWithGeocode.length + retailToRoute.length}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Custom Stops Selected:</span>
                    <span className="font-medium">{selectedCustomStops.length}</span>
                  </div>
                  {optimizedRoute && optimizedRoute.stops.length > 0 && (
                    <>
                      <hr className="my-2" />
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Total Distance:</span>
                        <span className="font-medium">
                          {formatDistance(optimizedRoute.totalDistance)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Est. Duration:</span>
                        <span className="font-medium">
                          {formatDuration(optimizedRoute.totalDuration)}
                        </span>
                      </div>
                    </>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </StaffLayout>
  );
}
