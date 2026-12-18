/**
 * Shared MCP plumbing. A worker is just `export default mcpWorker({ ...wranglerConfig, tools })`.
 *
 *  - `fetch`  : stateless Streamable-HTTP MCP endpoint (POST JSON-RPC, GET = info page)
 *  - `tools()` and `call()` : the same tools over RPC, so another worker can aggregate them
 *
 * Every tool name is prefixed with the worker's own name (`mcp-wp` -> `wp_`). A worker that
 * lists `services` in its wrangler config re-exports the tools of each bound worker, routing a
 * call by that prefix — or, for a name no prefix claims, to whichever bound worker turns out to
 * list it. `?tools=wp,acast_episodes` on the connector URL narrows the list
 * (an entry is a prefix or an exact tool name). The whole query string is forwarded to bound
 * workers, so each can read its own params (mcp-wp reads `?wp=site1,site2`).
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { ICONS } from "./icon";

// ─── JSON Schema -> TypeScript, just the subset MCP tools use ──────────────────────────────────
export type JSONSchema = {
  type?: string | readonly string[];
  description?: string;
  enum?: readonly unknown[];
  default?: unknown;
  properties?: Record<string, JSONSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JSONSchema;
  items?: JSONSchema;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
};
type Prim = { string: string; number: number; integer: number; boolean: boolean; null: null };
type Flat<T> = { [K in keyof T]: T[K] } & {};
type Props<S> = S extends { properties: infer P } ? P : {};
type Req<S> = S extends { required: readonly (infer R)[] } ? R : never;
type Extra<S> = S extends { additionalProperties: infer A extends JSONSchema }
  ? Record<string, FromSchema<A>>
  : {};
type Obj<S> = Flat<
  { [K in keyof Props<S> as K extends Req<S> ? K : never]: FromSchema<Props<S>[K]> } & {
    [K in keyof Props<S> as K extends Req<S> ? never : K]?: FromSchema<Props<S>[K]>;
  } & Extra<S>
>;
/** The argument type a schema describes. */
export type FromSchema<S> = S extends { enum: readonly (infer E)[] }
  ? E
  : S extends { type: "array"; items: infer I }
    ? FromSchema<I>[]
    : S extends { type: "object" }
      ? Obj<S>
      : S extends { type: infer T extends keyof Prim }
        ? Prim[T]
        : S extends { type: readonly (infer T extends keyof Prim)[] }
          ? Prim[T]
          : unknown;

/**
 * What a tool's `run` receives besides its args: bindings, connector query string, exec ctx, and
 * who is signed in. `email()` is the Cloudflare Access identity, or undefined when Access is off.
 */
export type Ctx = {
  env: Env;
  params: URLSearchParams;
  exec: ExecutionContext;
  email(): Promise<string | undefined>;
  /**
   * The custom headers the connector sent, by lower-cased name. Connectors allow a handful, which
   * is how someone supplies a credential of their own without anything being stored here.
   */
  headers: Record<string, string>;
};

type Annotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/** One tool. `run` may return a string, any JSON value, or a full MCP `{ content, isError }`. */
export type Tool<S extends JSONSchema = JSONSchema> = {
  description: string;
  /** JSON Schema of the arguments. Omit for "no arguments". */
  input?: S;
  annotations?: Annotations;
  /**
   * Anything that changes the world: adds a required `user_confirmed`, enforces it, and says so
   * in the description. `true` uses the worker's `confirmNote`; a string says it for this tool,
   * which is worth doing when "changes data" undersells what will happen.
   */
  confirm?: boolean | string;
  run(args: FromSchema<S>, c: Ctx): unknown;
};

/** Tools keyed by (unprefixed) name. The key *is* the name; nothing to keep in sync. */
export type Tools = Record<string, { run(args: never, c: Ctx): unknown } & Omit<Tool, "run">>;

/** Gives `run` typed args from `input` without writing the shape twice. */
export const tool = <const S extends JSONSchema>(t: Tool<S>) => t;

export type Spec = {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  annotations: Annotations;
};
/** What a tool returns: text, and images or files where the tool has them. */
export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string; blob?: string; text?: string };
    };
export type Result = { content: Content[]; isError?: boolean };

/** The text blocks of a result, joined: what a worker reading another's answer usually wants. */
export const textOf = (r: Result) =>
  r.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .filter(Boolean)
    .join("\n");

/** `initialize` extras: everything but `instructions` goes into `serverInfo`. */
type Info = { title?: string; description?: string; websiteUrl?: string; instructions?: string };

type Config = {
  name: string;
  /**
   * What every tool name here starts with. Defaults to the worker's own name (`mcp-wp` gives
   * `wp_`). Set it to "" for a worker whose tools should read as their own thing rather than as
   * part of a set — mcp-toolkit does, so its local tools are `acast_episodes`, not
   * `toolkit_acast_episodes`. Bound workers keep their own prefixes either way.
   */
  prefix?: string;
  version?: string;
  /**
   * Workers to merge tools from, normally spread straight out of wrangler.json — which means
   * the same list also declares the runtime bindings. Pass it explicitly to break that tie: a
   * binding you only want to `fetch()` should not put its whole tool set on your connector.
   *
   * A call goes to the bound worker whose prefix claims the name, and — when none does — to
   * whichever one turns out to list it. That second step is what keeps a bound worker callable
   * when its prefixes cannot be derived from its service name: one that sets its own `prefix`,
   * or an aggregator re-exporting the prefixes of the workers bound to *it*, whose set is not
   * knowable from here at all. Without it such tools are LISTED under their real names while
   * every call comes back `Unknown tool` — listed and uncallable, which looks like a broken
   * server.
   *
   * Naming `prefix` (a string, or a list for a worker that serves several) skips the lookup,
   * which is worth doing: the lookup asks every bound worker for its tools, and building that
   * list can cost a bound worker real work.
   *
   * `tools` narrows what a bound worker lists here: it becomes the `?tools=` of every request
   * passed on to that worker. mcp-toolkit binds mcpify with `"tools": "mcpify"`, so only its
   * own detect_site comes through, not the wp_ and openapi_ tools it re-exports, which the
   * toolkit already binds directly.
   */
  services?: { binding: string; service: string; prefix?: string | string[]; tools?: string }[];
  tools: Tools | ((c: Ctx) => Tools | Promise<Tools>);
  info?: (c: Ctx) => Info;
  /** What `confirm: true` appends to a description. Per-tool strings override it. */
  confirmNote?: string;
  /** Extra detail for the GET page: whatever a human opening the URL in a browser needs. */
  status?: (c: Ctx) => unknown | Promise<unknown>;
};

/**
 * Everything a call needs beyond its arguments: the connector's query string and the signed-in
 * user. Access does not propagate its identity over service bindings, so the worker facing the
 * browser resolves the email once and passes it on with every RPC.
 */
type Call = {
  search?: string | undefined;
  email?: string | undefined;
  /** Forwarded custom headers; see `carried` for which ones, and why not all of them. */
  headers?: Record<string, string> | undefined;
};

/**
 * The request headers worth passing on: the `x-` ones a connector was configured with. Cookies,
 * the Access assertion and the proxy's own forwarding headers are none of a tool's business, and
 * a bound worker that receives them can leak them somewhere this one cannot see.
 */
const PROXY_HEADERS = new Set([
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
]);
export const carried = (headers: Headers): Record<string, string> => {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name.startsWith("x-") && !PROXY_HEADERS.has(name)) out[name] = value;
  });
  return out;
};

/** What a bound worker looks like over RPC (it is another `mcpWorker`). */
type Remote = {
  tools(req: Call): Promise<Spec[]>;
  call(name: string, args: unknown, req: Call): Promise<Result>;
};
type Msg = {
  id?: unknown;
  method?: string;
  params?: { name?: string; arguments?: unknown; protocolVersion?: string };
};

/**
 * Newest first. Answer with the revision the client asked for when we know it, as the protocol
 * requires, and otherwise with the newest we speak. `websiteUrl` and a server `description` only
 * exist from 2025-11-25, so a server that always said "2025-06-18" — as this one used to — was
 * sending them under a revision that has no such fields, and a client had every reason to drop
 * them.
 */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const speak = (asked?: string) => (asked && VERSIONS.includes(asked) ? asked : VERSIONS[0]!);
/** `ctx.access` exists only when Cloudflare Access authenticated this very invocation. */
type WithAccess = { access?: { getIdentity(): Promise<{ email?: string } | null> } };

const prefixOf = (workerName: string) => workerName.replace(/^mcp-/, "").replaceAll("-", "_") + "_";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  // `*` covers the custom x- headers a connector may send; Authorization is named because the
  // wildcard deliberately does not cover it.
  "Access-Control-Allow-Headers": "Authorization, *",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
const err = (message: string): Result => ({
  content: [{ type: "text", text: message }],
  isError: true,
});
/**
 * A tool's own finished result, passed through as it is. Only an array `content` counts: a tool
 * whose data has a `content` field of its own (a document's text, say) is data to wrap.
 */
export const isResult = (v: unknown): v is Result =>
  typeof v === "object" && v !== null && Array.isArray((v as { content?: unknown }).content);
const DEFAULT_NOTE = "Changes data rather than only reading it.";

const CONFIRM = {
  type: "boolean",
  description: "Must be true. Set it only once the user has agreed to this exact change.",
} as const;
/** Adds the confirmation argument to a write tool's schema, so the client knows to ask. */
const withConfirm = (input: JSONSchema = { type: "object", properties: {} }): JSONSchema => ({
  ...input,
  properties: { ...input.properties, user_confirmed: CONFIRM },
  required: [...(input.required ?? []), "user_confirmed"],
});

export const mcpWorker = (cfg: Config) => {
  const prefix = cfg.prefix ?? prefixOf(cfg.name);
  /** What this tool warns about, in the description and again if it is called unconfirmed. */
  const note = (confirm: boolean | string | undefined) =>
    typeof confirm === "string" ? confirm : (cfg.confirmNote ?? DEFAULT_NOTE);
  const local = (c: Ctx) => (typeof cfg.tools === "function" ? cfg.tools(c) : cfg.tools);

  return class extends WorkerEntrypoint<Env> {
    /** Resolved at most once per request, and only if a tool actually asks who is signed in. */
    #email = (given?: string) => {
      let asked: Promise<string | undefined> | undefined;
      return () =>
        (asked ??= given
          ? Promise.resolve(given)
          : Promise.resolve((this.ctx as WithAccess).access?.getIdentity()).then((i) => i?.email));
    };
    #ctx = ({ search, email, headers }: Call): Ctx => ({
      env: this.env,
      params: new URLSearchParams(search),
      exec: this.ctx,
      email: this.#email(email),
      headers: headers ?? {},
    });
    /** Bound workers that failed during this request, reported on the GET page. */
    #unreachable: string[] = [];
    #remotes = () =>
      (cfg.services ?? []).map((s) => ({
        // What the remote actually names its tools, which is only the same as the derived
        // prefix when it has not set one of its own. An aggregator answers to several, so this
        // is a list — and a list that may be incomplete, which `#owner` is there to cover.
        prefixes: [s.prefix ?? prefixOf(s.service)].flat(),
        rpc: (this.env as unknown as Record<string, unknown>)[s.binding] as Remote,
        only: s.tools,
      }));

    /** A request as one bound worker should see it: narrowed to its `tools`, if it has any. */
    #for = (only: string | undefined, req: Call): Call => {
      if (!only) return req;
      const p = new URLSearchParams(req.search);
      p.set("tools", only);
      return { ...req, search: `?${p}` };
    };

    /** The bound worker whose prefix claims this name, by the longest match, so nesting is
     *  unambiguous when one prefix is a prefix of another. */
    #claimant = (name: string) =>
      this.#remotes()
        .flatMap((r) => r.prefixes.map((prefix) => ({ prefix, r })))
        .filter((c) => name.startsWith(c.prefix))
        .sort((a, b) => b.prefix.length - a.prefix.length)[0]?.r;

    /**
     * Which bound worker lists this name, asked only once no prefix claims it. A worker that is
     * down, or that never heard of the name, simply does not answer to it.
     */
    #owner = async (name: string, onward: Call) => {
      const asked = await Promise.allSettled(
        this.#remotes().map(async (r) =>
          (await r.rpc.tools(this.#for(r.only, onward))).some((t) => t.name === name) ? r : null,
        ),
      );
      return asked.flatMap((a) => (a.status === "fulfilled" && a.value ? [a.value] : []))[0];
    };

    /** Every tool this worker offers: its own, then each bound worker's. */
    async tools(req: Call = {}): Promise<Spec[]> {
      const c = this.#ctx(req);
      const sel = c.params.get("tools")?.split(",");
      const own = Object.entries(await local(c)).map(([k, t]) => ({
        name: prefix + k,
        description: t.confirm ? `${t.description} ${note(t.confirm)}` : t.description,
        // Clients group tools by these, so they follow `confirm` rather than being restated.
        annotations: {
          readOnlyHint: !t.confirm,
          destructiveHint: !!t.confirm,
          openWorldHint: true,
          ...t.annotations,
        },
        inputSchema: t.confirm
          ? withConfirm(t.input)
          : (t.input ?? { type: "object", properties: {} }),
      }));
      // Narrowing is an optimisation, so it gives way where it cannot be sure: a selector entry
      // no prefix here claims may still name tools a bound worker re-exports under a prefix of
      // its own. Ask everyone in that case and let the filter at the end sort it out.
      const claimed = (s: string) =>
        own.some((t) => t.name === s || t.name.startsWith(s + "_")) ||
        this.#remotes().some((r) => r.prefixes.some((p) => (s + "_").startsWith(p)));
      const wantedRemotes = this.#remotes().filter(
        (r) =>
          !sel || sel.some((s) => r.prefixes.some((p) => (s + "_").startsWith(p)) || !claimed(s)),
      );
      const onward = wantedRemotes.length ? await this.#pass(req) : req;
      // One bound worker being down should cost its own tools, not everybody else's, so a
      // failure is recorded for the GET page and skipped rather than thrown. The callback is
      // async so that a binding that is missing outright throws into the promise, not out of
      // the map.
      const asked = await Promise.allSettled(
        wantedRemotes.map(async (r) => r.rpc.tools(this.#for(r.only, onward))),
      );
      const remote = asked.flatMap((r, i) => {
        if (r.status === "fulfilled") return r.value;
        const name = wantedRemotes[i]!.prefixes[0]!.slice(0, -1);
        this.#unreachable.push(
          `${name}: ${r.reason instanceof Error ? r.reason.message : r.reason}`,
        );
        return [];
      });
      return [...own, ...remote].filter(
        (t) => !sel || sel.some((s) => t.name === s || t.name.startsWith(s + "_")),
      );
    }

    async call(name: string, args: unknown = {}, req: Call = {}): Promise<Result> {
      const c = this.#ctx(req);
      const own = name.startsWith(prefix) && (await local(c))[name.slice(prefix.length)];
      if (own) {
        if (own.confirm && (args as { user_confirmed?: unknown })?.user_confirmed !== true) {
          const why = note(own.confirm);
          return err(`${name}: ${why} Confirm with the user, then pass user_confirmed.`);
        }
        try {
          const v = await own.run(args as never, c);
          return isResult(v) ? v : { content: [{ type: "text", text: text(v) }] };
        } catch (e) {
          return err(`Error: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const onward = await this.#pass(req);
      const r = this.#claimant(name) ?? (await this.#owner(name, onward));
      return r ? r.rpc.call(name, args, this.#for(r.only, onward)) : err(`Unknown tool: ${name}`);
    }

    /** Resolve the identity before handing the request on: RPC cannot see Access itself. */
    #pass = async (req: Call): Promise<Call> => ({ ...req, email: await this.#ctx(req).email() });

    override async fetch(request: Request): Promise<Response> {
      const req: Call = { search: new URL(request.url).search, headers: carried(request.headers) };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (request.method === "GET") {
        // A tool list that cannot be built (a site that is down, or not WordPress) is reported
        // on this page rather than thrown, which Cloudflare would turn into a bare error 1101.
        let tools: string[] = [];
        let error: string | undefined;
        try {
          tools = (await this.tools(req)).map((t) => t.name);
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
        return json({
          name: cfg.name,
          version: cfg.version,
          endpoint: "POST JSON-RPC here",
          tools,
          ...(error ? { error } : {}),
          ...(this.#unreachable.length ? { unreachable: this.#unreachable } : {}),
          ...(cfg.status ? { status: await cfg.status(this.#ctx(req)) } : {}),
        });
      }
      if (request.method !== "POST")
        return new Response("POST only", { status: 405, headers: CORS });
      const body = (await request.json().catch(() => null)) as Msg | Msg[] | null;
      if (!body)
        return json(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
          400,
        );
      const out = (await Promise.all([body].flat().map((m) => this.#rpc(m, req)))).filter(Boolean);
      if (!out.length) return new Response(null, { status: 202, headers: CORS });
      return json(Array.isArray(body) ? out : out[0]);
    }

    async #rpc({ id, method, params }: Msg, req: Call) {
      if (id == null) return null; // a notification: nothing to answer
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      const fail = (code: number, message: string) => ({
        jsonrpc: "2.0",
        id,
        error: { code, message },
      });
      try {
        switch (method) {
          case "initialize": {
            const { instructions, ...info } = cfg.info?.(this.#ctx(req)) ?? {};
            return ok({
              protocolVersion: speak(params?.protocolVersion),
              capabilities: { tools: {} },
              serverInfo: {
                name: cfg.name,
                version: cfg.version ?? "0.0.0",
                icons: ICONS,
                ...info,
              },
              ...(instructions && { instructions }),
            });
          }
          case "ping":
            return ok({});
          case "tools/list":
            return ok({ tools: await this.tools(req) });
          case "tools/call":
            return ok(await this.call(params?.name ?? "", params?.arguments, req));
          case "resources/list":
            return ok({ resources: [] });
          case "prompts/list":
            return ok({ prompts: [] });
          default:
            return fail(-32601, `Method not found: ${method}`);
        }
      } catch (e) {
        return fail(-32603, e instanceof Error ? e.message : String(e)); // e.g. site not WordPress
      }
    }
  };
};

// ─── A site named in the connector's path ──────────────────────────────────────────────────────

/**
 * The site named in the path — `/https://example.org` — as a query value, or null when the
 * path names none. Only a path that starts with a scheme counts, so `/` and stray requests such
 * as `/favicon.ico` stay in generic mode. Some clients and proxies merge `//` into `/`, and some
 * percent-encode the colon, so `/https:/host` and `/https%3A%2F%2Fhost` count too. Commas
 * separate several sites, as they do in `?wp=`.
 */
export const sitesInPath = (url: URL): string | null => {
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null; // a malformed escape is not a site
  }
  if (!/^\/https?:/i.test(path)) return null;
  return path
    .slice(1)
    .split(",")
    .map((s) => s.replace(/^(https?):\/*/i, (_, scheme: string) => `${scheme.toLowerCase()}://`))
    .join(",");
};

/**
 * The same request with the site in its path moved to `?<param>=`, for a worker whose connector
 * may name its site either way; null when the path names none. `?site=` is dropped too, since
 * mcp-wp reads it as an alias of `?wp=`.
 */
export const siteFromPath = (request: Request, param: string): Request | null => {
  const url = new URL(request.url);
  const sites = sitesInPath(url);
  if (!sites) return null;
  url.pathname = "/";
  url.searchParams.delete("site");
  url.searchParams.set(param, sites);
  return new Request(url, request);
};
