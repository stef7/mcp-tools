/**
 * mcp-drupal — read any Drupal site, by whichever route that site leaves open.
 *
 *  POST /                                       generic: every tool takes `site` and discovers
 *  POST /?site=https://example.org              tools generated from what that site exposes
 *  POST /?site=example.org&listings=/news,/docs  ...plus a search tool per listing page's filters
 *
 * Drupal sites differ more than WordPress ones: one has an open JSON:API, the next only an
 * Elasticsearch proxy its front end calls, the next nothing but HTML. Discovery (core/drupal.ts)
 * finds out which, and the tools are built from that. Nothing here signs in or writes.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, type Ctx, type Tools } from "../../../core/mcp";
import { discover } from "./site";
import { genericTools, siteTools } from "./tools";

/** `?listings=/a,/b` -> the listing pages whose exposed filters become tools. */
const listingsOf = (c: Ctx) =>
  (c.params.get("listings") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export default mcpWorker({
  ...cfg,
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
        "route. A 403 or 520 usually means a firewall refused this fetcher, not that the route " +
        "is missing.",
  }),
  async tools(c): Promise<Tools> {
    const site = c.params.get("site");
    if (!site) return genericTools;
    return siteTools(await discover(site, listingsOf(c)));
  },
});
