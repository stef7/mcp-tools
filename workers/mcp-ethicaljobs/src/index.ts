/**
 * mcp-ethicaljobs — jobs on ethicaljobs.com.au (not-for-profit, community, public-interest
 * employers), read without a login.
 *
 *   ethicaljobs_search    the site's own search: keywords and filters, one page or every page
 *   ethicaljobs_get_job   one job in full: posted and closing dates, pay, work type, description
 *   ethicaljobs_filters   the ids and names the filters take
 *   ethicaljobs_suggest   the site's keyword autocomplete (job titles and organisations)
 *
 * Read only. Applying, alerts and accounts stay on the site itself.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, tool } from "../../../core/mcp";
import {
  FILTER_LISTS,
  fetchAll,
  fetchJob,
  fetchPage,
  suggest,
  type FilterName,
  type Query,
} from "./ej";

const ids = (what: string, eg: string) =>
  ({
    type: "array",
    items: { type: ["integer", "string"] },
    description: `${what}: ids, slugs or names (part of a name is fine if it is unambiguous), e.g. ${eg}. ethicaljobs_filters lists them.`,
  }) as const;

const FILTERS = {
  keywords: { type: "string", description: "Free text, as typed in the site's search box." },
  categories: ids("Job categories", "34 or 'Information Technology'"),
  locations: ids("Locations", "1 or 'Melbourne'"),
  sectors: ids("Employer sectors", "'Not For Profit'"),
  work_types: ids("Work types", "'Contract', 'Full Time', 'Part Time'"),
  workplaces: ids("Workplace", "'Remote', 'Hybrid'"),
} as const;

const query = (a: Record<string, unknown>): Query => {
  const q: Query = {};
  if (typeof a.keywords === "string" && a.keywords.trim()) q.keywords = a.keywords;
  for (const k of Object.keys(FILTER_LISTS) as FilterName[])
    if (Array.isArray(a[k]) && (a[k] as unknown[]).length) q[k] = a[k] as (number | string)[];
  return q;
};

export default mcpWorker({
  ...cfg,
  version,
  info: () => ({
    title: "EthicalJobs",
    description:
      "Jobs on ethicaljobs.com.au: not-for-profit, community and public-interest employers.",
    websiteUrl: "https://www.ethicaljobs.com.au/jobs",
    instructions:
      "Search with ethicaljobs_search (filters take ids or names), then open a promising job " +
      "with ethicaljobs_get_job for its posted date, pay, work type and full description. Dates " +
      "are YYYY-MM-DD in Melbourne time. source_id is stable: use it to tell new jobs from ones " +
      "already seen.",
  }),
  tools: {
    search: tool({
      description:
        "Search EthicalJobs with the site's own keywords and filters. Each job comes back with " +
        "id, source_id, url, title, employer, summary, closes (closing date), locations and how " +
        "to apply. The list has no posted date: ethicaljobs_get_job has it. One page (30 jobs) " +
        "by default, or every page with all_pages. Example: IT and digital jobs in Melbourne is " +
        "categories [34], locations [1].",
      input: {
        type: "object",
        properties: {
          ...FILTERS,
          page: { type: "integer", default: 1 },
          all_pages: { type: "boolean", default: false },
          max_pages: { type: "integer", default: 10, description: "Most pages with all_pages." },
          exclude_source_ids: {
            type: "array",
            items: { type: "string" },
            description: "Leave out jobs with these source_ids (e.g. ones already filed).",
          },
        },
      },
      async run(a) {
        const q = query(a);
        const skip = new Set(a.exclude_source_ids ?? []);
        if (a.all_pages) {
          const got = await fetchAll(q, a.max_pages ?? 10);
          const jobs = got.jobs.filter((j) => !skip.has(j.source_id));
          return {
            search: got.title,
            url: `https://www.ethicaljobs.com.au${got.path}`,
            total: got.total,
            pages_read: `${got.read} of ${got.pages}`,
            ...(skip.size ? { excluded: got.jobs.length - jobs.length } : {}),
            jobs,
          };
        }
        const p = await fetchPage(q, a.page ?? 1);
        const jobs = p.jobs.filter((j) => !skip.has(j.source_id));
        return {
          search: p.title,
          url: `https://www.ethicaljobs.com.au${p.path}`,
          total: p.total,
          page: `${a.page ?? 1} of ${Math.max(1, Math.ceil(p.total / 30))}`,
          ...(skip.size ? { excluded: p.jobs.length - jobs.length } : {}),
          jobs,
        };
      },
    }),

    get_job: tool({
      description:
        "Read one EthicalJobs job in full: employer, posted and closing dates, whether it has " +
        "expired, pay as listed, location, work types (contract, full time…), workplace " +
        "(remote, hybrid, on-site), categories, sectors, how to apply, and the description as " +
        "plain text.",
      input: {
        type: "object",
        required: ["job"],
        properties: {
          job: {
            type: "string",
            description:
              "The job's URL, /members/<org>/<slug>, org/slug, or a source_id from ethicaljobs_search.",
          },
          max_chars: {
            type: "integer",
            default: 12000,
            description: "Cut the description to this many characters.",
          },
        },
      },
      async run({ job, max_chars }) {
        return (
          (await fetchJob(job, max_chars ?? 12000)) ?? {
            error: `No job at "${job}". It may have been taken down.`,
          }
        );
      },
    }),

    filters: tool({
      description:
        "List the ids and names that ethicaljobs_search's filters take: categories, locations, " +
        "sectors, work types and workplaces.",
      run: () =>
        Object.fromEntries(
          Object.entries(FILTER_LISTS).map(([k, list]) => [
            k,
            list.map(([id, slug, title]) => ({ id, slug, title })),
          ]),
        ),
    }),

    suggest: tool({
      description:
        "The site's keyword autocomplete: job titles and organisation names that match what " +
        "you type. Useful for finding the wording employers use before searching.",
      input: {
        type: "object",
        required: ["q"],
        properties: { q: { type: "string", description: "e.g. 'web developer'." } },
      },
      run: ({ q }) => suggest(q),
    }),
  },
});
