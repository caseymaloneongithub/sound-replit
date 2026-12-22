/**
 * Picking one wholesale customer to narrow a list to, by typing any part of a name
 * (owner, 2026-12-21: "easily filter wholesale orders and invoices by customer with a
 * good suggestive search").
 *
 * Suggestions come as you type: a name that starts with what was typed first, then a
 * name with a word that starts with it, then a name that holds it anywhere, then the
 * contact's name, then the name of one of the customer's stores (which is shown, so the
 * suggestion explains itself). Spaces, capitals and punctuation are ignored, so "pcc",
 * "P.C.C." and "p c c" find the same customer.
 */
import { useMemo, useState } from "react";
import { Check, ChevronsUpDown, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export type FilterCustomer = {
  id: string;
  businessName: string;
  contactName?: string | null;
  /** The customer's stores, to find a customer by a store's name. */
  stores?: string[];
  /** How many rows of the list are this customer's. */
  count?: number;
};

const key = (text: string | null | undefined) => (text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** Whether a word of `name` starts with `typed`: "food" finds "Puget Sound Food Hub". */
function wordStarts(name: string, typed: string): boolean {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((_, i) => words.slice(i).join("").startsWith(typed));
}

export type Suggestion = { customer: FilterCustomer; rank: number; store: string | null };

/** The customers a typed text suggests, best first. Nothing typed suggests everyone. */
export function suggestCustomers(customers: FilterCustomer[], text: string): Suggestion[] {
  const typed = key(text);
  const ranked: Suggestion[] = [];
  for (const customer of customers) {
    const name = key(customer.businessName);
    let rank = -1;
    let store: string | null = null;
    if (!typed) rank = 0;
    else if (name.startsWith(typed)) rank = 0;
    else if (wordStarts(customer.businessName, typed)) rank = 1;
    else if (name.includes(typed)) rank = 2;
    else if (key(customer.contactName).includes(typed)) rank = 3;
    else {
      store = customer.stores?.find((s) => key(s).includes(typed)) ?? null;
      if (store) rank = 4;
    }
    if (rank >= 0) ranked.push({ customer, rank, store });
  }
  // Within a rank: customers with rows in the list first, then by name.
  return ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      Number((b.customer.count ?? 0) > 0) - Number((a.customer.count ?? 0) > 0) ||
      a.customer.businessName.localeCompare(b.customer.businessName, undefined, { sensitivity: "base" }),
  );
}

export function CustomerFilter({
  customers,
  value,
  onChange,
  noun,
  loading = false,
  className,
}: {
  customers: FilterCustomer[];
  /** The chosen customer's id, or null for everyone. */
  value: string | null;
  onChange: (id: string | null) => void;
  /** What a count counts: ["order", "orders"]. */
  noun: [string, string];
  /** The customers are still being read: a chosen one has no name to show yet. */
  loading?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const suggestions = useMemo(() => suggestCustomers(customers, text), [customers, text]);
  const chosen = value ? customers.find((c) => c.id === value) : undefined;
  const pick = (id: string | null) => {
    onChange(id);
    setOpen(false);
    setText("");
  };

  return (
    <div className={cn("flex items-center gap-1", className)}>
      <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setText(""); }}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            aria-label="Filter by customer"
            className={cn("w-[300px] max-w-full justify-between font-normal", !value && "text-muted-foreground")}
            data-testid="button-customer-filter"
          >
            <span className="truncate">
              {value ? chosen?.businessName ?? (loading ? "Loading..." : "A customer not in the list") : "All customers"}
            </span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[360px] max-w-[calc(100vw-2rem)] p-0" align="start">
          {/* The suggestions are worked out above, in the order they should be offered. */}
          <Command shouldFilter={false}>
            <CommandInput
              value={text}
              onValueChange={setText}
              placeholder="Type a customer or store name"
              data-testid="input-customer-filter"
            />
            <CommandList>
              <CommandEmpty>No customer matches "{text.trim()}".</CommandEmpty>
              <CommandGroup>
                {!text.trim() && (
                  <CommandItem value="__all__" onSelect={() => pick(null)} data-testid="option-customer-all">
                    <Check className={cn("mr-2 h-4 w-4", value ? "opacity-0" : "opacity-100")} />
                    All customers
                  </CommandItem>
                )}
                {suggestions.map(({ customer, store }) => {
                  const count = customer.count ?? 0;
                  return (
                    <CommandItem
                      key={customer.id}
                      value={customer.id}
                      onSelect={() => pick(customer.id)}
                      data-testid={`option-customer-${customer.id}`}
                    >
                      <Check className={cn("mr-2 h-4 w-4 shrink-0", value === customer.id ? "opacity-100" : "opacity-0")} />
                      <span className="min-w-0 flex-1">
                        <span className={cn("block truncate", count === 0 && "text-muted-foreground")}>{customer.businessName}</span>
                        {store && <span className="block truncate text-xs text-muted-foreground">Store: {store}</span>}
                      </span>
                      <span className="ml-3 shrink-0 text-xs tabular-nums text-muted-foreground">
                        {count === 0 ? `no ${noun[1]}` : `${count} ${count === 1 ? noun[0] : noun[1]}`}
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {value && (
        <Button variant="ghost" size="icon" onClick={() => pick(null)} aria-label="Show all customers" title="Show all customers" data-testid="button-clear-customer-filter">
          <X className="h-4 w-4" />
        </Button>
      )}
    </div>
  );
}

/**
 * The chosen customer, kept in the page's address as ?customer=<id>: a reload shows the
 * same list, and a customer's page can link straight to that customer's orders.
 */
export function useCustomerFilter(): [string | null, (id: string | null) => void] {
  const [value, setValue] = useState<string | null>(() => new URLSearchParams(window.location.search).get("customer") || null);
  const change = (id: string | null) => {
    setValue(id);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("customer", id);
    else url.searchParams.delete("customer");
    window.history.replaceState(window.history.state, "", url);
  };
  return [value, change];
}

/** Every store's name with the customer it belongs to: GET /api/wholesale/customer-stores. */
export type CustomerStoreNames = { stores: Array<{ customerId: string; name: string }> };
export const CUSTOMER_STORES_KEY = ["/api/wholesale/customer-stores"];

/**
 * What a list gives the filter: each customer with its stores and its count of the list's
 * rows.
 *
 * The stores are every store the customer has (`allStores`), so a store nobody has ordered
 * for yet still finds its customer (review, 2026-12-22: the stores came only from the rows,
 * and such a store's name answered "No customer matches"). The stores named on the rows
 * are added as well, so the filter works before `allStores` has loaded and if it can't be
 * read. "Main Location" is what a single-store customer's one store is called: it would
 * find everybody, so it is left out.
 */
export function filterCustomers(
  customers: Array<{ id: string; businessName: string; contactName?: string | null }>,
  rows: Array<{ customerId: string; locationName?: string | null }>,
  allStores: CustomerStoreNames["stores"] = [],
): FilterCustomer[] {
  const counts = new Map<string, number>();
  const stores = new Map<string, Set<string>>();
  const addStore = (customerId: string, name: string | null | undefined) => {
    const store = name?.trim();
    if (!store || store.toLowerCase() === "main location") return;
    if (!stores.has(customerId)) stores.set(customerId, new Set());
    stores.get(customerId)!.add(store);
  };
  for (const row of rows) {
    counts.set(row.customerId, (counts.get(row.customerId) ?? 0) + 1);
    addStore(row.customerId, row.locationName);
  }
  for (const store of allStores) addStore(store.customerId, store.name);
  return customers.map((c) => ({
    id: c.id,
    businessName: c.businessName,
    contactName: c.contactName,
    stores: Array.from(stores.get(c.id) ?? []),
    count: counts.get(c.id) ?? 0,
  }));
}
