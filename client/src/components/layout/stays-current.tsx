import { useEffect, useRef, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { pageScriptIn } from "@shared/page-build";
import { Button } from "@/components/ui/button";
import { behindNotice, inHand, mayReloadFor, noteSaveBegun, ownPageBuild, servedBuild } from "@/lib/page-build";

// While a page is behind, how often it looks for a moment to reload.
const LOOK_AGAIN_MS = 15_000;

// While a deploy is switching over, the server can name the new build and still hand out
// the old page for a moment. Every look at that page is a request the server answers, so a
// page that keeps being handed the old one stops asking by the clock after this many (two
// minutes' worth). Coming back to the tab, or moving to another page, asks again.
const MOST_LOOKS_AT_THE_OLD_PAGE = 8;

/**
 * Keeps an open staff page on the build the server is serving (shared/page-build.ts).
 * The staff route guards mount it (lib/protected-route.tsx), so every staff page has it
 * without asking and no page a customer uses does. `route` is the guard's own path: it
 * changes when the person moves to another page, not when a page changes what it shows.
 *
 * A page that is behind reloads itself when that takes nothing from anyone: nothing typed
 * on it is waiting to be saved, no save is on its way, nothing is open over it, and nobody
 * has used it in the last ten minutes. A page just arrived at has not been used at all, so
 * moving to another page reloads at once. Until then the header bar says a newer version
 * is ready and offers a button (OutOfDateNotice).
 *
 * Before it reloads, the page is fetched, and the reload happens only if that copy starts
 * from another script than this page did. So a reload always brings a different page:
 * never the browser's "no connection" screen on a phone that has lost its signal, and
 * never the same old page while a deploy is still switching over. After two reloads for
 * one build that did not help it stops and leaves the button.
 */
export function StaysCurrent({ route }: { route: string }) {
  const served = useSyncExternalStore(servedBuild.watch, servedBuild.get);
  const queryClient = useQueryClient();

  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = Date.now();
  }, [route]);

  // Every mutation is a save setting out, whichever way it sends its request.
  useEffect(
    () =>
      queryClient.getMutationCache().subscribe((event) => {
        if (event.type === "added") noteSaveBegun();
      }),
    [queryClient],
  );

  useEffect(() => {
    const own = ownPageBuild();
    if (!served || !own || served === own) return;

    let over = false;
    let looking = false;
    let sawTheOldPage = 0;
    // `say` puts the notice up when the page is held back. The first look keeps quiet: a
    // save that is just landing should not flash a notice a second before the reload.
    const held = (say: boolean) => {
      const holding = inHand(shownAt.current, queryClient.isMutating());
      if (holding && say) behindNotice.set(holding === "typed" ? "typed" : "ready");
      return !!holding;
    };
    const look = async (say: boolean) => {
      if (over || looking) return;
      looking = true;
      try {
        if (held(say)) return;
        let offered: string | null;
        try {
          const res = await fetch(window.location.href, { cache: "no-store", credentials: "same-origin" });
          if (!res.ok) return;
          offered = pageScriptIn(await res.text());
        } catch {
          return; // no signal: the next look, or the connection coming back, tries again
        }
        if (!offered || offered === own) sawTheOldPage++;
        if (over || !offered || offered === own) return;
        // The person may have picked the page up while it was being fetched.
        if (held(say)) return;
        if (!mayReloadFor(offered)) {
          behindNotice.set("ready");
          over = true;
          return;
        }
        window.location.reload();
      } finally {
        looking = false;
      }
    };

    void look(false);
    const soon = window.setTimeout(() => void look(true), 1500);
    const again = window.setInterval(() => {
      if (sawTheOldPage < MOST_LOOKS_AT_THE_OLD_PAGE) void look(true);
    }, LOOK_AGAIN_MS);
    const wake = () => void look(true);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      over = true;
      window.clearTimeout(soon);
      window.clearInterval(again);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      behindNotice.set(null);
    };
  }, [served, route, queryClient]);

  return null;
}

/**
 * The line in the header bar while a staff page is behind and has not reloaded itself.
 * It sits in the bar so that it is on screen wherever the page is scrolled and covers
 * nothing on the page.
 */
export function OutOfDateNotice() {
  const notice = useSyncExternalStore(behindNotice.watch, behindNotice.get);
  if (!notice) return null;
  return (
    <div role="status" className="border-t border-amber-300 bg-amber-50 dark:bg-amber-950 dark:border-amber-800" data-testid="notice-out-of-date">
      <div className="max-w-7xl mx-auto px-6 py-2 flex items-center justify-between gap-3 text-sm">
        <span>
          A newer version of this page is ready.
          {notice === "typed" && " Reloading clears anything typed here that is not saved yet."}
        </span>
        <Button variant="outline" className="h-11 shrink-0" onClick={() => window.location.reload()} data-testid="button-reload-page">
          Reload
        </Button>
      </div>
    </div>
  );
}
