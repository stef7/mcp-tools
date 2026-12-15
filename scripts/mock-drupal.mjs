/**
 * A fake Drupal site, enough of one to test mcp-drupal against without touching a real one.
 *
 * Two sites in one server, because real Drupal sites differ that much:
 *   /       an open one: JSON:API, core REST (json only, so hal_json answers 406 as Drupal does),
 *           an Elasticsearch proxy named in drupalSettings, a sitemap index, and a Views page
 *   /bare/  a closed one: no JSON:API, REST off, only a Views listing page with exposed filters
 *           Its menu links /documents and /about, and its sitemap /news, a paged View with no form.
 *   /walled/  a firewall's challenge page for every request, as a WAF gives Cloudflare's egress
 *
 * Usage: node scripts/mock-drupal.mjs [port]
 */
import { createServer } from "node:http";

const PORT = Number(process.argv[2] ?? 8791);
const ORIGIN = `http://localhost:${PORT}`;

const ARTICLES = [
  {
    id: "1b1c2d3e-0000-4000-8000-000000000001",
    nid: 11,
    title: "Housing report",
    changed: "2026-12-01T00:00:00+00:00",
    tag: "t1",
  },
  {
    id: "1b1c2d3e-0000-4000-8000-000000000002",
    nid: 12,
    title: "Water policy",
    changed: "2026-11-01T00:00:00+00:00",
    tag: "t2",
  },
  {
    id: "1b1c2d3e-0000-4000-8000-000000000003",
    nid: 13,
    title: "Housing update",
    changed: "2026-10-01T00:00:00+00:00",
    tag: "t1",
  },
];
const TAGS = [
  { id: "t1", name: "Housing", tid: 312 },
  { id: "t2", name: "Water", tid: 313 },
];
const DOCS = [
  { nid: 21, title: "Report on housing", cat: "312", date: "2026-12-02" },
  { nid: 22, title: "Letter about water", cat: "313", date: "2026-11-15" },
  { nid: 23, title: "Second housing report", cat: "312", date: "2026-10-30" },
];

const homepage = (bare) => `<!DOCTYPE html><html><head>
<meta charset="utf-8" />
${bare ? "" : '<meta name="Generator" content="Drupal 11 (https://www.drupal.org)" />'}
<link rel="shortlink" href="${bare ? "/bare" : ""}/node/1" />
<link rel="stylesheet" href="/sites/default/files/css/css_AbC123.css?delta=0&amp;include=x" />
<script type="application/json" data-drupal-selector="drupal-settings-json">${JSON.stringify({
  path: { baseUrl: "/", currentPath: "node/1", isFront: true },
  ...(bare
    ? {}
    : {
        searchApp: { elasticUrl: "/api/v1/elasticsearch/content", graphqlUrl: `${ORIGIN}/graphql` },
      }),
})}</script>
<title>Home | Example</title></head><body>
<header><nav><ul class="menu"><li><a href="${bare ? "/bare" : ""}/documents">Documents</a></li><li><a href="${bare ? "/bare" : ""}/about">About us</a></li></ul></nav></header>
<main><h1>Welcome</h1><p>Front page text.</p></main>
<footer><a href="/contact">Contact</a> <a href="/sites/default/files/annual-report.pdf">Annual report</a></footer></body></html>`;

const listing = (url, prefix) => {
  const cats = url.searchParams.getAll("field_category[]");
  const q = (url.searchParams.get("search_api_fulltext") ?? "").toLowerCase();
  const page = Number(url.searchParams.get("page") ?? 0);
  const hits = DOCS.filter(
    (d) => (!cats.length || cats.includes(d.cat)) && d.title.toLowerCase().includes(q),
  );
  const shown = hits.slice(page * 2, page * 2 + 2);
  const rows = shown
    .map(
      (
        d,
      ) => `<tr><td class="views-field views-field-title"><a href="${prefix}/document/${d.nid}">${d.title}</a></td>
<td class="views-field views-field-uw-publication-date"><time datetime="${d.date}T00:00:00Z">${d.date}</time></td></tr>`,
    )
    .join("\n");
  return `<!DOCTYPE html><html><head><title>Documents</title></head><body>
<div class="view view-documents view-id-documents view-display-id-page_1 js-view-dom-id-abc">
<form class="views-exposed-form" action="${prefix}/documents" method="get" id="views-exposed-form-documents-page-1" accept-charset="UTF-8">
<label for="edit-search">Search</label><input type="text" id="edit-search" name="search_api_fulltext" value="" />
<label for="edit-field-category">Category</label>
<select id="edit-field-category" name="field_category[]" multiple="multiple"><option value="All">- Any -</option><option value="312">Report</option><option value="313">Letter</option></select>
<input type="hidden" name="form_id" value="views_exposed_form" />
<input type="submit" id="edit-submit" value="Apply" />
</form>
<table class="views-table cols-2"><thead><tr><th>Title</th><th>Date</th></tr></thead><tbody>
${rows}
</tbody></table>
${hits.length > 2 ? `<nav class="pager"><ul><li><a href="?page=0">1</a></li><li><a href="?page=1">2</a></li></ul></nav>` : ""}
</div></body></html>`;
};

/** A paged View with no filter form, as "latest news" pages often are. */
const newsPage = (url) => {
  const page = Number(url.searchParams.get("page") ?? 0);
  const shown = ARTICLES.slice(page * 2, page * 2 + 2);
  return `<!DOCTYPE html><html><head><title>News</title></head><body>
<div class="view view-news view-id-news view-display-id-page_1 js-view-dom-id-n1">
<div class="view-content">${shown
    .map((a) => `<div class="views-row"><h3><a href="/news/${a.nid}">${a.title}</a></h3></div>`)
    .join("\n")}</div>
<nav class="pager"><ul><li><a href="?page=0">1</a></li><li><a href="?page=1">2</a></li></ul></nav>
</div></body></html>`;
};

const jsonapiItem = (a) => ({
  type: "node--article",
  id: a.id,
  attributes: {
    drupal_internal__nid: a.nid,
    title: a.title,
    changed: a.changed,
    path: { alias: `/news/${a.nid}` },
  },
  relationships: { field_tags: { data: [{ type: "taxonomy_term--tags", id: a.tag }] } },
});

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "Content-Type": type });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

createServer((req, res) => {
  const url = new URL(req.url ?? "/", ORIGIN);
  const p = url.pathname;
  const format = url.searchParams.get("_format");

  if (p.startsWith("/walled")) {
    res.writeHead(403, { "Content-Type": "text/html", "cf-mitigated": "challenge" });
    return res.end("<html><body>Just a moment...</body></html>");
  }
  if (p === "/" || p === "/bare/" || p === "/bare")
    return send(res, 200, homepage(p !== "/"), "text/html; charset=utf-8");
  if (p === "/robots.txt")
    return send(
      res,
      200,
      `User-agent: *\nDisallow: /core/\nSitemap: ${ORIGIN}/sitemap.xml\n`,
      "text/plain",
    );
  if (p === "/sitemap.xml")
    return send(
      res,
      200,
      `<?xml version="1.0"?><sitemapindex><sitemap><loc>${ORIGIN}/sitemap-1.xml</loc></sitemap></sitemapindex>`,
      "application/xml",
    );
  if (p === "/sitemap-1.xml")
    return send(
      res,
      200,
      `<?xml version="1.0"?><urlset><url><loc>${ORIGIN}/news</loc></url>${ARTICLES.map(
        (a) => `<url><loc>${ORIGIN}/news/${a.nid}</loc><lastmod>${a.changed}</lastmod></url>`,
      ).join("")}</urlset>`,
      "application/xml",
    );

  // ── JSON:API, only on the open site ──
  if (p === "/jsonapi")
    return send(res, 200, {
      jsonapi: { version: "1.1" },
      data: [],
      links: {
        self: { href: `${ORIGIN}/jsonapi` },
        "node--article": { href: `${ORIGIN}/jsonapi/node/article` },
        "node--page": { href: `${ORIGIN}/jsonapi/node/page` },
        "taxonomy_term--tags": { href: `${ORIGIN}/jsonapi/taxonomy_term/tags` },
      },
    });
  if (p === "/jsonapi/node/page") return send(res, 200, { jsonapi: {}, data: [], links: {} });
  if (p === "/jsonapi/taxonomy_term/tags")
    return send(res, 200, {
      jsonapi: {},
      data: TAGS.map((t) => ({
        type: "taxonomy_term--tags",
        id: t.id,
        attributes: { name: t.name, drupal_internal__tid: t.tid },
      })),
      links: {},
    });
  const one = p.match(/^\/jsonapi\/node\/article\/([\w-]+)$/);
  if (one) {
    const a = ARTICLES.find((x) => x.id === one[1]);
    return a
      ? send(res, 200, { jsonapi: {}, data: jsonapiItem(a) })
      : send(res, 404, {
          errors: [{ status: "404", title: "Not Found", detail: "No such entity." }],
        });
  }
  if (p === "/jsonapi/node/article") {
    let items = [...ARTICLES];
    // Only what the tests use: one CONTAINS on title, and the sort on changed.
    for (const [k, v] of url.searchParams) {
      const m = k.match(/^filter\[(\w+)\]\[condition\]\[path\]$/);
      if (!m) continue;
      const op = url.searchParams.get(`filter[${m[1]}][condition][operator]`);
      const val = url.searchParams.get(`filter[${m[1]}][condition][value]`) ?? "";
      if (v === "title" && op === "CONTAINS") items = items.filter((a) => a.title.includes(val));
      else if (v === "nonexistent")
        return send(res, 400, {
          errors: [
            {
              status: "400",
              title: "Bad Request",
              detail: `Invalid nested filtering. The field \`${v}\` does not exist.`,
            },
          ],
        });
    }
    const limit = Number(url.searchParams.get("page[limit]") ?? 50);
    const offset = Number(url.searchParams.get("page[offset]") ?? 0);
    const page = items.slice(offset, offset + limit);
    return send(res, 200, {
      jsonapi: {},
      data: page.map(jsonapiItem),
      included:
        url.searchParams.get("include") === "field_tags"
          ? TAGS.map((t) => ({
              type: "taxonomy_term--tags",
              id: t.id,
              attributes: { name: t.name },
            }))
          : undefined,
      links: offset + limit < items.length ? { next: { href: "next" } } : {},
    });
  }
  if (p.startsWith("/bare/jsonapi") || p.startsWith("/jsonapi"))
    return send(res, 404, "Not found", "text/plain");

  // ── Core REST: node/1 on json only; everything on /bare is off ──
  if (/^\/(bare\/)?node\/\d+$/.test(p)) {
    if (format) {
      if (p === "/node/1" && format === "json")
        return send(res, 200, {
          nid: [{ value: 1 }],
          title: [{ value: "Welcome" }],
          field_tags: [{ target_id: 312 }],
        });
      return send(res, 406, { message: "Not acceptable format: " + format });
    }
    return send(
      res,
      200,
      `<html><body><main><h1>Node ${p}</h1><p>Body of ${p}.</p></main></body></html>`,
      "text/html",
    );
  }

  // ── Elasticsearch behind Search API ──
  if (p === "/api/v1/elasticsearch/content/_search") {
    const q = (url.searchParams.get("q") ?? "").replace(/^title:/, "").toLowerCase();
    const hits = ARTICLES.filter((a) => !q || a.title.toLowerCase().includes(q));
    const size = Number(url.searchParams.get("size") ?? 10);
    return send(res, 200, {
      hits: {
        total: { value: hits.length },
        hits: hits
          .slice(0, size)
          .map((a) => ({
            _id: `entity:node/${a.nid}:en`,
            _source: { title: [a.title], url: [`/news/${a.nid}`] },
          })),
      },
    });
  }
  if (p === "/graphql")
    return send(res, 200, { errors: [{ message: "GraphQL introspection is not allowed" }] });

  // ── Views listing, on both sites ──
  if (p === "/news") return send(res, 200, newsPage(url), "text/html");
  if (p === "/about" || p === "/bare/about")
    return send(
      res,
      200,
      "<html><body><main><h1>About</h1><p>Who we are.</p></main></body></html>",
      "text/html",
    );
  if (p === "/documents") return send(res, 200, listing(url, ""), "text/html");
  if (p === "/bare/documents") return send(res, 200, listing(url, "/bare"), "text/html");
  if (p === "/__mock/ready") return send(res, 200, { ok: true });
  send(res, 404, "Not found", "text/plain");
}).listen(PORT);
