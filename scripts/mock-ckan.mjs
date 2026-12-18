/**
 * A fake CKAN portal, laid out as data.gov.au is: a front page at / that is not CKAN itself
 * but links into the catalogue, and the catalogue with its Action API under /data/.
 *
 *   /                                   a front page whose links go to /data/dataset/…
 *   /data/                              the catalogue's own home page
 *   /data/api/3/action/package_search   one dataset with one datastore resource
 *   /data/api/3/action/datastore_search rows of that resource; `filters` is JSON, as on CKAN
 *   /data/api/3/action/datastore_search_sql  answers any SELECT with every row
 *   /__mock/requests                    what was asked, method and query included
 *
 * Every answer is {success, result}, and a failure is HTTP 200 with success: false, as CKAN does.
 *
 * Usage: node scripts/mock-ckan.mjs [port]
 */
import { createServer } from "node:http";

const PORT = Number(process.argv[2] ?? 8790);
const RESOURCE = "6a7b8c9d-0000-4000-8000-00000000c4a1";
const FIELDS = [
  { id: "_id", type: "int" },
  { id: "Name", type: "text" },
  { id: "State", type: "text" },
];
const ROWS = [
  { _id: 1, Name: "Alpha Trust", State: "VIC" },
  { _id: 2, Name: "Beta Fund", State: "NSW" },
  { _id: 3, Name: "Gamma Society", State: "VIC" },
];
let log = [];

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "Content-Type": type });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const ok = (res, result) => send(res, 200, { success: true, result });
const fail = (res, message) =>
  send(res, 200, { success: false, error: { __type: "Validation Error", message } });

const action = (name, q, res) => {
  if (name === "package_search")
    return ok(res, {
      count: 1,
      results:
        q.get("rows") === "0"
          ? []
          : [
              {
                title: "Register of trusts",
                name: "register-of-trusts",
                resources: [
                  { id: RESOURCE, name: "Register", format: "CSV", datastore_active: true },
                ],
              },
            ],
    });
  if (name === "datastore_search") {
    if (q.get("resource_id") !== RESOURCE) return fail(res, "Resource not found");
    let filters = {};
    try {
      filters = JSON.parse(q.get("filters") ?? "{}");
    } catch {
      return fail(res, "filters is not JSON");
    }
    const rows = ROWS.filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
    const limit = Number(q.get("limit") ?? 100);
    return ok(res, { fields: FIELDS, total: rows.length, records: rows.slice(0, limit) });
  }
  if (name === "datastore_search_sql") {
    if (!/^\s*select\b/i.test(q.get("sql") ?? "")) return fail(res, "Only SELECT");
    return ok(res, { fields: FIELDS, records: ROWS });
  }
  return send(res, 400, { success: false, error: { message: `Unknown action ${name}` } });
};

createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname === "/__mock/requests") return send(res, 200, log);
  log.push({
    method: req.method,
    path: url.pathname,
    query: [...url.searchParams],
    authorization: req.headers.authorization ?? null,
  });
  if (url.pathname === "/")
    return send(
      res,
      200,
      '<html><head><title>Open data</title></head><body><form class="ckan-search-form"></form>' +
        '<a href="/data/dataset/register-of-trusts">Register of trusts</a></body></html>',
      "text/html",
    );
  if (url.pathname === "/data/" || url.pathname === "/data")
    return send(res, 200, "<html><body>Datasets</body></html>", "text/html");
  const m = url.pathname.match(/^\/data\/api\/3\/action\/([a-z_]+)$/);
  if (m) return action(m[1], url.searchParams, res);
  send(res, 404, "Not found", "text/plain");
}).listen(PORT);
