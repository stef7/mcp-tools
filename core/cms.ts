/**
 * What a site is, from outside and without a login, so mcpify can hand it to the worker that
 * reads it. In order, cheapest first:
 *
 *  1. its address: a site one worker is built for (abc.net.au, aph.gov.au, …), no fetch at all;
 *  2. an OpenAPI or Swagger document, when the address is one;
 *  3. its CMS, from the homepage, then /wp-json/ (WordPress, Drupal, Ghost), or an OpenAPI
 *     document the homepage links (`Link: <…>; rel="service-desc"`, RFC 8631);
 *  4. an OpenAPI document at one of the paths frameworks publish it at.
 *
 * Detection only names the kind and says why. Reading the site is each adapter's job.
 */
import { fingerprint, siteBase, type Fetcher } from "./drupal";

export const CMSES = ["wordpress", "drupal", "ghost"] as const;
export type Cms = (typeof CMSES)[number];
/** A CMS; an API described by OpenAPI; or a site a worker is built for, known by its address. */
export type Kind = Cms | "openapi" | "known";

export type Detected = {
  /** The site's root URL, as the adapters take it. */
  base: string;
  /** Null when nothing gave the site away. */
  kind: Kind | null;
  /** For "openapi": the document's URL. */
  spec?: string;
  /** For "known": the tool prefixes of the workers built for it. */
  workers?: readonly string[];
  /** What gave it away, for the caller to weigh. */
  signals: string[];
  /** The homepage's HTTP status, or null when it could not be fetched at all. */
  status: number | null;
  /** What failed and how, so a blocked site is not mistaken for an unknown one. */
  notes: string[];
};

const generator = (html: string) =>
  html.match(/<meta\s[^>]*name=["']generator["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? "";

/** WordPress signals on a homepage: the REST API link, its asset paths, its generator tag. */
export const wordpressSignals = (html: string, headers?: Headers) => {
  const signals: string[] = [];
  if (/rel="https:\/\/api\.w\.org\/"/.test(headers?.get("link") ?? ""))
    signals.push("REST API Link header");
  if (/<link\s[^>]*rel=["']https:\/\/api\.w\.org\/["']/i.test(html))
    signals.push("REST API link tag");
  if (/^WordPress\b/i.test(generator(html))) signals.push("Generator meta");
  if (/\/wp-(?:content|includes)\//.test(html)) signals.push("wp-content or wp-includes assets");
  return signals;
};

/** Ghost signals on a homepage: its generator tag, its Portal script, its Content API. */
export const ghostSignals = (html: string, headers?: Headers) => {
  const signals: string[] = [];
  if (/^Ghost\b/i.test(generator(html))) signals.push("Generator meta");
  if (/data-ghost=|ghost-portal|\/ghost\/api\/content\//.test(html))
    signals.push("Ghost Portal or Content API");
  if (headers?.get("x-ghost-cache-status")) signals.push("X-Ghost header");
  return signals;
};

/** The CMS a homepage shows, checked in order of how specific each signal set is. */
export const cmsOf = (html: string, headers?: Headers) => {
  const found: [Cms, string[]][] = [
    ["drupal", fingerprint(html, headers).signals],
    ["ghost", ghostSignals(html, headers)],
    ["wordpress", wordpressSignals(html, headers)],
  ];
  const [kind, signals] = found.find(([, s]) => s.length) ?? [null, []];
  return { kind, signals };
};

/**
 * Sites a bound worker is built for, by host (the host or any subdomain of it). Each maps to
 * the tool prefixes of the workers that read it.
 */
export const KNOWN_HOSTS = [
  ["abc.net.au", ["abc_search", "abc_ombudsman"]],
  ["aph.gov.au", ["qon"]],
  ["ethicaljobs.com.au", ["ethicaljobs"]],
  ["happyhousesitters.com.au", ["happyhousesitters"]],
  ["righttoknow.org.au", ["righttoknow"]],
  ["data.gov.au", ["data_gov_au"]],
  ["un.org", ["un_docs"]],
  ["right-docs.org", ["un_docs"]],
] as const satisfies readonly (readonly [string, readonly string[]])[];

/** The workers built for this address's host, or null. */
export const knownHost = (raw: string) => {
  let host: string;
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  const hit = KNOWN_HOSTS.find(([h]) => host === h || host.endsWith(`.${h}`));
  return hit ? { host: hit[0], workers: hit[1] } : null;
};

/** Paths frameworks publish an OpenAPI document at, tried in order once nothing else fits. */
export const SPEC_PATHS = [
  "/openapi.json",
  "/swagger.json",
  "/openapi.yaml",
  "/v3/api-docs",
  "/api-docs",
] as const;

/** Whether a body is an OpenAPI or Swagger document: its top-level version key says so. */
export const isSpec = (body: string) =>
  /^\s*(?:\{[^]*?"(?:openapi|swagger)"\s*:\s*"\d|(?:openapi|swagger)\s*:\s*["']?\d)/m.test(
    body.slice(0, 4000),
  );

/** The document a `Link: <…>; rel="service-desc"` header names (RFC 8631), resolved. */
export const serviceDesc = (headers: Headers | undefined, base: string) => {
  const link = headers?.get("link") ?? "";
  const m = link.match(/<([^>]+)>\s*;[^,]*rel="?service-desc"?/i);
  return m ? new URL(m[1]!, `${base}/`).href : null;
};

/** Fetch one URL and say whether it is an OpenAPI document. */
const specAt = async (url: string, get: Fetcher) => {
  const r = await get(url).catch(() => null);
  if (!r?.ok) {
    await r?.body?.cancel();
    return false;
  }
  return isSpec(await r.text());
};

const BLOCKED = [403, 429, 503, 520, 521, 522, 523];

/** Name what a site is: its address, then the document it points at, then its CMS, then its API. */
export const detectSite = async (raw: string, get: Fetcher): Promise<Detected> => {
  const base = siteBase(raw);
  const notes: string[] = [];
  const known = knownHost(raw);
  if (known)
    return {
      base,
      kind: "known",
      workers: known.workers,
      signals: [`Address: ${known.host}`],
      status: null,
      notes,
    };

  // An address that is itself a document, e.g. https://api.example.org/v1/openapi.yaml.
  const full = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  if (new URL(full).pathname.length > 1 && (await specAt(full, get)))
    return {
      base,
      kind: "openapi",
      spec: full,
      signals: ["The address is an OpenAPI document"],
      status: null,
      notes,
    };

  const home = await get(`${base}/`).catch((e: Error) => {
    notes.push(`Homepage fetch failed: ${e.message}`);
    return null;
  });
  const status = home?.status ?? null;
  if (home && !home.ok)
    notes.push(
      BLOCKED.includes(home.status)
        ? `Homepage answered ${home.status}: a firewall or bot check is likely refusing this fetcher.`
        : `Homepage answered ${home.status}.`,
    );
  const html = home?.ok ? await home.text() : (await home?.body?.cancel(), "");
  const seen = cmsOf(html, home?.headers);
  if (seen.kind) return { base, ...seen, status, notes };

  const described = serviceDesc(home?.headers, base);
  if (described)
    return {
      base,
      kind: "openapi",
      spec: described,
      signals: ["service-desc Link header"],
      status,
      notes,
    };

  // Nothing on the homepage: ask the APIs themselves.
  const wp = await get(`${base}/wp-json/`).catch(() => null);
  if (wp?.ok && /json/.test(wp.headers.get("content-type") ?? "")) {
    const body = (await wp.json().catch(() => null)) as { namespaces?: unknown } | null;
    if (Array.isArray(body?.namespaces))
      return { base, kind: "wordpress", signals: ["/wp-json/ index"], status, notes };
  } else await wp?.body?.cancel();
  if (wp && /rel="https:\/\/api\.w\.org\/"/.test(wp.headers.get("link") ?? ""))
    return { base, kind: "wordpress", signals: ["REST API Link header"], status, notes };

  for (const path of SPEC_PATHS)
    if (await specAt(`${base}${path}`, get))
      return {
        base,
        kind: "openapi",
        spec: `${base}${path}`,
        signals: [`OpenAPI document at ${path}`],
        status,
        notes,
      };

  return { base, kind: null, signals: [], status, notes };
};

/** The tools mcpify offers with no site named: itself and the workers that read any site. */
export const GENERIC_TOOLS = ["mcpify", "wp", "drupal", "openapi", "fetch", "archives"] as const;

/**
 * The connector query string that hands a site to the worker that reads it, from mcpify's own.
 * The site moves to the parameter that worker reads, and `tools` narrows the list to that
 * worker and mcpify's own, unless the connector already narrowed it. A site nothing reads
 * (Ghost for now, or nothing found) gets the fetch and archive tools, which read any page.
 *
 *   wordpress   ?site=x  ->  ?wp=x&tools=mcpify,wp
 *   drupal      ?site=x  ->  ?site=x&tools=mcpify,drupal
 *   openapi     ?site=x  ->  ?site=x&spec=<document>&tools=mcpify,openapi
 *   known       ?site=x  ->  ?site=x&tools=mcpify,<its workers>
 *   otherwise   ?site=x  ->  ?site=x&tools=mcpify,fetch,archives
 *   no site              ->  ?tools=mcpify,wp,drupal,openapi,fetch,archives
 */
export const switchedSearch = (
  search: string,
  d: Pick<Detected, "kind" | "spec" | "workers"> | null,
) => {
  const p = new URLSearchParams(search);
  const site = p.get("site");
  const narrow = (tools: readonly string[]) => {
    if (!p.has("tools")) p.set("tools", ["mcpify", ...tools].join(","));
  };
  if (!site) narrow(GENERIC_TOOLS.slice(1));
  else if (d?.kind === "wordpress") {
    p.delete("site");
    p.set("wp", site);
    narrow(["wp"]);
  } else if (d?.kind === "drupal") narrow(["drupal"]);
  else if (d?.kind === "openapi" && d.spec) {
    p.set("spec", d.spec);
    narrow(["openapi"]);
  } else if (d?.kind === "known" && d.workers) narrow(d.workers);
  else narrow(["fetch", "archives"]);
  return `?${p}`;
};
