/**
 * UNISPAL after its move from WordPress to Drupal (December 2026). The new site has no JSON
 * API: no /wp-json, no /jsonapi, no RSS, and `?_format=json` answers 406. What it does have is
 * a document search page whose exposed filters take taxonomy term IDs, and a page per document
 * with its full text, its terms and its PDFs. These read those pages.
 */
import { selectHtml, stripHtml } from "../../../core/web";
import { toMarkdown } from "./backends";

export const UNISPAL_ORIGIN = "https://www.un.org";
export const UNISPAL_SITE = `${UNISPAL_ORIGIN}/unispal/en`;
/** The document search shows this many rows a page and takes no other page size. */
export const UNISPAL_PAGE_SIZE = 30;

/**
 * Tool-facing taxonomy name -> the search page's query parameter. The names are the ones the
 * WordPress site used, so callers that knew those keep working; `committee-meeting` is gone.
 */
export const UNISPAL_TAXONOMY = {
  "document-source": "field_document_source",
  "document-subject": "field_document_subject",
  "document-category": "field_document_category",
  country: "uw_location",
  entity: "field_entity",
  "document-language": "uw_reference_language",
} as const satisfies Record<string, string>;
export type UnispalTaxonomy = keyof typeof UNISPAL_TAXONOMY;

/** The search tool's own argument names for the same filters. */
export const UNISPAL_FILTER = {
  source: "document-source",
  subject: "document-subject",
  category: "document-category",
  country: "country",
  entity: "entity",
  language: "document-language",
} as const satisfies Record<string, UnispalTaxonomy>;

type Term = { id: number; name: string };

const text = (html = "") => stripHtml(html).replace(/\s+/g, " ").trim();
const abs = (href: string) => new URL(href.replace(/&amp;/g, "&"), UNISPAL_ORIGIN).href;

/** `/unispal/en/document/some-slug` or a full URL to it -> `some-slug`; null if it is not one. */
export const unispalSlug = (input: string) => {
  const s = input.trim().replace(/[?#].*$/, "");
  const m = s.match(/\/document\/([^/]+)\/?$/) ?? s.match(/^([^/]+)$/);
  const slug = m?.[1];
  return slug && /^[\w.~%-]+$/.test(slug) ? slug : null;
};

/**
 * Where a document lives: a node ID (`47845`) goes to `/node/47845`, which Drupal serves
 * directly; anything else must be a slug or a link to one.
 */
export const unispalDocPath = (input: string) => {
  const n = input.trim().match(/^(?:.*\/node\/)?(\d+)\/?$/)?.[1];
  if (n) return `node/${n}`;
  const slug = unispalSlug(input);
  return slug ? `document/${slug}` : null;
};

/**
 * What only the site's read-only REST output (`?_format=hal_json`) has: the node ID and the UN
 * symbol. Its terms are bare links, so names and IDs still come from the HTML page.
 */
export const parseUnispalRest = (json: unknown) => {
  const d = (json ?? {}) as { nid?: { value?: number }[]; uw_symbol?: { value?: string }[] };
  return { node_id: d.nid?.[0]?.value ?? null, symbol: d.uw_symbol?.[0]?.value?.trim() || null };
};

/** The term ID a search-filter link carries, e.g. `?field_document_source[]=714` -> 714. */
const termIdIn = (href: string) => {
  const m = decodeURIComponent(href.replace(/&amp;/g, "&")).match(/\[\d*\]=(\d+)/);
  return m ? Number(m[1]) : null;
};

/** Every `<a>` in a piece of HTML that links to a search filter, as an ID and a name. */
const termsIn = (html = "") =>
  [...html.matchAll(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)].flatMap(
    ([, href = "", name]) => {
      const id = termIdIn(href);
      return id === null ? [] : [{ id, name: text(name) }];
    },
  );

/** The search URL for these filters. `page` counts from 1; Drupal's own counts from 0. */
export const unispalSearchUrl = (q: {
  search?: string | undefined;
  symbol?: string | undefined;
  after?: string | undefined;
  before?: string | undefined;
  terms?: Partial<Record<UnispalTaxonomy, number[]>>;
  page?: number | undefined;
  oldest_first?: boolean | undefined;
}) => {
  const url = new URL(`${UNISPAL_SITE}/documents`);
  if (q.search) url.searchParams.set("search_api_fulltext", q.search);
  if (q.symbol) url.searchParams.set("uw_symbol", q.symbol);
  if (q.after) url.searchParams.set("uw_publication_date", q.after);
  if (q.before) url.searchParams.set("uw_publication_date_1", q.before);
  for (const [tax, ids] of Object.entries(q.terms ?? {}))
    for (const id of ids ?? [])
      url.searchParams.append(`${UNISPAL_TAXONOMY[tax as UnispalTaxonomy]}[]`, String(id));
  url.searchParams.set("order", "uw_publication_date_1");
  url.searchParams.set("sort", q.oldest_first ? "asc" : "desc");
  if (q.page && q.page > 1) url.searchParams.set("page", String(q.page - 1));
  return url;
};

/** One row of the search results table. */
const parseRow = (tr: string) => {
  const cell = (name: string) =>
    tr.match(new RegExp(`<td[^>]*views-field-${name}[^>]*>([\\s\\S]*?)</td>`, "i"))?.[1] ?? "";
  const titleCell = cell("title");
  const href = titleCell.match(/href="([^"]+)"/)?.[1];
  if (!href) return null;
  return {
    slug: unispalSlug(href),
    title: text(titleCell),
    date: cell("uw-publication-date-1").match(/datetime="(\d{4}-\d{2}-\d{2})/)?.[1] ?? null,
    link: abs(href),
    sources: termsIn(cell("field-document-source")),
    categories: termsIn(cell("field-document-category")),
  };
};

/** The search page: how many matched, and this page's rows. */
export const parseUnispalSearch = (html: string) => {
  const total = Number(
    html.match(/of\s+([\d,]+)\s+results?\s+found/i)?.[1]?.replace(/,/g, "") ?? 0,
  );
  const tbody = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] ?? "";
  const results = [...tbody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map(([, tr = ""]) => parseRow(tr))
    .filter((r) => r !== null);
  return { total, total_pages: Math.ceil(total / UNISPAL_PAGE_SIZE), results };
};

/** The filters' `<select>` options: every term ID and name the search page knows. */
export const parseUnispalTerms = (html: string) => {
  const out: Partial<Record<UnispalTaxonomy, Term[]>> = {};
  const byParam = Object.fromEntries(
    Object.entries(UNISPAL_TAXONOMY).map(([tax, param]) => [param, tax as UnispalTaxonomy]),
  );
  for (const [, attrs = "", body = ""] of html.matchAll(/<select([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const param = attrs.match(/name="([^"[]+)/)?.[1];
    const tax = param ? byParam[param] : undefined;
    if (!tax || out[tax]) continue; // the form appears more than once on the page
    out[tax] = [...body.matchAll(/<option[^>]*value="(\d+)"[^>]*>([\s\S]*?)<\/option>/gi)].map(
      ([, id, name]) => ({ id: Number(id), name: text(name) }),
    );
  }
  return out;
};

/** One document's page: title, date, terms, full text, source URL and files. */
export const parseUnispalDocument = async (html: string) => {
  const first = async (selector: string) => (await selectHtml(html, selector))[0] ?? "";
  const field = (name: string) => first(`.field--name-${name}`);
  const [
    title,
    body,
    category,
    source,
    entity,
    subject,
    date,
    sourceUrl,
    media,
    location,
    language,
  ] = await Promise.all([
    first("h1.pattern-headline"),
    field("body"),
    field("field-document-category"),
    field("field-document-source"),
    field("field-entity"),
    field("field-document-subject"),
    field("uw-publication-date"),
    field("field-document-url"),
    field("field-document-media"),
    field("uw-location"),
    field("uw-reference-language"),
  ]);
  const pdfs = [
    ...new Set(
      [...(media + body).matchAll(/(?:href|src)="([^"]+\.pdf)"/gi)].map(([, u = ""]) => abs(u)),
    ),
  ];
  const content = toMarkdown(body);
  const path = html.match(/<article[^>]*about="([^"]*\/document\/[^"]+)"/)?.[1];
  return {
    slug: path ? unispalSlug(path) : null,
    title: text(title),
    date: date.match(/datetime="(\d{4}-\d{2}-\d{2})/)?.[1] ?? null,
    categories: termsIn(category),
    sources: termsIn(source),
    entities: termsIn(entity),
    subjects: termsIn(subject),
    countries: termsIn(location),
    languages: termsIn(language),
    source_url: sourceUrl.match(/href="(https?:[^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? null,
    pdfs,
    content,
  };
};
