/**
 * Retail orders on a delivery day, on Deliveries & Routes (owner, 2026-12-22: "i want to
 * have the option to add retail orders to deliveries and add an address and notes if
 * necessary").
 *
 * The card lists the day's retail deliveries and is where one is added, changed or taken
 * off. What a delivery is: shared/retail-delivery.ts. Every one still to go that has a
 * map pin is a stop the next Optimize routes, with no box to tick, like a wholesale order.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { Check, ChevronsUpDown, Loader2, Pencil, Plus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Form } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { AddressAutofillFields } from "@/components/address-autofill";
import { RetailCustomerLink } from "@/components/customers/customer-link";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { dayInWords, type RetailDelivery, type RetailDeliveryCandidate, type RetailDeliverySaved } from "@shared/retail-delivery";

/** One day's retail deliveries, kept live like the day's wholesale orders. */
export function useRetailDeliveries(day: string) {
  return useQuery<RetailDelivery[]>({
    queryKey: ["/api/delivery/retail", day],
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });
}

const linesInWords = (lines: Array<{ label: string; quantity: number }>) => lines.map((l) => `${l.quantity} × ${l.label}`).join(", ");

const key = (text: string | null | undefined) => (text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The orders a typed text suggests, best first: by the customer's name, then the order number. */
function suggestOrders(orders: RetailDeliveryCandidate[], text: string): RetailDeliveryCandidate[] {
  const typed = key(text);
  if (!typed) return orders;
  const ranked: Array<{ order: RetailDeliveryCandidate; rank: number }> = [];
  for (const order of orders) {
    const name = key(order.customerName);
    const words = order.customerName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const rank = name.startsWith(typed)
      ? 0
      : words.some((_, i) => words.slice(i).join("").startsWith(typed))
        ? 1
        : name.includes(typed)
          ? 2
          : key(order.orderNumber).includes(typed)
            ? 3
            : -1;
    if (rank >= 0) ranked.push({ order, rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map((r) => r.order);
}

/** Where an order stands now, for the picker: "Pickup Thu, Dec 24", "Delivery Wed, Dec 23", "No day set". */
function standsNow(order: RetailDeliveryCandidate): string {
  if (!order.scheduledDay) return order.delivery ? "Delivery, no day set" : "No pickup day set";
  return `${order.delivery ? "Delivery" : "Pickup"} ${dayInWords(order.scheduledDay)}`;
}

type FormState = {
  orderId: string | null;
  date: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  zip: string;
  notes: string;
};

const emptyForm = (date: string): FormState => ({ orderId: null, date, address1: "", address2: "", city: "", state: "WA", zip: "", notes: "" });

const FROM_WORDS: Record<NonNullable<RetailDeliveryCandidate["suggested"]>["from"], string | null> = {
  order: null,
  last_delivery: "Filled in from this customer's last delivery. Change it if this one goes somewhere else.",
  account: "Filled in from the address on this customer's account. Change it if the order goes somewhere else.",
};

/**
 * The dialog that puts a retail order on a delivery day, or changes one that is on it.
 * `editing` is the delivery being changed; without it, an order is picked first.
 */
function RetailDeliveryDialog({
  open,
  onOpenChange,
  day,
  editing,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  day: string;
  editing: RetailDelivery | null;
  onSaved: (saved: RetailDeliverySaved) => void;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState<FormState>(emptyForm(day));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [tried, setTried] = useState(false);
  const set = (changes: Partial<FormState>) => setForm((prev) => ({ ...prev, ...changes }));
  // The shared address fields are built from form parts that look for a form around
  // them. This one holds nothing: the values are in `form` above.
  const addressFieldsForm = useForm();

  // Every opening starts from the delivery being changed, or from nothing.
  useEffect(() => {
    if (!open) return;
    setTried(false);
    setTyped("");
    setForm(editing
      ? {
          orderId: editing.id,
          date: editing.day || day,
          address1: editing.address1,
          address2: editing.address2 ?? "",
          city: editing.city,
          state: editing.state || "WA",
          zip: editing.zip,
          notes: editing.notes ?? "",
        }
      : emptyForm(day));
  }, [open, editing?.id, day]);

  const {
    data: candidates,
    isLoading: candidatesLoading,
    isError: candidatesFailed,
    refetch: refetchCandidates,
  } = useQuery<RetailDeliveryCandidate[]>({
    queryKey: ["/api/delivery/retail-candidates"],
    enabled: open && !editing,
    staleTime: 0,
  });
  // An order already on this day is changed from its row, not added again.
  const pickable = useMemo(
    () => (candidates ?? []).filter((c) => !(c.delivery && c.scheduledDay === day)),
    [candidates, day],
  );
  const suggestions = useMemo(() => suggestOrders(pickable, typed), [pickable, typed]);
  const chosen = editing ? null : pickable.find((c) => c.id === form.orderId) ?? null;

  const pick = (order: RetailDeliveryCandidate) => {
    const s = order.suggested;
    set({
      orderId: order.id,
      address1: s?.address1 ?? "",
      address2: s?.address2 ?? "",
      city: s?.city ?? "",
      state: s?.state || "WA",
      zip: s?.zip ?? "",
      notes: order.notes ?? "",
    });
    setPickerOpen(false);
    setTyped("");
  };

  const problems = {
    order: form.orderId ? null : "Choose the order.",
    date: /^\d{4}-\d{2}-\d{2}$/.test(form.date) ? null : "Choose the delivery day.",
    address1: form.address1.trim().length >= 3 ? null : "Enter the street address.",
    city: form.city.trim().length >= 2 ? null : "Enter the city.",
  };
  const blocked = Object.values(problems).some(Boolean);

  const save = useMutation({
    mutationFn: async (): Promise<RetailDeliverySaved> =>
      apiRequest("PUT", `/api/delivery/retail/${form.orderId}`, {
        date: form.date,
        address1: form.address1.trim(),
        address2: form.address2.trim() || null,
        city: form.city.trim(),
        state: form.state.trim() || "WA",
        zip: form.zip.trim(),
        notes: form.notes.trim() || null,
      }),
    onSuccess: (saved) => {
      onSaved(saved);
      onOpenChange(false);
    },
    onError: (error: unknown) => {
      toast({
        title: editing ? "The delivery wasn't changed" : "The order wasn't added",
        description: apiErrorMessage(error, "It couldn't be saved. Try again in a moment."),
        variant: "destructive",
      });
    },
  });

  const submit = () => {
    setTried(true);
    if (!blocked) save.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!save.isPending) onOpenChange(o); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="dialog-retail-delivery">
        <DialogHeader>
          <DialogTitle>{editing ? "Change this delivery" : "Add a retail order to deliveries"}</DialogTitle>
          <DialogDescription>
            {editing
              ? `${editing.customerName}, order #${editing.orderNumber}.`
              : "The order is driven to the customer instead of picked up. It becomes a stop on the day's route."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {!editing && (
            <div className="space-y-1.5">
              <Label>Order</Label>
              {candidates === undefined && !candidatesLoading ? (
                <div className="flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm text-muted-foreground" data-testid="text-candidates-load-failed">
                  <span className="flex-1">
                    {candidatesFailed ? "The open retail orders couldn't be loaded." : "Waiting for a connection to load the open retail orders."}
                  </span>
                  <Button type="button" variant="outline" size="sm" onClick={() => refetchCandidates()}>Try again</Button>
                </div>
              ) : (
                <Popover open={pickerOpen} onOpenChange={(o) => { setPickerOpen(o); if (!o) setTyped(""); }}>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      role="combobox"
                      aria-expanded={pickerOpen}
                      className={cn("w-full justify-between font-normal", !chosen && "text-muted-foreground")}
                      disabled={candidatesLoading}
                      data-testid="button-pick-retail-order"
                    >
                      <span className="truncate">
                        {candidatesLoading
                          ? "Loading the open retail orders..."
                          : chosen
                            ? `${chosen.customerName} · #${chosen.orderNumber}`
                            : pickable.length === 0 ? "No open retail orders to add" : "Type a customer's name or an order number"}
                      </span>
                      <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-[--radix-popover-trigger-width] min-w-[320px] max-w-[calc(100vw-2rem)] p-0" align="start">
                    <Command shouldFilter={false}>
                      <CommandInput value={typed} onValueChange={setTyped} placeholder="Customer or order number" data-testid="input-pick-retail-order" />
                      <CommandList>
                        <CommandEmpty>
                          {typed.trim() ? `No open retail order matches "${typed.trim()}".` : "No open retail orders to add."}
                        </CommandEmpty>
                        <CommandGroup>
                          {suggestions.map((order) => (
                            <CommandItem key={order.id} value={order.id} onSelect={() => pick(order)} data-testid={`option-retail-order-${order.id}`}>
                              <Check className={cn("mr-2 h-4 w-4 shrink-0", form.orderId === order.id ? "opacity-100" : "opacity-0")} />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate">
                                  <span className="font-medium">{order.customerName}</span>
                                  <span className="text-muted-foreground"> · #{order.orderNumber} · {standsNow(order)}</span>
                                </span>
                                {order.lines.length > 0 && (
                                  <span className="block truncate text-xs text-muted-foreground">{linesInWords(order.lines)}</span>
                                )}
                              </span>
                            </CommandItem>
                          ))}
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              )}
              {tried && problems.order && <p className="text-sm text-destructive">{problems.order}</p>}
              {chosen && (
                <p className="text-sm text-muted-foreground" data-testid="text-chosen-order">
                  {standsNow(chosen)}
                  {chosen.lines.length > 0 && `. ${linesInWords(chosen.lines)}`}
                </p>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="retail-delivery-day">Delivery day</Label>
            <Input
              id="retail-delivery-day"
              type="date"
              className="w-44"
              value={form.date}
              onChange={(e) => set({ date: e.target.value })}
              data-testid="input-retail-delivery-day"
            />
            {tried && problems.date && <p className="text-sm text-destructive">{problems.date}</p>}
            {!problems.date && form.date !== day && (
              <p className="text-sm text-muted-foreground" data-testid="text-other-day">
                This is {dayInWords(form.date, "EEEE, MMMM d")}, not the day on the page: it will show on that day's list.
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Form {...addressFieldsForm}>
              <AddressAutofillFields
                addressValue={form.address1}
                cityValue={form.city}
                stateValue={form.state}
                zipCodeValue={form.zip}
                onAddressChange={(v) => set({ address1: v })}
                onCityChange={(v) => set({ city: v })}
                onStateChange={(v) => set({ state: v })}
                onZipCodeChange={(v) => set({ zip: v })}
                addressTestId="input-retail-delivery-address"
                cityTestId="input-retail-delivery-city"
                stateTestId="input-retail-delivery-state"
                zipTestId="input-retail-delivery-zip"
                addressError={tried ? problems.address1 ?? undefined : undefined}
                cityError={tried ? problems.city ?? undefined : undefined}
              />
            </Form>
            {chosen?.suggested && FROM_WORDS[chosen.suggested.from] && (
              <p className="text-sm text-muted-foreground" data-testid="text-address-from">{FROM_WORDS[chosen.suggested.from]}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="retail-delivery-unit">Apartment, unit or suite (optional)</Label>
            <Input
              id="retail-delivery-unit"
              value={form.address2}
              maxLength={100}
              onChange={(e) => set({ address2: e.target.value })}
              data-testid="input-retail-delivery-unit"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="retail-delivery-notes">Notes for the driver (optional)</Label>
            <Textarea
              id="retail-delivery-notes"
              value={form.notes}
              maxLength={1000}
              rows={3}
              onChange={(e) => set({ notes: e.target.value })}
              data-testid="input-retail-delivery-notes"
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="button" onClick={submit} disabled={save.isPending} data-testid="button-save-retail-delivery">
            {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {editing ? "Save changes" : "Add to deliveries"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RetailDeliveriesCard({
  day,
  routedIds,
  firstStopToggle,
}: {
  /** The day on the page, YYYY-MM-DD. */
  day: string;
  /** The retail orders the day's saved route goes to; null when the day has no saved route. */
  routedIds: Set<string> | null;
  /** The "First stop" tag for a delivery's row, from the page that keeps the tag. */
  firstStopToggle: (orderId: string) => ReactNode;
}) {
  const { toast } = useToast();
  const { data: read, isLoading, isError, refetch } = useRetailDeliveries(day);
  const deliveries = read ?? [];
  const open = deliveries.filter((d) => !d.delivered);
  const delivered = deliveries.filter((d) => d.delivered);
  const unplaced = open.filter((d) => d.latitude == null || d.longitude == null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<RetailDelivery | null>(null);
  const [removing, setRemoving] = useState<RetailDelivery | null>(null);

  // A delivery changes the day's stops, the stock the day needs and the orders board.
  const refreshAfterChange = (routesCleared: number) => {
    queryClient.invalidateQueries({ queryKey: ["/api/delivery/retail"] });
    queryClient.invalidateQueries({ queryKey: ["/api/delivery/retail-candidates"] });
    queryClient.invalidateQueries({ queryKey: ["/api/delivery/stock-check"] });
    queryClient.invalidateQueries({ queryKey: ["/api/staff/orders-board"] });
    if (routesCleared > 0) queryClient.invalidateQueries({ queryKey: ["/api/delivery/routes/for-date"] });
  };

  const onSaved = (saved: RetailDeliverySaved) => {
    const d = saved.delivery;
    refreshAfterChange(saved.routesCleared);
    const said = [
      `${d.customerName}, ${dayInWords(d.day, "EEEE, MMMM d")}.`,
      d.day !== day ? "It is on that day's list, not this one." : null,
      saved.placed ? null : "The address couldn't be found on the map, so no route goes there yet. Check the address.",
      saved.routesCleared > 0 ? "The route saved for its old stop was cleared. Optimize again." : null,
    ].filter(Boolean).join(" ");
    toast({
      title: editing ? "Delivery changed" : "Added to deliveries",
      description: said,
      variant: saved.placed ? undefined : "destructive",
    });
  };

  const remove = useMutation({
    mutationFn: async (d: RetailDelivery): Promise<{ routesCleared: number }> => apiRequest("DELETE", `/api/delivery/retail/${d.id}`),
    onSuccess: (result, d) => {
      refreshAfterChange(result?.routesCleared ?? 0);
      setRemoving(null);
      toast({
        title: "Taken off deliveries",
        description: `${d.customerName}'s order is a pickup order again.${(result?.routesCleared ?? 0) > 0 ? " The route saved for this day was cleared. Optimize again." : ""}`,
      });
    },
    onError: (error: unknown) => {
      // It may have been delivered or taken off already: show the day as it is.
      refreshAfterChange(0);
      setRemoving(null);
      toast({
        title: "The order wasn't taken off",
        description: apiErrorMessage(error, "It couldn't be changed. Try again in a moment."),
        variant: "destructive",
      });
    },
  });

  return (
    <Card data-testid="card-retail-deliveries">
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div>
            <CardTitle>Retail orders</CardTitle>
            <CardDescription data-testid="text-retail-deliveries-summary">
              {read === undefined
                ? "Retail orders driven to the customer on this day"
                : `${open.length} to deliver${delivered.length > 0 ? ` · ${delivered.length} already delivered` : ""}`}
            </CardDescription>
          </div>
          <Button size="sm" onClick={() => { setEditing(null); setDialogOpen(true); }} data-testid="button-add-retail-delivery">
            <Plus className="mr-1 h-4 w-4" />
            Add retail order
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="py-6 text-center text-muted-foreground">Loading retail orders...</div>
        ) : read === undefined ? (
          // Not the same as a day with none: say so, and offer another go.
          <div className="flex flex-col items-center gap-3 py-6 text-center text-sm text-muted-foreground" data-testid="text-retail-deliveries-load-failed">
            <span>{isError ? "Couldn't load this day's retail orders." : "Waiting for a connection to load this day's retail orders."}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => refetch()} data-testid="button-retry-retail-deliveries">
              Try again
            </Button>
          </div>
        ) : deliveries.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            No retail orders on this day. Add one to drive it to the customer with the day's deliveries.
          </div>
        ) : (
          <div className="space-y-4">
            {unplaced.length > 0 && (
              <div className="rounded-md border border-amber-200 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950" data-testid="text-retail-unplaced">
                <p className="text-sm text-amber-700 dark:text-amber-300">
                  {unplaced.length === 1 ? "One address" : `${unplaced.length} addresses`} couldn't be found on the map, so the route
                  leaves {unplaced.length === 1 ? "it" : "them"} out. Open the order with the pencil and correct the address.
                </p>
              </div>
            )}
            {open.map((d) => {
              const placed = d.latitude != null && d.longitude != null;
              return (
                <div key={d.id} className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-3" data-testid={`retail-delivery-${d.id}`}>
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="font-medium">
                      <RetailCustomerLink userId={d.userId} email={d.customerEmail}>{d.customerName}</RetailCustomerLink>
                      <span className="font-normal text-muted-foreground"> · #{d.orderNumber}</span>
                    </p>
                    <p className="text-sm text-muted-foreground" data-testid={`text-retail-delivery-address-${d.id}`}>
                      {d.addressLine || "No address"}
                    </p>
                    {d.lines.length > 0 && <p className="text-sm text-muted-foreground">{linesInWords(d.lines)}</p>}
                    {d.notes && <p className="mt-1 text-sm" data-testid={`text-retail-delivery-notes-${d.id}`}>Driver: {d.notes}</p>}
                    {d.orderNotes && <p className="mt-1 text-sm text-muted-foreground">Order notes: {d.orderNotes}</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={placed ? "default" : "secondary"}>{placed ? "Geocoded" : "Address not found"}</Badge>
                    {d.due > 0
                      ? <Badge variant="outline" className="border-amber-400 text-amber-700 dark:text-amber-300">${d.due.toFixed(2)} due</Badge>
                      : <Badge variant="outline">${d.total.toFixed(2)} paid</Badge>}
                    {placed && routedIds && !routedIds.has(d.id) && (
                      <Badge variant="secondary" className="font-normal" data-testid={`badge-retail-unrouted-${d.id}`}>Not on the route yet</Badge>
                    )}
                    {placed && firstStopToggle(d.id)}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      title="Change the day, address or notes"
                      aria-label={`Change the delivery for ${d.customerName}`}
                      onClick={() => { setEditing(d); setDialogOpen(true); }}
                      data-testid={`button-edit-retail-delivery-${d.id}`}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      title="Take off deliveries"
                      aria-label={`Take ${d.customerName}'s order off deliveries`}
                      onClick={() => setRemoving(d)}
                      data-testid={`button-remove-retail-delivery-${d.id}`}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              );
            })}
            {delivered.length > 0 && (
              <div className="space-y-2 border-t pt-3" data-testid="section-retail-delivered">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Already delivered, not routed</p>
                {delivered.map((d) => (
                  <div key={d.id} className="flex items-center justify-between rounded-md bg-muted/40 px-3 py-2 text-sm text-muted-foreground" data-testid={`retail-delivered-${d.id}`}>
                    <span>
                      <RetailCustomerLink userId={d.userId} email={d.customerEmail}>{d.customerName}</RetailCustomerLink>
                      {` · #${d.orderNumber}`}
                    </span>
                    <Badge variant="outline">Delivered</Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </CardContent>

      <RetailDeliveryDialog open={dialogOpen} onOpenChange={setDialogOpen} day={day} editing={editing} onSaved={onSaved} />

      <AlertDialog open={!!removing} onOpenChange={(o) => { if (!o && !remove.isPending) setRemoving(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Take this order off deliveries?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing
                ? `${removing.customerName}'s order #${removing.orderNumber} becomes a pickup order again, on the day it had before. The address and the driver's notes are cleared.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              disabled={remove.isPending}
              onClick={(e) => { e.preventDefault(); if (removing) remove.mutate(removing); }}
              data-testid="button-confirm-remove-retail-delivery"
            >
              {remove.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Take it off
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
