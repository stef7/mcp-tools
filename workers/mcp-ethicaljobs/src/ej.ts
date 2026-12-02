/**
 * EthicalJobs (ethicaljobs.com.au), read from the pages its own Next.js app renders. No login.
 *
 *   GET /jobs?keywords=&categories=&locations=&sectors=&workTypes=&workplaces=&page=
 *     Ids comma-joined, as the site's own search builds them. A query that matches a landing
 *     page (e.g. categories=34&locations=1) redirects to it (/information-technology-digital-
 *     jobs-in-melbourne); fetch follows. 30 jobs a page. The results ride in the React Server
 *     Components payload (self.__next_f.push) as {"jobs":[…],"params":…,"total":N,…}.
 *   GET /members/<org>/<slug>
 *     The full job as {"job":{…}} in the same payload; its description is a separate text row
 *     the job points to ("$1d"). A JobPosting JSON-LD block is the fallback.
 *   GET /api/autocomplete/keywords?q=
 *     [{ text, type: "title" | "organisation" }]
 *
 * Job links on the site are lower-cased (/members/savethechildren/…); the slug in the payload is
 * not. Source ids here use the lower-cased path so they match what the job scan already stored.
 */
import { BROWSER_UA, stripHtml, truncate } from "../../../core/web";
import { CATEGORIES, LOCATIONS, SECTORS, WORKPLACES, WORK_TYPES, type Taxon } from "./taxonomy";

export const BASE = "https://www.ethicaljobs.com.au";
export const PAGE_SIZE = 30;
const TZ = "Australia/Melbourne";

export const FILTER_LISTS = {
  categories: CATEGORIES,
  locations: LOCATIONS,
  sectors: SECTORS,
  work_types: WORK_TYPES,
  workplaces: WORKPLACES,
} as const;
export type FilterName = keyof typeof FILTER_LISTS;
/** The site's own query-string names. */
const PARAM: Record<FilterName, string> = {
  categories: "categories",
  locations: "locations",
  sectors: "sectors",
  work_types: "workTypes",
  workplaces: "workplaces",
};

export type Query = Partial<Record<FilterName, (number | string)[]>> & { keywords?: string };

/** An id, a slug or part of a title (case ignored) -> the id. Throws, naming the choices. */
export const resolve = (name: FilterName, v: number | string): number => {
  const list: Taxon[] = FILTER_LISTS[name];
  if (typeof v === "number" || /^\d+$/.test(String(v).trim())) {
    const n = Number(v);
    if (list.some(([id]) => id === n)) return n;
    throw new Error(`No ${name} id ${n}. ethicaljobs_filters lists them.`);
  }
  const s = String(v).trim().toLowerCase();
  const exact = list.find(
    ([, slug, title]) => slug.toLowerCase() === s || title.toLowerCase() === s,
  );
  if (exact) return exact[0];
  const part = list.filter(([, slug, title]) => (slug + " " + title).toLowerCase().includes(s));
  if (part.length === 1) return part[0]![0];
  if (part.length > 1)
    throw new Error(
      `"${v}" matches several ${name}: ${part.map(([id, , t]) => `${t} (${id})`).join(", ")}.`,
    );
  throw new Error(`No ${name} matches "${v}". ethicaljobs_filters lists them.`);
};

/** The search path the site itself would build for these filters. */
export const searchPath = (q: Query, page = 1) => {
  const parts: string[] = [];
  if (q.keywords?.trim()) parts.push(`keywords=${encodeURIComponent(q.keywords.trim())}`);
  for (const name of Object.keys(PARAM) as FilterName[]) {
    const vals = q[name];
    if (vals?.length) parts.push(`${PARAM[name]}=${vals.map((v) => resolve(name, v)).join(",")}`);
  }
  if (page > 1) parts.push(`page=${page}`);
  return parts.length ? `/jobs?${parts.join("&")}` : "/jobs";
};

const get = async (path: string, accept = "text/html") => {
  const res = await fetch(BASE + path, {
    headers: { "User-Agent": BROWSER_UA, Accept: accept, "Accept-Language": "en-AU" },
    redirect: "follow",
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`ethicaljobs.com.au answered ${res.status} for ${path}`);
  return res.text();
};

/** The React Server Components payload a Next.js page carries, as one string. */
export const flight = (html: string) => {
  let out = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g))
    out += JSON.parse(m[1]!) as string;
  return out;
};

/** The JSON object or array starting at `start`, cut out by matching brackets. */
export const jsonAt = (s: string, start: number): unknown => {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (--depth === 0) return JSON.parse(s.slice(start, i + 1));
    }
  }
  throw new Error("Unterminated JSON in the page");
};

/** The object that opens with `marker`, e.g. '{"jobs":['. */
const objectFrom = (f: string, marker: string) => {
  const i = f.indexOf(marker);
  return i < 0 ? null : jsonAt(f, i);
};

/** A text row the payload points to ("$1d" -> "1d:T<hex byte length>,<text>"). */
export const textRow = (f: string, ref: unknown): string | null => {
  if (typeof ref !== "string" || !ref.startsWith("$")) return typeof ref === "string" ? ref : null;
  const id = ref.slice(1);
  const m = new RegExp(`(?:^|\\n|\\})${id}:T([0-9a-f]+),`).exec(f);
  if (!m) return null;
  const bytes = new TextEncoder().encode(f.slice(m.index + m[0].length));
  return new TextDecoder().decode(bytes.slice(0, parseInt(m[1]!, 16)));
};

/** A JSON row the payload points to ("$1e" -> "1e:{…}"). */
const jsonRow = (f: string, ref: unknown): unknown => {
  if (typeof ref !== "string" || !ref.startsWith("$")) return ref;
  const m = new RegExp(`(?:^|\\n|\\})${ref.slice(1)}:(?=[\\[{])`).exec(f);
  return m ? jsonAt(f, m.index + m[0].length) : null;
};

/** An ISO instant as the Melbourne calendar date, YYYY-MM-DD. */
export const melbDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-CA", { timeZone: TZ }) : null;

/** An external apply link if there is one, else how the site takes applications. */
const applyHow = (method?: string, button?: string | null) =>
  button
    ? button
    : method === "email"
      ? "by email (see the ad)"
      : method
        ? "on ethicaljobs.com.au"
        : null;

const lowerPath = (slug: string) => `/members/${slug}`.toLowerCase();

type RawListing = {
  id: number;
  title: string;
  slug: string;
  organisationName: string;
  summary?: string;
  expiresAt?: string;
  isExpirationHidden?: boolean;
  isFeatured?: boolean;
  locations?: { name?: string; locality?: string }[];
  applyMethod?: string;
  applyButton?: string | null;
};

export const listing = (j: RawListing) => {
  const path = lowerPath(j.slug);
  return {
    id: j.id,
    source_id: `ethicaljobs:${path}`,
    url: BASE + path,
    title: j.title.trim(),
    employer: j.organisationName?.trim(),
    summary: j.summary?.trim() || null,
    closes: j.isExpirationHidden ? null : melbDate(j.expiresAt),
    locations: (j.locations ?? []).map((l) =>
      l.locality && l.locality !== l.name ? `${l.name} (${l.locality})` : (l.name ?? ""),
    ),
    apply: applyHow(j.applyMethod, j.applyButton),
    ...(j.isFeatured ? { featured: true } : {}),
  };
};
export type Listing = ReturnType<typeof listing>;

export const parseSearch = (html: string) => {
  const f = flight(html);
  const o = objectFrom(f, '{"jobs":[') as {
    jobs: RawListing[];
    total?: number;
    title?: string;
  } | null;
  if (!o) {
    if (/We found 0 /.test(html)) return { total: 0, title: null, jobs: [] as Listing[] };
    throw new Error("Could not find the job list in the page; the site may have changed.");
  }
  return { total: o.total ?? o.jobs.length, title: o.title ?? null, jobs: o.jobs.map(listing) };
};

export const fetchPage = async (q: Query, page = 1) => {
  const path = searchPath(q, page);
  const html = await get(path);
  if (html === null) throw new Error(`Search page not found: ${path}`);
  return { path, ...parseSearch(html) };
};

/** Every page up to maxPages, stopping once `total` is reached or a page adds nothing new. */
export const fetchAll = async (q: Query, maxPages = 10) => {
  const first = await fetchPage(q, 1);
  const seen = new Map(first.jobs.map((j) => [j.id, j]));
  const pages = Math.max(1, Math.ceil(first.total / PAGE_SIZE));
  let read = 1;
  for (let p = 2; p <= Math.min(pages, maxPages); p++) {
    const next = await fetchPage(q, p);
    read++;
    let added = 0;
    for (const j of next.jobs) if (!seen.has(j.id)) (seen.set(j.id, j), added++);
    if (!added || seen.size >= first.total) break;
  }
  return {
    path: first.path,
    title: first.title,
    total: first.total,
    pages,
    read,
    jobs: [...seen.values()],
  };
};

/** "/members/org/slug", a full URL, "org/slug" or a source id -> "/members/org/slug". */
export const jobPath = (ref: string) => {
  const s = ref
    .trim()
    .replace(/^ethicaljobs:/, "")
    .replace(/^https?:\/\/[^/]+/, "")
    .replace(/[?#].*$/, "")
    .replace(/^\/?members\//, "")
    .replace(/^\/|\/$/g, "");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s))
    throw new Error(`No job in "${ref}". Give its URL, /members/<org>/<slug> or org/slug.`);
  return `/members/${s}`;
};

const titles = (f: string, v: unknown): string[] => {
  const arr = jsonRow(f, v);
  if (!Array.isArray(arr)) return [];
  return arr
    .map((x) => jsonRow(f, x) as { title?: string; name?: string } | null)
    .map((x) => x?.title ?? x?.name ?? "")
    .filter(Boolean);
};

type RawJob = {
  id: number;
  title: string;
  slug: string;
  url?: string;
  status?: string;
  summary?: string;
  description?: string;
  applyMethod?: string;
  applyButton?: string | null;
  application?: string;
  isExpired?: boolean;
  isExpirationHidden?: boolean;
  expiresAt?: string;
  approvedAt?: string;
  salary?: { displayText?: string; minRange?: number; maxRange?: number; payScheduleType?: string };
  organisation?: { name?: string };
  location?: { title?: string };
  locality?: { name?: string };
  categories?: unknown;
  sectors?: unknown;
  workTypes?: unknown;
  workplaces?: unknown;
};

/** Fallback when the payload has no job object: the JobPosting JSON-LD (not always valid JSON). */
const fromJsonLd = (html: string, path: string) => {
  const t = /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  if (!t.includes("JobPosting")) return null;
  const field = (k: string) => {
    const m = new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)*)"`).exec(t);
    return m ? m[1]!.replace(/\\"/g, '"').replace(/\\n/g, "\n") : null;
  };
  const org = /"hiringOrganization":\{[^}]*?"name":"([^"]*)"/.exec(t)?.[1] ?? null;
  return {
    source_id: `ethicaljobs:${path.toLowerCase()}`,
    url: BASE + path.toLowerCase(),
    title: field("title"),
    employer: org,
    posted: melbDate(field("datePosted")),
    closes: melbDate(field("validThrough")),
    description: stripHtml(field("description") ?? ""),
    note: "Read from the page's JobPosting data; fewer fields than usual.",
  };
};

export const parseJob = (html: string, path: string, maxChars = 12000) => {
  const f = flight(html);
  const o = objectFrom(f, '{"job":{') as { job: RawJob } | null;
  if (!o) return fromJsonLd(html, path);
  const j = o.job;
  const pay = j.salary;
  const salary =
    pay?.displayText?.trim() ||
    (pay?.minRange || pay?.maxRange
      ? `${pay.minRange || "?"}–${pay.maxRange || "?"}${pay.payScheduleType && pay.payScheduleType !== "NOT_APPLICABLE" ? ` (${pay.payScheduleType.toLowerCase()})` : ""}`
      : null);
  const description = stripHtml(textRow(f, j.description) ?? "");
  return {
    id: j.id,
    source_id: `ethicaljobs:${lowerPath(j.slug)}`,
    url: BASE + lowerPath(j.slug),
    title: j.title.trim(),
    employer: j.organisation?.name?.trim() ?? null,
    status: j.status ?? null,
    expired: !!j.isExpired,
    posted: melbDate(j.approvedAt),
    closes: j.isExpirationHidden ? null : melbDate(j.expiresAt),
    salary,
    location:
      [...new Set([j.location?.title, j.locality?.name].filter(Boolean))].join(" · ") || null,
    work_types: titles(f, j.workTypes),
    workplaces: titles(f, j.workplaces),
    categories: titles(f, j.categories),
    sectors: titles(f, j.sectors),
    apply: applyHow(j.applyMethod, j.applyButton),
    summary: j.summary?.trim() || null,
    description: truncate(description, maxChars),
    ...(description.length > maxChars ? { description_chars: description.length } : {}),
  };
};

export const fetchJob = async (ref: string, maxChars?: number) => {
  const path = jobPath(ref);
  const html = await get(path);
  if (html === null) return null;
  return parseJob(html, path, maxChars);
};

export const suggest = async (q: string) => {
  const txt = await get(
    `/api/autocomplete/keywords?q=${encodeURIComponent(q)}`,
    "application/json",
  );
  return txt ? (JSON.parse(txt) as { text: string; type: string }[]) : [];
};
