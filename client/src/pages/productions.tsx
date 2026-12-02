import { useState, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { refreshStockViews } from "@/lib/stock-views";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Card, CardContent } from "@/components/ui/card";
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
import { Loader2 } from "lucide-react";
import { Link } from "wouter";
import { lineDraw } from "@shared/material-waste";

type Recipe = {
  id: string; title: string; unit: string; flavorName: string | null;
  finishedProductName: string | null;
  isActive: boolean;
  // Its flavor is switched off on the Flavors page (owner, 2026-09-23).
  flavorRetired?: boolean;
  // Each line's draw carries its material's waste rate (shared/material-waste.ts).
  materials: { units: string; materialCost: string; materialWasteRate: string }[];
};
type Production = {
  id: string; processId: string; units: string; date: string;
  notes: string | null; processTitle: string; flavorName: string | null;
};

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

// Corrects a batch; the server moves stock by the difference (owner, 2026-11-18). A new
// batch is not logged here any more: the Tank Map records them all, with the tank they
// came from (owner, 2026-12-02: "It should all be done on the tank map page").
function EditProductionForm({ recipes, showCost, initial, onClose }: { recipes: Recipe[]; showCost: boolean; initial: Production; onClose: () => void }) {
  const { toast } = useToast();
  const [processId, setProcessId] = useState<string>(initial.processId);
  const [units, setUnits] = useState(String(n(initial.units)));
  const [date, setDate] = useState(initial.date.slice(0, 10));
  const [notes, setNotes] = useState(initial.notes ?? "");

  const recipe = recipes.find((r) => r.id === processId);
  const costPerUnit = recipe
    ? recipe.materials.reduce((s, m) => s + lineDraw(m.units, m.materialWasteRate) * n(m.materialCost), 0)
    : 0;

  const save = useMutation({
    mutationFn: async () =>
      apiRequest("PATCH", `/api/productions/${initial.id}`, {
        processId, units: String(n(units)), date, notes: notes.trim() || null,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/productions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/products"] }); // finished stock may have changed
      refreshStockViews(); // raw stock and usage changed: Materials and every dashboard panel
      toast({ title: "Production updated", description: "Material and finished stock follow the change." });
      onClose();
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-4 py-2">
      <div className="space-y-2">
        <label className="text-sm font-medium">Recipe</label>
        <Select value={processId} onValueChange={setProcessId}>
          <SelectTrigger data-testid="select-production-recipe">
            <SelectValue placeholder="Select a recipe" />
          </SelectTrigger>
          <SelectContent>
            {recipes.map((r) => (
              <SelectItem key={r.id} value={r.id}>{r.title}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-2">
          <label className="text-sm font-medium">Units produced {recipe ? `(${recipe.unit})` : ""}</label>
          <Input type="number" step="0.01" min="0" value={units}
            onChange={(e) => setUnits(e.target.value)} data-testid="input-production-units" />
        </div>
        <div className="space-y-2">
          <label className="text-sm font-medium">Date</label>
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)}
            data-testid="input-production-date" />
        </div>
      </div>
      {recipe && (showCost || recipe.finishedProductName) && (
        <div className="rounded-md bg-muted/50 p-3 text-sm space-y-1">
          {showCost && (
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Estimated material cost</span>
              <span className="font-semibold tabular-nums" data-testid="text-production-cost">{money(costPerUnit * n(units))}</span>
            </div>
          )}
          {recipe.finishedProductName && (
            <div className="flex items-center justify-between text-green-700 dark:text-green-400">
              <span>Adds to finished stock</span>
              <span className="font-semibold tabular-nums">
                +{Math.round(n(units)).toLocaleString()} {recipe.finishedProductName}
              </span>
            </div>
          )}
        </div>
      )}
      <div className="space-y-2">
        <label className="text-sm font-medium">Notes (optional)</label>
        <Input value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="input-production-notes" />
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()} disabled={!processId || n(units) <= 0 || save.isPending}
          data-testid="button-save-production">
          {save.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
          Save changes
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

export default function Productions() {
  const { toast } = useToast();
  const { user } = useAuth();
  // Material costs are for admins and up; staff see the batches without what they cost
  // (owner, 2026-11-18). Hidden on this page only: the Materials and Recipes pages are unchanged.
  const showCost = user?.role === "admin" || user?.role === "super_admin";
  const [editing, setEditing] = useState<Production | null>(null);

  const { data: productions = [], isLoading } = useQuery<Production[]>({
    queryKey: ["/api/productions"],
  });
  const { data: recipes = [] } = useQuery<Recipe[]>({
    queryKey: ["/api/processes"],
  });

  const del = useMutation({
    mutationFn: async (id: string) => apiRequest("DELETE", `/api/productions/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/productions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/products"] });
      refreshStockViews();
      toast({ title: "Production deleted", description: "Material and finished stock reversed." });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const costPerUnitByProcess = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of recipes) {
      map.set(r.id, r.materials.reduce((s, m) => s + lineDraw(m.units, m.materialWasteRate) * n(m.materialCost), 0));
    }
    return map;
  }, [recipes]);

  const stats = useMemo(() => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);
    let last30Units = 0;
    let last30Count = 0;
    for (const p of productions) {
      if (new Date(p.date) >= cutoff) {
        last30Units += n(p.units);
        last30Count += 1;
      }
    }
    return { last30Count, last30Units };
  }, [productions]);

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
      <div className="max-w-7xl mx-auto px-6 py-10">
        <div className="mb-6">
          <h1 className="text-2xl font-bold mb-1" data-testid="text-productions-title">Productions</h1>
          <p className="text-muted-foreground" data-testid="text-productions-where">
            Every batch recorded on the{" "}
            <Link href="/staff-portal/tanks" className="underline underline-offset-2 hover:text-foreground" data-testid="link-productions-tank-map">Tank Map</Link>
            , and the raw materials it drew down. Edit or delete one here to correct it.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-4 mb-6 max-w-md">
          <StatCard label="Batches — last 30 days" value={stats.last30Count.toLocaleString()} />
          <StatCard label="Units — last 30 days" value={stats.last30Units.toLocaleString()} />
        </div>

        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Recipe</TableHead>
                  <TableHead className="text-right">Units</TableHead>
                  {showCost && <TableHead className="text-right">Est. material cost</TableHead>}
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {productions.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={showCost ? 5 : 4} className="text-center text-muted-foreground py-10">
                      No productions yet. Batches are recorded on the Tank Map.
                    </TableCell>
                  </TableRow>
                )}
                {productions.map((p) => {
                  const cpu = costPerUnitByProcess.get(p.processId) ?? 0;
                  return (
                    <TableRow key={p.id} data-testid={`row-production-${p.id}`}>
                      <TableCell className="whitespace-nowrap text-sm">{fmtDate(p.date)}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <span className="text-sm">{p.processTitle}</span>
                          {p.flavorName && <Badge variant="secondary" className="text-xs">{p.flavorName}</Badge>}
                        </div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {n(p.units).toLocaleString()}
                      </TableCell>
                      {showCost && (
                        <TableCell className="text-right tabular-nums text-muted-foreground" data-testid="text-production-row-cost">
                          {cpu > 0 ? money(cpu * n(p.units)) : "—"}
                        </TableCell>
                      )}
                      <TableCell className="text-right whitespace-nowrap">
                        <Button variant="ghost" size="sm" onClick={() => setEditing(p)}
                          data-testid={`button-edit-production-${p.id}`}>Edit</Button>
                        <Button variant="ghost" size="sm"
                          className="text-destructive hover:text-destructive"
                          onClick={() => {
                            if (confirm(`Delete this ${p.processTitle} batch? Materials will be restored to stock.`))
                              del.mutate(p.id);
                          }}
                          data-testid={`button-delete-production-${p.id}`}>Delete</Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>

      <Dialog open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit production</DialogTitle>
            <DialogDescription>
              Correct the batch. Stock moves by the difference: a changed count scales what it used, a changed recipe draws the new one.
            </DialogDescription>
          </DialogHeader>
          {/* Only recipes that can be made: switched on, for a flavor that's switched on; plus the batch's own. */}
          {editing && (
            <EditProductionForm
              key={editing.id}
              recipes={recipes.filter((r) => (r.isActive && !r.flavorRetired) || r.id === editing.processId)}
              showCost={showCost}
              initial={editing}
              onClose={() => setEditing(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </StaffLayout>
  );
}
