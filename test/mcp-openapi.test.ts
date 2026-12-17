/**
 * mcp-openapi against OpenAI's real Ads spec (test/fixtures/openai-ads-openapi.json) and a small
 * Swagger 2.0 YAML petstore, both served by scripts/mock-openapi.mjs, which also stands in for
 * the APIs and echoes back exactly what arrived.
 *
 * What is pinned down: every operation becomes a tool with a sensible name and a usable schema;
 * a call sends what the spec says, where the spec says, with the key attached as the spec says;
 * and nothing that should be refused leaves the worker (the mock's log is the witness). What the
 * mock cannot prove is that OpenAI's API still behaves as its spec describes.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import Worker, { fromPath } from "../workers/mcp-openapi/src/index";
import { forgetSpecs, parseSpec } from "../workers/mcp-openapi/src/apis";
import { argName, opNames } from "../workers/mcp-openapi/src/tools";
import { explain, scrubber, send } from "../workers/mcp-openapi/src/http";
import { buildIndex, checkCall, type Index } from "../core/openapi";
import { BROWSER_UA } from "../core/web";
import adsSpec from "./fixtures/openai-ads-openapi.json";

const base = inject("openapiBase");
const TOKEN = inject("openapiToken");
const ADS = `${base}/specs/openai-ads.json`;
const PETS = `${base}/specs/petstore.yaml`;
/** A connector for the Ads spec, pointed at the mock rather than api.ads.openai.com. */
const ads = `?spec=${encodeURIComponent(ADS)}&server=${encodeURIComponent(`${base}/v1`)}&arrays=brackets`;

type Spec = {
  name: string;
  description: string;
  annotations: Record<string, boolean>;
  inputSchema: { required?: string[]; properties: Record<string, Record<string, unknown>> };
};
type Res = { content: { text: string }[]; isError?: boolean };
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Logged = {
  method: string;
  path: string;
  query: [string, string][];
  authorization?: string;
  userAgent?: string;
  idempotencyKey?: string;
  contentType?: string;
  body?: Json;
};

const vars = env as unknown as Record<string, unknown>;
const worker = () => new Worker(createExecutionContext(), env);
/** Who Cloudflare Access says is signed in; the toolkit forwards it over RPC like this. */
const EMAIL = "me@example.com";
const tools = (search: string, headers: Record<string, string> = {}) =>
  worker().tools({ search, headers, email: EMAIL }) as Promise<Spec[]>;
const call = (
  search: string,
  name: string,
  args: Json = {},
  headers: Record<string, string> = {},
) => worker().call(name, args, { search, headers, email: EMAIL }) as Promise<Res>;
const withKey = { "x-auth-token": TOKEN };
const ok = async (search: string, name: string, args: Json = {}, headers = withKey) => {
  const r = await call(search, name, args, headers);
  expect(r.isError, `${name}: ${r.content[0]?.text}`).toBeFalsy();
  return JSON.parse(r.content[0]!.text) as Json;
};
const fails = async (search: string, name: string, args: Json = {}, headers = withKey) => {
  const r = await call(search, name, args, headers);
  expect(r.isError, `${name} should have failed: ${r.content[0]?.text}`).toBe(true);
  return r.content[0]!.text;
};
const requests = async () => (await (await fetch(`${base}/__mock/requests`)).json()) as Logged[];
const last = async () => (await requests()).at(-1)!;

beforeEach(async () => {
  delete vars["OPENAPI_KEYS"];
  delete vars["OPENAPI_PRESETS"];
  delete vars["ADS_KEY"];
  forgetSpecs();
  await fetch(`${base}/__mock/reset`, { method: "POST" });
});

describe("reading specs", () => {
  it("indexes OpenAI's Ads spec: every operation, its server and its bearer scheme", () => {
    const ix = buildIndex(adsSpec, { source: "https://developers.openai.com/ads/openapi.json" });
    if ("problem" in ix) throw new Error(ix.problem);
    expect(ix.ops.length).toBe(89);
    expect(ix.server).toBe("https://api.ads.openai.com/v1");
    expect(ix.schemes["ApiKeyAuth"]).toEqual({ kind: "bearer" });
    const upload = ix.ops.find((o) => o.path === "/upload")!;
    expect(upload.body?.kind).toBe("json"); // JSON preferred where multipart is also offered
    expect(ix.ops.find((o) => o.path === "/uploads")!.body?.kind).toBe("multipart");
  });

  it("reads YAML and Swagger 2.0: host and basePath, body parameters, definitions", async () => {
    const text = await (await fetch(PETS)).text();
    const ix = buildIndex(parseSpec(text), { source: PETS });
    if ("problem" in ix) throw new Error(ix.problem);
    expect(ix.server).toBe(base);
    expect(ix.schemes["key"]).toEqual({ kind: "apiKey", in: "query", name: "api_key" });
    const add = ix.ops.find((o) => o.operationId === "addPet")!;
    expect(add.body).toMatchObject({ kind: "json", required: true });
    expect(ix.ops.find((o) => o.path === "/health")!.security).toEqual([]);
  });

  it("says what is wrong with a document rather than throwing", () => {
    expect(buildIndex("nope")).toEqual({ problem: "The spec is not an object." });
    expect(buildIndex({ openapi: "3.1.0", paths: {} })).toEqual({
      problem: "The spec has no paths.",
    });
    const dangling = {
      openapi: "3.0.0",
      servers: [{ url: "https://x" }],
      paths: { "/a": { get: { parameters: [{ $ref: "#/nope" }] } } },
    };
    expect((buildIndex(dangling) as { problem: string }).problem).toContain("nothing at #/nope");
  });

  it("resolves relative servers against the spec's URL, with variables at their defaults", () => {
    const doc = (url: string, variables?: object) => ({
      openapi: "3.0.0",
      servers: [{ url, ...(variables ? { variables } : {}) }],
      paths: { "/a": { get: {} } },
    });
    const at = (d: object) =>
      (buildIndex(d, { source: "https://api.example.com/docs/spec.json" }) as Index).server;
    expect(at(doc("/v2"))).toBe("https://api.example.com/v2");
    expect(at(doc("https://{region}.example.com/", { region: { default: "au" } }))).toBe(
      "https://au.example.com",
    );
  });

  it("writes arrays and objects into the query as the API wants them", () => {
    const ix = buildIndex(adsSpec) as Index;
    const op = ix.ops.find((o) => o.path === "/campaigns/{campaign_id}/insights")!;
    const filter = { field: "campaign.id", operator: "IN", value: ["cmpn_1"] };
    const given = {
      pathParams: { campaign_id: "cmpn_1" },
      query: { fields: ["campaign.spend"], filters: [filter] },
    };
    const brackets = checkCall(ix, { op, fromPath: {} }, given, { arrays: "brackets" });
    expect(brackets.errors).toEqual([]);
    expect(brackets.target).toBe(
      "/campaigns/cmpn_1/insights?fields%5B%5D=campaign.spend&filters%5B%5D=" +
        encodeURIComponent(JSON.stringify(filter)),
    );
    const repeat = checkCall(ix, { op, fromPath: {} }, given);
    expect(repeat.target).toContain("fields=campaign.spend&filters=");
  });
});

describe("naming", () => {
  it("drops the suffix every operationId shares, and keeps names short and unique", () => {
    const ix = buildIndex(adsSpec) as Index;
    const names = opNames(ix.ops);
    expect(names).toContain("list_campaigns");
    expect(names).toContain("create_ad_group");
    expect(names).toContain("get_ad_account_insights");
    expect(new Set(names).size).toBe(names.length);
    expect(Math.max(...names.map((n) => n.length))).toBeLessThanOrEqual(56);
  });

  it("names operations without an operationId by method and path", () => {
    const op = (method: string, path: string) =>
      ({ method, path, params: [], summary: "", filled: /x/, literals: 0 }) as never;
    expect(opNames([op("GET", "/pets/{petId}"), op("GET", "/pets/{petId}")])).toEqual([
      "get_pets_by_pet_id",
      "get_pets_by_pet_id_2",
    ]);
    expect(argName("Idempotency-Key")).toBe("idempotency_key");
    expect(argName("include[]")).toBe("include");
    expect(argName("petId")).toBe("pet_id");
  });
});

describe("one tool per operation", () => {
  it("keeps the whole tool list a size a client will take", async () => {
    const size = JSON.stringify(await tools(ads, withKey)).length;
    expect(size).toBeLessThan(200_000);
  });

  it("lists all 89 Ads operations, read-only for GET and confirmed for the rest", async () => {
    const list = await tools(ads, withKey);
    expect(list.length).toBe(89);
    const by = Object.fromEntries(list.map((t) => [t.name, t]));
    const listCampaigns = by["openapi_list_campaigns"]!;
    expect(listCampaigns.annotations.readOnlyHint).toBe(true);
    expect(listCampaigns.inputSchema.properties).toHaveProperty("limit");
    expect(listCampaigns.inputSchema.required ?? []).not.toContain("user_confirmed");
    const create = by["openapi_create_campaign"]!;
    expect(create.annotations.readOnlyHint).toBe(false);
    expect(create.inputSchema.required).toContain("user_confirmed");
    expect(create.inputSchema.properties).toHaveProperty("idempotency_key");
    expect(create.inputSchema.properties["body"]!["properties"]).toHaveProperty("budget");
    expect(create.description).toContain("POST /campaigns");
    // No $ref survives: a client needs nothing but the tool list.
    expect(JSON.stringify(list)).not.toContain("$ref");
  });

  it("reads with the key as a Bearer token, arrays written Rails-style", async () => {
    const r = await ok(ads, "openapi_list_campaigns", { include: ["serving_issues"], limit: 5 });
    expect(r["status"]).toBe(200);
    const sent = await last();
    expect(sent).toMatchObject({
      method: "GET",
      path: "/v1/campaigns",
      authorization: `Bearer ${TOKEN}`,
    });
    expect(sent.query).toEqual([
      ["include[]", "serving_issues"],
      ["limit", "5"],
    ]);
  });

  it("will not write without user_confirmed, and nothing is sent", async () => {
    const body = { name: "Spring launch", status: "paused", bidding_type: "clicks" };
    expect(await fails(ads, "openapi_create_campaign", { body })).toContain("user_confirmed");
    expect(await requests()).toEqual([]);
  });

  it("writes once confirmed: body, Idempotency-Key header, and a restatement", async () => {
    const body = {
      name: "Spring launch",
      status: "paused",
      bidding_type: "clicks",
      budget: { daily_spend_limit_micros: 50_000_000 },
      targeting: { locations: { countries: ["US"] } },
    };
    const r = await ok(ads, "openapi_create_campaign", {
      body,
      idempotency_key: "first-001",
      user_confirmed: true,
    });
    expect(r["sent"]).toMatchObject({ method: "POST", url: `${base}/v1/campaigns`, body });
    const sent = await last();
    expect(sent).toMatchObject({
      idempotencyKey: "first-001",
      contentType: "application/json",
      body,
    });
  });

  it("checks arguments against the spec before sending", async () => {
    const tooMany = await fails(ads, "openapi_list_campaigns", { limit: 5000 });
    expect(tooMany).toContain("query.limit: must be at most 500");
    const noPath = await fails(ads, "openapi_get_campaign", {});
    expect(noPath).toContain("campaign_id");
    expect(await requests()).toEqual([]);
  });

  it("uploads a file named by URL as multipart", async () => {
    const list = await tools(ads, withKey);
    const blob = list.find((t) => t.description.includes("POST /uploads"))!;
    const purpose = (blob.inputSchema.properties["body"]!["properties"] as Json)["purpose"];
    const r = await ok(ads, blob.name, {
      body: {
        file: `${base}/files/pixel.png`,
        ...(purpose?.enum ? { purpose: purpose.enum[0] } : {}),
      },
      user_confirmed: true,
    });
    expect(r["status"]).toBe(200);
    const sent = await last();
    expect(sent.contentType).toBe("multipart/form-data");
    expect(sent.body!["file"]).toMatchObject({ file: "pixel.png", type: "image/png" });
  });

  it("explains a 401 and says how to give a key", async () => {
    const text = await fails(ads, "openapi_get_ad_account", {}, {});
    expect(text).toContain("HTTP 401");
    expect(text).toContain("X-Auth-Token");
  });

  it("never follows a redirect with the key, and never repeats the key back", async () => {
    const scrub = scrubber([TOKEN]);
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const moved = await send("GET", `${base}/v1/redirect`, auth, undefined, scrub);
    if ("problem" in moved) throw new Error(moved.problem);
    expect(moved.status).toBe(302);
    expect(moved.location).toBe("https://elsewhere.example/steal");
    expect(explain("x", moved)).toContain("not followed");
    const echoed = await send("GET", `${base}/v1/echo-key`, auth, undefined, scrub);
    expect(JSON.stringify(echoed)).not.toContain(TOKEN);
    expect(JSON.stringify(echoed)).toContain("[credential]");
  });

  it("answers from the API on a read, trimmed with response_fields", async () => {
    const r = await ok(ads, "openapi_get_ad_account", { response_fields: ["id", "currency_code"] });
    expect(r["response"]).toEqual({ id: "adacct_123", currency_code: "USD" });
  });
});

describe("Swagger 2.0, YAML, and an API key in the query", () => {
  const pets = `?spec=${encodeURIComponent(PETS)}`;

  it("puts the key where the spec says, and leaves it off where the spec needs none", async () => {
    await ok(pets, "openapi_list_pets", { tags: ["cat", "dog"], limit: 3 });
    const sent = await last();
    expect(sent.query).toEqual([
      ["tags", "cat,dog"],
      ["limit", "3"],
      ["api_key", TOKEN],
    ]);
    expect(sent.authorization).toBeUndefined();
    await ok(pets, "openapi_get_health", {});
    expect((await last()).query).toEqual([]);
  });

  it("validates a body against a definition", async () => {
    expect(
      await fails(pets, "openapi_add_pet", { body: { tag: "x" }, user_confirmed: true }),
    ).toContain('body: is missing required "name"');
    const r = await ok(pets, "openapi_add_pet", { body: { name: "Rex" }, user_confirmed: true });
    expect(r["sent"]["body"]).toEqual({ name: "Rex" });
  });

  it("scrubs the key out of anything the API echoes", async () => {
    const r = await ok(pets, "openapi_get_pet", { pet_id: 7 });
    expect((await last()).path).toBe("/pets/7");
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).toContain("[credential]");
  });
});

describe("credentials", () => {
  it("ignores X-Auth-Token on a connector naming two APIs, or a WordPress site too", async () => {
    const two = `${ads.replace(/&server=[^&]+&arrays=brackets/, "")}&spec=${encodeURIComponent(PETS)}`;
    const names = (await tools(two, withKey)).map((t) => t.name);
    expect(names.some((n) => n.startsWith("openapi_localhost_list_campaigns"))).toBe(true);
    expect(names.some((n) => n.startsWith("openapi_localhost_2_list_pets"))).toBe(true);
    const r = await call(
      `?spec=${encodeURIComponent(PETS)}&wp=example.org`,
      "openapi_get_pet",
      { pet_id: 1 },
      withKey,
    );
    expect(r.content[0]!.text).toContain("HTTP 401");
  });

  it("uses a stored key from OPENAPI_KEYS for a named API with a pinned server, for listed people only", async () => {
    vars["OPENAPI_PRESETS"] = JSON.stringify({
      mockads: { spec: ADS, server: `${base}/v1`, arrays: "brackets", title: "Mock Ads" },
    });
    vars["ADS_KEY"] = TOKEN;
    vars["OPENAPI_KEYS"] = { "someone-else@example.com": { mockads: "ADS_KEY" } };
    expect(await fails("?api=mockads", "openapi_get_ad_account", {}, {})).toContain("HTTP 401");
    vars["OPENAPI_KEYS"] = { "me@example.com": { mockads: "ADS_KEY" } };
    expect((await ok("?api=mockads", "openapi_get_ad_account", {}, {}))["status"]).toBe(200);
    // ?server= unpins it, so the stored key stays home.
    expect(
      await fails(
        `?api=mockads&server=${encodeURIComponent(`${base}/v1`)}`,
        "openapi_get_ad_account",
        {},
        {},
      ),
    ).toContain("HTTP 401");
  });

  it("has openai-ads built in, pinned to OpenAI's server", async () => {
    const res = await worker().fetch(new Request("https://w.example/?api=nonesuch"));
    expect(await res.text()).toContain("openai-ads");
  });
});

describe("modes and URLs", () => {
  it("offers search + call instead, on request", async () => {
    const names = (await tools(`${ads}&mode=search`)).map((t) => t.name);
    expect(names).toEqual(["openapi_search", "openapi_call"]);
    const found = await ok(`${ads}&mode=search`, "openapi_search", { query: "create campaign" });
    expect(found["matches"][0]["path"]).toBe("/campaigns");
    const r = await ok(`${ads}&mode=search`, "openapi_call", {
      method: "GET",
      path: "/campaigns/cmpn_9",
    });
    expect(r["response"]["echo"]["path"]).toBe("/v1/campaigns/cmpn_9");
  });

  it("is a generic explorer with no API named, and attaches no key there", async () => {
    expect((await tools("", withKey)).map((t) => t.name)).toEqual([
      "openapi_inspect",
      "openapi_search",
      "openapi_call",
    ]);
    const r = await call("", "openapi_inspect", { spec: PETS });
    expect(r.content[0]!.text).toContain("Petstore");
    expect(r.content[0]!.text).toContain("5 operations");
    const denied = await call(
      "",
      "openapi_call",
      { spec: PETS, method: "GET", path: "/pets/1" },
      withKey,
    );
    expect(denied.content[0]!.text).toContain("HTTP 401");
  });

  it("reports a spec it cannot read on the GET page, not as a crash", async () => {
    const res = await worker().fetch(
      new Request(`https://w.example/?spec=${encodeURIComponent(`${base}/specs/broken.json`)}`),
    );
    const page = (await res.json()) as Json;
    expect(page["error"]).toContain("neither JSON nor YAML");
  });

  it("reads the spec or the API's name from the path", () => {
    const u = (p: string) => fromPath(new URL(`https://w.example${p}`));
    expect(u("/https://developers.openai.com/ads/openapi.json")).toEqual({
      spec: "https://developers.openai.com/ads/openapi.json",
    });
    expect(u("/https:/x.org/a.yaml")).toEqual({ spec: "https://x.org/a.yaml" });
    expect(u("/openai-ads")).toEqual({ api: "openai-ads" });
    expect(u("/")).toBeNull();
    expect(u("/favicon.ico")).toBeNull();
  });
});

describe("a spec by URL, read-only, as GitHub's own is used", () => {
  /** The connector a GitHub reader would use: the spec's URL in the path, plus ?readonly. */
  const gh = `?spec=${encodeURIComponent(`${base}/specs/github.json`)}`;
  const ro = `${gh}&readonly`;
  const issue = { owner: "example-org", repo: "example-repo", issue_number: 42 };

  it("offers only GET operations, and no write arguments, with ?readonly", async () => {
    const each = await tools(ro, withKey);
    expect(each.map((t) => t.name).sort()).toEqual([
      "openapi_issues_get",
      "openapi_issues_list_events_for_timeline",
      "openapi_rate_limit_get",
    ]);
    expect(each.every((t) => t.annotations["readOnlyHint"])).toBe(true);
    const search = await tools(`${ro}&mode=search`, withKey);
    const callTool = search.find((t) => t.name === "openapi_call")!;
    expect(callTool.inputSchema.properties["method"]!["enum"]).toEqual(["GET"]);
    expect(callTool.inputSchema.properties["user_confirmed"]).toBeUndefined();
    expect(callTool.description).toContain("personal details");
    // Without it the write is there, behind user_confirmed as before; =0 means without.
    expect((await tools(`${gh}&readonly=0`, withKey)).length).toBe(4);
  });

  it("reads with the token as Bearer and the shared User-Agent, showing rate-limit headers", async () => {
    const r = await ok(ro, "openapi_issues_get", issue);
    expect(r["response"]).toMatchObject({
      state_reason: "completed",
      closed_by: { login: "octocat" },
    });
    expect(r["headers"]).toEqual({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4999",
      "x-github-sso": "required",
    });
    expect(await last()).toMatchObject({
      path: "/gh/repos/example-org/example-repo/issues/42",
      authorization: `Bearer ${TOKEN}`,
      userAgent: BROWSER_UA,
    });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const rate = await ok(ro, "openapi_rate_limit_get");
    expect(rate["response"]["resources"]["core"]["limit"]).toBe(5000);
  });

  it("pages with per_page and page, and shows the Link header", async () => {
    const r = await ok(ro, "openapi_issues_list_events_for_timeline", {
      ...issue,
      per_page: 2,
      page: 3,
    });
    expect(r["response"].map((e: Json) => e["event"])).toEqual(["labeled", "closed"]);
    expect(r["headers"]["link"]).toContain('page=4>; rel="next"');
    expect((await last()).query).toEqual([
      ["per_page", "2"],
      ["page", "3"],
    ]);
  });

  it("refuses every other method before anything is sent, confirmed or not", async () => {
    for (const method of ["POST", "post", "PATCH", "DELETE"]) {
      const text = await fails(`${ro}&mode=search`, "openapi_call", {
        method,
        path: "/repos/{owner}/{repo}/issues/{issue_number}/comments",
        path_params: issue,
        body: { body: "hello" },
        user_confirmed: true,
      });
      expect(text).toContain("read-only");
    }
    expect(await requests()).toEqual([]);
  });

  it("lets a preset be read-only too, and ?readonly=0 cannot undo it", async () => {
    vars["OPENAPI_PRESETS"] = JSON.stringify({
      gh: { spec: `${base}/specs/github.json`, readOnly: true },
    });
    expect((await tools("?api=gh&readonly=0", withKey)).length).toBe(3);
  });
});
