/**
 * mcp-fetch's egress for other workers: with `maxAge`, a GET's answer is kept in KV and served
 * from there, so discovery that ran once costs no more requests to the site. Against the fake
 * API in scripts/mock-openapi.mjs, whose request log shows what reached it.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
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

describe("fetch_url and a URL nothing answers", () => {
  type Result = { content: { text: string }[]; isError?: boolean };
  // fetch_url keeps its pages in a D1 database; the test pool's only one stands in for it.
  /** Calls fetch_url, then waits for what it left running, such as the front-page check. */
  const call = async (args: object) => {
    const ctx = createExecutionContext();
    const worker = new FetchWorker(ctx, { ...env, DB: env.MAIL_DB } as typeof env);
    const r = (await worker.call("fetch_url", args)) as Result;
    await waitOnExecutionContext(ctx);
    return r;
  };
  /** A port nothing listens on, so every route gets no answer; a new one per test. */
  let port = 1;
  const silentHost = () => `http://127.0.0.${++port}:1`;

  it("remembers it, so the next ask fails at once and says how to try again", async () => {
    const url = `${silentHost()}/page`;
    const first = await call({ url, via: ["plain"] });
    expect(first.isError).toBe(true);
    expect(first.content[0]!.text).not.toContain("Skipped");
    const again = await call({ url, via: ["plain"] });
    expect(again.isError).toBe(true);
    expect(again.content[0]!.text).toContain("Skipped, not asked");
    expect(again.content[0]!.text).toContain("force: true");
  });

  it("leaves the whole site alone for a day when its front page is silent too", async () => {
    const host = silentHost();
    await call({ url: `${host}/one`, via: ["plain"] });
    const other = await call({ url: `${host}/two`, via: ["plain"] });
    expect(other.content[0]!.text).toContain("front page got any answer");
    expect(other.content[0]!.text).toContain("for a day");
  });

  it("keeps routes apart: silence to one list does not stop another", async () => {
    const url = `${silentHost()}/routes`;
    await call({ url, via: ["plain"] });
    const other = await call({ url, via: ["epctex"] });
    expect(other.content[0]!.text).not.toContain("Skipped");
  });

  it("asks again when forced", async () => {
    const url = `${silentHost()}/force`;
    await call({ url, via: ["plain"] });
    const forced = await call({ url, via: ["plain"], force: true });
    expect(forced.content[0]!.text).not.toContain("Skipped");
  });
});
