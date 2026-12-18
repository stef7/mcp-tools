/**
 * mcp-drupal — read any Drupal site, by whichever route that site leaves open.
 *
 *  POST /                                       generic: every tool takes `site` and discovers
 *  POST /?site=https://example.org              tools generated from what that site exposes
 *  POST /https://example.org                    the same, with the site in the path
 *  POST /?site=example.org&listings=/news,/docs  ...plus a search tool per listing page's filters
 *
 * Drupal sites differ more than WordPress ones: one has an open JSON:API, the next only an
 * Elasticsearch proxy its front end calls, the next nothing but HTML. Discovery (core/drupal.ts)
 * finds out which, and the tools are built from that. Nothing here signs in or writes.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, siteFromPath, type Ctx, type Tools } from "../../../core/mcp";
import { DISCOVERY_MAX_AGE, egressFetcher, READER_VIA } from "../../../core/net";
import { discover } from "./site";
import { genericTools, siteTools } from "./tools";

/** `?listings=/a,/b` -> the listing pages whose exposed filters become tools. */
const listingsOf = (c: Ctx) =>
  (c.params.get("listings") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Every request goes through mcp-fetch's egress: plain first, the Unblocker when refused. */
const netFor = (env: Env) => egressFetcher(env.FETCH);
/** For discovery alone: its fetches may come from mcp-fetch's shared cache. */
const findFor = (env: Env) => egressFetcher(env.FETCH, READER_VIA, DISCOVERY_MAX_AGE);

const Drupal = mcpWorker({
  ...cfg,
  // FETCH is bound to call mcp-fetch, not to put its tools on this connector.
  services: [],
  version,
  info: (c) => ({
    title: "Drupal",
    description: "Read any Drupal site: JSON:API, REST, search indexes, sitemaps or listing pages.",
    instructions: c.params.get("site")
      ? "Tools here were generated from what this Drupal site exposes. Start with the search " +
        "tool for the content you want; list_terms gives filter values. discover_site says " +
        "which routes the site has and which failed."
      : "Start with discover_site(site): it says which routes this Drupal site leaves open " +
        "(JSON:API, REST, a search index, a sitemap, listing pages). Then use the tool for that " +
        "route. When a firewall refuses a plain fetch, the request is retried once through a " +
        "paid unblocking proxy; a 403 that remains means the route itself is closed.",
  }),
  async tools(c): Promise<Tools> {
    const site = c.params.get("site");
    const get = netFor(c.env);
    if (!site) return genericTools(get, findFor(c.env));
    return siteTools(await discover(site, listingsOf(c), get, findFor(c.env)));
  },
});

/** A site named in the path (`/https://example.org`) counts as `?site=`, as it does on mcp-wp. */
export default class extends Drupal {
  override fetch(request: Request): Promise<Response> {
    return super.fetch(siteFromPath(request, "site") ?? request);
  }
}
