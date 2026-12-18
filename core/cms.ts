/**
 * What a site is, from outside and without a login, so mcpify can hand it to the worker that
 * reads it. In order, cheapest first:
 *
 *  1. an OpenAPI or Swagger document, when the address is one;
 *  2. a CKAN data portal, when the homepage hints at one and its Action API answers (the
 *     catalogue may sit under a path, as data.gov.au's does under /data: core/ckan.ts);
 *  3. its CMS, from the homepage, then /wp-json/ (WordPress, Drupal, Ghost), or an OpenAPI
 *     document the homepage links (`Link: <…>; rel="service-desc"`, RFC 8631);
 *  4. an OpenAPI document at one of the paths, then a CKAN Action API at the address itself frameworks publish it at.
 *
 * Each kind is one a worker here reads for any site of that kind, given its address. Sites a
 * worker is built for alone (abc.net.au, aph.gov.au, …) are not kinds: the toolkit has those.
 *
 * Detection only names the kind and says why. Reading the site is each adapter's job.
 */
import { fingerprint, siteBase, type Fetcher } from "./drupal";
import { ckanCandidates, ckanSignals, findCkan } from "./ckan";

export const CMSES = ["wordpress", "drupal", "ghost"] as const;
export type Cms = (typeof CMSES)[number];
/** A CMS, an API described by OpenAPI, or a CKAN data portal. */
export type Kind = Cms | "openapi" | "ckan";

export type Detected = {
  /** The site's root URL, as the adapters take it. */
  base: string;
  /** Null when nothing gave the site away. */
  kind: Kind | null;
  /** For "openapi": the document's URL. */
  spec?: string;
  /** For "ckan": the catalogue's root, under which /api/3/action/… answers. */
  api?: string;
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

/** Name what kind of site this is: the document it is, then its CMS, then its API. */
export const detectSite = async (raw: string, get: Fetcher): Promise<Detected> => {
  const base = siteBase(raw);
  const notes: string[] = [];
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

  // A portal's front page is often another CMS (data.gov.au's is Drupal), so the catalogue,
  // which is what there is to read, is looked for first, wherever the page hints at one.
  const hints = ckanSignals(html);
  const tried = new Set<string>();
  if (hints.length) {
    const candidates = ckanCandidates(base, html);
    candidates.forEach((c) => tried.add(c));
    const api = await findCkan(candidates, get);
    if (api) return { base, kind: "ckan", api, signals: [...hints, "Action API"], status, notes };
  }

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

  if (!tried.has(base)) {
    const api = await findCkan([base], get);
    if (api) return { base, kind: "ckan", api, signals: ["Action API"], status, notes };
  }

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
 *   ckan        ?site=x  ->  ?ckan=<catalogue root>&tools=mcpify,data_gov_au
 *   otherwise   ?site=x  ->  ?site=x&tools=mcpify,fetch,archives
 *   no site              ->  ?tools=mcpify,wp,drupal,openapi,fetch,archives
 */
export const switchedSearch = (
  search: string,
  d: Pick<Detected, "kind" | "spec" | "api"> | null,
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
  } else if (d?.kind === "ckan" && d.api) {
    p.delete("site");
    p.set("ckan", d.api);
    narrow(["data_gov_au"]);
  } else narrow(["fetch", "archives"]);
  return `?${p}`;
};
