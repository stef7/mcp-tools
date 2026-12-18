/**
 * mcp-mcpify and core/cms.ts: detecting what a site is, and handing the connector to the worker
 * that reads it. The adapters are the real workers (mcp-wp, mcp-drupal, mcp-openapi,
 * mcp-fetch), against the fake sites in scripts/, bound here as they are on Cloudflare.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, inject, it } from "vitest";
import Mcpify from "../workers/mcp-mcpify/src/index";
import WpWorker from "../workers/mcp-wp/src/index";
import DrupalWorker from "../workers/mcp-drupal/src/index";
import OpenApiWorker from "../workers/mcp-openapi/src/index";
import FetchWorker from "../workers/mcp-fetch/src/index";
import DataGovAuWorker from "../workers/mcp-data-gov-au/src/index";
import { actionUrl, ckanCandidates, ckanSignals } from "../core/ckan";
import { cmsOf, detectSite, isSpec, knownHost, serviceDesc, switchedSearch } from "../core/cms";
import { plainFetch } from "../core/net";
import { siteFromPath } from "../core/mcp";

const wpBase = inject("mockBase");
const drupalBase = inject("drupalBase");
const openapiBase = inject("openapiBase");
const ckanBase = inject("ckanBase");

const mcpify = () => {
  const ctx = createExecutionContext();
  return new Mcpify(ctx, {
    ...env,
    WP: new WpWorker(ctx, env),
    DRUPAL: new DrupalWorker(ctx, env),
    OPENAPI: new OpenApiWorker(ctx, env),
    FETCH: new FetchWorker(ctx, env),
    DATA_GOV_AU: new DataGovAuWorker(ctx, { ...env, FETCH: undefined } as unknown as Env),
  } as unknown as Env);
};
const names = async (search: string) =>
  ((await mcpify().tools({ search })) as { name: string }[]).map((t) => t.name);

describe("cmsOf, from a homepage", () => {
  it("knows WordPress by its REST API link, assets or generator", () => {
    expect(cmsOf('<link rel="https://api.w.org/" href="/wp-json/">').kind).toBe("wordpress");
    expect(cmsOf('<img src="/wp-content/uploads/a.jpg">').kind).toBe("wordpress");
    const linked = new Headers({
      link: '<https://example.org/wp-json/>; rel="https://api.w.org/"',
    });
    expect(cmsOf("", linked)).toEqual({ kind: "wordpress", signals: ["REST API Link header"] });
  });

  it("knows Drupal by core/drupal.ts's fingerprint", () => {
    expect(cmsOf('<meta name="generator" content="Drupal 11 (https://www.drupal.org)">').kind).toBe(
      "drupal",
    );
  });

  it("knows Ghost by its generator or Portal", () => {
    expect(cmsOf('<meta name="generator" content="Ghost 6.0">').kind).toBe("ghost");
    expect(cmsOf('<script src="https://cdn.example.org/ghost-portal.min.js">').kind).toBe("ghost");
  });

  it("names nothing when nothing gives it away", () => {
    expect(cmsOf("<html><body>Hello</body></html>")).toEqual({ kind: null, signals: [] });
  });
});

describe("isSpec and serviceDesc", () => {
  it("knows an OpenAPI or Swagger document, JSON or YAML, by its version key", () => {
    expect(isSpec('{"openapi":"3.1.0","info":{}}')).toBe(true);
    expect(isSpec('{\n  "swagger": "2.0"\n}')).toBe(true);
    expect(isSpec("openapi: 3.0.3\ninfo:\n  title: x")).toBe(true);
    expect(isSpec("<html>openapi: 3</html>")).toBe(false);
    expect(isSpec('{"name":"openapi"}')).toBe(false);
  });

  it("reads an RFC 8631 service-desc link, resolved against the site", () => {
    const h = new Headers({ link: '</api/openapi.json>; rel="service-desc"' });
    expect(serviceDesc(h, "https://example.org")).toBe("https://example.org/api/openapi.json");
    expect(serviceDesc(new Headers(), "https://example.org")).toBeNull();
  });
});

describe("core/ckan.ts", () => {
  const front =
    '<form class="ckan-search-form"></form><a href="/data/dataset/acnc-register">ACNC</a>' +
    '<a href="https://elsewhere.example/dataset/x">x</a>';

  it("sees a portal in its markup and its links into the catalogue", () => {
    expect(ckanSignals(front)).toEqual(["CKAN markup", "Dataset links"]);
    expect(ckanSignals("<p>Hello</p>")).toEqual([]);
  });

  it("roots the catalogue where the links say, on this site only", () => {
    expect(ckanCandidates("https://example.org", front)).toEqual([
      "https://example.org",
      "https://example.org/data",
    ]);
  });

  it("puts parameters in the query string, objects as JSON", () => {
    expect(actionUrl("https://example.org/data/", "datastore_search", { filters: { a: 1 } })).toBe(
      "https://example.org/data/api/3/action/datastore_search?filters=%7B%22a%22%3A1%7D",
    );
  });
});

describe("detectSite, against a site", () => {
  it("finds a CKAN portal behind a front page that links into it", async () => {
    const d = await detectSite(ckanBase, plainFetch);
    expect(d).toMatchObject({ kind: "ckan", api: `${ckanBase}/data` });
  });

  it("takes a catalogue root given directly", async () => {
    const d = await detectSite(`${ckanBase}/data`, plainFetch);
    expect(d).toMatchObject({ kind: "ckan", api: `${ckanBase}/data` });
  });

  it("takes an address that is itself an OpenAPI document", async () => {
    const d = await detectSite(`${openapiBase}/specs/petstore.yaml`, plainFetch);
    expect(d).toMatchObject({ kind: "openapi", spec: `${openapiBase}/specs/petstore.yaml` });
  });

  it("finds an OpenAPI document where frameworks publish it", async () => {
    const d = await detectSite(openapiBase, plainFetch);
    expect(d).toMatchObject({ kind: "openapi", spec: `${openapiBase}/openapi.json` });
  });

  it("asks /wp-json/ when the homepage says nothing", async () => {
    const d = await detectSite(wpBase, plainFetch);
    expect(d.kind).toBe("wordpress");
    expect(d.signals).toEqual(["/wp-json/ index"]);
  });

  it("reads Drupal off its homepage", async () => {
    const d = await detectSite(drupalBase, plainFetch);
    expect(d.kind).toBe("drupal");
    expect(d.signals.length).toBeGreaterThan(0);
  });
});

describe("switchedSearch", () => {
  it("moves a WordPress site to ?wp= and narrows to mcp-wp", () => {
    expect(switchedSearch("?site=example.org", { kind: "wordpress" })).toBe(
      "?wp=example.org&tools=mcpify%2Cwp",
    );
  });

  it("keeps ?site= for Drupal and narrows to mcp-drupal", () => {
    expect(switchedSearch("?site=example.org", { kind: "drupal" })).toBe(
      "?site=example.org&tools=mcpify%2Cdrupal",
    );
  });

  it("hands an API to mcp-openapi with its document", () => {
    expect(
      switchedSearch("?site=example.org", { kind: "openapi", spec: "https://example.org/o.json" }),
    ).toBe("?site=example.org&spec=https%3A%2F%2Fexample.org%2Fo.json&tools=mcpify%2Copenapi");
  });

  it("hands a CKAN portal to mcp-data-gov-au as ?ckan=", () => {
    expect(
      switchedSearch("?site=example.org", { kind: "ckan", api: "https://example.org/data" }),
    ).toBe("?ckan=https%3A%2F%2Fexample.org%2Fdata&tools=mcpify%2Cdata_gov_au");
  });

  it("falls back to fetch and archives, and keeps a connector's own narrowing", () => {
    expect(switchedSearch("?site=example.org", { kind: "ghost" })).toBe(
      "?site=example.org&tools=mcpify%2Cfetch%2Carchives",
    );
    expect(switchedSearch("?site=example.org", null)).toBe(
      "?site=example.org&tools=mcpify%2Cfetch%2Carchives",
    );
    expect(switchedSearch("?site=example.org&tools=wp_search", { kind: "wordpress" })).toBe(
      "?tools=wp_search&wp=example.org",
    );
  });

  it("narrows to the workers that read any site when none is named", () => {
    expect(switchedSearch("?title=x", null)).toBe(
      "?title=x&tools=mcpify%2Cwp%2Cdrupal%2Copenapi%2Cfetch%2Carchives",
    );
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

  it("hands an API to mcp-openapi, one tool per operation", async () => {
    const got = await names(`?site=${openapiBase}`);
    expect(got).toContain("mcpify_detect_site");
    expect(got.some((n) => n.startsWith("openapi_"))).toBe(true);
    expect(got.some((n) => n.startsWith("wp_") || n.startsWith("fetch_"))).toBe(false);
  });

  it("hands a CKAN portal to mcp-data-gov-au, whose tools then read it", async () => {
    const got = await names(`?site=${ckanBase}`);
    expect(got).toContain("data_gov_au_package_search");
    expect(got.some((n) => n.startsWith("fetch_") || n.startsWith("wp_"))).toBe(false);
    const r = (await mcpify().call(
      "data_gov_au_package_search",
      { q: "trusts" },
      { search: `?site=${ckanBase}` },
    )) as { content: { text: string }[] };
    expect(r.content[0]!.text).toContain("Register of trusts");
  });

  it("offers the fetch tools for a site nothing here reads", async () => {
    const got = await names(`?site=${openapiBase}/specs/broken.json`);
    expect(got).toContain("mcpify_detect_site");
    expect(got.some((n) => n.startsWith("fetch_"))).toBe(true);
    expect(got.some((n) => n.startsWith("openapi_"))).toBe(false);
  });

  it("offers detect_site and the generic tools of the any-site workers without a site", async () => {
    const got = await names("");
    expect(got).toContain("mcpify_detect_site");
    for (const p of ["wp_", "drupal_", "openapi_", "fetch_"])
      expect(got.some((n) => n.startsWith(p))).toBe(true);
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
    expect(found.kind).toBe("drupal");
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
