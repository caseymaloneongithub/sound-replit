import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { StaffLayout } from "@/components/staff/staff-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { Loader2, MoreHorizontal } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { RetailCustomerLink } from "@/components/customers/customer-link";
import {
  RETAIL_SALES_TAX_RATE, dollars, leavesChargeOpen, staffOrderTotals, unsettledMessage,
  type CardOnFile, type StaffChargeFailure, type UnsettledCharge,
} from "@shared/staff-order";

interface RetailCustomer {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  subscriptionCount: number;
  activeSubscriptionCount: number;
}

type ShopProduct = {
  id: string;
  productType: string;
  productName: string | null;
  unitType: string;
  unitDescription: string;
  price: string;
  deposit: string;
  isActive: boolean;
  flavor: { id: string; name: string } | null;
  flavors: Array<{ id: string; name: string }>;
};

function welcomeToastFor(welcome: string, email: string) {
  if (welcome === "sent") return { title: "Welcome email sent", description: `${email} got a set-password link, good for 7 days.` };
  if (welcome === "suppressed") return { title: "Welcome email suppressed", description: "RETAIL_WELCOME_EMAILS isn't enabled in this environment — nothing was sent." };
  if (welcome === "no-email") return { title: "No email on file", description: "The account has no email address.", variant: "destructive" as const };
  return { title: "Customer added", description: `${email} — no welcome email requested.` };
}

export default function RetailCustomers() {
  const { toast } = useToast();
  const [searchQuery, setSearchQuery] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [orderFor, setOrderFor] = useState<RetailCustomer | null>(null);

  const { data: customers, isLoading } = useQuery<RetailCustomer[]>({
    queryKey: ["/api/retail/customers", searchQuery],
    queryFn: async () => {
      const params = searchQuery ? `?search=${encodeURIComponent(searchQuery)}` : "";
      const response = await fetch(`/api/retail/customers${params}`);
      if (!response.ok) throw new Error("Failed to fetch customers");
      return response.json();
    },
  });

  // The bulk welcome send and the CSV import are admin-only on the server; staff
  // keep adding customers and sending one welcome at a time (owner, 2026-10-20).
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';

  // The migration send: dry-run first, confirm with real numbers, then commit.
  const [sendAllPreview, setSendAllPreview] = useState<{ total: number; regulars: number; subscribers: string[]; emailsEnabled: boolean } | null>(null);
  const sendAllDryRun = useMutation({
    mutationFn: async () => apiRequest("POST", "/api/retail/customers/send-welcome-all", { dryRun: true }),
    onSuccess: (res: any) => {
      if (res.total === 0) toast({ title: "Nobody left to email", description: "Every retail customer has already been sent a welcome." });
      else setSendAllPreview(res);
    },
    onError: (e: any) => toast({ title: "Couldn't check recipients", description: e.message, variant: "destructive" }),
  });
  const sendAllCommit = useMutation({
    mutationFn: async () => apiRequest("POST", "/api/retail/customers/send-welcome-all", {}),
    onSuccess: (res: any) => {
      setSendAllPreview(null);
      toast({
        title: `Sent ${res.sent} welcome emails`,
        description: `${res.subscriberVariant} subscriber version(s)` + (res.failed?.length ? ` — ${res.failed.length} FAILED: ${res.failed.join(", ")}` : "."),
        ...(res.failed?.length ? { variant: "destructive" as const } : {}),
      });
    },
    onError: (e: any) => toast({ title: "Send failed", description: e.message, variant: "destructive" }),
  });

  const sendWelcome = useMutation({
    mutationFn: async (c: RetailCustomer) => apiRequest("POST", `/api/retail/customers/${c.id}/send-welcome`),
    onSuccess: (res: any, c) => toast(welcomeToastFor(res.welcome, c.email)),
    onError: (e: any) => toast({ title: "Couldn't send welcome", description: e.message, variant: "destructive" }),
  });

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12">
        <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: "var(--font-heading)" }}>
              Retail Customers
            </h1>
            <p className="text-muted-foreground">Add customers, import from Shopify, start orders</p>
          </div>
          <div className="flex gap-2">
            {isAdmin && (
              <Button variant="outline" onClick={() => sendAllDryRun.mutate()} disabled={sendAllDryRun.isPending} data-testid="button-send-all-welcomes">
                {sendAllDryRun.isPending ? "Checking…" : "Email everyone unsent"}
              </Button>
            )}
            {isAdmin && (
              <Button variant="outline" onClick={() => setImportOpen(true)} data-testid="button-import-customers">Import CSV</Button>
            )}
            <Button onClick={() => setAddOpen(true)} data-testid="button-add-retail-customer">Add customer</Button>
          </div>
        </div>

        <div className="mb-6">
          <div className="relative max-w-md">
            <Input
              placeholder="Search by name, email, or phone..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="input-search-customers"
            />
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle style={{ fontFamily: "var(--font-heading)" }}>Customer Directory</CardTitle>
            <CardDescription>
              {customers && customers.length > 0
                ? `Showing ${customers.length} customer${customers.length === 1 ? "" : "s"}`
                : "No customers found"}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
              </div>
            ) : customers && customers.length > 0 ? (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Name</TableHead>
                      <TableHead>Email</TableHead>
                      <TableHead>Phone</TableHead>
                      <TableHead>Subscriptions</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {customers.map((customer) => (
                      <TableRow key={customer.id} data-testid={`customer-row-${customer.id}`}>
                        <TableCell className="font-medium">
                          <RetailCustomerLink userId={customer.id}>{customer.firstName} {customer.lastName}</RetailCustomerLink>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{customer.email}</TableCell>
                        <TableCell className="text-muted-foreground">{customer.phoneNumber}</TableCell>
                        <TableCell>
                          <div className="flex gap-2 flex-wrap">
                            <Badge variant="secondary" className="text-xs" data-testid={`badge-subscriptions-${customer.id}`}>
                              {customer.subscriptionCount}
                            </Badge>
                            {customer.activeSubscriptionCount > 0 && (
                              <Badge variant="default" className="text-xs" data-testid={`badge-active-${customer.id}`}>
                                {customer.activeSubscriptionCount} active
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" data-testid={`button-customer-actions-${customer.id}`}>
                                <MoreHorizontal className="w-4 h-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onClick={() => setOrderFor(customer)} data-testid={`button-new-order-${customer.id}`}>
                                New order
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => sendWelcome.mutate(customer)}
                                disabled={sendWelcome.isPending}
                                data-testid={`button-send-welcome-${customer.id}`}
                              >
                                Send welcome email
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="text-center py-12">
                <p className="text-muted-foreground mb-1">
                  {searchQuery ? "No customers match your search" : "No retail customers yet"}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <AddCustomerDialog open={addOpen} onOpenChange={setAddOpen} />
      <ImportCustomersDialog open={importOpen} onOpenChange={setImportOpen} />
      <NewOrderDialog customer={orderFor} onOpenChange={(o) => !o && setOrderFor(null)} />
      <Dialog open={!!sendAllPreview} onOpenChange={(o) => !o && setSendAllPreview(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Send the migration email?</DialogTitle>
            <DialogDescription>
              This emails every retail customer who hasn't been welcomed yet — each gets a set-password link good for 7 days.
            </DialogDescription>
          </DialogHeader>
          {sendAllPreview && (
            <div className="space-y-2 text-sm">
              <p><strong>{sendAllPreview.regulars}</strong> get the standard migration email.</p>
              <p><strong>{sendAllPreview.subscribers.length}</strong> get the subscriber version (asks for their card):</p>
              <ul className="list-disc pl-5 text-muted-foreground">
                {sendAllPreview.subscribers.map((e) => <li key={e}>{e}</li>)}
              </ul>
              {!sendAllPreview.emailsEnabled && (
                <p className="text-destructive font-medium">RETAIL_WELCOME_EMAILS is off in this environment — the send will be refused.</p>
              )}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setSendAllPreview(null)} data-testid="button-cancel-send-all">Cancel</Button>
            <Button onClick={() => sendAllCommit.mutate()} disabled={sendAllCommit.isPending || !sendAllPreview?.emailsEnabled} data-testid="button-confirm-send-all">
              {sendAllCommit.isPending ? "Sending…" : `Send ${sendAllPreview?.total ?? 0} emails`}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </StaffLayout>
  );
}

// ------------------------------------------------------------------------------------------

function AddCustomerDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { toast } = useToast();
  const [form, setForm] = useState({ firstName: "", lastName: "", email: "", phone: "" });
  const [sendWelcome, setSendWelcome] = useState(true);

  const add = useMutation({
    mutationFn: async () => apiRequest("POST", "/api/retail/customers", { ...form, sendWelcome }),
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/retail/customers"] });
      toast(welcomeToastFor(res.welcome, form.email));
      setForm({ firstName: "", lastName: "", email: "", phone: "" });
      onOpenChange(false);
    },
    onError: (e: any) => toast({ title: "Couldn't add customer", description: e.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Add retail customer</DialogTitle>
          <DialogDescription>They'll sign in with their email and the password they set from the welcome link.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="rc-first">First name</Label>
              <Input id="rc-first" value={form.firstName} onChange={(e) => setForm((f) => ({ ...f, firstName: e.target.value }))} data-testid="input-customer-first" />
            </div>
            <div>
              <Label htmlFor="rc-last">Last name</Label>
              <Input id="rc-last" value={form.lastName} onChange={(e) => setForm((f) => ({ ...f, lastName: e.target.value }))} data-testid="input-customer-last" />
            </div>
          </div>
          <div>
            <Label htmlFor="rc-email">Email</Label>
            <Input id="rc-email" type="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} data-testid="input-customer-email" />
          </div>
          <div>
            <Label htmlFor="rc-phone">Phone</Label>
            <Input id="rc-phone" value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} data-testid="input-customer-phone" />
          </div>
          <label className="flex items-start gap-2 pt-1 text-sm">
            <Checkbox checked={sendWelcome} onCheckedChange={(v) => setSendWelcome(v === true)} className="mt-0.5" data-testid="checkbox-send-welcome" />
            <span>
              Send welcome email
              <span className="block text-xs text-muted-foreground">"You've been added to our new ordering system" with a set-password link (good for 7 days).</span>
            </span>
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} data-testid="button-cancel-add-customer">Cancel</Button>
          <Button onClick={() => add.mutate()} disabled={add.isPending || !form.firstName.trim() || !form.email.trim()} data-testid="button-save-customer">
            {add.isPending ? "Adding…" : "Add customer"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------------------------------

/** Parses a Shopify customer export (or any CSV with First Name / Last Name / Email / Phone). */
function parseCustomerCsv(text: string): Array<{ firstName: string; lastName: string; email: string; phone: string }> {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const parseLine = (line: string) => {
    const values: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; } else inQuotes = !inQuotes;
      } else if (ch === "," && !inQuotes) { values.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    values.push(cur.trim());
    return values;
  };
  const headers = parseLine(lines[0]).map((h) => h.toLowerCase());
  const col = (...names: string[]) => headers.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const iFirst = col("first name", "firstname");
  const iLast = col("last name", "lastname");
  const iEmail = col("email");
  const iPhone = col("phone");
  if (iEmail < 0) return [];
  return lines.slice(1).map(parseLine).map((v) => ({
    firstName: iFirst >= 0 ? v[iFirst] || "" : "",
    lastName: iLast >= 0 ? v[iLast] || "" : "",
    email: v[iEmail] || "",
    phone: iPhone >= 0 ? v[iPhone] || "" : "",
  }));
}

function ImportCustomersDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { toast } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<{ imported: number; skipped: number; errors: string[] } | null>(null);

  const run = useMutation({
    mutationFn: async () => {
      const rows = parseCustomerCsv(await file!.text());
      if (rows.length === 0) throw new Error("No usable rows — the CSV needs a header row with at least an Email column.");
      return apiRequest("POST", "/api/retail/customers/import", { rows });
    },
    onSuccess: (res: any) => {
      setResult(res);
      queryClient.invalidateQueries({ queryKey: ["/api/retail/customers"] });
    },
    onError: (e: any) => toast({ title: "Import failed", description: e.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) { setFile(null); setResult(null); } }}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Import customers from Shopify</DialogTitle>
          <DialogDescription>
            Shopify admin → Customers → Export → CSV. Existing emails are skipped, never overwritten.
            No emails are sent by the import — use "Send welcome email" on a customer when you're ready.
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="space-y-2 text-sm" data-testid="text-import-result">
            <p><span className="font-semibold">{result.imported}</span> imported · <span className="font-semibold">{result.skipped}</span> already existed{result.errors.length > 0 ? <> · <span className="font-semibold">{result.errors.length}</span> rejected</> : null}</p>
            {result.errors.length > 0 && (
              <ul className="list-disc pl-5 max-h-32 overflow-y-auto text-muted-foreground">
                {result.errors.slice(0, 20).map((e, i) => <li key={i}>{e}</li>)}
              </ul>
            )}
          </div>
        ) : (
          <Input type="file" accept=".csv,text/csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} data-testid="input-customers-csv" />
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} data-testid="button-close-import">{result ? "Done" : "Cancel"}</Button>
          {!result && (
            <Button onClick={() => run.mutate()} disabled={!file || run.isPending} data-testid="button-run-import">
              {run.isPending ? "Importing…" : "Import"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------------------------------

type OrderLine = { retailProductId: string; selectedFlavorId: string; quantity: number };

// How a staff-placed order is paid for (owner, 2026-12-03: "We want to be able to place
// it on their behalf and have it charge"): on the customer's card on file, at pickup, or
// not at all. Pay at pickup stays the one chosen to begin with, so a card is only ever
// charged by someone who picked that and then confirmed the amount.
type PaymentChoice = "pickup" | "card" | "none";
/** One charge. Its id is all it takes to ask the server how it stands. */
type ChargeAttempt = { id: string; cents: number; card: string };
type ChargeDone = { order: { orderNumber: string }; charged: { cents: number; card: string } };

/**
 * What a failed charge request says. No readable answer at all is treated as "not
 * known": the request may have reached the server and the card may have been charged.
 */
function chargeFailure(error: unknown): StaffChargeFailure {
  const body = String((error as any)?.message ?? "").replace(/^\d{3}: /, "");
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.problem === "string" && typeof parsed.message === "string") return parsed;
  } catch {
    // Not an answer from the order route.
  }
  return { problem: "uncertain", message: "The server didn't answer, so it isn't known whether the card was charged. Don't start a new charge. Press Check again." };
}

function NewOrderDialog({ customer, onOpenChange }: { customer: RetailCustomer | null; onOpenChange: (o: boolean) => void }) {
  const { toast } = useToast();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin' || user?.role === 'super_admin';
  // An admin's "close it as not charged", asked to confirm first (review, 2026-12-07). The
  // charge it was opened for stays set after it closes, so its wording holds while it fades.
  const [closingCharge, setClosingCharge] = useState<ChargeAttempt | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [lines, setLines] = useState<OrderLine[]>([{ retailProductId: "", selectedFlavorId: "", quantity: 1 }]);
  const [pickupDate, setPickupDate] = useState("");
  const [notes, setNotes] = useState("");
  const [payment, setPayment] = useState<PaymentChoice>("pickup");
  const [cardId, setCardId] = useState("");
  const [confirming, setConfirming] = useState(false);
  // The charge under way, kept for as long as its outcome isn't known.
  const [attempt, setAttempt] = useState<ChargeAttempt | null>(null);
  const [failure, setFailure] = useState<StaffChargeFailure | null>(null);

  const { data: products = [] } = useQuery<ShopProduct[]>({
    queryKey: ["/api/retail-products"],
    enabled: !!customer,
  });
  const active = products.filter((p) => p.isActive);
  const byId = useMemo(() => new Map(active.map((p) => [p.id, p])), [active]);

  // The cards a charge can go to, read from Stripe each time the dialog opens, and with
  // them any charge for this customer whose outcome still isn't known.
  const cardsQuery = useQuery<{ ready: boolean; cards: CardOnFile[]; unsettled: UnsettledCharge | null }>({
    queryKey: ["/api/retail/customers", customer?.id, "cards"],
    enabled: !!customer,
    staleTime: 0,
    retry: false,
  });
  const cards = cardsQuery.data?.cards ?? [];
  const card = cards.find((c) => c.id === cardId) ?? cards[0] ?? null;

  const chosen = lines.filter((l) => byId.has(l.retailProductId));
  const totals = staffOrderTotals(chosen.map((l) => {
    const p = byId.get(l.retailProductId)!;
    return { price: p.price, deposit: p.deposit, quantity: l.quantity };
  }));

  const reset = () => {
    setLines([{ retailProductId: "", selectedFlavorId: "", quantity: 1 }]);
    setPickupDate("");
    setNotes("");
    setPayment("pickup");
    setCardId("");
    setConfirming(false);
    setAttempt(null);
    setFailure(null);
  };
  const refreshOrders = () => {
    queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("/api/retail/orders") });
    queryClient.invalidateQueries({ queryKey: ["/api/staff/orders-board"] });
  };
  const items = () => chosen.map((l) => ({ retailProductId: l.retailProductId, selectedFlavorId: l.selectedFlavorId || null, quantity: l.quantity }));

  const noCharge = payment === "none";
  const create = useMutation({
    mutationFn: async () =>
      apiRequest("POST", "/api/retail/orders", {
        userId: customer!.id,
        items: items(),
        pickupDate: pickupDate || null,
        notes: notes || undefined,
        noCharge,
      }),
    onSuccess: (order: any) => {
      refreshOrders();
      toast({ title: `Order ${order.orderNumber} created`, description: noCharge ? "No charge — nothing owed at pickup." : `$${Number(order.totalAmount).toFixed(2)} — pay at pickup.` });
      reset();
      onOpenChange(false);
    },
    onError: (e: any) => toast({ title: "Couldn't create order", description: e.message, variant: "destructive" }),
  });

  // Attempts this dialog has seen settled, so a list fetched before then can't bring one back.
  const settled = useRef(new Set<string>());
  const chargeDone = (res: ChargeDone, attemptId: string) => {
    settled.current.add(attemptId);
    refreshOrders();
    toast({
      title: `Order ${res.order.orderNumber} created`,
      description: `${dollars(res.charged.cents)} charged to ${res.charged.card}. ${customer?.email} gets the receipt.`,
    });
    reset();
    onOpenChange(false);
  };
  const chargeNotDone = (e: unknown, attemptId: string) => {
    const failed = chargeFailure(e);
    setFailure(failed);
    if (failed.problem === "unsettled-earlier" && failed.earlier) {
      // Another charge for this customer is still open: that is the one to check.
      setAttempt({ id: failed.earlier.attemptId, cents: failed.earlier.cents, card: failed.earlier.card });
    } else if (!leavesChargeOpen(failed.problem)) {
      // Certain that nothing was charged: that attempt is over, and another try is a new one.
      settled.current.add(attemptId);
      setAttempt(null);
    }
    if (failed.problem === "no-card") void cardsQuery.refetch();
    if (failed.problem === "total-changed") void queryClient.invalidateQueries({ queryKey: ["/api/retail-products"] });
  };
  const charge = useMutation({
    mutationFn: async (send: { attempt: ChargeAttempt; body: Record<string, unknown> }): Promise<ChargeDone> =>
      apiRequest("POST", "/api/retail/orders/charge-card", { ...send.body, attemptId: send.attempt.id }),
    onSuccess: (res, send) => chargeDone(res, send.attempt.id),
    onError: (e, send) => chargeNotDone(e, send.attempt.id),
  });
  // Asking how an open charge stands. It only reads what Stripe has; it never charges.
  const check = useMutation({
    mutationFn: async (a: ChargeAttempt): Promise<ChargeDone> => apiRequest("POST", `/api/retail/orders/charge-card/${a.id}/check`),
    onSuccess: (res, a) => chargeDone(res, a.id),
    onError: (e, a) => chargeNotDone(e, a.id),
  });
  // An admin who has looked in Stripe and found no payment closes the charge. The server
  // looks once more first, and a payment that turned up makes the order instead.
  const closeCharge = useMutation({
    mutationFn: async (a: ChargeAttempt): Promise<ChargeDone> => apiRequest("POST", `/api/retail/orders/charge-card/${a.id}/close`),
    onSuccess: (res, a) => { setConfirmClose(false); chargeDone(res, a.id); },
    onError: (e, a) => {
      setConfirmClose(false);
      chargeNotDone(e, a.id);
      if (chargeFailure(e).problem === "not-charged") void cardsQuery.refetch();
    },
  });

  // A charge left open for this customer is the server's to remember, not this page's
  // (review, 2026-12-03): after a reload, or on another device, the dialog picks it up
  // here and offers Check again, where it used to offer a blank form to charge again.
  const openOnServer = cardsQuery.data?.unsettled ?? null;
  useEffect(() => {
    if (!openOnServer || attempt || charge.isPending || check.isPending || settled.current.has(openOnServer.attemptId)) return;
    setAttempt({ id: openOnServer.attemptId, cents: openOnServer.cents, card: openOnServer.card });
    setFailure({ problem: "unsettled-earlier", message: unsettledMessage(openOnServer) });
  }, [openOnServer, attempt, charge.isPending, check.isPending]);

  const startCharge = () => {
    if (!customer || !card) return;
    const next: ChargeAttempt = { id: crypto.randomUUID(), cents: totals.totalCents, card: card.label };
    setConfirming(false);
    setFailure(null);
    setAttempt(next);
    charge.mutate({
      attempt: next,
      body: {
        userId: customer.id,
        items: items(),
        pickupDate: pickupDate || null,
        notes: notes || undefined,
        paymentMethodId: card.id,
        expectedTotalCents: totals.totalCents,
      },
    });
  };

  const setLine = (i: number, patch: Partial<OrderLine>) =>
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  const canSave = lines.some((l) => l.retailProductId) && lines.every((l) => {
    if (!l.retailProductId) return true;
    const p = byId.get(l.retailProductId);
    return !p || p.productType !== "multi-flavor" || !!l.selectedFlavorId;
  });
  // Nothing in the form can change while a card is being charged, or while it isn't
  // known whether one was: the attempt is for the order exactly as it stood.
  const busy = charge.isPending || check.isPending || closeCharge.isPending;
  const locked = create.isPending || busy || !!attempt;
  const unsettled = !!attempt && !busy;
  const cardNote = cardsQuery.isLoading
    ? "Looking for a card…"
    : cardsQuery.isError
      ? "Stripe couldn't be reached to look for a card."
      : cardsQuery.data && !cardsQuery.data.ready
        ? "Card payments aren't set up on this server."
        : cards.length === 0
          ? "No card on file. They can add one under My Account on the website."
          : "Sales tax is added, as on the website. They get the usual receipt by email.";

  const close = (open: boolean) => {
    if (open || busy) return;
    if (attempt && !window.confirm("It isn't known yet whether the card was charged. Close anyway? The charge stays on record: this customer can't be charged again until it has been checked, and if it went through, the order is still created.")) return;
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog open={!!customer} onOpenChange={close}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>New order</DialogTitle>
          <DialogDescription>
            {customer ? `${customer.firstName} ${customer.lastName} (${customer.email}). ` : ""}Shows on the orders board, with or without a pickup date.
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={locked} className="min-w-0 space-y-3" data-testid="fieldset-new-order">
          {lines.map((line, i) => {
            const p = line.retailProductId ? byId.get(line.retailProductId) : undefined;
            return (
              <div key={i} className="flex flex-wrap items-end gap-2" data-testid={`order-line-${i}`}>
                <div className="flex-1 min-w-[180px]">
                  <Label>Product</Label>
                  <Select value={line.retailProductId} onValueChange={(v) => setLine(i, { retailProductId: v, selectedFlavorId: "" })}>
                    <SelectTrigger data-testid={`select-product-${i}`}><SelectValue placeholder="Choose…" /></SelectTrigger>
                    <SelectContent>
                      {active.map((prod) => (
                        <SelectItem key={prod.id} value={prod.id}>
                          {(prod.productName || prod.flavor?.name || prod.unitType) + ` — ${prod.unitDescription} ($${Number(prod.price).toFixed(2)})`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {p?.productType === "multi-flavor" && p.flavors.length > 0 && (
                  <div className="w-40">
                    <Label>Flavor</Label>
                    <Select value={line.selectedFlavorId} onValueChange={(v) => setLine(i, { selectedFlavorId: v })}>
                      <SelectTrigger data-testid={`select-flavor-${i}`}><SelectValue placeholder="Flavor…" /></SelectTrigger>
                      <SelectContent>
                        {p.flavors.map((f) => <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className="w-20">
                  <Label>Qty</Label>
                  <Input
                    inputMode="numeric"
                    value={String(line.quantity)}
                    onChange={(e) => setLine(i, { quantity: Math.max(1, Math.min(50, Number(e.target.value.replace(/\D/g, "")) || 1)) })}
                    data-testid={`input-qty-${i}`}
                  />
                </div>
              </div>
            );
          })}
          <Button variant="outline" size="sm" onClick={() => setLines((ls) => [...ls, { retailProductId: "", selectedFlavorId: "", quantity: 1 }])} data-testid="button-add-line">
            + Add item
          </Button>
          <div>
            <Label htmlFor="ro-pickup">Pickup date</Label>
            <Input id="ro-pickup" type="date" className="w-auto" value={pickupDate} onChange={(e) => setPickupDate(e.target.value)} data-testid="input-pickup-date" />
          </div>
          <div>
            <Label htmlFor="ro-notes">Notes</Label>
            <Textarea id="ro-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} data-testid="input-order-notes" />
          </div>
          <div>
            <Label>Payment</Label>
            <RadioGroup
              value={payment}
              onValueChange={(v) => { setPayment(v as PaymentChoice); setFailure(null); }}
              className="mt-1 gap-0 divide-y rounded-lg border"
              data-testid="radio-payment"
            >
              <label className="flex cursor-pointer items-start gap-3 p-3">
                <RadioGroupItem value="pickup" className="mt-0.5" data-testid="radio-payment-pickup" />
                <span>
                  <span className="block text-sm font-medium">Pay at pickup</span>
                  <span className="block text-sm text-muted-foreground">Nothing is charged here. No sales tax is added to the order.</span>
                </span>
              </label>
              <label className={`flex items-start gap-3 p-3 ${cards.length ? "cursor-pointer" : "opacity-60"}`}>
                <RadioGroupItem value="card" className="mt-0.5" disabled={cards.length === 0} data-testid="radio-payment-card" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">
                    Charge the card on file{cards.length === 1 ? `: ${cards[0].label}` : ""}
                  </span>
                  {cards.length > 1 && (
                    <Select value={card?.id ?? ""} onValueChange={(v) => { setCardId(v); setPayment("card"); }}>
                      <SelectTrigger className="mt-1 h-9" data-testid="select-card"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {cards.map((c) => (
                          <SelectItem key={c.id} value={c.id}>{c.label}{c.expires ? `, expires ${c.expires}` : ""}{c.isDefault ? " (default)" : ""}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  <span className="block text-sm text-muted-foreground" data-testid="text-card-note">
                    {cards.length === 1 && cards[0].expires ? `Expires ${cards[0].expires}. ` : ""}{cardNote}
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-3 p-3">
                <RadioGroupItem value="none" className="mt-0.5" data-testid="radio-payment-none" />
                <span>
                  <span className="block text-sm font-medium">No charge</span>
                  <span className="block text-sm text-muted-foreground">Comped, or already paid in the old system — totals record as $0.</span>
                </span>
              </label>
            </RadioGroup>
          </div>
        </fieldset>

        <div className="rounded-lg bg-muted/50 p-3 text-sm tabular-nums" data-testid="text-order-totals">
          {payment === "card" ? (
            <>
              <div className="flex justify-between text-muted-foreground"><span>Subtotal</span><span>{dollars(totals.subtotalCents)}</span></div>
              <div className="flex justify-between text-muted-foreground"><span>Sales tax ({(RETAIL_SALES_TAX_RATE * 100).toFixed(2)}%)</span><span>{dollars(totals.taxCents)}</span></div>
              {totals.depositCents > 0 && (
                <div className="flex justify-between text-muted-foreground"><span>Keg deposit, not taxed</span><span>{dollars(totals.depositCents)}</span></div>
              )}
              <div className="mt-1 flex justify-between border-t pt-1 font-semibold"><span>To charge</span><span data-testid="text-charge-total">{dollars(totals.totalCents)}</span></div>
            </>
          ) : payment === "none" ? (
            <div className="flex justify-between font-semibold"><span>No charge</span><span>$0.00</span></div>
          ) : (
            <div className="flex justify-between font-semibold"><span>Due at pickup, deposits included</span><span>{dollars(totals.subtotalCents + totals.depositCents)}</span></div>
          )}
        </div>

        {failure && (
          <div
            role="alert"
            // Amber while it isn't known, plain once it is known that an open charge came
            // to nothing, red for a card that was refused.
            className={`rounded-lg border p-3 text-sm ${unsettled ? "border-amber-400 bg-amber-50 text-amber-900 dark:border-amber-600 dark:bg-amber-950 dark:text-amber-200" : failure.problem === "not-charged" ? "bg-muted text-foreground" : "border-destructive/50 bg-destructive/10 text-destructive"}`}
            data-testid="text-charge-failure"
          >
            {failure.message}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)} disabled={busy} data-testid="button-cancel-order">{unsettled ? "Close" : "Cancel"}</Button>
          {attempt && failure?.problem === "needs-review" && isAdmin && !busy && (
            <Button variant="outline" onClick={() => { setClosingCharge(attempt); setConfirmClose(true); }} data-testid="button-close-charge">
              Close as not charged
            </Button>
          )}
          {attempt && !charge.isPending ? (
            // An open charge comes before anything else for this customer, whichever
            // way of paying is picked: check it. Checking never charges.
            <Button onClick={() => check.mutate(attempt)} disabled={check.isPending} data-testid="button-check-charge">
              {check.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {check.isPending ? "Checking…" : "Check again"}
            </Button>
          ) : payment !== "card" ? (
            <Button onClick={() => create.mutate()} disabled={!canSave || locked} data-testid="button-create-order">
              {create.isPending ? "Creating…" : "Create order"}
            </Button>
          ) : (
            <Button onClick={() => setConfirming(true)} disabled={!canSave || !card || totals.totalCents < 50 || locked} data-testid="button-charge-order">
              {charge.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {charge.isPending ? "Charging…" : `Charge ${dollars(totals.totalCents)}`}
            </Button>
          )}
        </DialogFooter>

        <AlertDialog open={confirmClose} onOpenChange={(o) => { if (!closeCharge.isPending) setConfirmClose(o); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Close this charge as not charged?</AlertDialogTitle>
              <AlertDialogDescription>
                Only after looking in the Stripe dashboard: no payment of {closingCharge ? dollars(closingCharge.cents) : "this amount"} to {closingCharge?.card ?? "the card"} from this customer since the charge was started. Closing it lets this customer be charged again. Stripe is checked once more before it closes.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={closeCharge.isPending}>Keep it open</AlertDialogCancel>
              <AlertDialogAction
                disabled={closeCharge.isPending}
                onClick={(e) => { e.preventDefault(); if (closingCharge) closeCharge.mutate(closingCharge); }}
                data-testid="button-confirm-close-charge"
              >
                {closeCharge.isPending ? "Closing…" : "Close as not charged"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Charge {dollars(totals.totalCents)} to {card?.label}?</AlertDialogTitle>
              <AlertDialogDescription>
                For {customer ? `${customer.firstName} ${customer.lastName}` : "this customer"}. The order is created when the charge goes through, and the receipt goes to {customer?.email}.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel data-testid="button-charge-back">Back</AlertDialogCancel>
              <AlertDialogAction onClick={startCharge} data-testid="button-charge-confirm">Charge {dollars(totals.totalCents)}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}
