/**
 * mcp-mcpify and core/cms.ts: detecting a site's CMS, and handing the connector to the worker
 * that reads it. The adapters are the real mcp-wp and mcp-drupal, against the fake WordPress and
 * Drupal in scripts/, bound here as they are on Cloudflare.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, inject, it } from "vitest";
import Mcpify from "../workers/mcp-mcpify/src/index";
import WpWorker from "../workers/mcp-wp/src/index";
import DrupalWorker from "../workers/mcp-drupal/src/index";
import { cmsOf, detectCms, switchedSearch } from "../core/cms";
import { plainFetch } from "../core/net";
import { siteFromPath } from "../core/mcp";

const wpBase = inject("mockBase");
const drupalBase = inject("drupalBase");

const mcpify = () => {
  const ctx = createExecutionContext();
  return new Mcpify(ctx, {
    ...env,
    WP: new WpWorker(ctx, env),
    DRUPAL: new DrupalWorker(ctx, env),
  } as unknown as Env);
};
const names = async (search: string) =>
  ((await mcpify().tools({ search })) as { name: string }[]).map((t) => t.name);

describe("cmsOf, from a homepage", () => {
  it("knows WordPress by its REST API link, assets or generator", () => {
    expect(cmsOf('<link rel="https://api.w.org/" href="/wp-json/">').cms).toBe("wordpress");
    expect(cmsOf('<img src="/wp-content/uploads/a.jpg">').cms).toBe("wordpress");
    const linked = new Headers({
      link: '<https://example.org/wp-json/>; rel="https://api.w.org/"',
    });
    expect(cmsOf("", linked)).toEqual({ cms: "wordpress", signals: ["REST API Link header"] });
  });

  it("knows Drupal by core/drupal.ts's fingerprint", () => {
    expect(cmsOf('<meta name="generator" content="Drupal 11 (https://www.drupal.org)">').cms).toBe(
      "drupal",
    );
  });

  it("knows Ghost by its generator or Portal", () => {
    expect(cmsOf('<meta name="generator" content="Ghost 6.0">').cms).toBe("ghost");
    expect(cmsOf('<script src="https://cdn.example.org/ghost-portal.min.js">').cms).toBe("ghost");
  });

  it("names nothing when nothing gives it away", () => {
    expect(cmsOf("<html><body>Hello</body></html>")).toEqual({ cms: null, signals: [] });
  });
});

describe("detectCms, against a site", () => {
  it("asks /wp-json/ when the homepage says nothing", async () => {
    const d = await detectCms(wpBase, plainFetch);
    expect(d.cms).toBe("wordpress");
    expect(d.signals).toEqual(["/wp-json/ index"]);
  });

  it("reads Drupal off its homepage", async () => {
    const d = await detectCms(drupalBase, plainFetch);
    expect(d.cms).toBe("drupal");
    expect(d.signals.length).toBeGreaterThan(0);
  });
});

describe("switchedSearch", () => {
  it("moves a WordPress site to ?wp= and narrows to mcp-wp", () => {
    expect(switchedSearch("?site=example.org", "wordpress")).toBe(
      "?wp=example.org&tools=mcpify%2Cwp",
    );
  });

  it("keeps ?site= for Drupal and narrows to mcp-drupal", () => {
    expect(switchedSearch("?site=example.org", "drupal")).toBe(
      "?site=example.org&tools=mcpify%2Cdrupal",
    );
  });

  it("leaves only detect_site for a CMS with no adapter, and a connector's own narrowing", () => {
    expect(switchedSearch("?site=example.org", "ghost")).toBe("?site=example.org&tools=mcpify");
    expect(switchedSearch("?site=example.org&tools=wp_search", "wordpress")).toBe(
      "?tools=wp_search&wp=example.org",
    );
    expect(switchedSearch("?title=x", "wordpress")).toBe("?title=x");
  });
});

describe("the worker", () => {
  it("hands a WordPress site to mcp-wp", async () => {
    const got = await names(`?site=${wpBase}`);
    expect(got).toContain("mcpify_detect_site");
    expect(got.some((n) => n.startsWith("wp_search_"))).toBe(true);
    expect(got.some((n) => n.startsWith("drupal_"))).toBe(false);
  });

  it("hands a Drupal site to mcp-drupal", async () => {
    const got = await names(`?site=${drupalBase}`);
    expect(got).toContain("mcpify_detect_site");
    expect(got.some((n) => n.startsWith("drupal_"))).toBe(true);
    expect(got.some((n) => n.startsWith("wp_"))).toBe(false);
  });

  it("offers detect_site and every adapter's generic tools without a site", async () => {
    const got = await names("");
    expect(got).toContain("mcpify_detect_site");
    expect(got.some((n) => n.startsWith("wp_"))).toBe(true);
    expect(got.some((n) => n.startsWith("drupal_"))).toBe(true);
  });

  it("calls the adapter's tool for the site it switched to", async () => {
    const tools = (await mcpify().tools({ search: `?site=${wpBase}` })) as { name: string }[];
    const search = tools.find((t) => t.name.startsWith("wp_search_"))!.name;
    const r = (await mcpify().call(search, {}, { search: `?site=${wpBase}` })) as {
      isError?: boolean;
    };
    expect(r.isError).toBeFalsy();
  });

  it("detect_site says what it found and which tools read it", async () => {
    const r = (await mcpify().call("mcpify_detect_site", { site: drupalBase })) as {
      content: { text: string }[];
    };
    const found = JSON.parse(r.content[0]!.text);
    expect(found.cms).toBe("drupal");
    expect(found.adapter).toContain("mcp-drupal");
  });
});

describe("a site named in the path", () => {
  it("becomes the query parameter the worker reads", () => {
    const moved = siteFromPath(new Request("https://worker.example/https://example.org"), "site");
    expect(new URL(moved!.url).search).toBe("?site=https%3A%2F%2Fexample.org");
    expect(siteFromPath(new Request("https://worker.example/"), "site")).toBeNull();
  });
});
