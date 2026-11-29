/**
 * The few Google Drive calls the nightly export needs, over plain HTTPS.
 *
 * The site signs in as the owner's Google account with a refresh token whose scope is
 * drive.file: the narrowest Drive scope there is. With it this app can see and change
 * only the files and folders it created itself (or that the owner hands to it by name),
 * so nothing else in that Drive is within reach, whatever this code or its credentials
 * are made to do. The sign-in also carries the account's email address, so the export
 * can check whose Drive it is about to write to.
 *
 * It only ever writes. The one thing it reads from Drive is which of its own files
 * already exist, so tonight's upload replaces last night's instead of piling up beside it.
 */

/** Google's addresses. A test hands in its own, pointed at a stand-in server. */
export type DriveEndpoints = { token: string; api: string; upload: string };
export const GOOGLE: DriveEndpoints = {
  token: "https://oauth2.googleapis.com/token",
  api: "https://www.googleapis.com/drive/v3",
  upload: "https://www.googleapis.com/upload/drive/v3",
};

/** What the one-time consent asks for: who you are (the email address), and files this app makes. */
export const CONSENT_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/drive.file"];
const FOLDER_TYPE = "application/vnd.google-apps.folder";

export type DriveCredentials = { clientId: string; clientSecret: string; refreshToken: string };

/** Something Google refused or could not do, in words fit to show a person. Never carries a token. */
export class DriveError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

const TRIES = 3;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What Google said went wrong, from whichever of its error shapes came back. */
async function reason(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text);
    return String(body?.error?.message ?? body?.error_description ?? body?.error ?? text).slice(0, 300);
  } catch {
    return text.slice(0, 300) || res.statusText;
  }
}

/** One request, tried again when Google is busy or briefly broken, and never left hanging. */
async function send(what: string, url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
    } catch (e: any) {
      if (attempt < TRIES) {
        await wait(attempt * 1500);
        continue;
      }
      throw new DriveError(`Couldn't reach Google to ${what}: ${e?.message ?? e}`);
    }
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && attempt < TRIES) {
      await wait(attempt * 1500);
      continue;
    }
    throw new DriveError(`Google wouldn't ${what} (${res.status}): ${await reason(res)}`, res.status);
  }
}

/** A name, inside the quotes of a Drive search. */
const inQuery = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

export type Drive = {
  /** The Google account this sign-in belongs to. */
  account(): Promise<string>;
  /** The folder of this name that this app made, made now if there is none. */
  folder(name: string): Promise<{ id: string; created: boolean }>;
  /** Write a file into the folder: over the one of that name if it is there, new if not. */
  put(folderId: string, file: { name: string; mimeType: string; content: string }): Promise<{ id: string; created: boolean; bytes: number }>;
};

/** Sign in with the saved refresh token. Every call after that uses the short-lived token Google hands back. */
export async function connectDrive(creds: DriveCredentials, at: DriveEndpoints = GOOGLE): Promise<Drive> {
  let res: Response;
  try {
    res = await send("sign in", at.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: creds.clientId, client_secret: creds.clientSecret, refresh_token: creds.refreshToken, grant_type: "refresh_token" }).toString(),
    });
  } catch (e) {
    // Google's words for a sign-in that was revoked, expired, or belongs to another client.
    if (e instanceof DriveError && /invalid_grant|expired or revoked/i.test(e.message)) {
      throw new DriveError("Google no longer accepts the saved sign-in. Connect Google Drive again (scripts/google-drive-connect.mjs) and update GOOGLE_DRIVE_REFRESH_TOKEN.", e.status);
    }
    throw e;
  }
  const signedIn = await res.json();
  const token = String(signedIn?.access_token ?? "");
  if (!token) throw new DriveError("Google signed in but gave no access token.");
  // Google says who the sign-in is for in the id token that comes with it. It arrived
  // straight from Google over TLS, so its claims are read without checking a signature.
  let signedInAs = "";
  try {
    const claims = JSON.parse(Buffer.from(String(signedIn?.id_token ?? "").split(".")[1] ?? "", "base64url").toString("utf8"));
    if (claims?.email && claims?.email_verified !== false) signedInAs = String(claims.email).toLowerCase();
  } catch {
    // No id token, or not one this can read: Drive is asked instead, below.
  }
  const auth = { Authorization: `Bearer ${token}` };
  const json = async (what: string, url: string, init: RequestInit = {}) => (await send(what, url, { ...init, headers: { ...auth, ...(init.headers ?? {}) } })).json();

  const find = async (what: string, q: string): Promise<string | null> => {
    const url = `${at.api}/files?${new URLSearchParams({ q, fields: "files(id,name)", orderBy: "createdTime", pageSize: "10", spaces: "drive" })}`;
    const found = await json(what, url);
    return found?.files?.[0]?.id ?? null;
  };

  return {
    async account() {
      if (signedInAs) return signedInAs;
      const about = await json("say whose Drive this is", `${at.api}/about?fields=${encodeURIComponent("user(emailAddress)")}`);
      return String(about?.user?.emailAddress ?? "").toLowerCase();
    },

    async folder(name) {
      const existing = await find("look for the folder", `name = '${inQuery(name)}' and mimeType = '${FOLDER_TYPE}' and trashed = false`);
      if (existing) return { id: existing, created: false };
      const made = await json("make the folder", `${at.api}/files?fields=id`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ name, mimeType: FOLDER_TYPE }),
      });
      if (!made?.id) throw new DriveError("Google made the folder but gave no id for it.");
      return { id: String(made.id), created: true };
    },

    async put(folderId, file) {
      const body = Buffer.from(file.content, "utf8");
      const existing = await find(`look for ${file.name}`, `name = '${inQuery(file.name)}' and '${inQuery(folderId)}' in parents and trashed = false`);
      // A resumable upload, in its two steps: say what is coming, then send it. It has no
      // size limit, so a file that grows past the 5 MB of a simple upload keeps working.
      const start = await send(`start uploading ${file.name}`, existing ? `${at.upload}/files/${encodeURIComponent(existing)}?uploadType=resumable&fields=id` : `${at.upload}/files?uploadType=resumable&fields=id`, {
        method: existing ? "PATCH" : "POST",
        headers: { ...auth, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": file.mimeType, "X-Upload-Content-Length": String(body.length) },
        body: JSON.stringify(existing ? { mimeType: file.mimeType } : { name: file.name, mimeType: file.mimeType, parents: [folderId] }),
      });
      const session = start.headers.get("location");
      if (!session) throw new DriveError(`Google gave nowhere to upload ${file.name}.`);
      // The upload address is itself the permission to use it, so no sign-in goes with the bytes.
      const done = await (await send(`upload ${file.name}`, session, { method: "PUT", headers: { "Content-Type": file.mimeType }, body })).json();
      const id = String(done?.id ?? existing ?? "");
      if (!id) throw new DriveError(`Google took ${file.name} but gave no id for it.`);
      return { id, created: !existing, bytes: body.length };
    },
  };
}
