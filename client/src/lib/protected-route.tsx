import { useAuth } from "@/hooks/use-auth";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Redirect, Route } from "wouter";
import { StaysCurrent } from "@/components/layout/stays-current";

/**
 * A staff page, once the guard has let the person in. Every staff page comes through
 * one of the three staff guards below, so this is where each of them is kept on the
 * build the server is serving (components/layout/stays-current.tsx). The pages customers
 * use come through the other guards, or none, and are left alone.
 */
function StaffPage({ path, component }: { path: string; component: () => React.JSX.Element }) {
  return (
    <>
      <StaysCurrent route={path} />
      <Route path={path} component={component} />
    </>
  );
}

/**
 * To the sign-in page, which then comes back to the page that was asked for. It
 * used to go to the home page after signing in, so a link to My Account in an
 * email (the failed-payment one) left a signed-out customer to find their own
 * way there (owner, 2026-12-01). The sign-in page already reads "redirect".
 *
 * The staff pages do the same with the staff sign-in page. That one went to the
 * Orders Board whatever had been asked for, so a driver who opened the installed
 * Driver Mode with an expired sign-in had to find Driver Mode again after signing
 * in (noticed 2026-12-22). The query goes along too: Driver Mode and Deliveries &
 * Routes keep their day in "?date=".
 */
function RedirectToSignIn({ page }: { page: "/auth" | "/staff/login" }) {
  const askedFor = window.location.pathname + window.location.search;
  return <Redirect to={`${page}?redirect=${encodeURIComponent(askedFor)}`} />;
}

export function ProtectedRoute({
  path,
  component: Component,
}: {
  path: string;
  component: () => React.JSX.Element;
}) {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-border" />
        </div>
      </Route>
    );
  }

  if (!user) {
    return (
      <Route path={path}>
        <RedirectToSignIn page="/auth" />
      </Route>
    );
  }

  // Guards the retail customer account area (/my-account), which is built around
  // Subscribe & Save. Wholesale accounts don't have subscriptions, so send them to their
  // own portal rather than showing them an empty subscriptions page they can't use.
  // The navbar already hides the link; this covers a direct URL or an old bookmark.
  if (user.role === 'wholesale_customer') {
    return (
      <Route path={path}>
        <Redirect to="/wholesale-customer" />
      </Route>
    );
  }

  return <Route path={path} component={Component} />
}

export function StaffProtectedRoute({
  path,
  component: Component,
}: {
  path: string;
  component: () => React.JSX.Element;
}) {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-border" />
        </div>
      </Route>
    );
  }

  if (!user) {
    return (
      <Route path={path}>
        <RedirectToSignIn page="/staff/login" />
      </Route>
    );
  }

  if (!['staff', 'admin', 'super_admin'].includes(user.role)) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <div className="text-center space-y-4">
            <h1 className="text-2xl font-bold">Access Denied</h1>
            <p className="text-muted-foreground">You need staff or admin privileges to access this page.</p>
          </div>
        </div>
      </Route>
    );
  }

  return <StaffPage path={path} component={Component} />
}

/**
 * Admin-and-up only. The money pages' APIs already 403 non-admins; this stops a
 * staff deep-link from rendering a broken page shell of failed requests — they land
 * back on the orders board instead.
 */
export function AdminProtectedRoute({
  path,
  component: Component,
}: {
  path: string;
  component: () => React.JSX.Element;
}) {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-border" />
        </div>
      </Route>
    );
  }

  if (!user) {
    return (
      <Route path={path}>
        <RedirectToSignIn page="/staff/login" />
      </Route>
    );
  }

  if (!['admin', 'super_admin'].includes(user.role)) {
    return (
      <Route path={path}>
        <Redirect to={user.role === 'staff' ? '/staff-portal/orders-board' : '/'} />
      </Route>
    );
  }

  return <StaffPage path={path} component={Component} />
}

/** Super admins only — operational pages nobody else should even see exist. */
export function SuperAdminProtectedRoute({
  path,
  component: Component,
}: {
  path: string;
  component: () => React.JSX.Element;
}) {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-border" />
        </div>
      </Route>
    );
  }

  if (!user) {
    return (
      <Route path={path}>
        <RedirectToSignIn page="/staff/login" />
      </Route>
    );
  }

  if (user.role !== 'super_admin') {
    return (
      <Route path={path}>
        <Redirect to={user.role === 'staff' || user.role === 'admin' ? '/staff-portal/orders-board' : '/'} />
      </Route>
    );
  }

  return <StaffPage path={path} component={Component} />
}

export function WholesaleCustomerProtectedRoute({
  path,
  component: Component,
}: {
  path: string;
  component: () => React.JSX.Element;
}) {
  const { user, isLoading } = useAuth();
  // A wholesale login that isn't on an account yet (or is still pending) belongs on the
  // claim page, not on pages that assume an account. Pending contacts may use the order
  // page to build the order they'll place once approved.
  const { data: claim, isLoading: claimLoading } = useQuery<{ state: string }>({
    queryKey: ["/api/wholesale/claim/status"],
    enabled: !!user && user.role === "wholesale_customer",
    staleTime: 30_000,
  });

  if (isLoading) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-border" />
        </div>
      </Route>
    );
  }

  if (!user) {
    return (
      <Route path={path}>
        <Redirect to="/wholesale/login" />
      </Route>
    );
  }

  if (user.role === 'wholesale_customer' && claimLoading) {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-border" />
        </div>
      </Route>
    );
  }
  if (user.role === 'wholesale_customer' && claim && claim.state !== 'linked' && path !== '/wholesale/claim') {
    const pendingMayOrder = claim.state === 'pending' && path === '/wholesale-customer/place-order';
    if (!pendingMayOrder) {
      return (
        <Route path={path}>
          <Redirect to="/wholesale/claim" />
        </Route>
      );
    }
  }

  // Allow wholesale customers and super admins (for testing/viewing purposes)
  if (user.role !== 'wholesale_customer' && user.role !== 'super_admin') {
    return (
      <Route path={path}>
        <div className="flex items-center justify-center min-h-screen">
          <div className="text-center space-y-4">
            <h1 className="text-2xl font-bold">Access Denied</h1>
            <p className="text-muted-foreground">This page is for wholesale customers only.</p>
          </div>
        </div>
      </Route>
    );
  }

  return <Route path={path} component={Component} />
}
