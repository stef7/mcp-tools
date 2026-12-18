/**
 * The tools, in two flavours, the same split mcp-wp uses.
 *
 *  generic mode (no ?site=)  a fixed set that takes `site` on every call and discovers then
 *  site mode    (?site=…)    generated from that site's discovery: one search tool per content
 *                            type when JSON:API is open, one per listing page's filter form, and
 *                            search_index or sitemap only where the site has them
 */
import { tool, type JSONSchema, type Tools } from "../../../core/mcp";
import {
  JSONAPI_OPERATORS,
  type ExposedForm,
  type Fetcher,
  type Filter,
} from "../../../core/drupal";
import {
  discover,
  getItem,
  listTerms,
  searchContent,
  searchIndex,
  searchListing,
  sitemap,
  summary,
  type Site,
} from "./site";

const SITE = {
  type: "string",
  description: 'The Drupal site, e.g. "https://example.org" (a path is kept: "example.org/en").',
} as const;

const FILTERS = {
  type: "array",
  description:
    "JSON:API filters, each {path, operator?, value?}. path is a field name, dotted through " +
    "relationships (field_tags.name). operator defaults to =; one of " +
    JSONAPI_OPERATORS.join(", ") +
    ". value is an array for IN, NOT IN, BETWEEN.",
  items: {
    type: "object",
    properties: {
      path: { type: "string" },
      operator: { type: "string", enum: JSONAPI_OPERATORS },
      value: { type: ["string", "number", "array"] },
    },
    required: ["path"],
  },
} as const;

const SEARCH_PROPS = {
  title: { type: "string", description: "Words the title contains." },
  filters: FILTERS,
  changed_after: { type: "string", description: "Only items changed on or after (2026-01-01)." },
  sort: {
    type: "string",
    description: 'Field to sort by, "-" first for descending. Default "-changed".',
  },
  fields: {
    type: "array",
    items: { type: "string" },
    description: "Only these fields, to keep answers short (e.g. title, path, changed).",
  },
  include: {
    type: "array",
    items: { type: "string" },
    description: "Relationships to embed (e.g. field_tags), returned under `included`.",
  },
  page: { type: "integer", description: "Page, from 1." },
  limit: { type: "integer", description: "Per page, at most 50. Default 10." },
} as const;

const LISTING_PROPS = {
  filters: {
    type: "object",
    additionalProperties: { type: ["string", "number", "array"] },
    description:
      "The form's own parameter names (from discover_site) -> values. Select options can be " +
      "given by label or ID.",
  },
  page: { type: "integer", description: "Page, from 1." },
} as const;

const asFilters = (v: unknown) => (Array.isArray(v) ? (v as Filter[]) : undefined);
const asStrings = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined);

// ─── Generic mode ──────────────────────────────────────────────────────────────────────────────

/** The fixed set, fetching with `get` (plain first, mcp-fetch's routes when refused). */
export const genericTools = (get: Fetcher, find: Fetcher = get): Tools => {
  const at = (site: string, listings?: string[]) => discover(site, listings ?? [], get, find);
  return {
    discover_site: tool({
      description:
        "Find out how a Drupal site can be read: whether it is Drupal at all (and which version), " +
        "its JSON:API content types and vocabularies, whether core REST answers, open search " +
        "indexes its pages name, sitemaps, and the filters on listing pages. Call this first.",
      input: {
        type: "object",
        properties: {
          site: SITE,
          listings: {
            type: "array",
            items: { type: "string" },
            description: 'Listing pages to read filters from, e.g. ["/news", "/publications"].',
          },
        },
        required: ["site"],
      },
      async run({ site, listings }) {
        return summary(await at(site, listings));
      },
    }),

    search: tool({
      description:
        "Search one content type over the site's JSON:API: filter, sort and page. Works only " +
        "where discover_site found JSON:API.",
      input: {
        type: "object",
        properties: {
          site: SITE,
          type: {
            type: "string",
            description: 'Content type: "article", or the full resource name "node--article".',
          },
          ...SEARCH_PROPS,
        },
        required: ["site", "type"],
      },
      async run(a) {
        return searchContent(await at(a.site), {
          ...a,
          filters: asFilters(a.filters),
          fields: asStrings(a.fields),
          include: asStrings(a.include),
        });
      },
    }),

    get: tool({
      description:
        "Read one item in full by the best route the site has: JSON:API (by UUID), core REST " +
        "(?_format=json, hal_json or xml), or the page itself as text.",
      input: {
        type: "object",
        properties: {
          site: SITE,
          ref: { type: "string", description: "A UUID, a node ID, a path or a full URL." },
          type: { type: "string", description: "Content type, to speed up a UUID lookup." },
        },
        required: ["site", "ref"],
      },
      async run({ site, ref, type }) {
        return getItem(await at(site), ref, type);
      },
    }),

    list_terms: tool({
      description:
        "Terms of a vocabulary (tags, topics), with IDs to filter by. From JSON:API, or failing " +
        "that from a listing page's filter options.",
      input: {
        type: "object",
        properties: {
          site: SITE,
          vocabulary: { type: "string", description: 'e.g. "tags", or a listing filter name.' },
          listings: {
            type: "array",
            items: { type: "string" },
            description: "Listing pages to look in.",
          },
        },
        required: ["site", "vocabulary"],
      },
      async run({ site, vocabulary, listings }) {
        return listTerms(await at(site, listings), vocabulary);
      },
    }),

    search_listing: tool({
      description:
        "Search a listing page through its filter form, as a browser would, and read the rows. " +
        "Works on any Drupal site with listing pages, including ones with no API.",
      input: {
        type: "object",
        properties: {
          site: SITE,
          listing: { type: "string", description: 'The listing page, e.g. "/news" or a full URL.' },
          ...LISTING_PROPS,
        },
        required: ["site", "listing"],
      },
      async run({ site, listing, filters, page }) {
        return searchListing(await at(site, [listing]), listing, filters, page);
      },
    }),

    search_index: tool({
      description:
        "Full-text search through an open Elasticsearch index the site's own pages call (Search " +
        "API sites sometimes expose one). Query string syntax: title:housing AND type:article.",
      input: {
        type: "object",
        properties: {
          site: SITE,
          query: { type: "string" },
          index: { type: "string", description: "Part of the index URL, when there are several." },
          size: { type: "integer", description: "Hits per page, at most 50." },
          page: { type: "integer" },
        },
        required: ["site", "query"],
      },
      async run({ site, ...a }) {
        return searchIndex(await at(site), a);
      },
    }),

    sitemap: tool({
      description:
        "List the site's URLs from its sitemap, optionally only those containing some text or " +
        "changed since a date. Good for finding what is new.",
      input: {
        type: "object",
        properties: {
          site: SITE,
          contains: {
            type: "string",
            description: 'Only URLs containing this, e.g. "/media-release".',
          },
          since: {
            type: "string",
            description: "Only URLs with lastmod on or after (2026-12-01).",
          },
          limit: { type: "integer", description: "At most this many, up to 1000. Default 100." },
        },
        required: ["site"],
      },
      async run({ site, ...a }) {
        return sitemap(await at(site), a);
      },
    }),
  };
};

// ─── Site mode ─────────────────────────────────────────────────────────────────────────────────

/** A tool-name-safe slug: `node--media_release` -> `media_release`. */
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/^[a-z_]+--/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "items";

/** One listing form's filters as a schema: names as the form has them, options in the text. */
const listingSchema = (form: ExposedForm) => {
  const properties: Record<string, JSONSchema> = {};
  for (const f of form.filters) {
    const key = f.name.replace(/\[\]$/, "");
    const shown = f.options.slice(0, 20).map((o) => `${o.label} (${o.value})`);
    const more = f.options.length > 20 ? `, and ${f.options.length - 20} more (list_terms)` : "";
    properties[key] = {
      type: f.multiple ? ["string", "array"] : "string",
      description: [
        f.label ?? key,
        f.kind === "date" ? "a date" : "",
        shown.length ? `Options, by label or ID: ${shown.join(", ")}${more}.` : "",
      ]
        .filter(Boolean)
        .join(". "),
    };
  }
  properties["page"] = { type: "integer", description: "Page, from 1." };
  return { type: "object", properties, required: [] } satisfies JSONSchema;
};

export const siteTools = (s: Site): Tools => {
  const tools: Tools = {
    discover_site: tool({
      description: `What ${s.base} exposes and which routes failed. Refreshes every 6 hours.`,
      async run() {
        return summary(s);
      },
    }),
    get: tool({
      description: `Read one item from ${s.base} in full: a UUID, node ID, path or URL.`,
      input: {
        type: "object",
        properties: {
          ref: { type: "string", description: "A UUID, a node ID, a path or a full URL." },
          type: { type: "string", description: "Content type, to speed up a UUID lookup." },
        },
        required: ["ref"],
      },
      async run({ ref, type }) {
        return getItem(s, ref, type);
      },
    }),
  };

  if (s.jsonapi) {
    for (const resource of Object.keys(s.jsonapi.resources).filter((r) => r.startsWith("node--"))) {
      const fields = s.bundleFields[resource];
      tools[`search_${slug(resource)}`] = tool({
        description:
          `Search ${resource.slice(6).replace(/_/g, " ")} items on ${s.base} (JSON:API).` +
          (fields?.length ? ` Fields: ${fields.join(", ")}.` : ""),
        input: { type: "object", properties: SEARCH_PROPS, required: [] },
        async run(a) {
          return searchContent(s, {
            ...a,
            type: resource,
            filters: asFilters(a.filters),
            fields: asStrings(a.fields),
            include: asStrings(a.include),
          });
        },
      });
    }
  }

  if (s.jsonapi || s.listings.some((l) => l.filters.some((f) => f.options.length))) {
    tools["list_terms"] = tool({
      description:
        `Terms of a vocabulary on ${s.base}, with IDs to filter by.` +
        (s.jsonapi
          ? ` Vocabularies: ${Object.keys(s.jsonapi.resources)
              .filter((r) => r.startsWith("taxonomy_term--"))
              .map((r) => r.slice(15))
              .join(", ")}.`
          : ""),
      input: {
        type: "object",
        properties: { vocabulary: { type: "string" } },
        required: ["vocabulary"],
      },
      async run({ vocabulary }) {
        return listTerms(s, vocabulary);
      },
    });
  }

  for (const form of s.listings) {
    const browse = !form.filters.length;
    const stem = `${browse ? "browse" : "search"}_${slug(form.view ?? new URL(form.page).pathname)}`;
    const name = !tools[stem] ? stem : `${stem}_${slug(form.display ?? form.id)}`;
    if (tools[name]) continue;
    tools[name] = {
      description: browse
        ? `Read the listing at ${form.page} page by page, in the order the site shows it. ` +
          "It has no filters; the site has no API for this, so it reads the page."
        : `Search the listing at ${form.page} by its filters, and read the rows it shows.` +
          " The site has no API for this, so it reads the page.",
      input: listingSchema(form),
      annotations: { readOnlyHint: true },
      async run(args: Record<string, unknown>) {
        const { page, ...filters } = args;
        return searchListing(s, form.id, filters, Number(page) || 1);
      },
    } as Tools[string];
  }

  if (s.search.length) {
    tools["search_index"] = tool({
      description:
        `Full-text search of ${s.base} through the Elasticsearch index its pages use. ` +
        "Query string syntax: title:housing AND type:article.",
      input: {
        type: "object",
        properties: {
          query: { type: "string" },
          index: { type: "string", description: `One of: ${s.search.join(", ")}` },
          size: { type: "integer", description: "Hits per page, at most 50." },
          page: { type: "integer" },
        },
        required: ["query"],
      },
      async run(a) {
        return searchIndex(s, a);
      },
    });
  }

  if (s.sitemaps.length) {
    tools["sitemap"] = tool({
      description: `URLs on ${s.base} from its sitemap, filtered by text or by date changed.`,
      input: {
        type: "object",
        properties: {
          contains: { type: "string" },
          since: { type: "string", description: "lastmod on or after (2026-12-01)." },
          limit: { type: "integer" },
        },
        required: [],
      },
      async run(a) {
        return sitemap(s, a);
      },
    });
  }
  return tools;
};
