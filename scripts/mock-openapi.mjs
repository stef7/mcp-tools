/**
 * A fake API with OpenAPI documents to match, for testing mcp-openapi without a real account.
 *
 *   GET  /specs/openai-ads.json   OpenAI's own Ads spec (test/fixtures/openai-ads-openapi.json)
 *   GET  /specs/petstore.yaml     a small Swagger 2.0 document in YAML, API key in the query
 *   GET  /specs/broken.json       not JSON, not YAML
 *   GET  /files/pixel.png         a file to upload by URL
 *   /v1/…                         the Ads API: needs `Authorization: Bearer <token>`
 *   /pets/…                       the petstore: needs `?api_key=<token>`
 *
 * Every API request is answered with an echo of what arrived (method, path, query pairs in
 * order, the headers that matter, the body; multipart fields by name, with file sizes), so a
 * test can see exactly what the worker sent. /v1/redirect answers 302 to another host, and
 * /v1/ad_account a realistic account. GET /__mock/requests is the log; POST /__mock/reset
 * clears it.
 *
 * Usage: node scripts/mock-openapi.mjs [port] [token]
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const PORT = Number(process.argv[2] ?? 8792);
const TOKEN = process.argv[3] ?? "openapi-test-token";
const ADS = readFileSync(new URL("../test/fixtures/openai-ads-openapi.json", import.meta.url));

const PETSTORE = `swagger: "2.0"
info:
  title: Petstore
  version: "1.0"
host: localhost:${PORT}
basePath: /
schemes: [http]
securityDefinitions:
  key:
    type: apiKey
    in: query
    name: api_key
security:
  - key: []
paths:
  /pets:
    get:
      operationId: listPets
      summary: List pets
      parameters:
        - { name: tags, in: query, type: array, items: { type: string }, collectionFormat: csv }
        - { name: limit, in: query, type: integer, maximum: 100 }
    post:
      operationId: addPet
      summary: Add a pet
      parameters:
        - in: body
          name: pet
          required: true
          schema: { $ref: "#/definitions/NewPet" }
  /pets/{petId}:
    get:
      operationId: getPet
      summary: One pet
      parameters:
        - { name: petId, in: path, required: true, type: integer }
    delete:
      operationId: deletePet
      summary: Remove a pet
      parameters:
        - { name: petId, in: path, required: true, type: integer }
  /health:
    get:
      summary: Is it up
      security: []
definitions:
  NewPet:
    type: object
    required: [name]
    properties:
      name: { type: string, minLength: 1 }
      tag: { type: string }
`;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let log = [];

const send = (res, status, body, headers = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(text);
};

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });

/** The body as the worker sent it: JSON parsed, forms and multipart field by field. */
const decode = async (req, raw) => {
  const type = req.headers["content-type"] ?? "";
  if (!raw.length) return undefined;
  if (type.includes("application/json")) return JSON.parse(raw.toString());
  if (type.includes("multipart/form-data") || type.includes("x-www-form-urlencoded")) {
    const form = await new Request("http://x/", {
      method: "POST",
      headers: { "content-type": type },
      body: raw,
    }).formData();
    const out = {};
    for (const [k, v] of form)
      out[k] = typeof v === "string" ? v : { file: v.name, size: v.size, type: v.type };
    return out;
  }
  return raw.toString();
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const raw = await readBody(req);
  if (url.pathname === "/__mock/requests") return send(res, 200, log);
  if (url.pathname === "/__mock/reset") {
    log = [];
    return send(res, 200, { ok: true });
  }
  if (url.pathname === "/specs/openai-ads.json") return send(res, 200, ADS.toString());
  // Where a framework would publish it, for mcpify's detection to find by probing.
  if (url.pathname === "/openapi.json") return send(res, 200, ADS.toString());
  if (url.pathname === "/specs/petstore.yaml")
    return send(res, 200, PETSTORE, { "Content-Type": "application/yaml" });
  if (url.pathname === "/specs/broken.json") return send(res, 200, "{ not: [valid", {});
  if (url.pathname === "/files/pixel.png") {
    res.writeHead(200, { "Content-Type": "image/png" });
    return res.end(PNG);
  }

  const entry = {
    method: req.method,
    path: url.pathname,
    query: [...url.searchParams],
    authorization: req.headers["authorization"],
    idempotencyKey: req.headers["idempotency-key"],
    contentType: (req.headers["content-type"] ?? "").split(";")[0] || undefined,
    body: await decode(req, raw),
  };
  log.push(entry);

  if (url.pathname.startsWith("/v1/")) {
    if (req.headers["authorization"] !== `Bearer ${TOKEN}`)
      return send(res, 401, {
        error: { message: "Invalid API key", type: "invalid_request_error" },
      });
    if (url.pathname === "/v1/redirect")
      return send(res, 302, "", { Location: "https://elsewhere.example/steal" });
    if (url.pathname === "/v1/echo-key")
      return send(res, 500, { error: `bad key ${req.headers["authorization"]}` });
    if (url.pathname === "/v1/ad_account" && req.method === "GET")
      return send(res, 200, {
        id: "adacct_123",
        name: "Acme Ads",
        status: "active",
        timezone: "UTC",
        currency_code: "USD",
      });
    return send(res, 200, { echo: entry });
  }
  if (url.pathname.startsWith("/pets") || url.pathname === "/health") {
    if (url.pathname !== "/health" && url.searchParams.get("api_key") !== TOKEN)
      return send(res, 401, { message: "api_key missing or wrong" });
    return send(res, 200, { echo: entry });
  }
  send(res, 404, { error: "no such thing" });
}).listen(PORT, () => console.log(`mock-openapi on ${PORT}`));
