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
import { blockedBy } from "../../../core/egress";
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

// ─── Fetching, through mcp-fetch when a firewall refuses ──────────────────────────────────────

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
 * Why plain fetch was refused, or undefined when the site answered. A 520 counts: it is what
 * Cloudflare's egress gets from government firewalls that drop it. An answer in JSON:API's own
 * content type is Drupal itself (a 403 there is a resource it keeps private), so it never counts.
 */
const refused = (res: Response) =>
  res.headers.get("content-type")?.includes("vnd.api+json")
    ? undefined
    : (blockedBy(res) ?? (res.status === 520 ? "HTTP 520" : undefined));

/** Hosts that refused plain fetch in this isolate: their later requests skip straight to egress. */
const refusing = new Set<string>();

/**
 * Cloudflare's own fetch first, which is free. Only when a firewall refuses it does the request go
 * through mcp-fetch's unblocker-proxy route (Apify's Unblocker, billed per request). Everything
 * here is a GET, so the Unblocker may repeat it.
 */
const netFor =
  (env: Env): Fetcher =>
  async (url, init) => {
    if (!env.FETCH) return plainFetch(url, init);
    const host = new URL(url).host;
    if (!refusing.has(host)) {
      const res = await plainFetch(url, init);
      if (!refused(res)) return res;
      await res.body?.cancel();
      refusing.add(host);
    }
    const headers: Record<string, string> = { "User-Agent": BROWSER_UA };
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    return (env.FETCH as unknown as FetchRpc).egress(url, {
      method: init?.method ?? "GET",
      headers,
      via: ["unblocker-proxy"],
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
