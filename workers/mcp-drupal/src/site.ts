/**
 * What every tool boils down to: discover a site once, then read it by the route it has.
 * Results are plain objects; mcpWorker turns them into JSON text.
 */
import {
  discoverDrupal,
  esHits,
  exposedForms,
  jsonApiGet,
  jsonApiUrl,
  LISTING_CHECKS,
  listingUrl,
  mainText,
  pagerLast,
  pageTitle,
  parseSitemap,
  resolveResource,
  restGet,
  flattenRest,
  sampleFields,
  siteBase,
  viewRows,
  JSONAPI_PAGE_MAX,
  type DrupalSite,
  type ExposedForm,
  type Filter,
  type Fetcher,
} from "../../../core/drupal";

type Found = DrupalSite & {
  /** Fields of each node bundle, read off one item, for tool descriptions. */
  bundleFields: Record<string, string[]>;
};

/** What discovery found, plus how to fetch from it now: the cache keeps the first, not the second. */
export type Site = Found & { get: Fetcher };

// ─── Cache (6 h, per isolate), as mcp-wp keeps its discovery ──────────────────────────────────
const cache = new Map<string, { at: number; data: unknown }>();
const memo = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.data as T;
  const data = await load();
  cache.set(key, { at: Date.now(), data });
  return data;
};

/** At most this many bundles get a sample read, so a site with dozens stays quick to list. */
const SAMPLED_BUNDLES = 25;

/**
 * What the site offers, found with `find` (which may answer from mcp-fetch's shared cache), and
 * read afterwards with `get` (which does not, so searches and pages stay current).
 */
export const discover = async (
  raw: string,
  listingPages: string[],
  get: Fetcher,
  find: Fetcher = get,
): Promise<Site> => ({
  ...(await memo<Found>(`site:${siteBase(raw)}|${listingPages.join(",")}`, async () => {
    const site = await discoverDrupal(raw, {
      listingPages,
      get: find,
      findListings: LISTING_CHECKS,
    });
    const bundleFields: Record<string, string[]> = {};
    if (site.jsonapi) {
      const nodes = Object.entries(site.jsonapi.resources)
        .filter(([name]) => name.startsWith("node--"))
        .slice(0, SAMPLED_BUNDLES);
      await Promise.all(
        nodes.map(async ([name, href]) => {
          const f = await sampleFields(href, find);
          bundleFields[name] = [...f.attributes, ...f.relationships];
        }),
      );
    }
    return { ...site, bundleFields };
  })),
  get,
});

/** What discover_site reports: the routes, without the bulk. */
export const summary = (s: Site) => ({
  site: s.base,
  drupal: s.fingerprint.drupal,
  version: s.fingerprint.version,
  signals: s.fingerprint.signals,
  jsonapi: s.jsonapi
    ? {
        root: s.jsonapi.root,
        content_types: Object.keys(s.jsonapi.resources).filter((r) => r.startsWith("node--")),
        vocabularies: Object.keys(s.jsonapi.resources)
          .filter((r) => r.startsWith("taxonomy_term--"))
          .map((r) => r.slice("taxonomy_term--".length)),
        other_resources: Object.keys(s.jsonapi.resources).filter(
          (r) => !r.startsWith("node--") && !r.startsWith("taxonomy_term--"),
        ).length,
      }
    : null,
  rest: Object.keys(s.rest).length
    ? Object.fromEntries(
        Object.entries(s.rest).map(([f, st]) => [
          f,
          st === 200 ? "on" : st === 406 ? "off (406)" : `answered ${st}`,
        ]),
      )
    : "not probed: the homepage is not a node",
  search_indexes: s.search,
  endpoints: s.endpoints,
  sitemaps: s.sitemaps,
  listings: s.listings.map((l) => ({
    page: l.page,
    view: l.view,
    display: l.display,
    found_in: l.found,
    filters: l.filters.length
      ? l.filters.map((f) => ({
          name: f.name,
          kind: f.kind,
          label: f.label,
          options: f.options.length || undefined,
        }))
      : "none: read it page by page",
  })),
  fields: s.bundleFields,
  notes: s.notes,
  next: s.jsonapi
    ? "Use search with a content type above."
    : s.search.length
      ? "Use search_index."
      : s.listings.length
        ? "Use search_listing with one of the listing pages above."
        : "No listing pages found in the menus, sitemap or settings. Use get on page URLs, or " +
          "pass listing pages (e.g. /news) to discover_site to read their filters.",
});

// ─── JSON:API ──────────────────────────────────────────────────────────────────────────────────

export type SearchArgs = {
  type: string;
  title?: string | undefined;
  filters?: Filter[] | undefined;
  changed_after?: string | undefined;
  sort?: string | undefined;
  fields?: string[] | undefined;
  include?: string[] | undefined;
  page?: number | undefined;
  limit?: number | undefined;
};

const needJsonApi = (s: Site) => {
  if (!s.jsonapi)
    throw new Error(
      `${s.base} has no open JSON:API. ${summary(s).next} (discover_site has the details.)`,
    );
  return s.jsonapi;
};

export const searchContent = async (s: Site, a: SearchArgs) => {
  const index = needJsonApi(s);
  const resource = resolveResource(index, a.type);
  if (!resource)
    throw new Error(
      `No resource "${a.type}". Content types here: ${Object.keys(index.resources)
        .filter((r) => r.startsWith("node--"))
        .join(", ")}`,
    );
  const filters: Filter[] = [...(a.filters ?? [])];
  if (a.title) filters.push({ path: "title", operator: "CONTAINS", value: a.title });
  if (a.changed_after) filters.push({ path: "changed", operator: ">=", value: a.changed_after });
  const limit = Math.min(a.limit ?? 10, JSONAPI_PAGE_MAX);
  const page = a.page ?? 1;
  const url = jsonApiUrl(index.resources[resource]!, resource, {
    filters,
    sort: a.sort ?? "-changed",
    ...(a.include ? { include: a.include } : {}),
    ...(a.fields ? { fields: a.fields } : {}),
    page,
    limit,
  });
  const r = await jsonApiGet(url, s.get);
  return {
    type: resource,
    page,
    total: r.total,
    more: r.next ? `Call again with page=${page + 1}.` : null,
    items: r.items,
    included: Object.keys(r.included).length ? r.included : undefined,
    url,
  };
};

export const listTerms = async (s: Site, vocabulary: string, limit = 50) => {
  if (s.jsonapi) {
    const resource =
      resolveResource(s.jsonapi, `taxonomy_term--${vocabulary}`) ??
      resolveResource(s.jsonapi, vocabulary);
    if (resource?.startsWith("taxonomy_term--")) {
      const url = jsonApiUrl(s.jsonapi.resources[resource]!, resource, {
        sort: "name",
        fields: ["name", "drupal_internal__tid", "path"],
        limit: Math.min(limit, JSONAPI_PAGE_MAX),
      });
      const r = await jsonApiGet(url, s.get);
      return { vocabulary: resource, terms: r.items, more: r.next };
    }
  }
  // Without JSON:API, a listing page's select options are the terms it filters by.
  const want = vocabulary.toLowerCase();
  for (const l of s.listings)
    for (const f of l.filters)
      if (
        f.options.length &&
        (f.name.toLowerCase().includes(want) || f.label?.toLowerCase().includes(want))
      )
        return {
          vocabulary: f.label ?? f.name,
          from: `the ${f.name} filter on ${l.page}`,
          terms: f.options.map((o) => ({ id: o.value, name: o.label })),
        };
  throw new Error(
    `No vocabulary "${vocabulary}" found. ${
      s.jsonapi
        ? "JSON:API vocabularies: " +
          Object.keys(s.jsonapi.resources)
            .filter((r) => r.startsWith("taxonomy_term--"))
            .map((r) => r.slice(15))
            .join(", ")
        : "Listing filters: " + s.listings.flatMap((l) => l.filters.map((f) => f.name)).join(", ")
    }`,
  );
};

// ─── One item ──────────────────────────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One item, by the best route there is: a JSON:API UUID, else the page's REST output, else the
 * page itself as text. `ref` is a UUID, a node ID, a path or a full URL.
 */
export const getItem = async (s: Site, ref: string, type?: string) => {
  const r = ref.trim();
  if (UUID.test(r)) {
    const index = needJsonApi(s);
    const resource = type ? resolveResource(index, type) : null;
    const candidates = resource
      ? [resource]
      : Object.keys(index.resources).filter((x) => x.startsWith("node--"));
    for (const name of candidates) {
      const got = await jsonApiGet(`${index.resources[name]}/${r}`, s.get).catch(() => null);
      if (got?.items[0]) return { route: "jsonapi", item: got.items[0], included: got.included };
    }
    throw new Error(`No item ${r} in ${type ?? "any content type"}.`);
  }
  const page = /^\d+$/.test(r)
    ? `${s.base}/node/${r}`
    : /^https?:\/\//i.test(r)
      ? r
      : `${new URL(s.base).origin}${r.startsWith("/") ? "" : "/"}${r}`;
  const rest = await restGet(page, undefined, s.get);
  if (rest)
    return {
      route: `rest (${rest.format})`,
      url: page,
      item: typeof rest.body === "string" ? rest.body : flattenRest(rest.body),
    };
  const res = await s.get(page);
  if (!res.ok) throw new Error(`${page} answered ${res.status}.`);
  const html = await res.text();
  return { route: "html", url: page, title: pageTitle(html), text: mainText(html) };
};

// ─── Listing pages ─────────────────────────────────────────────────────────────────────────────

/** The listing a caller means: by page path or URL, by view name, or the only one there is. */
export const findListing = (s: Site, which?: string) => {
  if (!which) {
    if (s.listings.length === 1) return s.listings[0]!;
    throw new Error(
      s.listings.length
        ? `Say which listing: ${s.listings.map((l) => l.page).join(", ")}`
        : "No listing pages known. Pass a listing page path (e.g. /news) as `listing`.",
    );
  }
  return (
    s.listings.find((l) => l.page === which || l.view === which || l.id === which) ??
    s.listings.find((l) => l.page.endsWith(which.replace(/\/+$/, "")))
  );
};

/** A filter value by option ID or label, so callers can say "Report" rather than 312. */
const optionValue = (form: ExposedForm, name: string, v: string | number) => {
  const f = form.filters.find((x) => x.name === name || x.name === `${name}[]`);
  if (!f?.options.length) return String(v);
  const s = String(v).toLowerCase();
  const hit =
    f.options.find((o) => o.value === String(v)) ??
    f.options.find((o) => o.label.toLowerCase() === s) ??
    f.options.find((o) => o.label.toLowerCase().includes(s));
  if (!hit)
    throw new Error(
      `"${v}" is not an option of ${f.name}. Some options: ${f.options
        .slice(0, 15)
        .map((o) => `${o.label} (${o.value})`)
        .join(", ")}`,
    );
  return hit.value;
};

export const searchListing = async (
  s: Site,
  listing: string | undefined,
  filters: Record<string, unknown> = {},
  page = 1,
) => {
  let form = findListing(s, listing);
  if (!form && listing) {
    // A listing page nobody named at discovery: read its form now.
    const url = /^https?:/i.test(listing)
      ? listing
      : `${new URL(s.base).origin}${listing.startsWith("/") ? "" : "/"}${listing}`;
    const res = await s.get(url);
    if (!res.ok) throw new Error(`${url} answered ${res.status}.`);
    const found = exposedForms(await res.text(), url)[0];
    if (!found) throw new Error(`${url} has no exposed filter form.`);
    form = { ...found, page: url, found: ["asked"] };
  }
  if (!form) throw new Error(`No listing "${listing}".`);
  const params: Record<string, (string | number)[]> = {};
  for (const [k, v] of Object.entries(filters)) {
    if (v === undefined || v === null || v === "") continue;
    const f = form.filters.find((x) => x.name === k || x.name === `${k}[]`);
    const name = f?.name ?? k;
    params[name] = [v as string | number].flat().map((x) => optionValue(form, name, x));
  }
  const url = listingUrl(form.action, params, page);
  const res = await s.get(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}.`);
  const html = await res.text();
  const rows = viewRows(html, url);
  const last = pagerLast(html);
  return {
    listing: form.page,
    page,
    last_page: last,
    more: last && page < last ? `Call again with page=${page + 1}.` : null,
    rows,
    url,
  };
};

// ─── Search index (Elasticsearch behind Search API) ────────────────────────────────────────────

export const searchIndex = async (
  s: Site,
  a: {
    query: string;
    index?: string | undefined;
    size?: number | undefined;
    page?: number | undefined;
  },
) => {
  const endpoint = a.index ? s.search.find((u) => u.includes(a.index!)) : s.search[0];
  if (!endpoint)
    throw new Error(
      s.search.length
        ? `No index matching "${a.index}". Indexes: ${s.search.join(", ")}`
        : `${s.base} names no open search index.`,
    );
  const size = Math.min(a.size ?? 10, 50);
  const page = a.page ?? 1;
  const url = new URL(endpoint);
  url.searchParams.set("q", a.query);
  url.searchParams.set("size", String(size));
  url.searchParams.set("from", String((page - 1) * size));
  const res = await s.get(url.href);
  if (!res.ok) throw new Error(`${url.href} answered ${res.status}.`);
  const { total, hits } = esHits(await res.json());
  return { index: endpoint, page, total, hits };
};

// ─── Sitemap ───────────────────────────────────────────────────────────────────────────────────

export const sitemap = async (
  s: Site,
  a: { contains?: string | undefined; since?: string | undefined; limit?: number | undefined },
) => {
  if (!s.sitemaps.length) throw new Error(`${s.base} has no sitemap.`);
  const out: { loc: string; lastmod: string | null }[] = [];
  const queue = [...s.sitemaps];
  const seen = new Set<string>();
  const limit = Math.min(a.limit ?? 100, 1000);
  // An index can point at many child sitemaps; read at most 10 before giving up on the rest.
  while (queue.length && seen.size < 10 && out.length < limit) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    const res = await s.get(next).catch(() => null);
    if (!res?.ok) continue;
    const { urls, sitemaps } = parseSitemap(await res.text());
    queue.push(...sitemaps.map((x) => x.loc));
    for (const u of urls) {
      if (a.contains && !u.loc.includes(a.contains)) continue;
      if (a.since && (!u.lastmod || u.lastmod < a.since)) continue;
      out.push(u);
    }
  }
  return { sitemaps_read: [...seen], count: out.length, urls: out.slice(0, limit) };
};
