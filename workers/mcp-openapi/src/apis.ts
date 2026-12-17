/**
 * Which APIs a connector names, and their specs, fetched and indexed.
 *
 *   ?api=openai-ads              a named API: built in below, or added in OPENAPI_PRESETS
 *   ?spec=https://…/openapi.json any spec by URL (JSON or YAML; OpenAPI 3.x or Swagger 2.0)
 *   ?server=https://…            where calls go, instead of the spec's first server
 *   ?arrays=brackets             how array query parameters are written (see ArrayStyle)
 *   ?readonly                    only GET runs, for every API the connector names
 *
 * Several, comma-separated, give one set of tools each. `?server=` and `?arrays=` apply only
 * when the connector names exactly one API.
 */
import { load as loadYaml } from "../../../core/vendor/js-yaml.mjs";
import { buildIndex, type ArrayStyle, type Index, type Loaded } from "../../../core/openapi";
import type { Ctx } from "../../../core/mcp";
import { BROWSER_UA as UA } from "../../../core/web";

export type Api = {
  /** The preset's name, or a slug of the spec's host for a spec given by URL. */
  key: string;
  spec: string;
  /** Where calls go. Set by a preset: then a stored key is only ever sent here. */
  server?: string;
  /** True when `server` came from a preset, not from the connector or the spec. */
  pinned: boolean;
  /** True for a named API (a preset), which is what OPENAPI_KEYS can hold a key for. */
  named: boolean;
  arrays?: ArrayStyle;
  title?: string;
  docs?: string;
  instructions?: string;
  /** Only GET may run: every other method is refused before anything is sent. */
  readOnly?: boolean;
};

type Preset = Omit<Api, "key" | "pinned" | "named">;

/** APIs anyone can name without configuring anything. */
export const BUILT_IN: Record<string, Preset> = {
  "openai-ads": {
    spec: "https://developers.openai.com/ads/openapi.json",
    server: "https://api.ads.openai.com/v1",
    // The spec does not say so, but the API reads arrays Rails-style: include[]=serving_issues.
    arrays: "brackets",
    title: "OpenAI Ads",
    docs: "https://developers.openai.com/ads",
    instructions:
      "OpenAI's Ads API for one ad account (the key's). Amounts are in micros: 1,000,000 is one " +
      "unit of the account's currency, so a $50 daily budget is 50000000. An account holds " +
      "campaigns, a campaign holds ad groups, an ad group holds ads. Create each paused, preview " +
      "the ad, and activate only once the user has seen it. Creates take an Idempotency-Key: " +
      "reuse it when retrying the same create. Upload images with upload (image_url, or a file " +
      "as a URL) and use the returned file_id in a creative. Insights filters, sort and " +
      "time_ranges are lists of objects, sent JSON-encoded, e.g. " +
      '{"field":"campaign.id","operator":"IN","value":["cmpn_123"]}.',
  },
};

const ARRAY_STYLES = ["repeat", "brackets", "comma"] as const;
const arrayStyle = (v: unknown): ArrayStyle | undefined =>
  (ARRAY_STYLES as readonly unknown[]).includes(v) ? (v as ArrayStyle) : undefined;

/** A host as a tool-name prefix: developers.openai.com -> developers_openai_com. */
export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

/**
 * A JSON variable as an object, however the dashboard stored it: a JSON-typed variable arrives
 * parsed already, and a Text one as a string. Curly quotes, the usual reason it will not parse,
 * are named.
 */
export const readJsonVar = (
  name: string,
  v: unknown,
): { value?: Record<string, unknown>; problem?: string } => {
  if (v === undefined || v === "") return { value: {} };
  if (v && typeof v === "object") return { value: v as Record<string, unknown> };
  if (typeof v !== "string") return { problem: `${name} is a ${typeof v}, which cannot be read.` };
  try {
    const parsed = JSON.parse(v) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return { problem: `${name} must be a JSON object.` };
    return { value: parsed as Record<string, unknown> };
  } catch (e) {
    const curly = /[“”‘’]/.exec(v);
    return {
      problem: curly
        ? `${name} contains a curly quote (${curly[0]}) at position ${curly.index}; replace it with a straight one.`
        : `${name} is not valid JSON: ${e instanceof Error ? e.message : e}`,
    };
  }
};

/** Every named API: the built-in ones, then OPENAPI_PRESETS, which may replace them. */
export const presets = (env: Env): { presets: Record<string, Preset>; problem?: string } => {
  const { value, problem } = readJsonVar("OPENAPI_PRESETS", env.OPENAPI_PRESETS);
  const out: Record<string, Preset> = { ...BUILT_IN };
  for (const [name, raw] of Object.entries(value ?? {})) {
    const p = raw as Record<string, unknown>;
    if (typeof p?.["spec"] !== "string") continue;
    const arrays = arrayStyle(p["arrays"]);
    out[name.toLowerCase()] = {
      spec: p["spec"],
      ...(typeof p["server"] === "string" ? { server: p["server"] } : {}),
      ...(arrays ? { arrays } : {}),
      ...(typeof p["title"] === "string" ? { title: p["title"] } : {}),
      ...(typeof p["docs"] === "string" ? { docs: p["docs"] } : {}),
      ...(typeof p["instructions"] === "string" ? { instructions: p["instructions"] } : {}),
      ...(p["readOnly"] === true ? { readOnly: true } : {}),
    };
  }
  return { presets: out, ...(problem ? { problem } : {}) };
};

/** Every value of a parameter, repeated or comma-separated: ?spec=a&spec=b is ?spec=a,b. */
const list = (v: string[]) =>
  v
    .flatMap((x) => x.split(","))
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * The APIs this connector names, or a problem when it names one that does not exist. An empty
 * list means generic mode: the tools then take a spec URL with each call.
 */
export const apisOf = (c: Ctx): { apis: Api[]; problems: string[] } => {
  const { presets: named, problem } = presets(c.env);
  const problems = problem ? [problem] : [];
  const apis: Api[] = [];
  for (const name of list(c.params.getAll("api"))) {
    const p = named[name.toLowerCase()];
    if (!p) {
      problems.push(
        `There is no API named "${name}". Named APIs: ${Object.keys(named).join(", ")}. ` +
          "Add one in OPENAPI_PRESETS, or give the spec itself with ?spec=<url>.",
      );
      continue;
    }
    apis.push({ key: name.toLowerCase(), ...p, pinned: !!p.server, named: true });
  }
  for (const spec of list(c.params.getAll("spec"))) {
    let url: URL;
    try {
      url = new URL(spec);
      if (!/^https?:$/.test(url.protocol)) throw new Error("not http");
    } catch {
      problems.push(`"${spec}" is not an http(s) URL, so it cannot be a spec.`);
      continue;
    }
    apis.push({ key: slug(url.hostname), spec: url.href, pinned: false, named: false });
  }
  // ?readonly (or ?readonly=1, =true) makes every API on the connector GET-only; =0 or =false
  // does not, and nor can it undo a preset's own readOnly.
  const ro = c.params.get("readonly");
  if (ro !== null && !/^(0|false|no)$/i.test(ro.trim())) for (const a of apis) a.readOnly = true;
  // Two specs on one host would otherwise share a prefix.
  const seen = new Map<string, number>();
  for (const a of apis) {
    const n = (seen.get(a.key) ?? 0) + 1;
    seen.set(a.key, n);
    if (n > 1) a.key = `${a.key}_${n}`;
  }
  if (apis.length === 1) {
    const only = apis[0]!;
    const server = c.params.get("server")?.trim();
    if (server) {
      only.server = server;
      only.pinned = false;
    }
    const arrays = c.params.get("arrays");
    if (arrays) {
      const style = arrayStyle(arrays);
      if (style) only.arrays = style;
      else problems.push(`?arrays= takes ${ARRAY_STYLES.join(", ")}, not "${arrays}".`);
    }
  }
  return { apis, problems };
};

// ─── Fetching a spec ───────────────────────────────────────────────────────────────────────────

/** How long an isolate keeps a spec before fetching it again. */
const TTL_MS = 10 * 60_000;
const MAX_BYTES = 25_000_000;

const cache = new Map<string, { at: number; loaded: Promise<Loaded> }>();

/** Parses a document that may be JSON or YAML. */
export const parseSpec = (text: string): unknown => {
  const t = text.replace(/^﻿/, "").trimStart();
  if (t.startsWith("{") || t.startsWith("[")) return JSON.parse(t);
  return loadYaml(t, { json: true });
};

const fetchSpec = async (url: string, server?: string): Promise<Loaded> => {
  const label = `The spec at ${url}`;
  let text: string;
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json, application/yaml, text/yaml, */*;q=0.5",
        "User-Agent": UA,
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { problem: `${label} could not be fetched: HTTP ${res.status}.` };
    }
    const size = Number(res.headers.get("content-length"));
    if (size > MAX_BYTES)
      return { problem: `${label} is ${size} bytes, more than the ${MAX_BYTES} this reads.` };
    text = await res.text();
  } catch (e) {
    return { problem: `${label} could not be fetched: ${e instanceof Error ? e.message : e}` };
  }
  if (text.length > MAX_BYTES)
    return { problem: `${label} is more than the ${MAX_BYTES} bytes this reads.` };
  let doc: unknown;
  try {
    doc = parseSpec(text);
  } catch (e) {
    return {
      problem: `${label} is neither JSON nor YAML: ${e instanceof Error ? e.message.split("\n")[0] : e}`,
    };
  }
  const ix = buildIndex(doc, { label, source: url });
  if ("problem" in ix || !server) return ix;
  return { ...ix, server: server.replace(/\/+$/, "") };
};

/** The API's spec, indexed, from this isolate's cache when it was fetched in the last ten minutes. */
export const loadApi = (api: Api, now = Date.now()): Promise<Loaded> => {
  const key = `${api.spec}\n${api.server ?? ""}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.loaded;
  const loaded = fetchSpec(api.spec, api.server);
  cache.set(key, { at: now, loaded });
  // A failure is not kept: the next request tries again rather than waiting out the TTL.
  void loaded.then((l) => {
    if ("problem" in l && cache.get(key)?.loaded === loaded) cache.delete(key);
  });
  return loaded;
};

/** Forgets every cached spec. For the tests. */
export const forgetSpecs = () => cache.clear();

export type Ready = { api: Api; ix: Index };
