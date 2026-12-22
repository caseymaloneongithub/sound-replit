/**
 * The build of the site's pages this server is serving (shared/page-build.ts says what a
 * build is and why a page asks). A page that polls sends nothing extra for it: the
 * answer rides on a response the page already reads.
 */
import fs from "fs";
import path from "path";
import { pageScriptIn } from "@shared/page-build";

let served: string | null | undefined;

/**
 * The script a freshly loaded page starts from. Null in development, where Vite serves
 * the pages and nothing is built, and null when the built page can't be read: a page
 * told null leaves itself alone.
 *
 * Read once. The built files belong to the deploy this process was started for.
 */
export function servedPageBuild(): string | null {
  if (served !== undefined) return served;
  served = null;
  // The same test server/index.ts makes before it serves the built pages.
  if (process.env.NODE_ENV === "development") return served;
  try {
    // The folder serveStatic (server/vite.ts) serves from.
    served = pageScriptIn(fs.readFileSync(path.resolve(import.meta.dirname, "public", "index.html"), "utf8"));
  } catch {
    served = null;
  }
  return served;
}
