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
import { plainFetch, type Fetcher } from "../../../core/drupal";
import { BROWSER_UA } from "../../../core/web";
import { discover } from "./site";
import { genericTools, siteTools } from "./tools";

/** `?listings=/a,/b` -> the listing pages whose exposed filters become tools. */
const listingsOf = (c: Ctx) =>
  (c.params.get("listings") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// ─── Fetching, through mcp-fetch's egress ─────────────────────────────────────────────────────

/** What this worker uses of mcp-fetch over RPC: its egress routes. */
type FetchRpc = {
  egress(
    url: string,
    opts: {
      method?: string;
      headers?: Record<string, string>;
      via?: string[];
      idempotent?: boolean;
    },
  ): Promise<Response>;
};

/**
 * The routes every request takes, through core/egress.ts in mcp-fetch: Cloudflare's own fetch,
 * which is free, then Apify's Unblocker ($0.0015 a request) only when a firewall refuses it.
 * Shelvick is left out: it drops the request's headers (JSON:API needs its Accept), fetches only
 * pages, and takes 5 to 40 seconds a run, too slow for discovery's many small requests.
 */
export const DRUPAL_VIA = ["plain", "unblocker-proxy"];

/** Every request goes through egress; without the FETCH binding (local dev), a plain fetch. */
const netFor =
  (env: Env): Fetcher =>
  (url, init) => {
    if (!env.FETCH) return plainFetch(url, init);
    const headers: Record<string, string> = { "User-Agent": BROWSER_UA };
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    return (env.FETCH as unknown as FetchRpc).egress(url, {
      method: init?.method ?? "GET",
      headers,
      via: DRUPAL_VIA,
      idempotent: true,
    });
  };

export default mcpWorker({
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
    if (!site) return genericTools(get);
    return siteTools(await discover(site, listingsOf(c), get));
  },
});
