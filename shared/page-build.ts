/**
 * Which build of the site's pages a page is, and which one the server is handing out.
 *
 * A page left open across a deploy keeps running the code it was loaded with. On
 * 2026-12-22 the site was deployed at 7:17 in the morning, Seattle time, with retail
 * orders on a delivery day; a Driver Mode page loaded before that drew those orders as
 * plain stops with a "Done" button kept on the phone, and no Delivered. The owner, that
 * afternoon: "In driver mode, we should be able to mark retail orders picked up when
 * delivered."
 *
 * So a page can tell that it is behind. A build is named by the script its index.html
 * starts it from, for example /assets/index-B3RRoDok.js. Vite names that file by its
 * contents, so the name changes exactly when the pages' code does: a deploy that changes
 * only the server leaves it alone, and no page reloads for it.
 *
 * The server puts that name on every answer from the API (PAGE_BUILD_HEADER), so a page
 * learns it from requests it makes anyway and asks nothing extra. Every staff page then
 * keeps itself current; the pages customers use are left as they are, since a page that
 * reloads under someone checking out is worse than one that is a few hours old.
 *
 *   server/page-build.ts                             the build the server is serving
 *   client/src/lib/page-build.ts                     the build a page is running, what the
 *                                                    server last named, what is in hand
 *   client/src/components/layout/stays-current.tsx   when a staff page reloads, and what it
 *                                                    says when it does not
 */

/** The response header every answer from the API carries: the build being served. */
export const PAGE_BUILD_HEADER = "X-Page-Build";

/** The script a built index.html starts the page from. Null when it names none. */
export function pageScriptIn(html: string): string | null {
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*["'](\/assets\/[^"']+)["']/i);
    if (src) return src[1];
  }
  return null;
}
