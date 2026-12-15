/**
 * mcp-mcpify — any site as an MCP server: find out what it is, then hand it to the worker that
 * reads that kind of site.
 *
 *  POST /                          detect_site, plus the tools that read any site
 *  POST /?site=https://example.org  the tools of the worker that reads that site
 *  POST /https://example.org        the same, with the site in the path
 *
 * The adapters are the workers bound here: mcp-wp for WordPress, mcp-drupal for Drupal,
 * mcp-openapi for an API with an OpenAPI document, and the workers built for one site each
 * (ABC, aph.gov.au, …), known by address. Their tools come through as they are (`wp_…`,
 * `openapi_…`), so logins, confirmations and caching stay where they already work. What this
 * worker adds is the switch: it detects the kind of site once (core/cms.ts, cached six hours)
 * and rewrites the connector's query string into the one that worker reads, narrowed to it. A
 * site nothing here reads (Ghost for now, or nothing found) gets the fetch and archive tools.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, siteFromPath, tool, type Ctx } from "../../../core/mcp";
import { detectSite, switchedSearch, type Detected } from "../../../core/cms";
import { egressFetcher } from "../../../core/net";

/** Which worker reads which kind of site. */
const ADAPTER = {
  wordpress: "mcp-wp (tools named wp_…)",
  drupal: "mcp-drupal (tools named drupal_…)",
  openapi: "mcp-openapi (tools named openapi_…), one per operation in the document",
  known: "the workers built for this site",
  ghost:
    "none here yet: mcp-ghost reads Ghost, but needs the site's Content API key set up. " +
    "The fetch and archive tools read its pages meanwhile",
} as const satisfies Record<NonNullable<Detected["kind"]>, string>;

// ─── Detection, cached per isolate as the adapters cache their discovery ──────────────────────
const cache = new Map<string, { at: number; found: Promise<Detected> }>();
const detect = (site: string, env: Env) => {
  const hit = cache.get(site);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.found;
  const found = detectSite(site, egressFetcher(env.FETCH));
  cache.set(site, { at: Date.now(), found });
  // A failed detection is not worth keeping: the next request tries again.
  found.catch(() => cache.delete(site));
  return found;
};

const report = (d: Detected) => ({
  ...d,
  adapter:
    d.kind === "known"
      ? `${ADAPTER.known}: tools named ${d.workers?.map((w) => `${w}_…`).join(", ")}`
      : d.kind
        ? ADAPTER[d.kind]
        : "none: nothing this worker knows was found. The fetch and archive tools read any page",
  next: `Connect to this worker with ?site=${d.base} (or /${d.base}) to get the tools for it.`,
});

const siteOf = (c: Ctx) => c.params.get("site") ?? c.params.get("wp");

const Mcpify = mcpWorker({
  ...cfg,
  // FETCH is also the egress every detection goes through.
  version,
  tools: {
    detect_site: tool({
      description:
        "What a site is and what gave it away: a site a worker here is built for (by address), " +
        "an API with an OpenAPI document, or the CMS it runs (WordPress, Drupal, Ghost), read " +
        "from its homepage and API roots. Says which tools read it.",
      input: {
        type: "object",
        properties: {
          site: {
            type: "string",
            description:
              "The site's address, e.g. example.org, https://example.org/news, or the URL of " +
              "an OpenAPI document.",
          },
        },
        required: ["site"],
      },
      run: async ({ site }, c) => report(await detect(site, c.env)),
    }),
  },
  info: (c) => {
    const site = siteOf(c);
    return {
      title: site ? `mcpify: ${site}` : "mcpify",
      description:
        "Any site as an MCP server: detects what it is and serves the tools that read it.",
      instructions: site
        ? `Tools for ${site}, from the worker that reads it. detect_site says what was found; ` +
          "if only fetch_ and archives_ tools are listed, nothing here reads it directly."
        : "Start with detect_site(site) to see what a site is. The wp_, drupal_ and openapi_ " +
          "tools read WordPress, Drupal and OpenAPI-described sites directly, fetch_ and " +
          "archives_ any page; connect with ?site= for one site's own tools.",
    };
  },
  status: async (c) => {
    const site = c.params.get("site");
    return site ? report(await detect(site, c.env)) : "Generic mode. Add ?site=<address>.";
  },
});

/**
 * The switch. A request naming a site, in the path or as `?site=`, has its query string
 * rewritten for the worker that reads it before the tools are listed or called, over HTTP and
 * over RPC alike (the toolkit calls `tools` and `call` directly). One naming none is narrowed
 * to the workers that read any site.
 */
export default class extends Mcpify {
  #switch = async (req: { search?: string | undefined } = {}) => {
    const site = new URLSearchParams(req.search).get("site");
    const found = site ? await detect(site, this.env).catch(() => null) : null;
    return { ...req, search: switchedSearch(req.search ?? "", found) };
  };
  override async tools(req: Parameters<InstanceType<typeof Mcpify>["tools"]>[0] = {}) {
    return super.tools(await this.#switch(req));
  }
  override async call(
    name: string,
    args: unknown = {},
    req: Parameters<InstanceType<typeof Mcpify>["call"]>[2] = {},
  ) {
    return super.call(name, args, await this.#switch(req));
  }
  override fetch(request: Request): Promise<Response> {
    return super.fetch(siteFromPath(request, "site") ?? request);
  }
}
