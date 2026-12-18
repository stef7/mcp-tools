/**
 * Finding a CKAN portal's Action API from any address on it, for mcpify's detection and for
 * mcp-data-gov-au, which reads any CKAN portal named per request.
 *
 * The API lives under the catalogue's root, which is not always the site's: data.gov.au's front
 * page is another CMS and its catalogue is at /data, so /data/api/3/action/… is the API. The
 * front page gives the root away by its links into the catalogue (…/dataset/<name>); failing
 * that the address itself is tried. Every candidate is confirmed by asking it for a package
 * count (package_search with rows=0), which any CKAN answers without a login.
 */
import { siteBase } from "./drupal";
import type { Fetcher } from "./net";

/** Whether a page shows signs of CKAN: its generator tag, its markup, or catalogue links. */
export const ckanSignals = (html: string) => {
  const signals: string[] = [];
  if (/<meta\s[^>]*name=["']generator["'][^>]*content=["']ckan/i.test(html))
    signals.push("Generator meta");
  if (/\bckan[-_]|data-module=["']/i.test(html)) signals.push("CKAN markup");
  if (/href=["'][^"']*\/dataset\/[^"'/?#]+/i.test(html)) signals.push("Dataset links");
  return signals;
};

/** Where the catalogue may be rooted: the address itself, then what its dataset links say. */
export const ckanCandidates = (base: string, html = "") => {
  const origin = new URL(base).origin;
  const found = [...html.matchAll(/href=["']([^"']*?)\/dataset\/[^"'/?#]+/gi)].flatMap((m) => {
    try {
      const root = new URL(m[1] || "/", `${base}/`);
      return root.origin === origin ? [`${root.origin}${root.pathname.replace(/\/+$/, "")}`] : [];
    } catch {
      return [];
    }
  });
  return [...new Set([base.replace(/\/+$/, ""), ...found])];
};

/** The Action API URL of one action at a catalogue root, with its parameters as CKAN reads GET. */
export const actionUrl = (root: string, action: string, params: Record<string, unknown> = {}) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null)
      q.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  const qs = q.toString();
  return `${root.replace(/\/+$/, "")}/api/3/action/${action}${qs ? `?${qs}` : ""}`;
};

/** The first candidate that answers as CKAN, or null. */
export const findCkan = async (candidates: string[], get: Fetcher) => {
  for (const root of candidates) {
    const r = await get(actionUrl(root, "package_search", { rows: 0 }), {
      headers: { accept: "application/json" },
    }).catch(() => null);
    if (!r?.ok) {
      await r?.body?.cancel();
      continue;
    }
    const body = (await r.json().catch(() => null)) as { success?: unknown } | null;
    if (body?.success === true) return root;
  }
  return null;
};

/** A portal's catalogue root, found once per isolate: the address itself, else its links. */
const roots = new Map<string, Promise<string>>();
export const ckanRoot = (site: string, get: Fetcher) => {
  const base = siteBase(site);
  let root = roots.get(base);
  if (!root) {
    root = (async () => {
      if (await findCkan([base], get)) return base;
      const home = await get(`${base}/`).catch(() => null);
      const html = home?.ok ? await home.text() : (await home?.body?.cancel(), "");
      const found = await findCkan(ckanCandidates(base, html).slice(1), get);
      if (found) return found;
      throw new Error(
        `No CKAN Action API found at ${base}. Give the catalogue's root, the address under ` +
          "which /api/3/action/ answers (data.gov.au's is https://data.gov.au/data).",
      );
    })();
    roots.set(base, root);
    root.catch(() => roots.delete(base));
  }
  return root;
};
