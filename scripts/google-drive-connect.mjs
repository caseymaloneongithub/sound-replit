/**
 * Connect the site's nightly sales export to Google Drive. Run once, on your own computer.
 *
 * The export (server/drive-export.ts) signs in to Google with a refresh token. This gets
 * that token: it opens Google's consent page in your browser, you sign in as the account
 * the files should live in and approve, and the token is saved to .env.drive.local, a
 * file git ignores. Nothing is printed that you would need to keep secret.
 *
 * FIRST, ONCE, IN GOOGLE CLOUD (console.cloud.google.com, signed in as that account).
 * Google renames its menus now and then; these are the things to look for.
 *
 *   1. Make a project. Any name, for example "Website exports".
 *   2. APIs & Services > Library: find "Google Drive API" and press Enable.
 *   3. APIs & Services > OAuth consent screen (also shown as Google Auth Platform):
 *      give the app a name and your email. For "Audience" choose INTERNAL if it is
 *      offered (it is when the account is on Google Workspace) and you are done.
 *      If only EXTERNAL is offered, choose it, and afterwards press "Publish app" so it
 *      is "In production": left in "Testing", Google ends the sign-in after 7 days and
 *      the export stops. It asks only for your email address and for files it creates,
 *      which Google classes as non-sensitive, so publishing needs no review.
 *   4. APIs & Services > Credentials > Create credentials > OAuth client ID.
 *      Application type: Desktop app. Create.
 *   5. Make a new file named .env.drive.local, next to package.json, with three lines:
 *      the Google account the files should live in, and the two values Google just showed.
 *
 *        GOOGLE_DRIVE_ACCOUNT=you@yourdomain.com
 *        GOOGLE_DRIVE_CLIENT_ID=...
 *        GOOGLE_DRIVE_CLIENT_SECRET=...
 *
 * THEN:  node scripts/google-drive-connect.mjs
 *        (add --no-open to be given the address to paste instead of having a browser opened)
 *
 * It refuses any Google account but the one on the first line. When it says "Connected",
 * copy all four GOOGLE_DRIVE_ lines from .env.drive.local into the server's variables
 * (Railway > the service > Variables) and deploy. Then press
 * "Run now" on the Site events page to write the first files. Running this again makes a
 * fresh token; the old one keeps working until you replace it on the server.
 */
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENV_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".env.drive.local");
const CONSENT_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
// The same list as CONSENT_SCOPES in server/google-drive.ts: who you are, and files this app makes.
const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/drive.file"];

function readEnvFile() {
  const out = {};
  if (!existsSync(ENV_FILE)) return out;
  for (const line of readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const env = readEnvFile();
const clientId = env.GOOGLE_DRIVE_CLIENT_ID;
const clientSecret = env.GOOGLE_DRIVE_CLIENT_SECRET;
// The account the files are meant for: the same one server/drive-export.ts will insist on.
const WANTED_ACCOUNT = (env.GOOGLE_DRIVE_ACCOUNT || "").toLowerCase();
if (!clientId || !clientSecret || !WANTED_ACCOUNT) {
  console.error("Put GOOGLE_DRIVE_ACCOUNT, GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in " + ENV_FILE + " first, one per line, then run this again. The steps are at the top of this script.");
  process.exit(1);
}

// PKCE and a state value: the code that comes back can only be used by this run of this script.
const verifier = crypto.randomBytes(48).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const state = crypto.randomBytes(16).toString("hex");
let redirectUri = "";

const page = (title, body) =>
  "<!doctype html><meta charset=utf-8><title>" + title + "</title><body style=\"font-family:system-ui;max-width:32rem;margin:4rem auto;line-height:1.5\"><h1 style=\"font-size:1.4rem\">" + title + "</h1><p>" + body + "</p>";

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/") {
    res.writeHead(404).end();
    return;
  }
  const finish = (code, title, body, exitCode) => {
    res.writeHead(code, { "Content-Type": "text/html; charset=utf-8" }).end(page(title, body));
    server.close();
    setTimeout(() => process.exit(exitCode), 200);
  };
  if (url.searchParams.get("error")) {
    console.error("Google did not grant access: " + url.searchParams.get("error"));
    return finish(400, "Not connected", "Google did not grant access. You can close this tab and run the script again.", 1);
  }
  if (url.searchParams.get("state") !== state || !url.searchParams.get("code")) {
    return finish(400, "Not connected", "That reply did not come from this run of the script. Close this tab and run it again.", 1);
  }
  try {
    const tokenRes = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code: url.searchParams.get("code"), code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri }).toString(),
    });
    const tokens = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokens.refresh_token) {
      console.error("Google gave no refresh token: " + (tokens.error_description || tokens.error || tokenRes.status));
      return finish(500, "Not connected", "Google gave no refresh token. Close this tab and run the script again.", 1);
    }
    let email = "";
    try {
      email = String(JSON.parse(Buffer.from(String(tokens.id_token).split(".")[1], "base64url").toString("utf8")).email || "").toLowerCase();
    } catch {
      // No readable id token: treated as the wrong account, just below.
    }
    if (email !== WANTED_ACCOUNT) {
      console.error("You signed in as " + (email || "an account Google did not name") + ". The export only writes to " + WANTED_ACCOUNT + ", so nothing was saved. Run this again and pick that account.");
      return finish(400, "Wrong account", "You signed in as " + (email || "another account") + ". The export only writes to " + WANTED_ACCOUNT + ". Close this tab, run the script again, and pick that account.", 1);
    }
    // Replace any earlier token line; keep everything else in the file as it was.
    const kept = readFileSync(ENV_FILE, "utf8").split(/\r?\n/).filter((l) => !/^\s*GOOGLE_DRIVE_REFRESH_TOKEN\s*=/.test(l));
    while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();
    writeFileSync(ENV_FILE, kept.join("\n") + "\nGOOGLE_DRIVE_REFRESH_TOKEN=" + tokens.refresh_token + "\n", "utf8");
    console.log("Connected as " + email + ". The refresh token is saved in " + ENV_FILE + ".");
    console.log("Next: copy the four GOOGLE_DRIVE_ lines from that file into the server's variables, deploy, then press Run now on the Site events page.");
    return finish(200, "Connected", "The site can now write its sales export to " + email + "'s Google Drive. You can close this tab and go back to the terminal.", 0);
  } catch (e) {
    console.error("Couldn't finish connecting: " + (e?.message ?? e));
    return finish(500, "Not connected", "Something went wrong talking to Google. Close this tab and run the script again.", 1);
  }
});

server.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
redirectUri = "http://127.0.0.1:" + server.address().port;
const consent =
  CONSENT_URL +
  "?" +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline", // a refresh token, so the server can sign in on its own each night
    prompt: "consent", // always show the page, so a refresh token is always issued
    login_hint: WANTED_ACCOUNT,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });

const open = !process.argv.includes("--no-open");
console.log((open ? "Opening Google in your browser." : "Open this address in a browser on this computer.") + " Sign in as " + WANTED_ACCOUNT + " and approve.");
console.log((open ? "If no browser opens, paste this address into one on this computer:" : "") + "\n\n" + consent + "\n");
if (open) {
  // No shell in between, so the address needs no escaping.
  const opener = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", consent]] : process.platform === "darwin" ? ["open", [consent]] : ["xdg-open", [consent]];
  try {
    spawn(opener[0], opener[1], { stdio: "ignore", detached: true }).unref();
  } catch {
    // The address is printed above.
  }
}
setTimeout(() => {
  console.error("Gave up waiting after 10 minutes. Run the script again when you are ready.");
  process.exit(1);
}, 10 * 60 * 1000).unref();
