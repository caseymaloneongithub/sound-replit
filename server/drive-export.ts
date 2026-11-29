/**
 * The nightly sales export to Google Drive (owner, 2026-11-29: "Add a nightly read-only
 * export of the site's sales data to Google Drive under [the owner's account], in a
 * folder called "Website exports". One CSV each for orders, subscriptions (status,
 * renewals, failed charges) and products, overwritten each night. Nothing should flow
 * back into the site.").
 *
 * One way only. The files are built from a read-only snapshot of the database
 * (sales-export.ts) and written to Drive (google-drive.ts). Nothing is read from Drive
 * but the ids of this app's own files, and nothing about a run is stored in the
 * database: where the folder is and how the last run went are found again, or kept in
 * memory, each time. The one thing a run can write on the site is a line on the Site
 * events page when a night's export fails.
 *
 * It is off until the server has its four GOOGLE_DRIVE_ settings (made once with
 * scripts/google-drive-connect.mjs): the account the files are meant for, and a sign-in
 * to it. A sign-in that turns out to belong to any other account uploads nothing.
 */
import cron from "node-cron";
import type { Express, RequestHandler } from "express";
import { buildSalesExport, NIGHTLY_EXPORT } from "./sales-export";
import { connectDrive, DriveError, GOOGLE, type DriveCredentials, type DriveEndpoints } from "./google-drive";
import { recordEvent } from "./ops-events";

const FOLDER = (process.env.GOOGLE_DRIVE_EXPORT_FOLDER || "Website exports").trim();
const SETTINGS = ["GOOGLE_DRIVE_ACCOUNT", "GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET", "GOOGLE_DRIVE_REFRESH_TOKEN"] as const;

const setting = (name: (typeof SETTINGS)[number]) => process.env[name]?.trim() ?? "";
/** The settings still to be given, by name. Empty when the export is connected. */
const missingSettings = () => SETTINGS.filter((name) => !setting(name));
/** The only Google account the files may land in. Signed in as anyone else, nothing is uploaded. */
const account = () => setting("GOOGLE_DRIVE_ACCOUNT").toLowerCase();

function credentials(): DriveCredentials | null {
  if (missingSettings().length) return null;
  return { clientId: setting("GOOGLE_DRIVE_CLIENT_ID"), clientSecret: setting("GOOGLE_DRIVE_CLIENT_SECRET"), refreshToken: setting("GOOGLE_DRIVE_REFRESH_TOKEN") };
}

export type ExportRun = {
  at: string;
  trigger: "nightly" | "manual";
  ok: boolean;
  message: string;
  folderUrl?: string;
  files: { name: string; rows?: number; bytes: number; created: boolean }[];
};

// How the last run went, for the Site events page. In memory only: a restart forgets it.
let lastRun: ExportRun | null = null;
let running = false;

/** Build the files and put them in the Drive folder. Never throws: the outcome is the return value. */
export async function runDriveExport(trigger: ExportRun["trigger"], endpoints: DriveEndpoints = GOOGLE): Promise<ExportRun> {
  const at = new Date().toISOString();
  const failed = (message: string): ExportRun => ({ at, trigger, ok: false, message, files: [] });
  if (running) return failed("An export is already running.");
  const creds = credentials();
  if (!creds) return failed("Google Drive is not connected yet.");
  running = true;
  let run: ExportRun;
  try {
    // The files first: if the site can't be read, Drive is never touched.
    const files = await buildSalesExport();
    const drive = await connectDrive(creds, endpoints);
    const signedInAs = await drive.account();
    if (signedInAs !== account()) {
      throw new DriveError(`The saved sign-in belongs to ${signedInAs || "an unknown Google account"}, not ${account()}. Nothing was uploaded.`);
    }
    const folder = await drive.folder(FOLDER);
    const written: ExportRun["files"] = [];
    for (const file of files) {
      const put = await drive.put(folder.id, file);
      written.push({ name: file.name, rows: file.rows, bytes: put.bytes, created: put.created });
    }
    run = { at, trigger, ok: true, message: `Wrote ${written.length} files to "${FOLDER}" in ${account()}'s Drive.`, folderUrl: `https://drive.google.com/drive/folders/${folder.id}`, files: written };
    console.log(`[DRIVE EXPORT] ${run.message} ${written.map((f) => `${f.name}${f.rows == null ? "" : ` ${f.rows} rows`}`).join(", ")}`);
  } catch (e: any) {
    run = failed(e instanceof DriveError ? e.message : `The export could not be built: ${e?.message ?? e}`);
    console.error(`[DRIVE EXPORT] failed: ${run.message}`);
    // A night's export failing is worth knowing, not worth a 4 AM email: it goes in the
    // morning digest. A run someone started by hand already shows them what happened.
    if (trigger === "nightly") void recordEvent({ severity: "warn", kind: "export.drive_failed", message: `The nightly export to Google Drive did not run: ${run.message}` });
  } finally {
    running = false;
  }
  lastRun = run;
  return run;
}

/** Schedule the nightly run. Does nothing, and says so once, until Google Drive is connected. */
export function startDriveExportCron(): void {
  if (!credentials()) {
    console.log("[DRIVE EXPORT] Google Drive is not connected; the nightly sales export is off");
    return;
  }
  console.log(`[DRIVE EXPORT] Scheduling the nightly sales export for ${NIGHTLY_EXPORT.label}`);
  // Not at startup, unlike billing: a deploy has no reason to rewrite the files.
  cron.schedule(NIGHTLY_EXPORT.cron, () => void runDriveExport("nightly"), { timezone: NIGHTLY_EXPORT.timezone });
}

export function registerDriveExportRoutes(app: Express, guards: { isAuthenticated: RequestHandler; isSuperAdmin: RequestHandler }): void {
  const { isAuthenticated, isSuperAdmin } = guards;

  // What the Site events page shows about the export.
  app.get("/api/admin/drive-export", isAuthenticated, isSuperAdmin, (_req, res) => {
    res.json({ connected: !!credentials(), missing: missingSettings(), account: account(), folder: FOLDER, when: NIGHTLY_EXPORT.label, running, lastRun });
  });

  // Run it now, for the first night's check and after a fix.
  app.post("/api/admin/drive-export/run", isAuthenticated, isSuperAdmin, async (_req, res) => {
    res.json(await runDriveExport("manual"));
  });

  // The files as they would be written tonight, straight from the site: a way to see
  // them without Drive. Same data, same guards as every other super-admin page.
  app.get("/api/admin/drive-export/files/:name", isAuthenticated, isSuperAdmin, async (req, res) => {
    try {
      const file = (await buildSalesExport()).find((f) => f.name === req.params.name);
      if (!file) return res.status(404).json({ message: "No such file" });
      res.setHeader("Content-Type", `${file.mimeType}; charset=utf-8`);
      res.setHeader("Content-Disposition", `attachment; filename="${file.name}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(file.content);
    } catch (e: any) {
      console.error("[DRIVE EXPORT] couldn't build a file for download:", e);
      res.status(500).json({ message: "Couldn't build the export" });
    }
  });
}
