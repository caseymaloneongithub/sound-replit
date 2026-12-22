import { useEffect, useState } from "react";
import { pageScriptIn } from "@shared/page-build";

/**
 * Keeping an open page on the current build (shared/page-build.ts says what a build is
 * and what went wrong without this).
 */

/** The script this page was started from. Null in development, where nothing is built. */
export function ownPageBuild(): string | null {
  return document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute("src") ?? null;
}

// How many times this tab has reloaded itself for one build. Kept for the tab, so it is
// still there after the reload it counts.
const RELOADS = "page-build:reloads";
const MOST_RELOADS = 2;

/** Count one more reload for a build. False when it has had its tries, or they can't be counted. */
function mayReloadFor(build: string): boolean {
  try {
    const kept = JSON.parse(sessionStorage.getItem(RELOADS) || "null");
    const tries = kept && kept.build === build && Number.isInteger(kept.tries) ? kept.tries : 0;
    if (tries >= MOST_RELOADS) return false;
    sessionStorage.setItem(RELOADS, JSON.stringify({ build, tries: tries + 1 }));
    return true;
  } catch {
    // Nowhere to keep count: a page that reloads without counting could reload for ever.
    return false;
  }
}

/**
 * Reload this page when the server is serving a newer build than the one it runs.
 *
 * `served` is the build the server last named and `answeredAt` when it last answered, so
 * a page that is behind looks again at every answer. `busy` holds the reload back while
 * something is in hand: a prompt open, a save on its way.
 *
 * The page is fetched first, and the reload happens only if that copy starts from another
 * script than this page did. So a reload always brings a different page: never the
 * browser's "no connection" screen on a phone that has lost its signal, and never the
 * same old page while a deploy is still switching over.
 *
 * Answers true when the page is behind and its reloads have not helped. The page then
 * says so and offers a button, since reloading again and again would only blink.
 */
export function useStayCurrent(served: string | null | undefined, answeredAt: number, busy: boolean): boolean {
  const [stuck, setStuck] = useState(false);
  // Counted up when the connection comes back, to look again then.
  const [reconnected, setReconnected] = useState(0);
  useEffect(() => {
    const online = () => setReconnected((n) => n + 1);
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);

  useEffect(() => {
    const own = ownPageBuild();
    if (!served || !own || served === own) {
      setStuck(false);
      return;
    }
    if (busy) return;
    let stale = false;
    (async () => {
      let offered: string | null;
      try {
        const res = await fetch(window.location.href, { cache: "no-store", credentials: "same-origin" });
        if (!res.ok) return;
        offered = pageScriptIn(await res.text());
      } catch {
        return; // no signal: the next answer from the server, or the connection coming back, tries again
      }
      if (stale || !offered || offered === own) return;
      if (!mayReloadFor(offered)) {
        setStuck(true);
        return;
      }
      window.location.reload();
    })();
    return () => {
      stale = true;
    };
  }, [served, answeredAt, busy, reconnected]);

  return stuck;
}
