/**
 * The page a sign-in link asked to come back to ("redirect"), when it is a path on
 * this site. Null for anything else, and the sign-in page then goes to its usual
 * first page. One rule for every sign-in page, so a link to one of them can never
 * be made to send the person who signs in to another site.
 *
 * It must start with one "/". A browser reads "//host" and "/\host" as another
 * site, and anything with a scheme ("https:", "javascript:") starts with a letter.
 *
 * That is not enough, because a browser does not read an address as it is written:
 * - It drops tabs and line breaks, so "/<tab>/host" is "//host" to it.
 * - It works out "." and "..", so "/.//host" is on this site, with the path "//host".
 * So the address is read the way the browser will read it, and it must stay on this
 * site. What is handed back is the path as it was read, and only if that still
 * starts with one "/". Handing back "//host" for "/.//host" is how the customer
 * sign-in page could be made to leave the site (found 2026-12-23): read a second
 * time, that path is another site.
 */
export function ownPath(asked: string | null | undefined): string | null {
  if (!asked || asked[0] !== "/" || asked[1] === "/" || asked[1] === "\\") return null;
  const here = window.location.origin;
  let read: URL;
  try {
    read = new URL(asked, here);
  } catch {
    return null;
  }
  if (read.origin !== here) return null;
  const path = read.pathname + read.search + read.hash;
  return path.startsWith("//") ? null : path;
}
