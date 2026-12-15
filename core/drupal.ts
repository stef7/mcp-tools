/**
 * Reading any Drupal site from outside, without a login: the shared half of mcp-drupal, kept here
 * so other workers (mcp-un-docs today, a CMS-detecting "mcpify" worker later) use one copy.
 *
 * No route works on every Drupal site, so `discoverDrupal` probes them in the order that costs
 * least and says what it found:
 *
 *   1. the homepage: Generator meta, shortlink, asset paths, and the drupalSettings JSON, which
 *      is where sites name their own search or GraphQL endpoints
 *   2. JSON:API (core): an index of every resource, filters, sorting, paging
 *   3. core REST: one entity at a time as `?_format=json`, `hal_json` or `xml`
 *   4. robots.txt and the sitemap: every public URL, with lastmod
 *   5. Views pages with exposed filters: the floor, since every listing page has them
 *
 * Facts about core come from the Drupal 11.x source: JSON:API caps a page at 50
 * (`OffsetPage::SIZE_MAX`), returns no total unless a resource turns counting on, and is
 * read-only by default; REST answers 406 when the route exists but that format is not enabled.
 */
import { BROWSER_UA, stripHtml } from "./web";

/** Anything that fetches like `fetch`, so a worker can route requests through a proxy. */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** Cloudflare's own fetch, with the same browser User-Agent as mcp-fetch and the other workers. */
export const plainFetch: Fetcher = (url, init) =>
  fetch(url, { ...init, headers: { "User-Agent": BROWSER_UA, ...init?.headers } });

/** JSON:API never returns more than this many items a page. */
export const JSONAPI_PAGE_MAX = 50;

/** Where JSON:API is tried, in order. Core's default, then the prefixes JSON:API Extras sites use. */
export const JSONAPI_PATHS = ["/jsonapi", "/api/v1", "/api"] as const;

/** Core REST's serialisation formats, plus HAL from contrib, in the order worth trying. */
export const REST_FORMATS = ["json", "hal_json", "xml"] as const;
export type RestFormat = (typeof REST_FORMATS)[number];

// ─── Small helpers ─────────────────────────────────────────────────────────────────────────────

const decode = (s = "") =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const text = (html = "") => stripHtml(html).replace(/\s+/g, " ").trim();

const attr = (tag: string, name: string) =>
  decode(tag.match(new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, "i"))?.[1] ?? "") || null;

/** `example.org`, `https://example.org/`, `https://example.org/en` -> origin plus path, no slash. */
export const siteBase = (raw: string) => {
  const url = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
};

const absolute = (href: string, base: string) => {
  try {
    return new URL(decode(href), `${base}/`).href;
  } catch {
    return null;
  }
};

const getJson = async (url: string, get: Fetcher) => {
  const res = await get(url, { headers: { Accept: "application/vnd.api+json, application/json" } });
  if (!res.ok) return { status: res.status, body: null };
  try {
    return { status: res.status, body: (await res.json()) as unknown };
  } catch {
    return { status: res.status, body: null };
  }
};

// ─── 1. The homepage ───────────────────────────────────────────────────────────────────────────

export type Fingerprint = {
  drupal: boolean;
  /** Major version, when the site still says it. */
  version: number | null;
  /** What gave it away, for the caller to weigh. */
  signals: string[];
};

/** Is this page Drupal's? Several signals, because sites strip the obvious ones. */
export const fingerprint = (html: string, headers?: Headers): Fingerprint => {
  const signals: string[] = [];
  let version: number | null = null;
  const gen = headers?.get("x-generator") ?? "";
  const meta = html.match(/<meta\s[^>]*name="generator"[^>]*content="([^"]*)"/i)?.[1] ?? "";
  for (const [where, value] of [
    ["X-Generator header", gen],
    ["Generator meta", meta],
  ] as const) {
    const m = value.match(/^Drupal(?:\s+(\d+))?/i);
    if (!m) continue;
    signals.push(where);
    if (m[1]) version ??= Number(m[1]);
  }
  if (/data-drupal-selector="drupal-settings-json"/.test(html)) signals.push("drupalSettings");
  if (/<link\s[^>]*rel="shortlink"[^>]*href="[^"]*\/node\/\d+"/i.test(html))
    signals.push("node shortlink");
  if (/\/sites\/[^/"']+\/files\/(?:css|js)\/(?:css|js)_[\w-]+\.(?:css|js)/.test(html))
    signals.push("aggregated assets");
  if (/["'](?:\/[\w-]+)*\/core\/misc\/drupal(?:\.init)?\.js/.test(html)) signals.push("core JS");
  if (headers?.get("x-drupal-cache") || headers?.get("x-drupal-dynamic-cache"))
    signals.push("X-Drupal cache header");
  return { drupal: signals.length > 0, version, signals };
};

/** The drupalSettings JSON every Drupal page carries, or null. */
export const drupalSettings = (html: string): Record<string, unknown> | null => {
  const raw = html.match(
    /<script[^>]*data-drupal-selector="drupal-settings-json"[^>]*>([\s\S]*?)<\/script>/i,
  )?.[1];
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
};

/** The node ID a page's shortlink names: `<link rel="shortlink" href="/node/42">` -> 42. */
export const shortlinkNid = (html: string) => {
  const m = html.match(/<link\s[^>]*rel="shortlink"[^>]*href="[^"]*\/node\/(\d+)"/i);
  return m ? Number(m[1]) : null;
};

export type Endpoint = { kind: "graphql" | "elasticsearch" | "jsonapi" | "api"; url: string };

/**
 * URLs in drupalSettings that look like an API: modules put the endpoints their front-end code
 * calls here, so a site that hides its API from the index often names it here anyway.
 */
export const settingsEndpoints = (settings: unknown, base: string): Endpoint[] => {
  const found = new Map<string, Endpoint["kind"]>();
  const kindOf = (s: string): Endpoint["kind"] | null =>
    /graphql/i.test(s)
      ? "graphql"
      : /elastic|_search|opensearch/i.test(s)
        ? "elasticsearch"
        : /jsonapi/i.test(s)
          ? "jsonapi"
          : /(^|\/)api(\/|$)/i.test(s)
            ? "api"
            : null;
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || v == null) return;
    if (typeof v === "string") {
      if (!/^(https?:\/\/|\/)[^\s<>"]+$/.test(v) || v.length > 300) return;
      const kind = kindOf(v);
      const url = kind && absolute(v, base);
      if (url && !found.has(url)) found.set(url, kind);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (typeof v === "object") Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  walk(settings, 0);
  return [...found].map(([url, kind]) => ({ kind, url }));
};

// ─── 2. JSON:API ───────────────────────────────────────────────────────────────────────────────

export type JsonApiIndex = {
  /** e.g. `https://example.org/jsonapi` */
  root: string;
  /** `node--article` -> its collection URL. */
  resources: Record<string, string>;
};

/** The JSON:API index at `root`, or null if what answers there is not one. */
export const readJsonApiIndex = async (root: string, get: Fetcher = plainFetch) => {
  const { body } = await getJson(root, get).catch(() => ({ body: null }));
  const doc = body as { jsonapi?: unknown; links?: Record<string, { href?: string } | string> };
  if (!doc?.jsonapi || !doc.links) return null;
  const resources: Record<string, string> = {};
  for (const [name, link] of Object.entries(doc.links)) {
    if (name === "self" || !name.includes("--")) continue;
    const href = typeof link === "string" ? link : link?.href;
    if (href) resources[name] = href;
  }
  return { root, resources } satisfies JsonApiIndex;
};

/** The first JSON:API index found under the site, trying each usual prefix. */
export const findJsonApi = async (base: string, get: Fetcher = plainFetch) => {
  for (const path of JSONAPI_PATHS) {
    const index = await readJsonApiIndex(`${base}${path}`, get);
    if (index) return index;
  }
  return null;
};

export type Filter = {
  path: string;
  value?: string | number | (string | number)[];
  operator?: string;
};

/** The JSON:API operators core accepts (`EntityCondition::$allowedOperators`). */
export const JSONAPI_OPERATORS = [
  "=",
  "<>",
  ">",
  ">=",
  "<",
  "<=",
  "STARTS_WITH",
  "CONTAINS",
  "ENDS_WITH",
  "IN",
  "NOT IN",
  "BETWEEN",
  "NOT BETWEEN",
  "IS NULL",
  "IS NOT NULL",
] as const;

export type JsonApiQuery = {
  filters?: Filter[];
  sort?: string;
  include?: string[];
  /** Fields to keep, for the resource being listed. */
  fields?: string[];
  /** 1-based. */
  page?: number;
  limit?: number;
};

/** A collection URL with the query spelled the way JSON:API wants it. */
export const jsonApiUrl = (collection: string, resource: string, q: JsonApiQuery = {}) => {
  const url = new URL(collection);
  (q.filters ?? []).forEach((f, i) => {
    const key = `filter[f${i}][condition]`;
    url.searchParams.set(`${key}[path]`, f.path);
    url.searchParams.set(`${key}[operator]`, f.operator ?? "=");
    if (f.value === undefined) return;
    if (Array.isArray(f.value))
      f.value.forEach((v) => url.searchParams.append(`${key}[value][]`, String(v)));
    else url.searchParams.set(`${key}[value]`, String(f.value));
  });
  if (q.sort) url.searchParams.set("sort", q.sort);
  if (q.include?.length) url.searchParams.set("include", q.include.join(","));
  if (q.fields?.length) url.searchParams.set(`fields[${resource}]`, q.fields.join(","));
  const limit = Math.min(Math.max(q.limit ?? 10, 1), JSONAPI_PAGE_MAX);
  url.searchParams.set("page[limit]", String(limit));
  if (q.page && q.page > 1) url.searchParams.set("page[offset]", String((q.page - 1) * limit));
  return url.href;
};

type Resource = {
  type?: string;
  id?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: unknown }>;
  links?: { self?: { href?: string } };
};

/** One JSON:API resource, flattened: attributes as they are, relationships as `type:id` refs. */
export const flattenResource = (r: Resource) => {
  const out: Record<string, unknown> = { type: r.type, id: r.id };
  for (const [k, v] of Object.entries(r.attributes ?? {})) out[k] = v;
  for (const [k, rel] of Object.entries(r.relationships ?? {})) {
    const ref = (d: unknown) => {
      const x = d as {
        type?: string;
        id?: string;
        meta?: { drupal_internal__target_id?: unknown };
      };
      return x?.type && x.id ? `${x.type}:${x.id}` : null;
    };
    const data = rel?.data;
    if (Array.isArray(data)) out[k] = data.map(ref).filter(Boolean);
    else if (data) out[k] = ref(data);
  }
  return out;
};

export type JsonApiPage = {
  items: Record<string, unknown>[];
  /** Only when the site turns counting on for this resource. */
  total: number | null;
  next: boolean;
  /** Included resources, flattened, by `type:id`. */
  included: Record<string, Record<string, unknown>>;
};

/** GET one JSON:API collection or item URL. Throws with the site's own error when it refuses. */
export const jsonApiGet = async (url: string, get: Fetcher = plainFetch): Promise<JsonApiPage> => {
  const res = await get(url, { headers: { Accept: "application/vnd.api+json" } });
  const body = (await res.json().catch(() => null)) as {
    data?: Resource | Resource[];
    included?: Resource[];
    meta?: { count?: number };
    links?: { next?: unknown };
    errors?: { title?: string; detail?: string; status?: string }[];
  } | null;
  if (!res.ok || !body) {
    const err = body?.errors?.[0];
    throw new Error(
      `JSON:API answered ${res.status}${err ? `: ${err.title ?? ""} ${err.detail ?? ""}`.trim() : ""}`,
    );
  }
  const data = body.data == null ? [] : Array.isArray(body.data) ? body.data : [body.data];
  const included: JsonApiPage["included"] = {};
  for (const r of body.included ?? [])
    if (r.type && r.id) included[`${r.type}:${r.id}`] = flattenResource(r);
  return {
    items: data.map(flattenResource),
    total: typeof body.meta?.count === "number" ? body.meta.count : null,
    next: Boolean(body.links?.next),
    included,
  };
};

/**
 * The fields of a resource, read off one item: core JSON:API publishes no schema, so a sample is
 * the only way to learn them without contrib. Empty when the resource has no items.
 */
export const sampleFields = async (collection: string, get: Fetcher = plainFetch) => {
  const url = new URL(collection);
  url.searchParams.set("page[limit]", "1");
  const res = await get(url.href, { headers: { Accept: "application/vnd.api+json" } }).catch(
    () => null,
  );
  const body = (await res?.json().catch(() => null)) as { data?: Resource[] } | null;
  const item = body?.data?.[0];
  if (!item) return { attributes: [], relationships: [] };
  return {
    attributes: Object.keys(item.attributes ?? {}),
    relationships: Object.keys(item.relationships ?? {}),
  };
};

/** The resource name a caller means: `node--article`, or a bare `article` when only one fits. */
export const resolveResource = (index: JsonApiIndex, name: string) => {
  if (index.resources[name]) return name;
  const hits = Object.keys(index.resources).filter(
    (r) => r.endsWith(`--${name}`) || r.split("--")[0] === name,
  );
  const node = hits.find((r) => r === `node--${name}`);
  return node ?? (hits.length === 1 ? hits[0]! : null);
};

// ─── 3. Core REST ──────────────────────────────────────────────────────────────────────────────

/** Fetch one entity page as REST output in the first format the site serves. */
export const restGet = async (
  pageUrl: string,
  formats: readonly RestFormat[] = REST_FORMATS,
  get: Fetcher = plainFetch,
) => {
  for (const format of formats) {
    const url = new URL(pageUrl);
    url.searchParams.set("_format", format);
    const res = await get(url.href).catch(() => null);
    if (!res?.ok) continue;
    const type = res.headers.get("content-type") ?? "";
    if (format === "xml" ? !/xml/.test(type) : !/json/.test(type)) continue;
    const body = format === "xml" ? await res.text() : await res.json().catch(() => null);
    if (body) return { format, body };
  }
  return null;
};

/** Which REST formats answer for one page: 200 = on, 406 = route exists but format is off. */
export const restProbe = async (pageUrl: string, get: Fetcher = plainFetch) => {
  const out: Partial<Record<RestFormat, number>> = {};
  for (const format of REST_FORMATS) {
    const url = new URL(pageUrl);
    url.searchParams.set("_format", format);
    out[format] = await get(url.href, { method: "GET" })
      .then((r) => r.status)
      .catch(() => 0);
  }
  return out;
};

/**
 * Core REST's field arrays flattened: `{ title: [{ value: "x" }] }` -> `{ title: "x" }`.
 * References keep their target ID (json) or URL (hal_json); HAL's `_links` and `_embedded`
 * are boiled down to the link targets, since that is all HAL gives for a term.
 */
export const flattenRest = (body: unknown) => {
  const out: Record<string, unknown> = {};
  const one = (v: unknown) => {
    const x = v as Record<string, unknown>;
    if (x && typeof x === "object") {
      for (const k of ["value", "target_id", "uri", "url", "href"]) if (x[k] != null) return x[k];
    }
    return v;
  };
  for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) {
    if (k === "_links") {
      for (const [rel, links] of Object.entries(v as Record<string, unknown>)) {
        if (rel === "self" || rel === "type") continue;
        const hrefs = [links].flat().map(one).filter(Boolean);
        out[rel.replace(/^.*\/rest\/relation\/[^/]+\/[^/]+\//, "")] =
          hrefs.length === 1 ? hrefs[0] : hrefs;
      }
      continue;
    }
    if (k === "_embedded") continue;
    if (Array.isArray(v)) {
      const vals = v.map(one);
      out[k] = vals.length === 1 ? vals[0] : vals;
    } else out[k] = v;
  }
  return out;
};

// ─── 4. robots.txt and sitemaps ────────────────────────────────────────────────────────────────

export const sitemapsInRobots = (robots: string) =>
  [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]!);

export type SitemapEntry = { loc: string; lastmod: string | null };

/** A sitemap or sitemap index: its URLs, and the child sitemaps an index points to. */
export const parseSitemap = (xml: string) => {
  const entries = (tag: string): SitemapEntry[] =>
    [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "gi"))].map(([, b = ""]) => ({
      loc: decode(b.match(/<loc>\s*([\s\S]*?)\s*<\/loc>/i)?.[1] ?? ""),
      lastmod: b.match(/<lastmod>\s*([\s\S]*?)\s*<\/lastmod>/i)?.[1] ?? null,
    }));
  return { urls: entries("url"), sitemaps: entries("sitemap") };
};

// ─── 5. Views pages ────────────────────────────────────────────────────────────────────────────

export type ExposedFilter = {
  /** The query parameter, as the form names it (`field_tags[]` stays as it is). */
  name: string;
  kind: "text" | "select" | "checkbox" | "radio" | "date" | "hidden" | "other";
  label: string | null;
  multiple: boolean;
  /** For selects, checkboxes and radios: what can be picked. */
  options: { value: string; label: string }[];
  value: string | null;
};

export type ExposedForm = {
  /** e.g. `views-exposed-form-documents-page-1` */
  id: string;
  view: string | null;
  display: string | null;
  /** Where the form submits: the listing page itself. */
  action: string;
  filters: ExposedFilter[];
};

const labelsIn = (form: string) => {
  const labels = new Map<string, string>();
  for (const [, attrs = "", body = ""] of form.matchAll(/<label([^>]*)>([\s\S]*?)<\/label>/gi)) {
    const id = attr(`<x${attrs}>`, "for");
    if (id) labels.set(id, text(body));
  }
  return labels;
};

/**
 * Every Views exposed-filter form on a page. Hidden inputs and buttons are left out. Themes
 * often render the same form twice (a sidebar and a mobile copy, ids ending `--5` and `--8`),
 * so a repeat of a form already seen is dropped.
 */
export const exposedForms = (html: string, pageUrl: string): ExposedForm[] =>
  allForms(html, pageUrl).filter(
    (f, i, all) =>
      all.findIndex(
        (g) => g.view === f.view && g.display === f.display && g.action === f.action,
      ) === i,
  );

const allForms = (html: string, pageUrl: string): ExposedForm[] =>
  [...html.matchAll(/<form([^>]*\bid="views-exposed-form-[^"]*"[^>]*)>([\s\S]*?)<\/form>/gi)].map(
    ([, attrs = "", body = ""]) => {
      const tag = `<form${attrs}>`;
      const id = attr(tag, "id") ?? "";
      const labels = labelsIn(body);
      const filters = new Map<string, ExposedFilter>();
      const add = (f: ExposedFilter) => {
        const had = filters.get(f.name);
        if (had && (f.kind === "checkbox" || f.kind === "radio")) {
          had.options.push(...f.options);
          had.multiple ||= f.kind === "checkbox";
        } else if (!had) filters.set(f.name, f);
      };
      for (const [input] of body.matchAll(/<input\b[^>]*>/gi)) {
        const name = attr(input, "name");
        const type = (attr(input, "type") ?? "text").toLowerCase();
        if (!name || ["submit", "button", "reset", "image"].includes(type)) continue;
        if (name === "form_build_id" || name === "form_id" || name === "form_token") continue;
        const inputId = attr(input, "id");
        const label = (inputId && labels.get(inputId)) || null;
        const kind: ExposedFilter["kind"] =
          type === "hidden"
            ? "hidden"
            : type === "checkbox" || type === "radio" || type === "date"
              ? type
              : ["text", "search", "number", "email", "url"].includes(type)
                ? "text"
                : "other";
        if (kind === "hidden") continue;
        const value = attr(input, "value");
        add({
          name,
          kind,
          label: kind === "checkbox" || kind === "radio" ? null : label,
          multiple: name.endsWith("[]"),
          options:
            kind === "checkbox" || kind === "radio"
              ? [{ value: value ?? "", label: label ?? value ?? "" }]
              : [],
          value: kind === "checkbox" || kind === "radio" ? null : value,
        });
      }
      for (const [, sAttrs = "", sBody = ""] of body.matchAll(
        /<select([^>]*)>([\s\S]*?)<\/select>/gi,
      )) {
        const sTag = `<select${sAttrs}>`;
        const name = attr(sTag, "name");
        if (!name || filters.has(name)) continue;
        const sId = attr(sTag, "id");
        add({
          name,
          kind: "select",
          label: (sId && labels.get(sId)) || null,
          multiple: /\smultiple\b/i.test(sAttrs) || name.endsWith("[]"),
          options: [...sBody.matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)]
            .map(([, oAttrs = "", label = ""]) => ({
              value: attr(`<o${oAttrs}>`, "value") ?? text(label),
              label: text(label),
            }))
            .filter((o) => o.value !== "" && o.value !== "All"),
          value: null,
        });
      }
      // The View's wrapper sits before its form and names the View and display in its classes.
      const before = html.slice(0, Math.max(html.indexOf(tag), 0));
      const cls = [...before.matchAll(/view-id-(\w+)[^"]*?view-display-id-(\w+)/g)].pop();
      const fromId = id.match(
        /^views-exposed-form-(.+?)-((?:page|block|embed|attachment|default)(?:-\d+)?)(?:--[\w-]+)?$/,
      );
      return {
        id,
        view: cls?.[1] ?? fromId?.[1]?.replace(/-/g, "_") ?? null,
        display: cls?.[2] ?? fromId?.[2]?.replace(/-/g, "_") ?? null,
        action: absolute(attr(tag, "action") ?? pageUrl, pageUrl) ?? pageUrl,
        filters: [...filters.values()],
      };
    },
  );

/**
 * Views on a page that page through results but have no filter form, as forms with no filters,
 * so a "latest news" page with only a pager still becomes something to read page by page.
 */
export const pagedViews = (html: string, pageUrl: string): ExposedForm[] => {
  if (!/class="[^"]*\bpager\b/i.test(html)) return [];
  const seen = new Set<string>();
  const out: ExposedForm[] = [];
  for (const [, view = "", display = ""] of html.matchAll(
    /class="[^"]*\bview-id-(\w+)\b[^"]*\bview-display-id-(\w+)/g,
  )) {
    if (!/^page/.test(display) || seen.has(`${view}:${display}`)) continue;
    seen.add(`${view}:${display}`);
    out.push({ id: `view-${view}-${display}`, view, display, action: pageUrl, filters: [] });
  }
  return out;
};

export type ViewRow = {
  title: string | null;
  link: string | null;
  /** `views-field-*` cells by field name, as text. */
  fields: Record<string, string>;
  text: string;
};

const fieldsIn = (html: string) => {
  const out: Record<string, string> = {};
  const re = /<(td|div|span)[^>]*class="[^"]*\bviews-field-([\w-]+)[^"]*"[^>]*>([\s\S]*?)<\/\1>/gi;
  for (const [, , name = "", body = ""] of html.matchAll(re)) {
    const t = text(body);
    if (t && !(name in out)) out[name] = t;
  }
  return out;
};

const rowOf = (html: string, base: string): ViewRow | null => {
  const a = html.match(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
  const t = text(html);
  if (!t) return null;
  return {
    title: a ? text(a[2]) || null : null,
    link: a?.[1] ? absolute(a[1], base) : null,
    fields: fieldsIn(html),
    text: t.length > 600 ? `${t.slice(0, 600)}…` : t,
  };
};

/**
 * The rows of the first View listing on a page: table rows when it is a table, otherwise each
 * `views-row`. Themes differ, so the row's first link stands in for its title.
 */
export const viewRows = (html: string, pageUrl: string): ViewRow[] => {
  const tbody = html.match(
    /<table[^>]*class="[^"]*\bviews-table\b[^"]*"[^>]*>[\s\S]*?<tbody[^>]*>([\s\S]*?)<\/tbody>/i,
  )?.[1];
  const chunks = tbody
    ? [...tbody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1] ?? "")
    : html
        .split(/<(?:div|li|article)[^>]*class="[^"]*\bviews-row\b[^"]*"[^>]*>/i)
        .slice(1)
        // A row runs until the next one; cut trailing pager or footer markup off the last.
        .map((c) => c.split(/<(?:nav|ul)[^>]*class="[^"]*\bpager\b/i)[0] ?? c);
  return chunks.map((c) => rowOf(c, pageUrl)).filter((r) => r !== null);
};

/** The last page number the pager offers, counting from 1, or null without a pager. */
export const pagerLast = (html: string) => {
  const pages = [...html.matchAll(/[?&](?:amp;)?page=(\d+)/g)].map((m) => Number(m[1]));
  return pages.length ? Math.max(...pages) + 1 : null;
};

/**
 * A listing page's URL with filters applied. Keys are the form's own parameter names; a
 * parameter ending `[]` takes several values. `page` counts from 1 (Drupal's own counts from 0).
 */
export const listingUrl = (
  action: string,
  filters: Record<string, string | number | (string | number)[]> = {},
  page = 1,
) => {
  const url = new URL(action);
  for (const [k, v] of Object.entries(filters)) {
    url.searchParams.delete(k);
    for (const x of [v].flat()) url.searchParams.append(k, String(x));
  }
  if (page > 1) url.searchParams.set("page", String(page - 1));
  else url.searchParams.delete("page");
  return url.href;
};

/** A page's main text: `<main>`, else `<article>`, else the body, as plain text. */
export const mainText = (html: string) => {
  const pick =
    html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
    html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ??
    html;
  return stripHtml(pick.replace(/<(nav|header|footer|form)\b[\s\S]*?<\/\1>/gi, ""));
};

export const pageTitle = (html: string) =>
  text(
    html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ??
      html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ??
      "",
  ) || null;

// ─── Elasticsearch behind Search API ───────────────────────────────────────────────────────────

/** An open Elasticsearch `_search` URL for an endpoint drupalSettings named, or null. */
export const esSearchUrl = (endpoint: string) => {
  const url = new URL(endpoint);
  if (/\/_search\/?$/.test(url.pathname)) return url.href;
  return null;
};

/** Hits from an Elasticsearch answer, each as its id and fields. */
export const esHits = (body: unknown) => {
  const b = body as {
    hits?: {
      total?: { value?: number } | number;
      hits?: {
        _id?: string;
        _source?: Record<string, unknown>;
        fields?: Record<string, unknown>;
      }[];
    };
  };
  const total = b.hits?.total;
  const one = (v: unknown) => (Array.isArray(v) && v.length === 1 ? v[0] : v);
  return {
    total: typeof total === "number" ? total : (total?.value ?? null),
    hits: (b.hits?.hits ?? []).map((h) => ({
      id: h._id ?? null,
      ...Object.fromEntries(
        Object.entries({ ...h._source, ...h.fields }).map(([k, v]) => [k, one(v)]),
      ),
    })),
  };
};

// ─── Discovery ─────────────────────────────────────────────────────────────────────────────────

// ─── Finding listing pages ─────────────────────────────────────────────────────────────────────

/** Path words that usually mean a listing: checked first when there are more links than checks. */
const LISTING_WORDS =
  /(^|[/_-])(news|media|press|releases?|publications?|documents?|resources|reports?|library|search|events|decisions|judgments|judgements|cases|statements|speeches|consultations|announcements|archives?|blog|articles|stories|updates|videos|policies|legislation|directory|grants|jobs|careers|tenders|notices|submissions|letters)([/_-]|$)/i;

/** Paths that are never listings: single items, accounts, files. */
const NOT_LISTING =
  /^\/(node|taxonomy\/term|user|admin|media|filter|contact|core|sites|modules|themes)(\/|$)|\.(pdf|docx?|xlsx?|pptx?|zip|jpe?g|png|gif|svg|mp[34]|csv|xml|txt)$/i;

export type ListingCandidate = {
  url: string;
  label: string | null;
  /** menu, homepage (or page), sitemap, settings, route */
  from: string[];
  /** Higher is likelier; 0 or below means no sign beyond being linked. */
  score: number;
};

/** Menu links carry Drupal's own path: an entity (`node/63`) is one page, anything else a route. */
const ENTITY_PATH = /^(node|taxonomy\/term|user|media|group|commerce_product)\/\d+/;

/**
 * Pages likely to hold a View, from what a site already gives away: links in its menus, header and
 * footer (and the rest of the homepage), short paths in its sitemap, and the paths of views that
 * drupalSettings says load by AJAX. Menu links name Drupal's internal path in
 * `data-drupal-link-system-path`: `node/63` is a single page, skipped; a path that is not an
 * entity (`press-releases`) is a route, usually a View's page, and ranks high.
 * Drupal does not publish a list of its views to anonymous readers, so this is a guess to check.
 */
export const listingCandidates = (
  html: string,
  base: string,
  sitemapUrls: string[] = [],
  settings: Record<string, unknown> | null = null,
): ListingCandidate[] => {
  const { origin, pathname } = new URL(base);
  const basePath = pathname.replace(/\/+$/, "");
  const found = new Map<string, ListingCandidate>();
  const note = (href: string, label: string | null, from: string) => {
    const abs = absolute(href, base);
    if (!abs) return;
    const url = new URL(abs);
    const below = url.pathname.slice(basePath.length) || "/";
    if (url.origin !== origin || NOT_LISTING.test(below) || below === "/") return;
    if (below.split("/").filter(Boolean).length > 3) return;
    const key = `${origin}${url.pathname.replace(/\/+$/, "")}`;
    // A site served under a path (example.org/library) owns only the pages below it.
    if (key === base || !key.startsWith(`${base}/`)) return;
    const had = found.get(key);
    if (had) {
      if (!had.from.includes(from)) had.from.push(from);
      had.label ??= label;
    } else found.set(key, { url: key, label, from: [from], score: 0 });
  };
  const links = (chunk: string, from: string) => {
    for (const [, attrs = "", body = ""] of chunk.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const tag = `<a${attrs}>`;
      const href = attr(tag, "href");
      if (!href || href.startsWith("#") || /^(mailto|tel|javascript):/i.test(href)) continue;
      const system = attr(tag, "data-drupal-link-system-path");
      if (system && ENTITY_PATH.test(system)) continue;
      note(href, text(body) || null, from);
      if (system && system !== "<front>") note(href, null, "route");
    }
  };
  for (const [, , chunk = ""] of html.matchAll(/<(nav|header|footer)\b[^>]*>([\s\S]*?)<\/\1>/gi))
    links(chunk, "menu");
  links(html, "homepage");
  for (const loc of sitemapUrls) note(loc, null, "sitemap");
  const ajax = (settings?.["views"] as { ajaxViews?: Record<string, { view_path?: string }> })
    ?.ajaxViews;
  for (const v of Object.values(ajax ?? {}))
    if (v.view_path)
      note(v.view_path.startsWith("/") ? v.view_path : `/${v.view_path}`, null, "settings");

  const score = (c: ListingCandidate) => {
    const path = new URL(c.url).pathname.slice(basePath.length);
    return (
      (LISTING_WORDS.test(path) ? 4 : 0) +
      (c.from.includes("route") ? 5 : 0) +
      (c.from.includes("settings") ? 4 : 0) +
      (c.from.includes("menu") ? 1 : 0) +
      (c.from.includes("sitemap") ? 1 : 0) -
      (/^\/[a-z]{2}(-[a-z]{2,4})?(\/|$)/i.test(path) ? 2 : 0) -
      (path.split("/").filter(Boolean).length - 1)
    );
  };
  // Sitemap-only paths that do not sound like listings are almost always single pages.
  return [...found.values()]
    .filter(
      (c) => c.from.some((f) => f !== "sitemap") || LISTING_WORDS.test(new URL(c.url).pathname),
    )
    .map((c) => ({ ...c, score: score(c) }))
    .sort((a, b) => b.score - a.score);
};

/** How many candidate pages discovery reads by default: each may be a paid request when walled. */
export const LISTING_CHECKS = 16;

export type Listing = ExposedForm & {
  page: string;
  /** Where it was found: named by the caller, or from menu, homepage, sitemap or settings. */
  found: string[];
};

export type DrupalSite = {
  base: string;
  fingerprint: Fingerprint;
  /** The homepage's node ID, when it is a node. */
  homeNid: number | null;
  jsonapi: JsonApiIndex | null;
  /** REST status per format on the homepage's node: 200 on, 406 off, 404/403 not reachable. */
  rest: Partial<Record<RestFormat, number>>;
  /** API-looking URLs from drupalSettings. */
  endpoints: Endpoint[];
  /** Open Elasticsearch `_search` URLs among those endpoints, checked with a 1-hit query. */
  search: string[];
  sitemaps: string[];
  /** Listing pages: their exposed filter forms, or paged views with no filters. */
  listings: Listing[];
  /** What failed and how, so a blocked route is not mistaken for a missing one. */
  notes: string[];
};

const blockedStatus = (status: number) => [403, 429, 503, 520, 521, 522, 523].includes(status);

/**
 * Everything worth knowing before generating tools for a site, in a handful of requests.
 * `listingPages` are extra paths (or URLs) whose exposed filters should become search tools.
 */
export const discoverDrupal = async (
  raw: string,
  opts: {
    listingPages?: string[];
    get?: Fetcher;
    /** How many likely listing pages to read, from menus, sitemap and settings; 0 for none. */
    findListings?: number;
  } = {},
): Promise<DrupalSite> => {
  const base = siteBase(raw);
  const get = opts.get ?? plainFetch;
  const notes: string[] = [];

  const home = await get(`${base}/`).catch((e: Error) => {
    notes.push(`Homepage fetch failed: ${e.message}`);
    return null;
  });
  if (home && !home.ok) {
    notes.push(
      blockedStatus(home.status)
        ? `Homepage answered ${home.status}: a firewall or bot check is likely refusing this fetcher.`
        : `Homepage answered ${home.status}.`,
    );
  }
  const html = home?.ok ? await home.text() : "";
  const fp = fingerprint(html, home?.headers);
  const settings = drupalSettings(html);
  const endpoints = settings ? settingsEndpoints(settings, base) : [];
  const homeNid =
    shortlinkNid(html) ??
    Number(
      ((settings?.["path"] as { currentPath?: string } | undefined)?.currentPath ?? "").match(
        /^node\/(\d+)$/,
      )?.[1] ?? NaN,
    ) ??
    null;
  const nid = Number.isFinite(homeNid) ? homeNid : null;

  const named = endpoints.filter((e) => e.kind === "jsonapi").map((e) => e.url.replace(/\/+$/, ""));
  const jsonapiPromise = (async () => {
    for (const root of named) {
      const idx = await readJsonApiIndex(root, get);
      if (idx) return idx;
    }
    return findJsonApi(base, get);
  })();

  const robotsPromise = get(`${base.replace(/^(https?:\/\/[^/]+).*$/, "$1")}/robots.txt`)
    .then((r) => (r.ok ? r.text() : ""))
    .catch(() => "");

  const searchPromise = Promise.all(
    endpoints
      .filter((e) => e.kind === "elasticsearch")
      .flatMap((e) => {
        const direct = esSearchUrl(e.url);
        return direct ? [direct] : [`${e.url.replace(/\/+$/, "")}/_search`];
      })
      .map(async (u) => {
        const url = new URL(u);
        url.searchParams.set("size", "1");
        const r = await get(url.href).catch(() => null);
        const body = r?.ok ? await r.json().catch(() => null) : null;
        return (body as { hits?: unknown } | null)?.hits ? u : null;
      }),
  );

  const restPromise = nid ? restProbe(`${base}/node/${nid}`, get) : Promise.resolve({});

  const [jsonapi, robots, search, rest] = await Promise.all([
    jsonapiPromise,
    robotsPromise,
    searchPromise,
    restPromise,
  ]);

  let sitemaps = sitemapsInRobots(robots);
  if (!sitemaps.length) {
    const r = await get(`${base}/sitemap.xml`).catch(() => null);
    if (r?.ok && /<(urlset|sitemapindex)\b/.test(await r.text()))
      sitemaps = [`${base}/sitemap.xml`];
  }

  const listings: Listing[] = [];
  const keep = (forms: ExposedForm[], page: string, found: string[]) => {
    for (const f of forms) {
      const same = listings.find(
        (l) => l.view === f.view && l.display === f.display && l.action === f.action,
      );
      if (same) {
        for (const x of found) if (!same.found.includes(x)) same.found.push(x);
      } else if (!listings.some((l) => l.id === f.id))
        listings.push({ ...f, page, found: [...found] });
    }
  };
  /** Forms first; a paged view counts only when no form covers the same view and display. */
  const read = (pageHtml: string, page: string, found: string[]) => {
    const forms = exposedForms(pageHtml, page);
    keep(forms, page, found);
    keep(
      pagedViews(pageHtml, page).filter(
        (v) => !forms.some((f) => f.view === v.view && f.display === v.display),
      ),
      page,
      found,
    );
    return forms.length;
  };
  read(html, `${base}/`, ["homepage"]);

  for (const p of opts.listingPages ?? []) {
    const page = absolute(p.startsWith("/") || /^https?:/.test(p) ? p : `/${p}`, base);
    if (!page) continue;
    const r = await get(page).catch(() => null);
    if (!r?.ok) {
      notes.push(`Listing page ${page} answered ${r?.status ?? "nothing"}.`);
      continue;
    }
    const before = listings.length;
    read(await r.text(), page, ["named"]);
    if (listings.length === before) notes.push(`Listing page ${page} has no exposed filter form.`);
  }

  const checks = opts.findListings ?? 0;
  if (checks > 0 && html) {
    let sitemapUrls: string[] = [];
    if (sitemaps[0]) {
      const first = await get(sitemaps[0])
        .then((r) => (r.ok ? r.text() : ""))
        .catch(() => "");
      const parsed = parseSitemap(first);
      sitemapUrls = parsed.urls.map((u) => u.loc);
      if (!sitemapUrls.length && parsed.sitemaps[0]) {
        const child = await get(parsed.sitemaps[0].loc)
          .then((r) => (r.ok ? r.text() : ""))
          .catch(() => "");
        sitemapUrls = parseSitemap(child).urls.map((u) => u.loc);
      }
    }
    // Two rounds. The first reads the likeliest pages the homepage links to, plus a hub page or
    // two when the homepage is a splash with nothing listing-like (a language picker, say). The
    // second reads route links found on those pages' own menus, with what is left of the budget.
    const checked = new Set(listings.map((l) => l.page.replace(/\/+$/, "")));
    const readAll = async (cs: ListingCandidate[]) => {
      for (const c of cs) checked.add(c.url);
      const pages = await Promise.all(
        cs.map(async (c) => {
          const r = await get(c.url).catch(() => null);
          return { c, html: r?.ok ? await r.text() : null };
        }),
      );
      for (const { c, html: pageHtml } of pages) if (pageHtml) read(pageHtml, c.url, c.from);
      return pages;
    };
    const first = listingCandidates(html, base, sitemapUrls, settings).filter(
      (c) => !checked.has(c.url),
    );
    const likely = first.filter((c) => c.score > 0).slice(0, checks);
    const hubs = likely.length < 2 ? first.filter((c) => c.score <= 0).slice(0, 2) : [];
    const round1 = await readAll([...likely, ...hubs].slice(0, checks));
    const left = checks - round1.length;
    if (left > 0) {
      const more = new Map<string, ListingCandidate>();
      for (const { c: from, html: pageHtml } of round1)
        for (const c of pageHtml ? listingCandidates(pageHtml, base) : [])
          if (c.score > 0 && c.from.includes("menu") && !checked.has(c.url) && !more.has(c.url))
            more.set(c.url, {
              ...c,
              from: [...c.from.filter((f) => f !== "homepage"), `linked from ${from.url}`],
            });
      await readAll([...more.values()].sort((a, b) => b.score - a.score).slice(0, left));
    }
  }

  if (!fp.drupal && html) notes.push("The homepage shows no Drupal signals.");
  return {
    base,
    fingerprint: fp,
    homeNid: nid,
    jsonapi,
    rest,
    endpoints,
    search: search.filter((s) => s !== null),
    sitemaps,
    listings,
    notes,
  };
};
