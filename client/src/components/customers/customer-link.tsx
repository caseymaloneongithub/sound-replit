/**
 * A customer's name, as a link to that customer's own page (owner, 2026-12-21: "all
 * customers (retail and wholesale) to have their name linked everywhere to an individual
 * page").
 *
 * The pages are an admin's: they are lifetime sales and who has paid what, like the
 * customer lists and the Invoices page. For anyone else, and for a name with no customer
 * behind it, these render the name as plain text, so a page never shows a link that
 * could only be refused.
 */
import type { ReactNode } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { cn } from "@/lib/utils";
import type { CustomerDirectory } from "@shared/customer-history";

export const wholesaleCustomerPath = (id: string) => `/staff-portal/wholesale/customers/${id}`;
export const retailCustomerPath = (id: string) => `/retail/customers/${id}`;

/** Whether this login opens customer pages. */
export function useOpensCustomerPages(): boolean {
  const { user } = useAuth();
  return user?.role === "admin" || user?.role === "super_admin";
}

// A name keeps the look it has where it stands. The dotted line under it says it can be
// opened, and is left off paper.
const LINK =
  "underline decoration-dotted decoration-muted-foreground/70 underline-offset-4 hover:decoration-solid hover:decoration-current focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring rounded-sm print:no-underline";

type LinkProps = { children: ReactNode; className?: string; "data-testid"?: string };

/** A wholesale customer's name. Without an id (a name from old bookkeeping, say) it is plain text. */
export function WholesaleCustomerLink({ id, children, className, ...rest }: LinkProps & { id: string | null | undefined }) {
  const opens = useOpensCustomerPages();
  if (!opens || !id) return <>{children}</>;
  return (
    <Link
      href={wholesaleCustomerPath(id)}
      className={cn(LINK, className)}
      title="Open this customer's page"
      // A name often sits in a row that does something of its own when clicked.
      onClick={(e: React.MouseEvent) => e.stopPropagation()}
      data-testid={rest["data-testid"] ?? `link-customer-${id}`}
    >
      {children}
    </Link>
  );
}

/**
 * A retail customer's name. The page is their account's, so `userId` is the account on the
 * order. An order placed without signing in has none: it is matched to the account with
 * its email, and stays plain text when there is no such account.
 */
export function RetailCustomerLink({
  userId,
  email,
  children,
  className,
  ...rest
}: LinkProps & { userId: string | null | undefined; email?: string | null }) {
  const opens = useOpensCustomerPages();
  const { data: directory } = useQuery<CustomerDirectory>({
    queryKey: ["/api/customer-history/directory"],
    enabled: opens && !userId && !!email,
    staleTime: 5 * 60_000,
  });
  const id = userId || (email ? directory?.retailByEmail[email.trim().toLowerCase()] : undefined);
  if (!opens || !id) return <>{children}</>;
  return (
    <Link
      href={retailCustomerPath(id)}
      className={cn(LINK, className)}
      title="Open this customer's page"
      onClick={(e: React.MouseEvent) => e.stopPropagation()}
      data-testid={rest["data-testid"] ?? `link-customer-${id}`}
    >
      {children}
    </Link>
  );
}
