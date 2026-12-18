/**
 * mcp-fetch's egress for other workers: with `maxAge`, a GET's answer is kept in KV and served
 * from there, so discovery that ran once costs no more requests to the site. Against the fake
 * API in scripts/mock-openapi.mjs, whose request log shows what reached it.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, inject, it } from "vitest";
import FetchWorker from "../workers/mcp-fetch/src/index";

const base = inject("openapiBase");
const fetcher = () => new FetchWorker(createExecutionContext(), env);
/** How many requests for this path and tag reached the fake site. */
const hits = async (tag: string) => {
  const log = (await (await fetch(`${base}/__mock/requests`)).json()) as {
    query: [string, string][];
  }[];
  return log.filter((e) => e.query.some(([k, v]) => k === "tag" && v === tag)).length;
};

describe("egress with maxAge", () => {
  it("answers a repeat from the cache, with the same status and type", async () => {
    const url = `${base}/v1/ad_account?tag=repeat-${Date.now()}`;
    const first = await fetcher().egress(url, { via: ["plain"], maxAge: 60 });
    const body = await first.text();
    const again = await fetcher().egress(url, { via: ["plain"], maxAge: 60 });
    expect(again.headers.get("x-egress-via")).toBe("cache");
    expect(again.status).toBe(first.status);
    expect(again.headers.get("content-type")).toBe(first.headers.get("content-type"));
    expect(await again.text()).toBe(body);
    expect(await hits(new URL(url).searchParams.get("tag")!)).toBe(1);
  });

  it("keeps JSON and HTML answers for the same URL apart", async () => {
    const url = `${base}/v1/ad_account?tag=accept-${Date.now()}`;
    await fetcher().egress(url, { via: ["plain"], maxAge: 60, headers: { Accept: "text/html" } });
    const json = await fetcher().egress(url, {
      via: ["plain"],
      maxAge: 60,
      headers: { Accept: "application/json" },
    });
    expect(json.headers.get("x-egress-via")).not.toBe("cache");
  });

  it("caches nothing without maxAge", async () => {
    const url = `${base}/v1/ad_account?tag=none-${Date.now()}`;
    await (await fetcher().egress(url, { via: ["plain"] })).text();
    await (await fetcher().egress(url, { via: ["plain"] })).text();
    expect(await hits(new URL(url).searchParams.get("tag")!)).toBe(2);
  });

  it("remembers a URL no route could reach, so the next call fails at once", async () => {
    const url = `http://localhost:1/never-${Date.now()}`;
    await expect(fetcher().egress(url, { via: ["plain"], maxAge: 60 })).rejects.toThrow();
    await expect(fetcher().egress(url, { via: ["plain"], maxAge: 60 })).rejects.toThrow(/cached/);
  });
});
