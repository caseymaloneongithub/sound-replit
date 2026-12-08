import { useState, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest, apiErrorMessage } from "@/lib/queryClient";
import { refreshStockViews } from "@/lib/stock-views";
import { breweryWhen } from "@shared/material-count";
import { useToast } from "@/hooks/use-toast";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Loader2, Plus, Trash2, PackageCheck, Check,
} from "lucide-react";
import type { Supplier } from "@shared/schema";

// One delivery against a line, all of it or part (owner, 2026-12-08: "need to be able to
// mark purchase orders partially received"). Each one added its amount to stock.
type POReceipt = { id: string; units: number; receivedAt: string; receivedBy: string | null };
type POLine = {
  id: string; orderId: string; materialId: string;
  /** The amount ordered. */
  units: string;
  /** Closed: nothing more is expected, because it all came or the rest isn't coming. */
  delivered: boolean;
  /** Set when it was closed with less than was ordered. */
  closedShortAt: string | null;
  materialTitle: string; materialUnit: string;
  received: number; receipts: POReceipt[];
};
type PurchaseOrder = {
  id: string; supplierId: string; dateOrdered: string; dateDelivered: string | null;
  cost: string; notes: string | null; supplierName: string | null; lines: POLine[];
};
type MaterialLite = { id: string; title: string; unit: string; cost?: string; isActive: boolean };

const n = (v: string | number | null | undefined) => {
  const x = typeof v === "number" ? v : parseFloat(v ?? "0");
  return Number.isFinite(x) ? x : 0;
};
const money = (v: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v);
// The date is stored as UTC midnight of the day typed, so format its date PART —
// converting the instant to Pacific renders 5pm the previous evening, off by a day.
const fmtDate = (d: string) => {
  const [y, m, day] = d.slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, day).toLocaleDateString("en-US",
    { year: "numeric", month: "short", day: "numeric" });
};
// Local calendar date — toISOString() is UTC, which after 5pm Pacific is tomorrow.
const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const shortMaterial = (t: string) => {
  const i = t.indexOf(":");
  return i === -1 ? t : t.slice(i + 1).trim();
};
// A material's unit for an amount of it: "lb" stays "lb"; a counted unit is plural unless
// it's one ("1 label", "500 labels", "2 boxes").
const ABBREVIATED_UNITS = new Set(["lb", "lbs", "kg", "g", "oz", "gal", "l", "ml", "qt", "pt"]);
const unitWord = (unit: string, amount: number) => {
  const u = unit.trim();
  if (amount === 1 || ABBREVIATED_UNITS.has(u.toLowerCase()) || /s$/i.test(u)) return u;
  return /(x|ch|sh)$/i.test(u) ? `${u}es` : `${u}s`;
};

const fmtAmount = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 4 });
/** What's still to come on a line: ordered less received, never below nothing. */
const remainingOf = (l: POLine) => Math.max(0, Number((n(l.units) - l.received).toFixed(4)));

type LineState = "waiting" | "partial" | "received" | "short";
function lineState(l: POLine): LineState {
  if (l.delivered) return l.closedShortAt ? "short" : "received";
  return l.received > 0 ? "partial" : "waiting";
}

const GREEN = "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300";
const AMBER = "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300";
const BLUE = "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300";
const MUTED = "bg-muted text-muted-foreground";

function orderStatus(o: PurchaseOrder): { label: string; cls: string } {
  if (o.lines.length === 0) return { label: "No items", cls: MUTED };
  const states = o.lines.map(lineState);
  const anyReceived = o.lines.some((l) => l.received > 0);
  if (states.every((s) => s === "received")) return { label: "Delivered", cls: GREEN };
  if (states.every((s) => s === "received" || s === "short"))
    return anyReceived ? { label: "Delivered short", cls: MUTED } : { label: "Not coming", cls: MUTED };
  if (anyReceived) return { label: "Partially received", cls: AMBER };
  return { label: "Pending", cls: BLUE };
}

/**
 * One line's deliveries: each receipt with an Undo, a box for what came now, and "the rest
 * isn't coming" for a supplier that short-ships. Reads the line from the page's data, so it
 * shows each change as soon as it's saved.
 */
function LineDialog({ order, line }: { order: PurchaseOrder; line: POLine }) {
  const { toast } = useToast();
  const [amount, setAmount] = useState("");
  const ordered = n(line.units);
  const left = remainingOf(line);
  const state = lineState(line);
  const unit = line.materialUnit;
  const typed = n(amount);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/material-orders"] });
    refreshStockViews(); // stock and what's on order changed
  };
  const failed = (title: string) => (e: unknown) => {
    refresh(); // whatever changed underneath shows
    toast({ title, description: apiErrorMessage(e, "Please try again."), variant: "destructive" });
  };

  const receive = useMutation({
    mutationFn: async (units: number) =>
      apiRequest("POST", `/api/material-orders/lines/${line.id}/receipts`, { units, seenReceived: line.received }),
    onSuccess: (_d, units) => {
      refresh();
      setAmount("");
      toast({ title: `${fmtAmount(units)} ${unitWord(unit, units)} added to stock` });
    },
    onError: failed("Nothing was added"),
  });
  const undo = useMutation({
    mutationFn: async (receiptId: string) => apiRequest("DELETE", `/api/material-orders/receipts/${receiptId}`),
    onSuccess: () => {
      refresh();
      toast({ title: "Delivery undone", description: "Its amount came back off the stock." });
    },
    onError: failed("Not undone"),
  });
  const closeShort = useMutation({
    mutationFn: async (closedShort: boolean) =>
      apiRequest("POST", `/api/material-orders/lines/${line.id}/closed-short`, { closedShort }),
    onSuccess: (_d, closedShort) => {
      refresh();
      toast({ title: closedShort ? "Line closed" : "Back on order" });
    },
    onError: failed("Not changed"),
  });
  const busy = receive.isPending || undo.isPending || closeShort.isPending;

  const summary =
    state === "waiting" ? `Waiting for all ${fmtAmount(ordered)} ${unitWord(unit, ordered)}.`
    : state === "partial" ? `${fmtAmount(line.received)} of ${fmtAmount(ordered)} ${unitWord(unit, ordered)} received; ${fmtAmount(left)} still to come.`
    : state === "short" ? (line.received > 0
        ? `Closed with ${fmtAmount(line.received)} of ${fmtAmount(ordered)} ${unitWord(unit, ordered)} received. The rest isn't coming.`
        : "Closed: none of it is coming.")
    : line.received > ordered ? `${fmtAmount(line.received)} ${unitWord(unit, line.received)} received against ${fmtAmount(ordered)} ordered.`
    : `All ${fmtAmount(ordered)} ${unitWord(unit, ordered)} received.`;

  return (
    <>
      <DialogHeader>
        <DialogTitle>{shortMaterial(line.materialTitle)}</DialogTitle>
        <DialogDescription>
          {fmtAmount(ordered)} {unitWord(unit, ordered)} ordered from {order.supplierName ?? "the supplier"} on {fmtDate(order.dateOrdered)}.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <p className="text-sm" data-testid="text-po-line-summary">{summary}</p>

        {line.receipts.length > 0 && (
          <ul className="divide-y rounded-md border" data-testid="list-po-receipts">
            {line.receipts.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm" data-testid={`row-po-receipt-${r.id}`}>
                <span>
                  <span className="font-medium tabular-nums">{fmtAmount(r.units)} {unitWord(unit, r.units)}</span>
                  <span className="text-muted-foreground">
                    {" "}received {breweryWhen(r.receivedAt)}{r.receivedBy ? ` by ${r.receivedBy}` : ""}
                  </span>
                </span>
                <Button variant="ghost" size="sm" disabled={busy}
                  onClick={() => undo.mutate(r.id)}
                  aria-label={`Undo the ${fmtAmount(r.units)} ${unitWord(unit, r.units)} received ${breweryWhen(r.receivedAt)}`}
                  data-testid={`button-po-undo-${r.id}`}>
                  Undo
                </Button>
              </li>
            ))}
          </ul>
        )}

        {(state === "waiting" || state === "partial") && (
          <form className="space-y-3 rounded-md border p-3"
            onSubmit={(e) => { e.preventDefault(); if (typed > 0 && !busy) receive.mutate(typed); }}>
            <label className="text-sm font-medium" htmlFor="input-po-received-now">What came</label>
            <div className="flex items-center gap-2">
              <Input id="input-po-received-now" className="w-32" type="number" step="any" min="0" inputMode="decimal"
                placeholder={fmtAmount(left)} value={amount} onChange={(e) => setAmount(e.target.value)}
                data-testid="input-po-received-now" />
              <span className="text-sm text-muted-foreground">{unitWord(unit, typed || 2)}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy || !(typed > 0)} data-testid="button-po-add-received">
                {receive.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                Add to stock
              </Button>
              <Button type="button" variant="outline" disabled={busy}
                onClick={() => closeShort.mutate(true)} data-testid="button-po-rest-not-coming">
                {line.received > 0 ? "The rest isn't coming" : "None of it is coming"}
              </Button>
            </div>
          </form>
        )}

        {state === "short" && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm">
            <span className="text-muted-foreground">It no longer counts as on order.</span>
            <Button variant="outline" size="sm" disabled={busy}
              onClick={() => closeShort.mutate(false)} data-testid="button-po-back-on-order">
              {line.received > 0 ? "Put the rest back on order" : "Put it back on order"}
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

function CreateOrderForm({ suppliers, materials, onClose }: {
  suppliers: Supplier[]; materials: MaterialLite[]; onClose: () => void;
}) {
  const { toast } = useToast();
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? "");
  const [dateOrdered, setDateOrdered] = useState(todayISO());
  const [cost, setCost] = useState("0");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<{ materialId: string; units: string }[]>([
    { materialId: "", units: "" },
  ]);

  const setLine = (i: number, patch: Partial<{ materialId: string; units: string }>) =>
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  const addLine = () => setLines((ls) => [...ls, { materialId: "", units: "" }]);
  const removeLine = (i: number) => setLines((ls) => ls.filter((_, idx) => idx !== i));

  const validLines = lines.filter((l) => l.materialId && n(l.units) > 0);

  const save = useMutation({
    mutationFn: async () =>
      apiRequest("POST", "/api/material-orders", {
        supplierId,
        dateOrdered,
        cost: String(n(cost)),
        notes: notes.trim() || null,
        lines: validLines.map((l) => ({ materialId: l.materialId, units: String(n(l.units)) })),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/material-orders"] });
      refreshStockViews(); // what's on order shows beside each material's stock
      toast({ title: "Purchase order created" });
      onClose();
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-4 py-2">
      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-2">
          <label className="text-sm font-medium">Supplier</label>
          <Select value={supplierId} onValueChange={setSupplierId}>
            <SelectTrigger data-testid="select-po-supplier"><SelectValue placeholder="Supplier" /></SelectTrigger>
            <SelectContent>
              {suppliers.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <label className="text-sm font-medium">Date ordered</label>
          <Input type="date" value={dateOrdered} onChange={(e) => setDateOrdered(e.target.value)}
            data-testid="input-po-date" />
        </div>
      </div>

      <div className="space-y-2">
        <label className="text-sm font-medium">Line items</label>
        <div className="space-y-2">
          {lines.map((l, i) => (
            <div key={i} className="flex gap-2 items-center">
              <div className="flex-1">
                <Select value={l.materialId} onValueChange={(v) => setLine(i, { materialId: v })}>
                  <SelectTrigger data-testid={`select-po-material-${i}`}>
                    <SelectValue placeholder="Material" />
                  </SelectTrigger>
                  <SelectContent>
                    {materials.filter((m) => m.isActive || m.id === l.materialId).map((m) => (
                      <SelectItem key={m.id} value={m.id}>{shortMaterial(m.title)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {(() => {
                // The amount is in the material's own unit (owner, 2026-12-07: "This should say
                // what the unit is."): shown beside the box once a material is chosen.
                const unit = materials.find((m) => m.id === l.materialId)?.unit ?? "";
                return (
                  <div className="flex items-center gap-2">
                    <Input className="w-24" type="number" step="0.01" min="0" placeholder="Amount"
                      value={l.units} onChange={(e) => setLine(i, { units: e.target.value })}
                      aria-label={unit ? `Amount in ${unitWord(unit, 2)}` : "Amount"}
                      data-testid={`input-po-units-${i}`} />
                    <span className="w-16 text-sm text-muted-foreground" data-testid={`text-po-unit-${i}`}>
                      {unit ? unitWord(unit, n(l.units) || 2) : ""}
                    </span>
                  </div>
                );
              })()}
              <Button variant="ghost" size="icon" onClick={() => removeLine(i)}
                disabled={lines.length === 1} data-testid={`button-po-removeline-${i}`}>
                <Trash2 className="w-4 h-4" />
              </Button>
            </div>
          ))}
        </div>
        <Button variant="outline" size="sm" onClick={addLine} data-testid="button-po-addline">
          <Plus className="w-4 h-4 mr-1" /> Add line
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-2">
          <label className="text-sm font-medium">Total cost</label>
          <Input type="number" step="0.01" min="0" value={cost}
            onChange={(e) => setCost(e.target.value)} data-testid="input-po-cost" />
        </div>
        <div className="space-y-2">
          <label className="text-sm font-medium">Notes</label>
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="input-po-notes" />
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()}
          disabled={!supplierId || validLines.length === 0 || save.isPending}
          data-testid="button-save-po">
          {save.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
          Create order
        </Button>
      </DialogFooter>
    </div>
  );
}

function StatCard({ label, value }: {
  label: string; value: string;
}) {
  return (
    <Card>
      <CardContent className="flex items-center gap-3 p-4">
        <div>
          <div className="text-2xl font-bold leading-none">{value}</div>
          <div className="text-xs text-muted-foreground mt-1">{label}</div>
        </div>
      </CardContent>
    </Card>
  );
}

export default function PurchaseOrders() {
  const { toast } = useToast();
  const [createOpen, setCreateOpen] = useState(false);

  const { data: orders = [], isLoading } = useQuery<PurchaseOrder[]>({
    queryKey: ["/api/material-orders"],
  });
  const { data: suppliers = [] } = useQuery<Supplier[]>({ queryKey: ["/api/suppliers"] });
  const { data: materials = [] } = useQuery<MaterialLite[]>({ queryKey: ["/api/materials"] });

  // One tap: everything still to come on the line arrived. The total received the page
  // shows goes with it, so a second tap, or someone else's receipt, adds nothing twice.
  const receiveRest = useMutation({
    mutationFn: async (l: POLine) =>
      apiRequest("POST", `/api/material-orders/lines/${l.id}/receipts`, { units: remainingOf(l), seenReceived: l.received }),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/material-orders"] });
      refreshStockViews(); // stock changed
    },
    onError: (e) => toast({ title: "Nothing was added", description: apiErrorMessage(e, "Please try again."), variant: "destructive" }),
  });
  // The line whose deliveries are open in the dialog.
  const [openLineId, setOpenLineId] = useState<string | null>(null);
  const openLine = useMemo(() => {
    for (const o of orders) {
      const line = o.lines.find((l) => l.id === openLineId);
      if (line) return { order: o, line };
    }
    return null;
  }, [orders, openLineId]);

  const del = useMutation({
    mutationFn: async (id: string) => apiRequest("DELETE", `/api/material-orders/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/material-orders"] });
      refreshStockViews();
      toast({ title: "Purchase order deleted" });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const isOpenOrder = (o: PurchaseOrder) =>
    o.lines.length > 0 && o.lines.some((l) => !l.delivered);

  const stats = useMemo(() => {
    const costOf = new Map(materials.map((m) => [m.id, n(m.cost)]));
    let openCount = 0, onOrderValue = 0, awaitingLines = 0;
    for (const o of orders) {
      if (!isOpenOrder(o)) continue;
      openCount++;
      const open = o.lines.filter((l) => !l.delivered);
      awaitingLines += open.length;
      // Most POs never had a cost entered — estimate the value still on the truck
      // from what's still to come on the open lines, at current material cost. An
      // order with its own cost counts that cost in the same proportion.
      const atCost = (l: POLine, amount: number) => amount * (costOf.get(l.materialId) ?? 0);
      const valueLeft = open.reduce((s, l) => s + atCost(l, remainingOf(l)), 0);
      const valueAll = o.lines.reduce((s, l) => s + atCost(l, n(l.units)), 0);
      onOrderValue += n(o.cost) > 0 ? (valueAll > 0 ? n(o.cost) * valueLeft / valueAll : n(o.cost)) : valueLeft;
    }
    return { openCount, onOrderValue, awaitingLines };
  }, [orders, materials]);

  // Open orders float to the top — a months-old order with one unreceived line was
  // invisible under dozens of delivered ones, so the KPI said 3 and the eye saw 2.
  const sortedOrders = useMemo(() =>
    [...orders].sort((a, b) =>
      Number(isOpenOrder(b)) - Number(isOpenOrder(a)) ||
      new Date(b.dateOrdered).getTime() - new Date(a.dateOrdered).getTime()
    ), [orders]);

  if (isLoading) {
    return (
      <StaffLayout>
        <div className="flex items-center justify-center min-h-96">
          <Loader2 className="w-8 h-8 animate-spin text-primary" />
        </div>
      </StaffLayout>
    );
  }

  return (
    <StaffLayout>
      {/* Capped at the screen's width: the staff layout grows to its widest content, and
          the line table would otherwise push the page sideways on a phone. */}
      <div className="max-w-[min(72rem,100vw)] mx-auto px-6 py-10">
        <div className="flex items-start justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-bold mb-1" data-testid="text-po-title">Purchase Orders</h1>
            <p className="text-muted-foreground">
              Orders to suppliers — what's marked received, all of a line or part, goes onto material stock
            </p>
          </div>
          <Button onClick={() => setCreateOpen(true)} disabled={suppliers.length === 0}
            data-testid="button-create-po">
            <Plus className="w-4 h-4 mr-2" /> New order
          </Button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
          <StatCard label="Open orders" value={String(stats.openCount)} />
          <StatCard label="Lines awaiting delivery" value={String(stats.awaitingLines)} />
          <StatCard label="Value on order" value={money(stats.onOrderValue)} />
        </div>

        {orders.length === 0 ? (
          <Card><CardContent className="py-10 text-center text-muted-foreground">
            No purchase orders yet.
          </CardContent></Card>
        ) : (
          <div className="space-y-4">
            {sortedOrders.map((o) => {
              const status = orderStatus(o);
              return (
                <Card key={o.id} data-testid={`card-po-${o.id}`}>
                  <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0 pb-3">
                    <div className="flex items-center gap-3 flex-wrap">
                      <span className="font-semibold">{o.supplierName ?? "Unknown supplier"}</span>
                      <Badge className={`${status.cls} border-0`}>{status.label}</Badge>
                      <span className="text-sm text-muted-foreground">Ordered {fmtDate(o.dateOrdered)}</span>
                      {n(o.cost) > 0 && <span className="text-sm font-medium">{money(n(o.cost))}</span>}
                    </div>
                    <Button variant="ghost" size="sm"
                      className="text-destructive hover:text-destructive"
                      onClick={() => { if (confirm("Delete this purchase order? Whatever was received on it comes back off the stock.")) del.mutate(o.id); }}
                      data-testid={`button-delete-po-${o.id}`}>Delete</Button>
                  </CardHeader>
                  <CardContent>
                    {o.notes && <p className="text-sm text-muted-foreground mb-3">{o.notes}</p>}
                    {o.lines.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No line items.</p>
                    ) : (
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Material</TableHead>
                            <TableHead className="text-right">Ordered</TableHead>
                            <TableHead className="text-right">Received</TableHead>
                            <TableHead className="text-right w-64">Delivery</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {o.lines.map((l) => {
                            const state = lineState(l);
                            const sending = receiveRest.isPending && receiveRest.variables?.id === l.id;
                            return (
                              <TableRow key={l.id} data-testid={`row-po-line-${l.id}`}>
                                <TableCell className="text-sm">{shortMaterial(l.materialTitle)}</TableCell>
                                <TableCell className="text-right tabular-nums text-sm">
                                  {fmtAmount(n(l.units))} <span className="text-muted-foreground text-xs">{l.materialUnit}</span>
                                </TableCell>
                                <TableCell className="text-right tabular-nums text-sm" data-testid={`text-po-received-${l.id}`}>
                                  {l.received > 0 ? fmtAmount(l.received) : <span className="text-muted-foreground">—</span>}
                                </TableCell>
                                <TableCell className="text-right">
                                  {state === "received" || state === "short" ? (
                                    <Button variant="ghost" size="sm"
                                      className={state === "received" ? "text-green-700 dark:text-green-400" : "text-muted-foreground"}
                                      onClick={() => setOpenLineId(l.id)}
                                      data-testid={`button-po-received-${l.id}`}>
                                      {state === "received"
                                        ? <><Check className="w-4 h-4 mr-1" /> Received</>
                                        : l.received > 0 ? "Closed short" : "Not coming"}
                                    </Button>
                                  ) : (
                                    <div className="flex justify-end gap-2">
                                      <Button variant="outline" size="sm" disabled={sending}
                                        onClick={() => receiveRest.mutate(l)}
                                        data-testid={`button-po-receive-${l.id}`}>
                                        {sending ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <PackageCheck className="w-4 h-4 mr-1" />}
                                        {state === "partial" ? "Rest received" : "Mark received"}
                                      </Button>
                                      <Button variant="ghost" size="sm" onClick={() => setOpenLineId(l.id)}
                                        data-testid={`button-po-partial-${l.id}`}>
                                        Partial…
                                      </Button>
                                    </div>
                                  )}
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>New purchase order</DialogTitle>
            <DialogDescription>Order materials from a supplier. Mark lines received as they arrive.</DialogDescription>
          </DialogHeader>
          <CreateOrderForm suppliers={suppliers} materials={materials} onClose={() => setCreateOpen(false)} />
        </DialogContent>
      </Dialog>

      <Dialog open={openLine !== null} onOpenChange={(open) => { if (!open) setOpenLineId(null); }}>
        <DialogContent className="max-w-lg">
          {openLine && <LineDialog key={openLine.line.id} order={openLine.order} line={openLine.line} />}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpenLineId(null)} data-testid="button-po-line-done">Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </StaffLayout>
  );
}
