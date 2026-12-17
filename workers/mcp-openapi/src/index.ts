/**
 * mcp-openapi — any OpenAPI-described API -> MCP, one tool per operation.
 *
 *  POST /?api=openai-ads                     a named API (src/apis.ts, or OPENAPI_PRESETS)
 *  POST /openai-ads                          the same, with the name in the path
 *  POST /?spec=https://…/openapi.json        any spec by URL, JSON or YAML
 *  POST /https://…/openapi.json              the same, with the spec in the path
 *  POST /?api=a&spec=https://…               several, one set of tools each, prefixed by name
 *  POST /                                    generic: inspect, search and call take a spec URL
 *
 * `?mode=search` gives search + call instead of a tool per operation (the default above 150
 * operations); `?mode=tools` forces a tool each. `?server=` and `?arrays=` adjust one API; see
 * apis.ts. Credentials: X-Auth-Token on the connector, or OPENAPI_KEYS; see auth.ts.
 *
 * GET tools run freely; every other method needs user_confirmed: true. With `?readonly`, only
 * GET operations are offered and every other method is refused.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, type Ctx } from "../../../core/mcp";
import { apisOf, loadApi, type Api } from "./apis";
import { credentialFor } from "./auth";
import { apiTools, genericTools, MAX_OP_TOOLS, PERSONAL_DETAILS, type Ready } from "./tools";

/** Every API the connector names, loaded, with its credential. Throws only what a GET page shows. */
const readyAll = async (c: Ctx): Promise<{ ready: Ready[]; apis: Api[]; problems: string[] }> => {
  const { apis, problems } = apisOf(c);
  const ready: Ready[] = [];
  await Promise.all(
    apis.map(async (api) => {
      const ix = await loadApi(api);
      if ("problem" in ix) {
        problems.push(ix.problem);
        return;
      }
      const { credential } = await credentialFor(api, apis, c);
      ready.push({ api, ix, ...(credential ? { credential } : {}) });
    }),
  );
  // Promise.all finishes in any order; tools are listed in the order the connector named them.
  ready.sort((a, b) => apis.indexOf(a.api) - apis.indexOf(b.api));
  return { ready, apis, problems };
};

const Worker = mcpWorker({
  ...cfg,
  version,
  confirmNote: "Changes data on the API's server.",
  async tools(c) {
    const { ready, apis, problems } = await readyAll(c);
    if (!apis.length && !problems.length) return genericTools;
    // A connector that names an API it cannot load should say so, not quietly offer nothing.
    if (!ready.length) throw new Error(problems.join(" "));
    return apiTools(ready, c);
  },
  async status(c) {
    const { apis, problems } = apisOf(c);
    if (!apis.length && !problems.length)
      return "Generic mode. Add ?spec=<url of an OpenAPI document>, /https://…/openapi.json, or ?api=<name> (e.g. openai-ads).";
    const out: Record<string, unknown> = {};
    if (problems.length) out["problems"] = problems;
    for (const api of apis) {
      const ix = await loadApi(api);
      const { why } = await credentialFor(api, apis, c);
      out[api.key] =
        "problem" in ix
          ? { spec: `FAILED. ${ix.problem}` }
          : {
              spec: api.readOnly
                ? `${ix.ops.filter((o) => o.method === "GET").length} GET operations of ${ix.ops.length}; read-only, so nothing else runs. ${ix.origin}`
                : `${ix.ops.length} operations. ${ix.origin}`,
              server: ix.server + (api.pinned ? " (pinned by the preset)" : ""),
              tools:
                c.params.get("mode") === "search" ||
                (c.params.get("mode") !== "tools" && ix.ops.length > MAX_OP_TOOLS)
                  ? "search + call"
                  : "one per operation",
              ...(api.arrays ? { arrays: api.arrays } : {}),
              authentication:
                Object.entries(ix.schemes)
                  .map(([k, s]) => `${k} (${s.kind})`)
                  .join(", ") || "none declared",
              credential: why,
            };
    }
    return out;
  },
  info(c) {
    const { apis } = apisOf(c);
    if (!apis.length)
      return {
        title: "OpenAPI Explorer",
        description: "Read and call any API described by an OpenAPI document.",
        instructions:
          "OpenAPI Explorer: start with inspect(spec) on the URL of an OpenAPI or Swagger " +
          "document, then search and call. Calls carry no credential; for an API that needs " +
          "one, a connector made for it (?spec=<url> or ?api=<name>) takes the key in X-Auth-Token.",
      };
    const names = apis.map((a) => a.title ?? a.key).join(", ");
    return {
      title: c.params.get("title") ?? names,
      description: c.params.get("description") ?? `The ${names} API, one tool per operation.`,
      ...(apis[0]!.docs ? { websiteUrl: apis[0]!.docs } : {}),
      instructions: [
        `${names} through its OpenAPI description: each tool is one operation, named after it.`,
        apis.every((a) => a.readOnly)
          ? "Read-only: only GET operations are offered, and any other method is refused. " +
            "Never guess an ID: list or get it first."
          : "Tools for GET only read. Every other tool changes data on the API's server and will " +
            "not run until you pass user_confirmed: true, which you set only once the user has " +
            "agreed to that exact request. Never guess an ID: list or get it first.",
        PERSONAL_DETAILS,
        ...apis.map((a) => a.instructions ?? ""),
      ]
        .filter(Boolean)
        .join(" "),
    };
  },
});

/**
 * What the path names, as query parameters: `/https://…` is a spec, `/openai-ads` a named API.
 * Some clients merge `//` into `/` or percent-encode the colon, so those count too. Anything
 * else (`/`, `/favicon.ico`) leaves the request alone.
 */
export const fromPath = (url: URL): { spec?: string; api?: string } | null => {
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (/^\/https?:/i.test(path))
    return {
      spec: path.slice(1).replace(/^(https?):\/*/i, (_, s: string) => `${s.toLowerCase()}://`),
    };
  const name = /^\/([a-z0-9][a-z0-9_-]*)\/?$/i.exec(path)?.[1];
  return name ? { api: name } : null;
};

export default class extends Worker {
  override fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const named = fromPath(url);
    if (!named) return super.fetch(request);
    url.pathname = "/";
    if (named.spec) url.searchParams.set("spec", named.spec);
    if (named.api) url.searchParams.set("api", named.api);
    return super.fetch(new Request(url, request));
  }
}
