/**
 * Saved WordPress logins, and the /login page where they are entered.
 *
 * A person opens this worker's /login in a browser, behind Cloudflare Access, and saves a
 * WordPress username and Application Password for a site. It is checked against the site, then
 * kept in KV against their Access email and the site's hostname, encrypted. Replacing it is the
 * same form again; removing it is one button. Nothing is typed into a tool call, so a password
 * never sits in a model's context, and nobody's login is used for anyone else.
 *
 * Encryption: AES-256-GCM with LOGIN_KEY, a secret holding 32 random bytes (base64url). KV alone
 * gives nothing away. The email and hostname are bound into each value as additional data, so a
 * value copied to another person's or another site's key will not open. The WordPress username
 * rides in the key's metadata, unencrypted, so the page can list what is saved without opening
 * anything; it is not a secret.
 */
import type { Creds } from "./wp";
import { BROWSER_UA } from "../../../core/web";

type Meta = { user: string; as?: string; at: number };
export type Saved = Meta & { host: string };

const PREFIX = "login:";
const keyOf = (email: string, host: string) => `${PREFIX}${email.toLowerCase()}:${host}`;
const aad = (email: string, host: string) =>
  new TextEncoder().encode(`mcp-wp login v1|${email.toLowerCase()}|${host}`);

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const bytes = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));

/** A fresh value for LOGIN_KEY, offered on the page when the secret is missing. */
export const newKey = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/** LOGIN_KEY as an AES key, or why it cannot be one. */
const keyFrom = async (env: Env): Promise<CryptoKey | string> => {
  const raw = env.LOGIN_KEY?.trim();
  if (!raw) return "LOGIN_KEY is not set on mcp-wp, so saved logins cannot be read or written.";
  let b: Uint8Array;
  try {
    b = bytes(raw);
  } catch {
    return "LOGIN_KEY is not base64url.";
  }
  if (b.length !== 32) return "LOGIN_KEY must be 32 bytes (43 base64url characters).";
  return crypto.subtle.importKey("raw", b, "AES-GCM", false, ["encrypt", "decrypt"]);
};

export const save = async (env: Env, email: string, host: string, creds: Creds, as?: string) => {
  const key = await keyFrom(env);
  if (typeof key === "string") throw new Error(key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(email, host) },
    key,
    new TextEncoder().encode(JSON.stringify(creds)),
  );
  const metadata: Meta = { user: creds.user, at: Date.now(), ...(as ? { as } : {}) };
  await env.WP_LOGINS.put(keyOf(email, host), `v1.${b64url(iv)}.${b64url(new Uint8Array(data))}`, {
    metadata,
  });
};

/**
 * This person's saved login for a host: the pair, null when there is none, or a problem when one
 * is saved but cannot be opened. One message for every way opening fails, so it says nothing
 * about the key or the value.
 */
export const load = async (
  env: Env,
  email: string,
  host: string,
): Promise<Creds | { problem: string } | null> => {
  const sealed = await env.WP_LOGINS.get(keyOf(email, host)).catch(() => null);
  if (!sealed) return null;
  const key = await keyFrom(env);
  if (typeof key === "string") return { problem: key };
  try {
    const [v, iv, data] = sealed.split(".");
    if (v !== "v1" || !iv || !data) throw new Error("format");
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes(iv), additionalData: aad(email, host) },
      key,
      bytes(data),
    );
    const { user, pass } = JSON.parse(new TextDecoder().decode(plain)) as Partial<Creds>;
    if (!user || !pass) throw new Error("shape");
    return { user, pass };
  } catch {
    return {
      problem:
        `The saved login for ${host} cannot be opened (LOGIN_KEY has changed since it was ` +
        "saved). Save it again on this worker's /login page.",
    };
  }
};

export const forget = (env: Env, email: string, host: string) =>
  env.WP_LOGINS.delete(keyOf(email, host));

/** What this person has saved, by host, without opening anything. */
export const list = async (env: Env, email: string): Promise<Saved[]> => {
  const prefix = `${PREFIX}${email.toLowerCase()}:`;
  const { keys } = await env.WP_LOGINS.list<Meta>({ prefix });
  return keys
    .map((k) => ({ host: k.name.slice(prefix.length), user: "?", at: 0, ...k.metadata }))
    .sort((a, b) => a.host.localeCompare(b.host));
};

// ─── Checking a login before it is saved ─────────────────────────────────────────────────────

/**
 * Ask the site who this login is. An Application Password answers on users/me; a WooCommerce key
 * pair (ck_…) cannot, so it is checked on a WooCommerce read instead. Returns who WordPress says
 * this is, or why the login was refused.
 */
export const check = async (
  base: string,
  creds: Creds,
): Promise<{ as: string } | { problem: string }> => {
  const pass = creds.pass.replace(/\s+/g, "");
  const headers = {
    Accept: "application/json",
    "User-Agent": BROWSER_UA,
    Authorization: "Basic " + btoa(`${creds.user}:${pass}`),
  };
  const woo = /^ck_/.test(creds.user);
  const url = woo ? `${base}/wp-json/wc/v3/products?per_page=1` : `${base}/wp-json/wp/v2/users/me`;
  let res: Response;
  try {
    res = await fetch(url, { headers });
  } catch (e) {
    return { problem: `Could not reach ${base}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (res.ok) {
    if (woo) return { as: `WooCommerce key ${creds.user.slice(0, 10)}…` };
    const me = (await res.json().catch(() => null)) as { name?: string; slug?: string } | null;
    return { as: me?.name || me?.slug || creds.user };
  }
  if (res.status === 401 || res.status === 403)
    return {
      problem:
        `${new URL(base).hostname} did not accept that login (${res.status}). Check the ` +
        "username, and that the password is an Application Password (Users -> Profile -> " +
        "Application Passwords), not the account password.",
    };
  if (res.status === 404)
    return { problem: `${base} has no WordPress REST API at /wp-json/ (404). Check the address.` };
  return { problem: `${base} answered ${res.status} when the login was checked.` };
};

// ─── The page ─────────────────────────────────────────────────────────────────────────────────

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
const when = (at: number) =>
  at ? new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";

export const loginPage = (o: {
  email: string;
  saved: Saved[];
  site?: string | undefined;
  /** Set when LOGIN_KEY is missing: a fresh value to add, and nothing can be saved until then. */
  needsKey?: string | undefined;
  notice?: string | undefined;
  error?: string | undefined;
}) => `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WordPress logins</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 42rem; margin: 3rem auto; padding: 0 1rem; color: #222; }
  input[type=text], input[type=password] { width: 100%; font: inherit; padding: .5rem; box-sizing: border-box; }
  label { display: block; margin: .75rem 0 .25rem; font-weight: 600; }
  button { font: inherit; padding: .5rem 1rem; }
  table { border-collapse: collapse; width: 100%; }
  td { padding: .4rem .5rem .4rem 0; border-bottom: 1px solid #eee; vertical-align: middle; }
  td form { margin: 0; }
  .ok { background: #e7f6e7; padding: .75rem 1rem; border-radius: .5rem; }
  .err { background: #fde8e8; padding: .75rem 1rem; border-radius: .5rem; }
  code { background: #f2f2f2; padding: 0 .3rem; word-break: break-all; }
  small { color: #555; }
</style>
<h1>WordPress logins</h1>
<p>You are <b>${esc(o.email)}</b>. A login saved here is used whenever you edit that site, on any connector, before any <code>X-Auth-Token</code> header.</p>
${o.notice ? `<p class="ok">${esc(o.notice)}</p>` : ""}
${o.error ? `<p class="err">${esc(o.error)}</p>` : ""}
${
  o.needsKey
    ? `<div class="err"><p><b>One-time setup:</b> this worker has no <code>LOGIN_KEY</code> secret, so it cannot save logins yet.</p>
<ol>
  <li>Open <a href="https://dash.cloudflare.com/?to=/:account/workers/services/view/mcp-wp/production/settings" target="_blank" rel="noopener">mcp-wp → Settings → Variables and Secrets</a>.</li>
  <li>Add a <b>Secret</b> named <code>LOGIN_KEY</code> with this value, then Deploy:<br><code>${esc(o.needsKey)}</code></li>
  <li>Reload this page.</li>
</ol></div>`
    : ""
}
<h2>Saved</h2>
${
  o.saved.length
    ? `<table>${o.saved
        .map(
          (
            s,
          ) => `<tr><td><b>${esc(s.host)}</b></td><td>${esc(s.user)}${s.as && s.as !== s.user ? ` <small>(${esc(s.as)})</small>` : ""}</td><td><small>${esc(when(s.at))}</small></td>
<td><form method="post"><input type="hidden" name="action" value="remove"><input type="hidden" name="site" value="${esc(s.host)}"><button>Remove</button></form></td></tr>`,
        )
        .join("\n")}</table>`
    : "<p>Nothing yet.</p>"
}
<h2>Add or replace</h2>
<form method="post" autocomplete="off">
  <input type="hidden" name="action" value="save">
  <label for="site">Site</label>
  <input type="text" id="site" name="site" placeholder="apil.au" value="${esc(o.site ?? "")}" spellcheck="false" required>
  <label for="user">WordPress username</label>
  <input type="text" id="user" name="user" spellcheck="false" required>
  <label for="pass">Application Password</label>
  <input type="password" id="pass" name="pass" autocomplete="new-password" required>
  <p><small>Make one in WordPress under Users → Profile → Application Passwords. Spaces are fine. A WooCommerce key pair works too: the <code>ck_…</code> key as the username and the <code>cs_…</code> secret as the password.</small></p>
  <p><button>Check and save</button></p>
</form>
<p><small>The login is checked against the site first, then kept encrypted, for you alone. Saving again replaces it. To cut it off everywhere, also revoke the Application Password in WordPress. It is never shown to the assistant.</small></p>`;
