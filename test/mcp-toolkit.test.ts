/**
 * mcp-toolkit. The worker is constructed with bindings that hold none of its bound services, so
 * every remote fails here — which is exactly the case worth testing: the toolkit's own tools
 * must survive it, and it must say what it could not reach.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import Worker from "../workers/mcp-toolkit/src/index";

type Spec = { name: string; annotations: Record<string, boolean> };

const toolkit = () => new Worker(createExecutionContext(), env);
const tools = (search = "") => toolkit().tools({ search }) as Promise<Spec[]>;

describe("its own tools", () => {
  it("carry no prefix, because they are not a toolkit of anything", async () => {
    expect((await tools()).map((t) => t.name)).toEqual([
      "acast_episodes",
      "substack_search",
      "substack_latest",
    ]);
  });

  it("are still narrowed by ?tools=", async () => {
    expect((await tools("?tools=substack")).map((t) => t.name)).toEqual([
      "substack_search",
      "substack_latest",
    ]);
    expect((await tools("?tools=acast_episodes")).map((t) => t.name)).toEqual(["acast_episodes"]);
  });

  it("read only", async () => {
    expect((await tools()).every((t) => t.annotations.readOnlyHint)).toBe(true);
  });
});

describe("the Substack tools", () => {
  /** A toolkit whose FETCH binding answers every egress call with `answer` and records it. */
  const through = (answer: () => Response) => {
    const calls: { url: string; opts: { via?: string[]; headers?: Record<string, string> } }[] = [];
    const FETCH = {
      egress: async (url: string, opts: (typeof calls)[number]["opts"]) => {
        calls.push({ url, opts });
        return answer();
      },
    };
    const worker = new Worker(createExecutionContext(), { ...env, FETCH } as unknown as Env);
    const call = async (name: string, args: object) =>
      (await worker.call(name, args as never, {})) as { content: { text: string }[] };
    return { calls, call };
  };

  it("search through egress, so a rate limit falls back to the Unblocker", async () => {
    const { calls, call } = through(() => Response.json({ results: ["found"] }));
    const r = await call("substack_search", { query: "press club", mode: "post", page: 2 });
    expect(r.content[0]!.text).toContain("found");
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://substack.com/api/v1/post/search");
    expect(url.searchParams.get("query")).toBe("press club");
    expect(url.searchParams.get("page")).toBe("2");
    expect(calls[0]!.opts.via).toEqual(["plain", "unblocker-proxy"]);
    expect(calls[0]!.opts.headers).toMatchObject({ accept: "application/json" });
  });

  it("search from the first page when none is given", async () => {
    const { calls, call } = through(() => Response.json({}));
    await call("substack_search", { query: "x", mode: "post" });
    expect(new URL(calls[0]!.url).searchParams.get("page")).toBe("0");
  });

  it("read a feed through egress", async () => {
    const { calls, call } = through(() => new Response("<rss/>"));
    const r = await call("substack_latest", { base_url: "https://news.example.org" });
    expect(r.content[0]!.text).toBe("<rss/>");
    expect(calls.map((c) => c.url)).toEqual(["https://news.example.org/feed"]);
    expect(calls[0]!.opts.via).toEqual(["plain", "unblocker-proxy"]);
  });

  it("say which status came back when every route is refused", async () => {
    const { call } = through(() => new Response("slow down", { status: 429 }));
    const search = await call("substack_search", { query: "x", mode: "top" });
    expect(search.content[0]!.text).toContain("Substack returned 429");
    const feed = await call("substack_latest", { base_url: "https://news.example.org" });
    expect(feed.content[0]!.text).toContain("Feed returned 429");
  });
});

describe("a bound worker it cannot reach", () => {
  it("costs that worker's tools and nothing else", async () => {
    expect((await tools()).length).toBe(3); // twelve services are bound, none of them resolvable
  });

  it("is named on the GET page rather than failing the whole request", async () => {
    const res = await toolkit().fetch(new Request("https://toolkit.test/"));
    const body = (await res.json()) as { tools: string[]; unreachable?: string[] };
    expect(res.status).toBe(200);
    expect(body.tools).toContain("acast_episodes");
    // Order follows wrangler.json; sorted here so the list reads as a set, not a sequence.
    expect(body.unreachable?.map((u) => u.split(":")[0]).sort()).toEqual([
      "abc_ombudsman",
      "abc_search",
      "ai_gateway",
      "apify",
      "archives",
      "ckan",
      "drupal",
      "ethicaljobs",
      "fetch",
      "ghost",
      "happyhousesitters",
      "mcpify",
      "openapi",
      "qon",
      "righttoknow",
      "un_docs",
      "wp",
    ]);
  });
});

describe("an unknown tool", () => {
  it("says so instead of being silently swallowed", async () => {
    const r = (await toolkit().call("nonsense_tool", {}, {})) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("Unknown tool: nonsense_tool");
  });
});
