import express, { type Request, Response, NextFunction } from "express";
import { createHash } from "crypto";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import { storage } from "./storage";
import { startBillingCron } from "./billing-cron";
import { scheduleDataRetentionJobs } from "./data-retention-cron";
import { resumeUnfinishedCampaigns, startCampaignScheduler } from "./campaigns";
import { startOpsDigestCron } from "./ops-events";
import { startMaterialStockAlertCron } from "./material-alerts";
import { startInvoiceReminderCron } from "./invoice-reminders";
import { startDriveExportCron } from "./drive-export";
import { servedPageBuild } from "./page-build";
import { PAGE_BUILD_HEADER } from "@shared/page-build";
import { catchFailedHandlers, keepRunningWhenNothingCaught } from "./safety-net";

const app = express();
// A route or middleware that fails without catching its own error is answered with an
// error instead of stopping the server (safety-net.ts).
catchFailedHandlers();

declare module 'http' {
  interface IncomingMessage {
    rawBody: unknown
  }
}
// Canonical host: www redirects to the bare domain so links and the address bar
// always read soundkombucha.com. Permanent redirect, path and query preserved.
app.use((req, res, next) => {
  if (req.headers.host === 'www.soundkombucha.com') {
    return res.redirect(301, `https://soundkombucha.com${req.originalUrl}`);
  }
  next();
});

app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: false }));

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      // Deliberately does NOT log response bodies — they routinely contain customer
      // PII, tokens and order details that shouldn't land in server logs.
      log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
    }
  });

  next();
});

// Every answer from the API names the build of the pages this server is serving, so an
// open staff page can tell that it is behind and reload itself (shared/page-build.ts).
// It asks the server nothing extra: the name rides on answers the pages already read.
app.use("/api", (_req, res, next) => {
  const build = servedPageBuild();
  if (build) res.setHeader(PAGE_BUILD_HEADER, build);
  next();
});

// A browser that already holds an answer asks whether it has changed, and is told "not
// modified" in a reply with no body. Whether the name on such a reply reaches the page is
// the browser's business. So the tag an answer is compared by takes the build into it: the
// first answer to every question after a deploy is a whole one, name and all. The tag has
// the shape Express gives one by default.
app.set("etag", (body: Buffer | string, encoding?: BufferEncoding) => {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, encoding);
  const hash = createHash("sha1").update(bytes).update(servedPageBuild() ?? "").digest("base64").substring(0, 27);
  return `W/"${bytes.length.toString(16)}-${hash}"`;
});

(async () => {
  await storage.seedData();

  // Purchase-order lines the previous version marked received, or not, after
  // scripts/migrate-po-receipts.sql ran: their whole-line receipts are brought into step.
  try {
    const changed = await storage.adoptWholeLineReceipts();
    if (changed > 0) log(`purchase orders: ${changed} whole-line receipt(s) brought into step`);
  } catch (error: any) {
    console.error(`purchase orders: whole-line receipts not checked: ${error.message}`);
  }

  const server = await registerRoutes(app);

  // Background jobs. Gated so preview/staging deployments never charge cards or
  // delete customer data. The gate wraps the whole call on purpose: both starters
  // also kick off an immediate run a few seconds after boot, so scheduling alone
  // isn't the only thing to suppress — a container restart would otherwise fire a
  // real billing run.
  if (process.env.DISABLE_CRON === "true") {
    log("background jobs disabled (DISABLE_CRON=true)");
  } else {
    startBillingCron();
    scheduleDataRetentionJobs();
    // A campaign interrupted mid-send by the restart finishes its pending rows,
    // and scheduled campaigns start when their time comes.
    void resumeUnfinishedCampaigns().catch((e) => console.error('[CAMPAIGN] resume check failed:', e));
    startCampaignScheduler();
    // Super admins' morning digest of operational events (alerts go out at once).
    startOpsDigestCron();
    // Daily materials stock-level check (Watch / Order now emails), before the digest.
    startMaterialStockAlertCron();
    // Overdue wholesale invoice reminders (owner, 2026-10-07), mid-morning.
    startInvoiceReminderCron();
    // Nightly sales export to Google Drive (owner, 2026-11-29), after the billing run.
    startDriveExportCron();
  }

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    // Log server-side; do NOT re-throw — the response is already sent, and throwing
    // here surfaces as an unhandledRejection that can crash the process.
    console.error("Unhandled request error:", err);
    res.status(status).json({ message });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  // Explicit check: an unset NODE_ENV should mean "production" for a built artifact
  // (app.get("env") defaults to "development", which would try to boot Vite in prod).
  if (process.env.NODE_ENV === "development") {
    // Development mode relaxes real security controls, so say so loudly: if this line
    // ever shows up in logs on an internet-reachable host, the deploy is misconfigured
    // (most likely a copied .env that still says NODE_ENV=development).
    console.warn("⚠️  NODE_ENV=development: staff/admin login 2FA is DISABLED and cookies are not secure-only. Never run production this way.");
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || '5000', 10);
  // reusePort is not supported on Windows (throws ENOTSUP), so only enable it elsewhere.
  const listenOptions: { port: number; host: string; reusePort?: boolean } = {
    port,
    host: "0.0.0.0",
  };
  if (process.platform !== "win32") {
    listenOptions.reusePort = true;
  }
  server.listen(listenOptions, () => {
    log(`serving on port ${port}`);
    // From here on a failure nothing caught is written down, not fatal (safety-net.ts).
    // Not before this line: a server that could not start has to stop.
    keepRunningWhenNothingCaught();
    // Non-fatal SMTP self-check — prints a one-line verdict to the logs.
    import('./email').then(({ verifyEmailTransport }) => verifyEmailTransport()).catch(() => {});
  });
})();
