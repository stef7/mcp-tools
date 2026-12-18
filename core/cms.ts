/**
 * Which CMS a site runs, from outside and without a login, so mcpify can hand it to the worker
 * that knows that CMS. The homepage usually says; when it does not (a stripped theme, a page
 * that is not HTML), WordPress still answers at /wp-json/ and Ghost at its Content API root.
 *
 * Detection only names the CMS and says why. Reading the site is each adapter's job: mcp-wp
 * for WordPress, mcp-drupal for Drupal (core/drupal.ts fingerprints it here too).
 */
import { fingerprint, siteBase, type Fetcher } from "./drupal";

export const CMSES = ["wordpress", "drupal", "ghost"] as const;
export type Cms = (typeof CMSES)[number];

export type Detected = {
  /** The site's root URL, as the adapters take it. */
  base: string;
  /** Null when nothing gave a CMS away. */
  cms: Cms | null;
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
  const [cms, signals] = found.find(([, s]) => s.length) ?? [null, []];
  return { cms, signals };
};

const BLOCKED = [403, 429, 503, 520, 521, 522, 523];

/** Fetch the homepage, and the REST roots if it says nothing, and name the CMS. */
export const detectCms = async (raw: string, get: Fetcher): Promise<Detected> => {
  const base = siteBase(raw);
  const notes: string[] = [];
  const home = await get(`${base}/`).catch((e: Error) => {
    notes.push(`Homepage fetch failed: ${e.message}`);
    return null;
  });
  if (home && !home.ok)
    notes.push(
      BLOCKED.includes(home.status)
        ? `Homepage answered ${home.status}: a firewall or bot check is likely refusing this fetcher.`
        : `Homepage answered ${home.status}.`,
    );
  const html = home?.ok ? await home.text() : (await home?.body?.cancel(), "");
  const seen = cmsOf(html, home?.headers);
  if (seen.cms) return { base, ...seen, status: home?.status ?? null, notes };

  // Nothing on the homepage: ask the APIs themselves.
  const wp = await get(`${base}/wp-json/`).catch(() => null);
  if (wp?.ok && /json/.test(wp.headers.get("content-type") ?? "")) {
    const body = (await wp.json().catch(() => null)) as { namespaces?: unknown } | null;
    if (Array.isArray(body?.namespaces))
      return {
        base,
        cms: "wordpress",
        signals: ["/wp-json/ index"],
        status: home?.status ?? null,
        notes,
      };
  } else await wp?.body?.cancel();
  const linked = wp && /rel="https:\/\/api\.w\.org\/"/.test(wp.headers.get("link") ?? "");
  if (linked)
    return {
      base,
      cms: "wordpress",
      signals: ["REST API Link header"],
      status: home?.status ?? null,
      notes,
    };

  return { base, cms: null, signals: [], status: home?.status ?? null, notes };
};

/**
 * The connector query string that hands a site to its CMS's worker, from mcpify's own: the
 * site moves to the parameter that worker reads, and `tools` narrows the list to that worker
 * and mcpify's own, unless the connector already narrowed it.
 *
 *   wordpress   ?site=x  ->  ?wp=x&tools=mcpify,wp
 *   drupal      ?site=x  ->  ?site=x&tools=mcpify,drupal
 *   anything else        ->  ?site=x&tools=mcpify
 */
export const switchedSearch = (search: string, cms: Cms | null) => {
  const p = new URLSearchParams(search);
  const site = p.get("site");
  if (!site) return search;
  const adapter = cms === "wordpress" ? "wp" : cms === "drupal" ? "drupal" : null;
  if (adapter === "wp") {
    p.delete("site");
    p.set("wp", site);
  }
  if (!p.has("tools")) p.set("tools", ["mcpify", ...(adapter ? [adapter] : [])].join(","));
  return `?${p}`;
};
