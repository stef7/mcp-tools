/**
 * mcp-ghost against the fake Ghost in scripts/mock-ghost.mjs.
 *
 * The mock blanks a gated post's `html` exactly as Ghost's Content API does, and renders the body
 * only for a request carrying a member's two cookies, so both halves of get_post are proven here:
 * the excerpt without a session, and the page read with the one GHOST_SITES may carry.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import Worker from "../workers/mcp-ghost/src/index";

const base = inject("ghostBase");
const ME = "me@example.com";
const KEY = "79b548ddd5142126203cac8f8f";
const search = `?site=${encodeURIComponent(base)}`;

type Spec = { name: string; description: string; annotations: Record<string, boolean> };

const ghost = () => new Worker(createExecutionContext(), env);
const tools = (s = search, email: string | undefined = ME) =>
  ghost().tools({ search: s, email }) as Promise<Spec[]>;
const call = async (name: string, args: unknown = {}, email: string | undefined = ME) => {
  const r = (await ghost().call(name, args, { search, email })) as { content: { text: string }[] };
  return r.content[0]!.text;
};

const sites = (entry: Record<string, string>) =>
  ((env as unknown as Record<string, unknown>)["GHOST_SITES"] = { localhost: entry });

beforeAll(async () => {
  // The worker reads the content key from here, exactly as it would in the dashboard.
  sites({ key: KEY });
});

describe("the tool list", () => {
  it("carries the worker's prefix", async () => {
    expect((await tools()).map((t) => t.name)).toEqual([
      "ghost_search_posts",
      "ghost_get_post",
      "ghost_list_tags",
      "ghost_list_authors",
    ]);
  });

  it("only reads, and offers no way to sign in", async () => {
    const all = await tools();
    expect(all.every((t) => t.annotations["readOnlyHint"])).toBe(true);
    expect(all.some((t) => /login|session|sign_out/.test(t.name))).toBe(false);
  });

  it("drops the site argument when the connector URL fixes it", async () => {
    const fixed = (await tools()) as unknown as { inputSchema: { required?: string[] } }[];
    expect(fixed[0]!.inputSchema.required).not.toContain("site");
    const generic = (await tools("")) as unknown as { inputSchema: { required?: string[] } }[];
    expect(generic[0]!.inputSchema.required).toContain("site");
  });
});

describe("reading without a session", () => {
  it("returns public posts in full", async () => {
    const out = await call("ghost_get_post", { slug: "public-post" });
    expect(out).toContain("A public post");
    expect(out).toContain("full");
  });

  it("returns a paid post as an excerpt, and says why", async () => {
    const out = await call("ghost_get_post", { slug: "paid-post" });
    expect(out).toContain("Access: paid");
    expect(out).toContain("only its excerpt");
    expect(out).not.toContain("ghost_login");
  });

  it("lists tags and authors", async () => {
    expect(await call("ghost_list_tags")).toContain("**Media**");
    expect(await call("ghost_list_authors")).toContain("**Osman**");
  });
});

describe("reading with a member session in GHOST_SITES", () => {
  afterEach(() => sites({ key: KEY }));

  it("reads the paid post in full, for everybody on the connector", async () => {
    sites({ key: KEY, cookie: "ssr-cookie-value", cookie_sig: "ssr-sig-value" });
    for (const who of [ME, "someone@else.com", undefined]) {
      const out = await call("ghost_get_post", { slug: "paid-post" }, who);
      expect(out).toContain("Second paragraph");
      expect(out).toContain("[full](https://example.com/x)"); // links survive the strip
      expect(out).not.toContain("only its excerpt");
    }
  });

  it("ignores half a session", async () => {
    sites({ key: KEY, cookie: "ssr-cookie-value" });
    expect(await call("ghost_get_post", { slug: "paid-post" })).toContain("only its excerpt");
  });
});
