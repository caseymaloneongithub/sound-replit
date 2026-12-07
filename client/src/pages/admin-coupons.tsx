/**
 * Coupon codes (owner, 2026-12-07: "Can we add a coupon code for retail sales? Only visible
 * when a code is active.", then "Can we decide which products the codes apply to? Can we have an
 * option to have it apply to the first subscription order?"). Admins make codes that take a
 * percent or a dollar amount off products, all or some of them, on one-time web orders, a new
 * subscription's first order, or both. The checkout shows its code box only while a code is live.
 * Rules: shared/retail-coupons.ts; routes: server/retail-coupons.ts.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { format, parseISO } from "date-fns";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { normalizeCouponCode, type CouponKind, type CouponState } from "@shared/retail-coupons";

interface CouponRow {
  id: string;
  code: string;
  kind: CouponKind;
  value: number;
  isActive: boolean;
  startsOn: string | null;
  endsOn: string | null;
  maxUses: number | null;
  oncePerCustomer: boolean;
  minSubtotal: number | null;
  note: string | null;
  /** The products it covers; null = all of them. */
  productIds: string[] | null;
  forOneTime: boolean;
  forFirstSubscription: boolean;
  uses: number;
  discountGiven: number;
  state: CouponState;
  stateLabel: string;
  label: string;
  deletable: boolean;
}

interface ProductChoice {
  id: string;
  label: string;
  isActive: boolean;
}

const KEY = ["/api/admin/coupons"];

/** Where a code works, in words. */
function worksOn(c: { forOneTime: boolean; forFirstSubscription: boolean }): string {
  if (c.forOneTime && c.forFirstSubscription) return "One-time orders and a new subscription's first order";
  return c.forFirstSubscription ? "A new subscription's first order only" : "One-time orders only";
}

const day = (d: string) => format(parseISO(d), "MMM d, yyyy");
const dollars = (n: number) => `$${n.toFixed(2).replace(/\.00$/, "")}`;

const STATE_STYLES: Record<CouponState, string> = {
  live: "bg-green-100 text-green-800 hover:bg-green-100 dark:bg-green-950 dark:text-green-300",
  off: "bg-muted text-muted-foreground hover:bg-muted",
  scheduled: "bg-blue-100 text-blue-800 hover:bg-blue-100 dark:bg-blue-950 dark:text-blue-300",
  ended: "bg-muted text-muted-foreground hover:bg-muted",
  "used-up": "bg-amber-100 text-amber-800 hover:bg-amber-100 dark:bg-amber-950 dark:text-amber-300",
};

/** The limits a code has, in words. */
function limitsOf(c: CouponRow, productNames: Map<string, string>): string[] {
  const out: string[] = [];
  out.push(worksOn(c));
  if (c.productIds) out.push(`Only ${c.productIds.map((id) => productNames.get(id) ?? "a product no longer listed").join(", ")}`);
  if (c.minSubtotal) out.push(`Orders of ${dollars(c.minSubtotal)} or more`);
  if (c.startsOn && c.endsOn) out.push(`${day(c.startsOn)} to ${day(c.endsOn)}`);
  else if (c.startsOn) out.push(`From ${day(c.startsOn)}`);
  else if (c.endsOn) out.push(`Until ${day(c.endsOn)}`);
  if (c.maxUses) out.push(`${c.maxUses} ${c.maxUses === 1 ? "use" : "uses"} in all`);
  if (c.oncePerCustomer) out.push("Once per customer");
  return out;
}

interface Draft {
  id: string | null;
  code: string;
  kind: CouponKind;
  value: string;
  isActive: boolean;
  startsOn: string;
  endsOn: string;
  maxUses: string;
  oncePerCustomer: boolean;
  minSubtotal: string;
  note: string;
  /** Empty = every product. */
  productIds: string[];
  forOneTime: boolean;
  forFirstSubscription: boolean;
}

const emptyDraft = (): Draft => ({
  id: null, code: "", kind: "percent", value: "", isActive: true, startsOn: "", endsOn: "",
  maxUses: "", oncePerCustomer: false, minSubtotal: "", note: "",
  productIds: [], forOneTime: true, forFirstSubscription: false,
});

const draftOf = (c: CouponRow): Draft => ({
  id: c.id,
  code: c.code,
  kind: c.kind,
  value: String(c.value),
  isActive: c.isActive,
  startsOn: c.startsOn ?? "",
  endsOn: c.endsOn ?? "",
  maxUses: c.maxUses ? String(c.maxUses) : "",
  oncePerCustomer: c.oncePerCustomer,
  minSubtotal: c.minSubtotal ? String(c.minSubtotal) : "",
  note: c.note ?? "",
  productIds: c.productIds ?? [],
  forOneTime: c.forOneTime,
  forFirstSubscription: c.forFirstSubscription,
});

export default function AdminCoupons() {
  const { toast } = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<CouponRow | null>(null);

  const list = useQuery<{ today: string; coupons: CouponRow[]; products: ProductChoice[] }>({
    queryKey: KEY,
    queryFn: () => apiRequest("GET", "/api/admin/coupons"),
  });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: KEY });
    queryClient.invalidateQueries({ queryKey: ["/api/checkout/coupons-available"] });
  };

  const save = useMutation({
    mutationFn: async (d: Draft) => {
      const body = {
        code: d.code,
        kind: d.kind,
        value: d.value,
        isActive: d.isActive,
        startsOn: d.startsOn || null,
        endsOn: d.endsOn || null,
        maxUses: d.maxUses.trim() ? d.maxUses : null,
        oncePerCustomer: d.oncePerCustomer,
        minSubtotal: d.minSubtotal.trim() ? d.minSubtotal : null,
        note: d.note.trim() || null,
        productIds: d.productIds.length ? d.productIds : null,
        forOneTime: d.forOneTime,
        forFirstSubscription: d.forFirstSubscription,
      };
      return d.id ? apiRequest("PATCH", `/api/admin/coupons/${d.id}`, body) : apiRequest("POST", "/api/admin/coupons", body);
    },
    onSuccess: (_r, d) => {
      refresh();
      setDraft(null);
      toast({ title: d.id ? "Code saved" : "Code added" });
    },
    onError: (e) => toast({ title: "The code wasn't saved", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });

  const flip = useMutation({
    mutationFn: (c: { id: string; isActive: boolean }) => apiRequest("PATCH", `/api/admin/coupons/${c.id}`, { isActive: c.isActive }),
    onSuccess: (_r, c) => { refresh(); toast({ title: c.isActive ? "Code switched on" : "Code switched off" }); },
    onError: (e) => toast({ title: "That didn't change", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/admin/coupons/${id}`),
    onSuccess: () => { refresh(); setDeleting(null); toast({ title: "Code deleted" }); },
    onError: (e) => { setDeleting(null); toast({ title: "The code wasn't deleted", description: apiErrorMessage(e, "Something went wrong"), variant: "destructive" }); },
  });

  const coupons = list.data?.coupons ?? [];
  const products = list.data?.products ?? [];
  const productNames = new Map(products.map((p) => [p.id, p.label]));
  const liveCount = coupons.filter((c) => c.state === "live").length;

  return (
    <StaffLayout>
      <div className="mx-auto max-w-5xl space-y-6 px-4 py-10 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="mb-1 text-2xl font-bold" data-testid="text-coupons-title">Coupon codes</h1>
            <p className="max-w-2xl text-muted-foreground">
              Codes customers type at checkout for money off products, on one-time orders, a new subscription's first order, or
              both. Keg deposits, shipping and subscription renewals are never discounted, and sales tax is charged on the price
              after the discount. The code box shows at checkout only while a code is live.
            </p>
          </div>
          <Button onClick={() => setDraft(emptyDraft())} data-testid="button-new-coupon">
            <Plus className="mr-1.5 h-4 w-4" />New code
          </Button>
        </div>

        {list.isLoading ? (
          <div className="flex min-h-40 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
        ) : list.error ? (
          <p className="text-sm text-destructive">The codes didn't load: {apiErrorMessage(list.error, "the server didn't answer")}</p>
        ) : coupons.length === 0 ? (
          <Card>
            <CardContent className="py-10 text-center text-muted-foreground" data-testid="text-no-coupons">
              No codes yet. Customers won't see a code box at checkout until you add one.
            </CardContent>
          </Card>
        ) : (
          <>
            <p className="text-sm text-muted-foreground" data-testid="text-coupon-visibility">
              {liveCount > 0
                ? `${liveCount} ${liveCount === 1 ? "code is" : "codes are"} live, so checkout shows the code box.`
                : "No code is live, so checkout doesn't show the code box."}
            </p>
            <Card>
              <CardContent className="overflow-x-auto p-0">
                <table className="w-full min-w-[44rem] text-sm">
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className="px-4 py-3 font-medium">Code</th>
                      <th className="px-4 py-3 font-medium">Discount</th>
                      <th className="px-4 py-3 font-medium">Limits</th>
                      <th className="px-4 py-3 text-right font-medium">Used</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                      <th className="px-4 py-3 font-medium">On</th>
                      <th className="px-4 py-3"><span className="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {coupons.map((c) => {
                      const limits = limitsOf(c, productNames);
                      return (
                        <tr key={c.id} className="border-b align-top last:border-0" data-testid={`row-coupon-${c.code}`}>
                          <td className="px-4 py-3">
                            <div className="font-mono font-semibold">{c.code}</div>
                            {c.note ? <div className="mt-0.5 max-w-[14rem] text-xs text-muted-foreground">{c.note}</div> : null}
                          </td>
                          <td className="px-4 py-3">{c.label}</td>
                          <td className="px-4 py-3 text-muted-foreground">
                            {limits.length ? limits.map((l) => <div key={l}>{l}</div>) : "None"}
                          </td>
                          <td className="px-4 py-3 text-right tabular-nums" data-testid={`text-coupon-uses-${c.code}`}>
                            <div>{c.maxUses ? `${c.uses} of ${c.maxUses}` : c.uses}</div>
                            {c.discountGiven > 0 ? <div className="text-xs text-muted-foreground">{`$${c.discountGiven.toFixed(2)} off in all`}</div> : null}
                          </td>
                          <td className="px-4 py-3">
                            <Badge className={STATE_STYLES[c.state]} data-testid={`badge-coupon-${c.code}`}>{c.stateLabel}</Badge>
                          </td>
                          <td className="px-4 py-3">
                            <Switch
                              checked={c.isActive}
                              disabled={flip.isPending}
                              onCheckedChange={(on) => flip.mutate({ id: c.id, isActive: on })}
                              aria-label={`${c.code} on or off`}
                              data-testid={`switch-coupon-${c.code}`}
                            />
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex justify-end gap-1">
                              <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={`Edit ${c.code}`} onClick={() => setDraft(draftOf(c))} data-testid={`button-edit-coupon-${c.code}`}>
                                <Pencil className="h-4 w-4" />
                              </Button>
                              {c.deletable ? (
                                <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" aria-label={`Delete ${c.code}`} onClick={() => setDeleting(c)} data-testid={`button-delete-coupon-${c.code}`}>
                                  <Trash2 className="h-4 w-4" />
                                </Button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </CardContent>
            </Card>
            <p className="text-xs text-muted-foreground">
              A code that has been used can't be deleted, so its orders keep what they were charged. Switch it off instead.
            </p>
          </>
        )}
      </div>

      <Dialog open={!!draft} onOpenChange={(open) => { if (!open && !save.isPending) setDraft(null); }}>
        {draft ? (
          <CouponDialog
            draft={draft}
            products={products}
            saving={save.isPending}
            onChange={setDraft}
            onSave={() => save.mutate({ ...draft, code: normalizeCouponCode(draft.code) })}
          />
        ) : null}
      </Dialog>

      <AlertDialog open={!!deleting} onOpenChange={(open) => { if (!open && !remove.isPending) setDeleting(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.code}?</AlertDialogTitle>
            <AlertDialogDescription>No order has used it. Customers won't be able to use it after this.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              disabled={remove.isPending}
              onClick={(e) => { e.preventDefault(); if (deleting) remove.mutate(deleting.id); }}
              data-testid="button-confirm-delete-coupon"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </StaffLayout>
  );
}

function CouponDialog({ draft, products, saving, onChange, onSave }: {
  draft: Draft;
  products: ProductChoice[];
  saving: boolean;
  onChange: (d: Draft) => void;
  onSave: () => void;
}) {
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => onChange({ ...draft, [k]: v });
  const valueNum = Number(draft.value);
  const problem = !normalizeCouponCode(draft.code)
    ? "Give the code."
    : !/^[A-Z0-9_-]{3,32}$/.test(normalizeCouponCode(draft.code))
      ? "A code is 3 to 32 letters, digits, dashes or underscores."
      : !(valueNum > 0)
        ? "Give the discount."
        : draft.kind === "percent" && valueNum > 100
          ? "A percent can't be more than 100."
          : draft.startsOn && draft.endsOn && draft.endsOn < draft.startsOn
            ? "The end date is before the start date."
            : !draft.forOneTime && !draft.forFirstSubscription
              ? "Choose where the code works."
              : null;
  const toggleProduct = (id: string, on: boolean) =>
    set("productIds", on ? Array.from(new Set([...draft.productIds, id])) : draft.productIds.filter((p) => p !== id));
  // On sale first; a product off sale shows only when the code already names it.
  const shown = products.filter((p) => p.isActive || draft.productIds.includes(p.id));

  return (
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
      <form
        className="space-y-5"
        onSubmit={(e) => { e.preventDefault(); if (!problem && !saving) onSave(); }}
      >
        <DialogHeader>
          <DialogTitle>{draft.id ? `Edit ${draft.code}` : "New coupon code"}</DialogTitle>
          <DialogDescription>Customers type the code at checkout. Capitals don't matter.</DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <Label htmlFor="coupon-code">Code</Label>
          <Input
            id="coupon-code"
            value={draft.code}
            onChange={(e) => set("code", e.target.value.toUpperCase())}
            placeholder="SPRING15"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            data-testid="input-coupon-code-admin"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>Discount</Label>
            <Select value={draft.kind} onValueChange={(v) => set("kind", v as CouponKind)}>
              <SelectTrigger data-testid="select-coupon-kind"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="percent">Percent off</SelectItem>
                <SelectItem value="amount">Dollars off</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="coupon-value">{draft.kind === "percent" ? "Percent" : "Dollars"}</Label>
            <Input
              id="coupon-value"
              type="number"
              inputMode="decimal"
              min="0"
              step={draft.kind === "percent" ? "1" : "0.01"}
              value={draft.value}
              onChange={(e) => set("value", e.target.value)}
              placeholder={draft.kind === "percent" ? "15" : "5.00"}
              data-testid="input-coupon-value"
            />
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="coupon-starts">Starts</Label>
            <Input id="coupon-starts" type="date" value={draft.startsOn} onChange={(e) => set("startsOn", e.target.value)} data-testid="input-coupon-starts" />
          </div>
          <div className="space-y-2">
            <Label htmlFor="coupon-ends">Ends, last day it works</Label>
            <Input id="coupon-ends" type="date" value={draft.endsOn} onChange={(e) => set("endsOn", e.target.value)} data-testid="input-coupon-ends" />
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="coupon-min">Smallest order, products only</Label>
            <Input id="coupon-min" type="number" inputMode="decimal" min="0" step="0.01" value={draft.minSubtotal} onChange={(e) => set("minSubtotal", e.target.value)} placeholder="Any" data-testid="input-coupon-min" />
          </div>
          <div className="space-y-2">
            <Label htmlFor="coupon-max">Uses in all</Label>
            <Input id="coupon-max" type="number" inputMode="numeric" min="1" step="1" value={draft.maxUses} onChange={(e) => set("maxUses", e.target.value)} placeholder="No limit" data-testid="input-coupon-max" />
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={draft.oncePerCustomer} onCheckedChange={(v) => set("oncePerCustomer", v === true)} data-testid="checkbox-coupon-once" />
          Once per customer, by email address
        </label>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Works on</legend>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={draft.forOneTime} onCheckedChange={(v) => set("forOneTime", v === true)} data-testid="checkbox-coupon-one-time" />
            One-time orders
          </label>
          <label className="flex items-start gap-2 text-sm">
            <Checkbox className="mt-0.5" checked={draft.forFirstSubscription} onCheckedChange={(v) => set("forFirstSubscription", v === true)} data-testid="checkbox-coupon-first-subscription" />
            <span>A new subscription's first order <span className="text-muted-foreground">(later orders are full price)</span></span>
          </label>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Products</legend>
          <p className="text-xs text-muted-foreground">
            {draft.productIds.length === 0 ? "Every product. Tick products to limit the code to them." : `Only the ${draft.productIds.length === 1 ? "product" : `${draft.productIds.length} products`} ticked.`}
          </p>
          <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-md border p-2" data-testid="list-coupon-products">
            {shown.length === 0 ? <p className="text-sm text-muted-foreground">No products.</p> : shown.map((p) => (
              <label key={p.id} className="flex items-center gap-2 text-sm">
                <Checkbox checked={draft.productIds.includes(p.id)} onCheckedChange={(v) => toggleProduct(p.id, v === true)} data-testid={`checkbox-coupon-product-${p.id}`} />
                <span>{p.label}{p.isActive ? "" : <span className="text-muted-foreground"> · off sale</span>}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="space-y-2">
          <Label htmlFor="coupon-note">Note for staff</Label>
          <Textarea id="coupon-note" rows={2} value={draft.note} onChange={(e) => set("note", e.target.value)} placeholder="Farmers market flyer" data-testid="input-coupon-note" />
        </div>

        <label className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
          <span>On: customers can use it inside its dates</span>
          <Switch checked={draft.isActive} onCheckedChange={(v) => set("isActive", v)} data-testid="switch-coupon-active" />
        </label>

        {problem && (draft.code || draft.value) ? <p className="text-sm text-destructive">{problem}</p> : null}

        <DialogFooter>
          <Button type="submit" disabled={!!problem || saving} data-testid="button-save-coupon">
            {saving ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
            {draft.id ? "Save" : "Add code"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
