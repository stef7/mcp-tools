/**
 * Fetching for a worker that reads other people's sites: every request through mcp-fetch's
 * egress (core/egress.ts) over the FETCH service binding, so a site's firewall is handled in one
 * place. Without the binding (local dev, tests) it is a plain fetch.
 */
import { BROWSER_UA } from "./web";

/** Anything that fetches like `fetch`, so a worker can route requests through a proxy. */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** What a worker uses of mcp-fetch over RPC: its egress routes. */
type FetchRpc = {
  egress(
    url: string,
    opts: {
      method?: string;
      headers?: Record<string, string>;
      via?: string[];
      idempotent?: boolean;
      maxAge?: number;
    },
  ): Promise<Response>;
};

/**
 * The routes every request takes: Cloudflare's own fetch, which is free, then Apify's Unblocker
 * ($0.0015 a request) only when a firewall refuses it. Shelvick is left out: it drops the
 * request's headers (JSON:API needs its Accept), fetches only pages, and takes 5 to 40 seconds a
 * run, too slow for discovery's many small requests.
 */
export const READER_VIA = ["plain", "unblocker-proxy"];

/** How long discovery may reuse what it fetched: as long as the workers keep what it found. */
export const DISCOVERY_MAX_AGE = 6 * 3600;

/** Cloudflare's own fetch, with the shared browser User-Agent. */
export const plainFetch: Fetcher = (url, init) =>
  fetch(url, { ...init, headers: { "User-Agent": BROWSER_UA, ...init?.headers } });

/**
 * Every request through egress when `binding` (mcp-fetch) is there; otherwise plain. With
 * `maxAge` (seconds), a GET's answer may come from mcp-fetch's KV cache, shared by every worker
 * and instance, so discovery that has run once in the last `maxAge` costs no requests to the site.
 */
export const egressFetcher =
  (binding: unknown, via: string[] = READER_VIA, maxAge?: number): Fetcher =>
  (url, init) => {
    if (!binding) return plainFetch(url, init);
    const headers: Record<string, string> = { "User-Agent": BROWSER_UA };
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    return (binding as FetchRpc).egress(url, {
      method: init?.method ?? "GET",
      headers,
      via,
      idempotent: true,
      ...(maxAge && { maxAge }),
    });
  };
