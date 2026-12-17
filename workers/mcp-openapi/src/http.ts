/**
 * The one place that talks to an API: builds the body, waits out a short 429, never follows a
 * redirect with a credential on it, and turns every way a request can go wrong into a value.
 * Nothing here throws, and nothing it returns contains the credential.
 */
import type { BodyKind, Schema } from "../../../core/openapi";
import { BROWSER_UA as UA } from "../../../core/web";

const RETRIES = 2;
/**
 * Response headers left out of every result: transport, caching and browser-security
 * boilerplate that says nothing about the answer, and cookies, which can be sessions. Everything
 * else the API sends (paging links, rate limits, deprecation notices, its own x-* headers) is
 * shown beside the body. `location` is reported on its own, and content-type in `contentType`.
 */
const DROPPED = new Set([
  "set-cookie",
  "location",
  "content-type",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "date",
  "server",
  "vary",
  "etag",
  "last-modified",
  "cache-control",
  "expires",
  "pragma",
  "age",
  "via",
  "alt-svc",
  "strict-transport-security",
  "content-security-policy",
  "x-frame-options",
  "x-content-type-options",
  "x-xss-protection",
  "referrer-policy",
  "permissions-policy",
  "report-to",
  "reporting-endpoints",
  "nel",
  "server-timing",
]);
const DROPPED_PREFIXES = ["access-control-", "cross-origin-", "cf-"];
/** Whether a response header is shown with the result. */
export const kept = (name: string) => {
  const n = name.toLowerCase();
  return !DROPPED.has(n) && !DROPPED_PREFIXES.some((p) => n.startsWith(p));
};
const MAX_WAIT_S = 10;
const TIMEOUT_MS = 30_000;
/** The largest file fetched from a URL to go into a multipart body. */
const MAX_FILE_BYTES = 20_000_000;

export type Sent = {
  status: number;
  ok: boolean;
  data: unknown;
  contentType: string;
  retried: number;
  /** Where a redirect pointed, when the API answered with one. */
  location?: string;
  /** The response headers worth showing (see DROPPED), by lower-case name. */
  headers?: Record<string, string>;
};
export type Failed = { problem: string };

/** Removes every secret from text about to leave the worker, should an API ever echo one. */
export const scrubber = (secrets: (string | undefined)[]) => {
  const list = secrets.filter((s): s is string => !!s && s.length >= 4);
  const text = (t: string) => list.reduce((acc, s) => acc.replaceAll(s, "[credential]"), t);
  const value = (v: unknown): unknown =>
    typeof v === "string" ? text(v) : v === undefined ? v : JSON.parse(text(JSON.stringify(v)));
  return { text, value };
};

const isFile = (s: Schema | undefined) =>
  !!s && (s.format === "binary" || s.format === "byte" || s.contentMediaType !== undefined);

/**
 * A file named by URL (or given as a data: URI), fetched to go into a multipart body. The caller
 * cannot hand over bytes through a tool call, so a link is how a file is named.
 */
const fileFrom = async (v: string, field: string): Promise<File | Failed> => {
  if (v.startsWith("data:")) {
    const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(v);
    if (!m) return { problem: `${field}: the data: URI is malformed.` };
    const bytes = m[2]
      ? Uint8Array.from(atob(m[3]!), (ch) => ch.charCodeAt(0))
      : new TextEncoder().encode(decodeURIComponent(m[3]!));
    return new File([bytes], field, { type: m[1] || "application/octet-stream" });
  }
  let url: URL;
  try {
    url = new URL(v);
    if (!/^https?:$/.test(url.protocol)) throw new Error();
  } catch {
    return { problem: `${field} takes a file: give its http(s) URL or a data: URI.` };
  }
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return { problem: `${field}: ${url.href} answered HTTP ${res.status}.` };
    const blob = await res.blob();
    if (blob.size > MAX_FILE_BYTES)
      return { problem: `${field}: ${url.href} is ${blob.size} bytes, over ${MAX_FILE_BYTES}.` };
    const name = decodeURIComponent(url.pathname.split("/").pop() || "file");
    return new File([blob], name, { type: blob.type || "application/octet-stream" });
  } catch (e) {
    return {
      problem: `${field}: ${url.href} could not be fetched: ${e instanceof Error ? e.message : e}`,
    };
  }
};

/** The body as the operation wants it, or what stopped it being built. */
export const encode = async (
  kind: BodyKind,
  body: unknown,
  schema: Schema,
): Promise<{ body: BodyInit; contentType?: string } | Failed> => {
  if (kind === "json") return { body: JSON.stringify(body), contentType: "application/json" };
  if (!body || typeof body !== "object" || Array.isArray(body))
    return {
      problem: `body: a ${kind === "form" ? "form" : "multipart"} body must be an object of fields.`,
    };
  const fields = Object.entries(body as Record<string, unknown>).filter(([, v]) => v !== undefined);
  const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  if (kind === "form") {
    const p = new URLSearchParams();
    for (const [k, v] of fields) for (const x of Array.isArray(v) ? v : [v]) p.append(k, text(x));
    return { body: p, contentType: "application/x-www-form-urlencoded" };
  }
  const form = new FormData();
  for (const [k, v] of fields) {
    const prop = schema.properties?.[k];
    const many = Array.isArray(v) ? v : [v];
    const fileish = isFile(prop) || isFile(prop?.items);
    for (const x of many) {
      if (fileish && typeof x === "string") {
        const f = await fileFrom(x, k);
        if ("problem" in f) return f;
        form.append(k, f);
      } else form.append(k, text(x));
    }
  }
  // fetch writes the multipart Content-Type itself, boundary included.
  return { body: form };
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TEXTUAL = /json|text|xml|yaml|javascript|csv|html|x-www-form-urlencoded/i;

/** One request. `url` is complete (query included); the credential is already in `headers`. */
export const send = async (
  method: string,
  url: string,
  headers: Record<string, string>,
  body: { body: BodyInit; contentType?: string } | undefined,
  scrub: ReturnType<typeof scrubber>,
): Promise<Sent | Failed> => {
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Accept: "application/json, */*;q=0.5",
          "User-Agent": UA,
          ...(body?.contentType ? { "Content-Type": body.contentType } : {}),
          ...headers,
        },
        ...(body ? { body: body.body } : {}),
        // A redirect could carry the credential to another host; it is reported instead.
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      return {
        problem: scrub.text(
          `Could not reach ${new URL(url).host}: ${e instanceof Error ? e.message : e}`,
        ),
      };
    }
    if (res.status === 429 && attempt < RETRIES) {
      const asked = Number(res.headers.get("retry-after"));
      const wait = res.headers.has("retry-after") && asked >= 0 ? asked : 2 ** attempt;
      if (wait <= MAX_WAIT_S) {
        await res.body?.cancel();
        await sleep(wait * 1000);
        waited += wait;
        continue;
      }
    }
    const contentType = res.headers.get("content-type") ?? "";
    let data: unknown;
    if (!contentType || TEXTUAL.test(contentType)) {
      const text = await res.text().catch(() => "");
      data = text;
      try {
        if (text) data = JSON.parse(text);
      } catch {
        // Not JSON: the text itself is the answer.
      }
    } else {
      const size = (await res.arrayBuffer().catch(() => new ArrayBuffer(0))).byteLength;
      data = `(${size} bytes of ${contentType}, not shown)`;
    }
    const location = res.headers.get("location");
    const shown = Object.fromEntries(
      [...res.headers].filter(([name]) => kept(name)).map(([k, v]) => [k, scrub.text(v)]),
    );
    return {
      status: res.status,
      ok: res.ok,
      data: scrub.value(data),
      contentType,
      retried: attempt,
      ...(location ? { location: scrub.text(location) } : {}),
      ...(Object.keys(shown).length ? { headers: shown } : {}),
    };
  }
};

/** An error answer, in the API's own words. */
export const explain = (host: string, r: Sent) => {
  const said = typeof r.data === "string" ? r.data.slice(0, 2000) : JSON.stringify(r.data);
  const hint =
    r.status === 401
      ? " The API did not accept the credential, or none was sent: check X-Auth-Token on the connector or OPENAPI_KEYS."
      : r.status === 403
        ? " The credential lacks permission for this."
        : r.status === 404
          ? " Check the IDs: APIs answer 404 for things they cannot see."
          : r.status === 429
            ? " Rate-limited; wait before trying again."
            : r.status >= 300 && r.status < 400
              ? ` It redirected${r.location ? ` to ${r.location}` : ""}, which is not followed with a credential attached.`
              : "";
  return `${host} answered HTTP ${r.status}.${hint}${said ? ` It said: ${said}` : ""}`;
};
