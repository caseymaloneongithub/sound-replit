import { QueryClient, QueryFunction } from "@tanstack/react-query";
import { noteServedBuild, whileOnItsWay } from "./page-build";

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    throw new Error(`${res.status}: ${text}`);
  }
}

/**
 * What to show a person for a failed apiRequest: its errors read
 * "400: {"message":"…"}", so this returns the server's message when there is
 * one, else the body text, else the fallback.
 */
export function apiErrorMessage(error: unknown, fallback: string): string {
  const body = String((error as any)?.message ?? '').replace(/^\d{3}: /, '');
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.message === 'string' && parsed.message) return parsed.message;
  } catch {
    // Not JSON: the text itself is the message.
  }
  return body || fallback;
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<any> {
  // A save is counted while it is on its way: an open page does not reload itself under one
  // (lib/page-build.ts).
  return whileOnItsWay(method.toUpperCase() !== "GET", async () => {
    const res = await fetch(url, {
      method,
      headers: data ? { "Content-Type": "application/json" } : {},
      body: data ? JSON.stringify(data) : undefined,
      credentials: "include",
    });
    noteServedBuild(res);

    await throwIfResNotOk(res);

    const contentType = res.headers.get("content-type");
    if (contentType && contentType.includes("application/json")) {
      return await res.json();
    }

    const text = await res.text();
    return text || undefined;
  });
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const res = await fetch(queryKey.join("/") as string, {
      credentials: "include",
    });
    noteServedBuild(res);

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    return await res.json();
  };

/**
 * EVERY identity change (login, logout, register — any flow, any portal) must go
 * through this: private data (orders, subscriptions, wholesale account) is cached
 * under shared keys, so an account switch that only swaps /api/user can briefly
 * show the previous identity's data until each query happens to refetch.
 */
export function resetCachesForIdentityChange(user: unknown) {
  // Everything cached for the previous identity goes. The signed-in user itself is
  // updated in place, not thrown away with the rest: the app's auth state watches
  // that one query, and a query that is removed and made again is a new object
  // nothing is watching. Clearing it too left the app seeing the OLD identity
  // until something else re-rendered it. A toast did, which is the only reason
  // most sign-ins worked; without one the header stayed on "Log In" after a
  // password sign-in, and a wholesale sign-in link for a new contact landed back
  // on the sign-in page (both seen 2026-12-01).
  const isSignedInUser = (key: readonly unknown[]) => key.length === 1 && key[0] === "/api/user";
  queryClient.removeQueries({ predicate: (query) => !isSignedInUser(query.queryKey) });
  queryClient.getMutationCache().clear();
  // A request for the signed-in user that is still in the air was asked as the identity
  // being left, and its answer would land after this and put that identity back. Coming
  // back to the tab refetches the user; Log out clicked straight after left the header
  // showing the account that had just signed out, with the server's session gone
  // (review, 2026-12-03). So that request is dropped first. Cancelling takes effect at
  // once (the query goes back to how it stood before the request, and the answer is
  // ignored when it arrives), so the value set on the next line is the one that stays.
  void queryClient.cancelQueries({ queryKey: ["/api/user"], exact: true });
  queryClient.setQueryData(["/api/user"], user);
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      // staleTime: Infinity cached every list forever — the delivery report showed
      // yesterday's schedule, the routes page missed new orders, the wholesale-units
      // dialog read a flavorless copy. Data is now fresh for 30s and re-fetched when
      // the tab regains focus; pages with their own intervals keep them.
      refetchOnWindowFocus: true,
      staleTime: 30_000,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
