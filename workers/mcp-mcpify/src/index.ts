/**
 * mcp-mcpify — any site as an MCP server: find out which CMS it runs, then hand it to the worker
 * that reads that CMS.
 *
 *  POST /                          detect_site, plus every adapter's generic tools
 *  POST /?site=https://example.org  the tools that site's CMS worker generates for it
 *  POST /https://example.org        the same, with the site in the path
 *
 * The adapters are the workers bound here: mcp-wp for WordPress, mcp-drupal for Drupal. Their
 * tools come through as they are (`wp_…`, `drupal_…`), so logins, confirmations and caching stay
 * where they already work. What this worker adds is the switch: it detects the CMS once per site
 * (core/cms.ts, cached six hours) and rewrites the connector's query string into the one that
 * worker reads, narrowed to it. A site whose CMS has no adapter yet (Ghost, or none found) gets
 * detect_site alone, which says what was found and why.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, siteFromPath, tool, type Ctx } from "../../../core/mcp";
import { detectCms, switchedSearch, type Detected } from "../../../core/cms";
import { egressFetcher } from "../../../core/net";

/** Which worker reads which CMS, and the connector to use for one with no adapter here. */
const ADAPTER = {
  wordpress: "mcp-wp (tools named wp_…)",
  drupal: "mcp-drupal (tools named drupal_…)",
  ghost: "none here yet: mcp-ghost reads Ghost, but needs the site's Content API key set up",
} as const satisfies Record<NonNullable<Detected["cms"]>, string>;

// ─── Detection, cached per isolate as the adapters cache their discovery ──────────────────────
const cache = new Map<string, { at: number; found: Promise<Detected> }>();
const detect = (site: string, env: Env) => {
  const hit = cache.get(site);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.found;
  const found = detectCms(site, egressFetcher(env.FETCH));
  cache.set(site, { at: Date.now(), found });
  // A failed detection is not worth keeping: the next request tries again.
  found.catch(() => cache.delete(site));
  return found;
};

const report = (d: Detected) => ({
  ...d,
  adapter: d.cms ? ADAPTER[d.cms] : "none: no CMS this worker knows was found",
  next: d.cms
    ? `Connect to this worker with ?site=${d.base} (or /${d.base}) to get that CMS's tools for it.`
    : "Read its pages with the fetch tools instead.",
});

const siteOf = (c: Ctx) => c.params.get("site") ?? c.params.get("wp");

const Mcpify = mcpWorker({
  ...cfg,
  // FETCH is bound for egress, not to put mcp-fetch's tools on this connector.
  services: cfg.services.filter((s) => s.binding !== "FETCH"),
  version,
  tools: {
    detect_site: tool({
      description:
        "Which CMS a site runs (WordPress, Drupal or Ghost) and what gave it away, read from its " +
        "homepage and, failing that, its API roots. Says which tools read that CMS.",
      input: {
        type: "object",
        properties: {
          site: {
            type: "string",
            description: "The site's address, e.g. example.org or https://example.org/news.",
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
      description: "Any site as an MCP server: detects its CMS and serves that CMS's tools.",
      instructions: site
        ? `Tools for ${site}, from the worker that reads its CMS. If only detect_site is listed, ` +
          "that CMS has no adapter yet; detect_site says what was found."
        : "Start with detect_site(site) to see which CMS a site runs. The wp_ and drupal_ tools " +
          "read WordPress and Drupal sites directly; connect with ?site= for one site's own tools.",
    };
  },
  status: async (c) => {
    const site = c.params.get("site");
    return site ? report(await detect(site, c.env)) : "Generic mode. Add ?site=<address>.";
  },
});

/**
 * The switch. A request naming a site, in the path or as `?site=`, has its query string
 * rewritten for that site's CMS worker before the tools are listed or called, over HTTP and over
 * RPC alike (the toolkit calls `tools` and `call` directly).
 */
export default class extends Mcpify {
  #switch = async (req: { search?: string | undefined } = {}) => {
    const site = new URLSearchParams(req.search).get("site");
    if (!site) return req;
    const found = await detect(site, this.env).catch(() => null);
    return { ...req, search: switchedSearch(req.search ?? "", found?.cms ?? null) };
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
