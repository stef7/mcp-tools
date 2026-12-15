/**
 * mcp-drupal and core/drupal.ts against the fake Drupal in scripts/mock-drupal.mjs.
 *
 * The mock holds two sites because real ones differ that much: an open one (JSON:API, REST on
 * json only, an Elasticsearch proxy named in drupalSettings, a sitemap index) and a bare one
 * whose only way in is a Views listing page with exposed filters.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, inject, it } from "vitest";
import Worker from "../workers/mcp-drupal/src/index";
import {
  discoverDrupal,
  drupalSettings,
  exposedForms,
  fingerprint,
  flattenRest,
  jsonApiUrl,
  listingCandidates,
  listingUrl,
  pagedViews,
  parseSitemap,
  settingsEndpoints,
  siteBase,
  viewRows,
} from "../core/drupal";

const base = inject("drupalBase");
const bare = `${base}/bare`;

type Spec = { name: string; inputSchema: { required?: string[]; properties?: object } };

const drupal = () => new Worker(createExecutionContext(), env);
const tools = (search: string) => drupal().tools({ search }) as Promise<Spec[]>;
const call = async (search: string, name: string, args: unknown = {}) => {
  const r = (await drupal().call(name, args, { search })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  const text = r.content[0]!.text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
};
const site = (s: string, more = "") => `?site=${encodeURIComponent(s)}${more}`;

describe("core/drupal parsers", () => {
  it("normalises a site address, keeping its path", () => {
    expect(siteBase("example.org")).toBe("https://example.org");
    expect(siteBase("https://example.org/en/")).toBe("https://example.org/en");
  });

  it("recognises Drupal by meta, settings, shortlink and assets, and reads the version", () => {
    const html =
      '<meta name="Generator" content="Drupal 11 (https://www.drupal.org)" />' +
      '<link rel="shortlink" href="/node/7" />' +
      '<script type="application/json" data-drupal-selector="drupal-settings-json">{}</script>';
    const fp = fingerprint(html, new Headers({ "X-Drupal-Cache": "HIT" }));
    expect(fp).toMatchObject({ drupal: true, version: 11 });
    expect(fp.signals).toEqual(
      expect.arrayContaining([
        "Generator meta",
        "drupalSettings",
        "node shortlink",
        "X-Drupal cache header",
      ]),
    );
    expect(fingerprint("<html><body>WordPress</body></html>").drupal).toBe(false);
  });

  it("finds API endpoints that drupalSettings names", () => {
    const s = drupalSettings(
      '<script type="application/json" data-drupal-selector="drupal-settings-json">' +
        '{"x":{"elasticUrl":"/api/v1/elasticsearch/prod","graphqlUrl":"https://example.org/graphql","logo":"/logo.png"}}' +
        "</script>",
    );
    expect(settingsEndpoints(s, "https://example.org")).toEqual([
      { kind: "elasticsearch", url: "https://example.org/api/v1/elasticsearch/prod" },
      { kind: "graphql", url: "https://example.org/graphql" },
    ]);
  });

  it("spells JSON:API queries as Drupal expects, capping the page at 50", () => {
    const u = new URL(
      jsonApiUrl("https://example.org/jsonapi/node/article", "node--article", {
        filters: [{ path: "field_tags.name", operator: "IN", value: ["a", "b"] }],
        sort: "-changed",
        fields: ["title"],
        page: 3,
        limit: 500,
      }),
    );
    expect(u.searchParams.get("filter[f0][condition][path]")).toBe("field_tags.name");
    expect(u.searchParams.getAll("filter[f0][condition][value][]")).toEqual(["a", "b"]);
    expect(u.searchParams.get("fields[node--article]")).toBe("title");
    expect(u.searchParams.get("page[limit]")).toBe("50");
    expect(u.searchParams.get("page[offset]")).toBe("100");
  });

  it("flattens REST output, json and hal_json alike", () => {
    expect(
      flattenRest({ nid: [{ value: 5 }], field_tags: [{ target_id: 1 }, { target_id: 2 }] }),
    ).toEqual({ nid: 5, field_tags: [1, 2] });
    expect(
      flattenRest({
        _links: {
          self: { href: "x" },
          "https://example.org/rest/relation/node/document/field_subject": [{ href: "/t/9" }],
        },
        title: [{ value: "T" }],
      }),
    ).toEqual({ field_subject: "/t/9", title: "T" });
  });

  it("reads a sitemap index and a urlset", () => {
    expect(
      parseSitemap("<sitemapindex><sitemap><loc>a</loc></sitemap></sitemapindex>").sitemaps,
    ).toEqual([{ loc: "a", lastmod: null }]);
    expect(
      parseSitemap("<urlset><url><loc>b&amp;c</loc><lastmod>2026</lastmod></url></urlset>").urls,
    ).toEqual([{ loc: "b&c", lastmod: "2026" }]);
  });

  it("reads exposed filter forms and table rows from a Views page", async () => {
    const html = await (await fetch(`${bare}/documents`)).text();
    const [form] = exposedForms(html, `${bare}/documents`);
    expect(form).toMatchObject({
      view: "documents",
      display: "page_1",
      action: `${bare}/documents`,
    });
    expect(form!.filters.map((f) => f.name)).toEqual(["search_api_fulltext", "field_category[]"]);
    expect(form!.filters[1]!.options).toEqual([
      { value: "312", label: "Report" },
      { value: "313", label: "Letter" },
    ]);
    const rows = viewRows(html, `${bare}/documents`);
    expect(rows[0]).toMatchObject({ title: "Report on housing", link: `${bare}/document/21` });
    expect(rows[0]!.fields["uw-publication-date"]).toBe("2026-12-02");
  });

  it("builds listing URLs with Drupal's 0-based page", () => {
    const u = new URL(listingUrl("https://example.org/docs", { "f[]": ["1", "2"] }, 2));
    expect(u.searchParams.getAll("f[]")).toEqual(["1", "2"]);
    expect(u.searchParams.get("page")).toBe("1");
  });
});

describe("discovery", () => {
  it("finds every route on the open site", async () => {
    const s = await discoverDrupal(base);
    expect(s.fingerprint).toMatchObject({ drupal: true, version: 11 });
    expect(s.homeNid).toBe(1);
    expect(Object.keys(s.jsonapi!.resources)).toEqual([
      "node--article",
      "node--page",
      "taxonomy_term--tags",
    ]);
    expect(s.rest).toEqual({ json: 200, hal_json: 406, xml: 406 });
    expect(s.search).toEqual([`${base}/api/v1/elasticsearch/content/_search`]);
    expect(s.endpoints.map((e) => e.kind)).toEqual(["elasticsearch", "graphql"]);
    expect(s.sitemaps).toEqual([`${base}/sitemap.xml`]);
  });

  it("falls back to listing pages on a site with no API", async () => {
    const s = await discoverDrupal(bare, { listingPages: ["/bare/documents"] });
    expect(s.jsonapi).toBeNull();
    expect(s.rest).toEqual({ json: 406, hal_json: 406, xml: 406 });
    expect(s.listings.map((l) => l.page)).toEqual([`${bare}/documents`]);
  });
});

describe("generic mode", () => {
  it("lists a fixed set of read-only tools that each take a site", async () => {
    const list = await tools("");
    expect(list.map((t) => t.name)).toEqual([
      "drupal_discover_site",
      "drupal_search",
      "drupal_get",
      "drupal_list_terms",
      "drupal_search_listing",
      "drupal_search_index",
      "drupal_sitemap",
    ]);
    expect(list.every((t) => t.inputSchema.required?.includes("site"))).toBe(true);
  });

  it("searches JSON:API by title, newest first, with paging", async () => {
    const out = await call("", "drupal_search", {
      site: base,
      type: "article",
      title: "Housing",
      limit: 1,
    });
    expect(out.type).toBe("node--article");
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      title: "Housing report",
      field_tags: ["taxonomy_term--tags:t1"],
    });
    expect(out.more).toBe("Call again with page=2.");
  });

  it("passes the site's own error back when a filter is wrong", async () => {
    await expect(
      call("", "drupal_search", {
        site: base,
        type: "article",
        filters: [{ path: "nonexistent", value: 1 }],
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it("gets one item by UUID, by REST, and as page text", async () => {
    const byUuid = await call("", "drupal_get", {
      site: base,
      ref: "1b1c2d3e-0000-4000-8000-000000000002",
    });
    expect(byUuid).toMatchObject({ route: "jsonapi", item: { title: "Water policy" } });
    expect(await call("", "drupal_get", { site: base, ref: "1" })).toMatchObject({
      route: "rest (json)",
      item: { nid: 1, title: "Welcome", field_tags: 312 },
    });
    expect(await call("", "drupal_get", { site: bare, ref: "/bare/node/2" })).toMatchObject({
      route: "html",
      title: "Node /bare/node/2",
    });
  });

  it("lists terms from JSON:API, and from a listing's options where there is no API", async () => {
    const tags = await call("", "drupal_list_terms", { site: base, vocabulary: "tags" });
    expect(tags.terms.map((t: { name: string }) => t.name)).toEqual(["Housing", "Water"]);
    const cats = await call("", "drupal_list_terms", {
      site: bare,
      vocabulary: "category",
      listings: ["/bare/documents"],
    });
    expect(cats.terms).toEqual([
      { id: "312", name: "Report" },
      { id: "313", name: "Letter" },
    ]);
  });

  it("searches a listing page by option label, and pages through it", async () => {
    const out = await call("", "drupal_search_listing", {
      site: bare,
      listing: "/bare/documents",
      filters: { field_category: "Report" },
    });
    expect(out.rows.map((r: { title: string }) => r.title)).toEqual([
      "Report on housing",
      "Second housing report",
    ]);
    const all = await call("", "drupal_search_listing", {
      site: bare,
      listing: "/bare/documents",
      page: 2,
    });
    expect(all.rows.map((r: { title: string }) => r.title)).toEqual(["Second housing report"]);
  });

  it("searches the open Elasticsearch index", async () => {
    const out = await call("", "drupal_search_index", { site: base, query: "title:water" });
    expect(out.total).toBe(1);
    expect(out.hits[0]).toMatchObject({ id: "entity:node/12:en", title: "Water policy" });
  });

  it("lists sitemap URLs changed since a date, through the index", async () => {
    const out = await call("", "drupal_sitemap", { site: base, since: "2026-11-01" });
    expect(out.urls.map((u: { loc: string }) => u.loc)).toEqual([
      `${base}/news/11`,
      `${base}/news/12`,
    ]);
  });

  it("says plainly when a route is missing", async () => {
    await expect(call("", "drupal_search", { site: bare, type: "article" })).rejects.toThrow(
      /no open JSON:API/,
    );
  });
});

describe("site mode", () => {
  it("generates tools from what the open site exposes", async () => {
    const names = (await tools(site(base))).map((t) => t.name);
    expect(names).toEqual([
      "drupal_discover_site",
      "drupal_get",
      "drupal_search_article",
      "drupal_search_page",
      "drupal_list_terms",
      "drupal_search_documents",
      "drupal_browse_news",
      "drupal_search_index",
      "drupal_sitemap",
    ]);
    const search = (await tools(site(base))).find((t) => t.name === "drupal_search_article")!;
    expect(search.inputSchema.required ?? []).not.toContain("site");
  });

  it("names the fields it sampled in each search tool", async () => {
    const list = (await drupal().tools({ search: site(base) })) as {
      name: string;
      description: string;
    }[];
    expect(list.find((t) => t.name === "drupal_search_article")!.description).toContain(
      "title, changed",
    );
  });

  it("turns a bare site's listing page into a search tool with its filters", async () => {
    const list = await tools(site(bare, "&listings=/bare/documents"));
    expect(list.map((t) => t.name)).toEqual([
      "drupal_discover_site",
      "drupal_get",
      "drupal_list_terms",
      "drupal_search_documents",
      "drupal_sitemap",
    ]);
    const docs = list.find((t) => t.name === "drupal_search_documents")!;
    expect(Object.keys(docs.inputSchema.properties!)).toEqual([
      "search_api_fulltext",
      "field_category",
      "page",
    ]);
    const out = await call(site(bare, "&listings=/bare/documents"), "drupal_search_documents", {
      search_api_fulltext: "water",
    });
    expect(out.rows.map((r: { title: string }) => r.title)).toEqual(["Letter about water"]);
  });
});

describe("forms a theme renders twice", () => {
  it("are read once", () => {
    const form = (n: number) =>
      `<form action="/docs" id="views-exposed-form-docs-block-1--${n}"><input type="text" name="q" /></form>`;
    expect(exposedForms(form(5) + form(8), "https://example.org/docs")).toHaveLength(1);
  });
});

describe("fetching through mcp-fetch", () => {
  const walled = `${base.replace("localhost", "127.0.0.1")}/walled`;

  /** mcp-fetch's egress as a stub: logs each call and fetches the open site in its place. */
  const behindEgress = () => {
    const calls: { url: string; via?: string[] }[] = [];
    const FETCH = {
      egress: async (url: string, opts: { via?: string[] }) => {
        calls.push({ url, via: opts.via });
        return fetch(url.replace("/walled", ""));
      },
    };
    const worker = new Worker(createExecutionContext(), { ...env, FETCH } as unknown as Env);
    return { calls, worker };
  };

  it("sends every request through mcp-fetch's egress: plain, then the Unblocker", async () => {
    const { calls, worker } = behindEgress();
    const r = (await worker.call("drupal_discover_site", { site: walled })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(r.isError).toBeFalsy();
    const found = JSON.parse(r.content[0]!.text);
    expect(found.drupal).toBe(true);
    expect(found.jsonapi).toBeTruthy();
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((c) => c.via?.join() === "plain,unblocker-proxy")).toBe(true);
  });
});

describe("finding listing pages nobody named", () => {
  it("ranks menu and sitemap links, keeps to the site's own path, and skips files and items", () => {
    const html = `<header><nav><a href="/lib/about">About</a><a href="/lib/publications">Publications</a></nav></header>
<main><a href="/lib/node/4">An item</a><a href="/lib/files/a.pdf">PDF</a><a href="/elsewhere/news">Not ours</a>
<a href="https://other.example/news">Other site</a></main>`;
    const settings = {
      views: { ajaxViews: { x: { view_name: "events", view_path: "/lib/events" } } },
    };
    const sitemap = ["https://example.org/lib/news", "https://example.org/lib/some-page"];
    const found = listingCandidates(html, "https://example.org/lib", sitemap, settings);
    expect(found.map((c) => c.url.replace("https://example.org", ""))).toEqual([
      "/lib/events",
      "/lib/publications",
      "/lib/news",
      "/lib/about",
    ]);
    expect(found.find((c) => c.url.endsWith("/publications"))!.from).toEqual(["menu", "homepage"]);
  });

  it("reads a paged View with no form as something to browse", () => {
    const html = `<div class="view view-id-news view-display-id-page_1"><div class="views-row">A</div>
<nav class="pager"><a href="?page=1">2</a></nav></div>`;
    expect(pagedViews(html, "https://example.org/news")).toEqual([
      {
        id: "view-news-page_1",
        view: "news",
        display: "page_1",
        action: "https://example.org/news",
        filters: [],
      },
    ]);
    expect(pagedViews(html.replace("pager", "x"), "https://example.org/news")).toEqual([]);
  });

  it("finds the bare site's listing from its menu alone", async () => {
    const list = await tools(site(bare));
    expect(list.map((t) => t.name)).toContain("drupal_search_documents");
    const out = await call(site(bare), "drupal_discover_site");
    expect(out.listings[0].found_in).toEqual(["menu", "homepage"]);
  });

  it("pages through a listing found in the sitemap", async () => {
    const out = await call(site(base), "drupal_browse_news", { page: 2 });
    expect(out.rows.length).toBeGreaterThan(0);
    expect(out.url).toContain("page=1");
  });
});
