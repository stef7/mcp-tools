/**
 * An OpenAPI document as MCP tools.
 *
 *   one tool per operation   the default, up to MAX_OP_TOOLS operations: the spec, translated.
 *                            Named from operationId (ListCampaignsMethod -> list_campaigns),
 *                            parameters as arguments, the request body as `body`.
 *   search + call            for a bigger spec, or with ?mode=search: find an operation, then
 *                            run it by method and path, as mcp-printify does.
 *   generic                  a connector that names no API: inspect, search and call take the
 *                            spec's URL with each call, and no credential is ever attached.
 *
 * GET runs freely. Every other method changes something, so it needs user_confirmed: true, and
 * the result restates what was sent. Every failure comes back as a result with isError set.
 */
import { tool, type Ctx, type JSONSchema, type Result, type Tools } from "../../../core/mcp";
import {
  checkCall,
  inline,
  resolve,
  search,
  shape,
  words,
  type Given,
  type Index,
  type Operation,
  type Resolved,
  type Schema,
} from "../../../core/openapi";
import { loadApi, type Api } from "./apis";
import { attach, type Credential } from "./auth";
import { encode, explain, scrubber, send } from "./http";

/** Past this many operations a spec gets search + call instead of a tool each. */
export const MAX_OP_TOOLS = 150;
/** MCP clients refuse longer tool names; the worker's own `openapi_` prefix counts. */
const MAX_NAME = 64 - "openapi_".length;
const DESCRIPTION_CHARS = 1200;
/** Said with every API: what comes back may name people, as commit authors and emails do. */
export const PERSONAL_DETAILS =
  "Results can hold personal details, such as names and email addresses: use them only as the " +
  "task needs and do not repeat them beyond that.";

const fail = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });
const done = (v: unknown): Result => ({
  content: [{ type: "text", text: JSON.stringify(v, null, 2) }],
});
const writes = (op: Pick<Operation, "method">) => op.method !== "GET";
/** Said when a read-only API is asked for anything but GET. Nothing is sent. */
const readOnlyRefusal = (api: Api, op: Pick<Operation, "method" | "path">, ix: Index) =>
  fail(
    `${op.method} ${op.path} was not sent: ${api.title ?? api.key} is read-only here, so only GET ` +
      `may run on ${host(ix)}. Nothing was sent.`,
  );
/** The spec as a read-only API shows it: GET operations only. */
const readable = (ix: Index): Index => ({ ...ix, ops: ix.ops.filter((op) => !writes(op)) });
const host = (ix: Index) => {
  try {
    return new URL(ix.server).host;
  } catch {
    return ix.server;
  }
};

// ─── Names ─────────────────────────────────────────────────────────────────────────────────────

/** What a parameter is called as a tool argument: `Idempotency-Key` -> idempotency_key. */
export const argName = (name: string) =>
  name
    .replace(/\[\]$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase() || "param";

/**
 * A snake_case tool name for each operation. From the operationId where there is one, with any
 * word every operationId ends in dropped (OpenAI's all end in "Method"); otherwise from the
 * method and the path's literal segments. Names are cut to fit and made unique.
 */
export const opNames = (ops: Operation[], room = MAX_NAME): string[] => {
  const raw = ops.map((op) =>
    op.operationId
      ? words(op.operationId)
      : // GET /pets/{petId} -> get_pets_by_pet_id, so it never collides with GET /pets.
        [op.method.toLowerCase(), ...words(op.path.replace(/\{([^}]+)\}/g, " by $1 "))],
  );
  const withId = raw.filter((_, i) => ops[i]!.operationId);
  const last = withId[0]?.at(-1);
  const sharedTail =
    withId.length > 1 && last && withId.every((w) => w.length > 1 && w.at(-1) === last);
  const used = new Map<string, number>();
  return raw.map((w, i) => {
    const parts = sharedTail && ops[i]!.operationId ? w.slice(0, -1) : w;
    let name = parts.join("_").slice(0, room).replace(/_+$/, "") || `op_${i + 1}`;
    const n = (used.get(name) ?? 0) + 1;
    used.set(name, n);
    if (n > 1) name = `${name.slice(0, room - String(n).length - 1)}_${n}`;
    return name;
  });
};

// ─── One tool per operation ────────────────────────────────────────────────────────────────────

type Slot = { arg: string; in: "path" | "query" | "header"; name: string };

/** The argument names of an operation's parameters, made unique where two would collide. */
const slots = (op: Operation): Slot[] => {
  const taken = new Set(["body", "response_find", "response_fields", "user_confirmed"]);
  return op.params.map((p) => {
    let arg = argName(p.name);
    if (taken.has(arg)) arg = `${arg}_${p.in}`;
    for (let i = 2; taken.has(arg); i++) arg = `${argName(p.name)}_${i}`;
    taken.add(arg);
    return { arg, in: p.in, name: p.name };
  });
};

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

const describeOp = (op: Operation, ix: Index) => {
  const lines = [op.summary || `${op.method} ${op.path}`];
  if (op.description && op.description !== op.summary)
    lines.push(clip(op.description, DESCRIPTION_CHARS));
  lines.push(`${op.method} ${op.path} on ${host(ix)}.`);
  if (op.deprecated) lines.push("Deprecated by the API.");
  if (op.unsupportedBody)
    lines.push(`Its body is ${op.unsupportedBody}, which cannot be sent from here.`);
  return lines.join("\n");
};

/** The tool's input schema: each parameter as an argument, the body as `body`. */
const inputOf = (op: Operation, ix: Index, slotList: Slot[]): JSONSchema => {
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  op.params.forEach((p, i) => {
    const s = slotList[i]!;
    const schema = inline(p.schema, ix, { request: true, maxDepth: 4 });
    const where =
      p.in === "header"
        ? `Sent as the ${p.name} header.`
        : s.arg !== p.name
          ? `(${p.in} parameter ${p.name})`
          : "";
    properties[s.arg] = {
      ...schema,
      ...(p.description || schema.description || where
        ? { description: [p.description ?? schema.description, where].filter(Boolean).join(" ") }
        : {}),
    };
    if (p.required) required.push(s.arg);
  });
  if (op.body) {
    const schema = inline(op.body.schema, ix, { request: true, maxDepth: 8 });
    const files =
      op.body.kind === "multipart"
        ? " File fields take an http(s) URL (or a data: URI) to fetch the file from."
        : "";
    properties["body"] = {
      ...schema,
      description: [
        schema.description,
        `The ${op.body.kind === "json" ? "JSON" : op.body.kind} request body.${files}`,
      ]
        .filter(Boolean)
        .join(" "),
    };
    if (op.body.required) required.push("body");
  }
  if (!writes(op)) {
    properties["response_find"] = {
      type: "string",
      description: "Keep only the items of a list response that contain this text, ignoring case.",
    };
    properties["response_fields"] = {
      type: "array",
      items: { type: "string" },
      description: "Keep only these keys of each item (or of a single object).",
    };
  }
  return { type: "object", properties, ...(required.length ? { required } : {}) } as JSONSchema;
};

export type Ready = { api: Api; ix: Index; credential?: Credential };

type CallArgs = Given & { find?: string | undefined; fields?: string[] | undefined };

/** Runs one resolved operation: check, attach the credential, send, restate. */
const run = async (r: Ready, found: Resolved, given: CallArgs): Promise<Result> => {
  const { ix, api, credential } = r;
  const { op } = found;
  // The last word on it, whatever path led here.
  if (api.readOnly && writes(op)) return readOnlyRefusal(api, op, ix);
  const name = `${op.method} ${op.path}`;
  const checked = checkCall(ix, found, given, api.arrays ? { arrays: api.arrays } : {});
  if (checked.errors.length)
    return fail(
      `${name} was not sent: it does not match the API's spec.\n` +
        checked.errors.map((e) => `- ${e}`).join("\n"),
    );
  const auth = credential ? attach(credential.token, op, ix) : undefined;
  const scrub = scrubber([credential?.token, credential?.token.replace(/^(bearer|basic)\s+/i, "")]);
  let url: URL;
  try {
    url = new URL(ix.server + checked.target);
  } catch {
    return fail(`The server "${ix.server}" and path ${checked.path} do not make a URL.`);
  }
  for (const [k, v] of auth?.query ?? []) url.searchParams.append(k, v);
  let body: { body: BodyInit; contentType?: string } | undefined;
  if (op.body && given.body !== undefined) {
    // Enough of the schema written out to tell which multipart fields are files.
    const built = await encode(
      op.body.kind,
      given.body,
      inline(op.body.schema, ix, { maxDepth: 3 }),
    );
    if ("problem" in built) return fail(built.problem);
    body = built;
  }
  const res = await send(
    op.method,
    url.href,
    { ...checked.headers, ...auth?.headers },
    body,
    scrub,
  );
  const sent = {
    method: op.method,
    url: `${ix.server}${checked.path}`,
    ...(Object.keys(checked.query).length ? { query: checked.query } : {}),
    ...(Object.keys(checked.headers).length ? { headers: checked.headers } : {}),
    ...(given.body === undefined ? {} : { body: given.body }),
  };
  if ("problem" in res) return fail(res.problem);
  const notes = [
    ...(checked.unknown.length
      ? [`Sent as given, but not in the spec: ${checked.unknown.join(", ")}. Check for a typo.`]
      : []),
    ...(res.retried ? [`Rate-limited; it went through on try ${res.retried + 1}.`] : []),
    ...(!credential && res.status === 401
      ? ["No credential was attached: put the API key in X-Auth-Token on the connector."]
      : []),
  ];
  if (!res.ok)
    return fail(
      `${explain(host(ix), res)}\nSent: ${JSON.stringify(sent)}` +
        (notes.length ? `\n${notes.join("\n")}` : ""),
    );
  const shaped = shape(res.data, { find: given.find, fields: given.fields });
  notes.push(...shaped.notes);
  return done({
    ...(writes(op) ? { sent } : {}),
    status: res.status,
    ...(res.headers ? { headers: res.headers } : {}),
    ...(notes.length ? { notes } : {}),
    response: shaped.data,
  });
};

/** One tool per operation of a loaded spec. */
export const opTools = (r: Ready, room = MAX_NAME): Tools => {
  const { ix } = r;
  const names = opNames(ix.ops, room);
  return Object.fromEntries(
    ix.ops.map((op, i) => {
      const slotList = slots(op);
      return [
        names[i]!,
        {
          description: describeOp(op, ix),
          input: inputOf(op, ix, slotList),
          annotations: {
            readOnlyHint: !writes(op),
            destructiveHint:
              op.method === "DELETE" || /\/(delete|archive|remove|cancel)$/.test(op.path),
            idempotentHint: op.method === "GET" || op.method === "PUT" || op.method === "DELETE",
            openWorldHint: true,
          },
          ...(writes(op)
            ? { confirm: `Sends ${op.method} ${op.path} to ${host(ix)}, which changes data there.` }
            : {}),
          run: (args: Record<string, unknown>) => {
            const given: CallArgs = { pathParams: {}, query: {}, headers: {} };
            slotList.forEach((s) => {
              const v = args[s.arg];
              if (v === undefined) return;
              const into =
                s.in === "path"
                  ? given.pathParams!
                  : s.in === "query"
                    ? given.query!
                    : given.headers!;
              into[s.name] = v;
            });
            if (args["body"] !== undefined) given.body = args["body"];
            if (typeof args["response_find"] === "string") given.find = args["response_find"];
            if (Array.isArray(args["response_fields"]))
              given.fields = args["response_fields"] as string[];
            return run(r, { op, fromPath: {} }, given);
          },
        },
      ];
    }),
  );
};

// ─── Search + call ─────────────────────────────────────────────────────────────────────────────

const oneLine = (op: Operation) =>
  `${op.method} ${op.path}  ${op.summary}${writes(op) ? "  [needs user_confirmed]" : ""}`;

const full = (op: Operation, ix: Index) => ({
  method: op.method,
  path: op.path,
  ...(op.operationId ? { operationId: op.operationId } : {}),
  summary: op.summary,
  ...(op.description && op.description !== op.summary
    ? { description: clip(op.description, 2000) }
    : {}),
  ...(op.deprecated ? { deprecated: true } : {}),
  rule: writes(op) ? "needs user_confirmed: true" : "runs freely",
  parameters: op.params.map((p) => ({
    name: p.name,
    in: p.in,
    required: p.required,
    ...(p.description ? { description: p.description } : {}),
    schema: inline(p.schema, ix, { request: true, maxDepth: 4 }),
  })),
  ...(op.body
    ? {
        body: {
          kind: op.body.kind,
          required: op.body.required,
          schema: inline(op.body.schema, ix, { request: true, maxDepth: 8 }),
          ...(op.body.example === undefined ? {} : { example: op.body.example }),
        },
      }
    : {}),
});

const searchInput = {
  type: "object",
  properties: {
    query: { type: "string", description: "Keywords; an operation must match all of them." },
    limit: { type: "integer", description: "Most matches to return in full (default 5)." },
  },
} as const;

const doSearch = (
  ix: Index,
  query: string | undefined,
  limit: number | undefined,
): Result | string => {
  const hits = search(ix, query ?? "");
  if (!query?.trim())
    return [`${hits.length} operations in ${ix.title} (${ix.origin}):`]
      .concat(hits.map(oneLine))
      .join("\n");
  if (!hits.length)
    return fail(
      `No operation matches "${query}". Try fewer or different words, or an empty query to list them all.`,
    );
  const n = Math.min(Math.max(limit ?? 5, 1), 20);
  return done({
    matches: hits.slice(0, n).map((op) => full(op, ix)),
    ...(hits.length > n ? { more: hits.slice(n).map(oneLine) } : {}),
  });
};

const callProperties = {
  method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
  path: {
    type: "string",
    description:
      "The path as search shows it (/pets/{petId}, with path_params) or filled in (/pets/42).",
  },
  path_params: {
    type: "object",
    description: "Values for the {placeholders} in path.",
    additionalProperties: true,
  },
  query: {
    type: "object",
    description: "Query parameters the operation takes.",
    additionalProperties: true,
  },
  headers: {
    type: "object",
    description: "Header parameters the operation declares.",
    additionalProperties: true,
  },
  body: { description: "The request body, for operations that take one. File fields take a URL." },
  user_confirmed: {
    type: "boolean",
    description:
      "Required and true for anything but GET. Set it only once the user has agreed to this exact request.",
  },
  response_find: { type: "string", description: "Keep only list items containing this text." },
  response_fields: {
    type: "array",
    items: { type: "string" },
    description: "Keep only these keys.",
  },
} as const;

type RawCall = {
  method?: string;
  path?: string;
  path_params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  body?: unknown;
  user_confirmed?: boolean;
  response_find?: string;
  response_fields?: string[];
};

const doCall = async (r: Ready, args: RawCall, searchName: string): Promise<Result> => {
  if (typeof args.method !== "string" || typeof args.path !== "string")
    return fail(`call needs a method and a path. Find them with ${searchName}.`);
  if (r.api.readOnly && args.method.toUpperCase() !== "GET")
    return readOnlyRefusal(r.api, { method: args.method.toUpperCase(), path: args.path }, r.ix);
  const found = resolve(r.ix, args.method, args.path, `Find one with ${searchName}.`);
  if ("problem" in found) return fail(found.problem);
  if (writes(found.op) && args.user_confirmed !== true)
    return fail(
      `${found.op.method} ${found.op.path} changes data on ${host(r.ix)}, so it needs user_confirmed: true. ` +
        "Nothing was sent. Show the user exactly this request, and call again once they agree.",
    );
  return run(r, found, {
    ...(args.path_params ? { pathParams: args.path_params } : {}),
    ...(args.query ? { query: args.query } : {}),
    ...(args.headers ? { headers: args.headers } : {}),
    ...(args.body === undefined ? {} : { body: args.body }),
    find: args.response_find,
    fields: args.response_fields,
  });
};

/** search + call over one loaded spec, for a spec too big for a tool per operation. */
export const searchTools = (r: Ready, searchName: string): Tools =>
  r.api.readOnly ? readOnlySearchTools(r, searchName) : writableSearchTools(r, searchName);

const writableSearchTools = (r: Ready, searchName: string): Tools => ({
  search: tool({
    description:
      `Search ${r.ix.title}'s operations (${r.ix.ops.length}) by keyword. Returns each match's ` +
      "method, path, parameters and body schema: what call needs. An empty query lists them all.",
    input: searchInput,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: ({ query, limit }) => doSearch(r.ix, query, limit),
  }),
  call: {
    description:
      `Run one ${r.ix.title} operation on ${host(r.ix)}, by method and path as search gives them. ` +
      "Arguments are checked against the spec before anything is sent. GET runs freely; any " +
      "other method needs user_confirmed: true, once the user has agreed to this exact request. " +
      PERSONAL_DETAILS,
    input: { type: "object", required: ["method", "path"], properties: callProperties },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    run: (args: RawCall) => doCall(r, args, searchName),
  },
});

/** search + call for a read-only API: only GET operations are listed, and only GET runs. */
const readOnlySearchTools = (r: Ready, searchName: string): Tools => {
  const { user_confirmed: _, ...props } = callProperties;
  const name = r.api.title ?? r.ix.title;
  return {
    search: tool({
      description:
        `Search ${name}'s read-only operations (${r.ix.ops.length}, all GET) by keyword. Returns ` +
        "each match's path, parameters and what call needs. An empty query lists them all.",
      input: searchInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: ({ query, limit }) => doSearch(r.ix, query, limit),
    }),
    call: {
      description:
        `Run one ${name} GET operation on ${host(r.ix)}, by path as search gives it. Read-only: ` +
        "any other method is refused before anything is sent. Arguments are checked against the " +
        "spec first. The result shows the response headers that matter (paging links, rate " +
        "limit) beside the body. " +
        PERSONAL_DETAILS,
      input: {
        type: "object",
        required: ["method", "path"],
        properties: { ...props, method: { type: "string", enum: ["GET"] } },
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      run: (args: RawCall) => doCall(r, args, searchName),
    },
  };
};

// ─── Generic: the spec named with every call ───────────────────────────────────────────────────

const specArg = {
  spec: {
    type: "string",
    description: "URL of an OpenAPI 3.x or Swagger 2.0 document, JSON or YAML.",
  },
} as const;

/** Loads a spec named in a tool call. No credential ever goes with a generic call. */
const adHoc = async (spec: unknown): Promise<Ready | Result> => {
  if (typeof spec !== "string") return fail("spec: give the URL of an OpenAPI document.");
  let url: URL;
  try {
    url = new URL(spec);
    if (!/^https?:$/.test(url.protocol)) throw new Error();
  } catch {
    return fail(`"${spec}" is not an http(s) URL.`);
  }
  const api: Api = { key: "", spec: url.href, pinned: false, named: false };
  const ix = await loadApi(api);
  return "problem" in ix ? fail(ix.problem) : { api, ix };
};
const isResult = (v: Ready | Result): v is Result => "content" in v;

export const genericTools: Tools = {
  inspect: tool({
    description:
      "Read an OpenAPI (or Swagger) document by URL: its title, server, how it authenticates, " +
      "and every operation in one line each. Start here, then search and call.",
    input: { type: "object", required: ["spec"], properties: specArg },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    run: async ({ spec }) => {
      const r = await adHoc(spec);
      if (isResult(r)) return r;
      const { ix } = r;
      return [
        `${ix.title}${ix.version ? ` ${ix.version}` : ""} — ${ix.origin}`,
        `Server: ${ix.server}`,
        `Authentication: ${
          Object.entries(ix.schemes)
            .map(([k, s]) => `${k} (${s.kind})`)
            .join(", ") || "none declared"
        }`,
        `${ix.ops.length} operations:`,
        ...ix.ops.map(oneLine),
        "",
        "Calls from here carry no credential. For an API that needs one, make a connector for it " +
          "(?spec=<this url>) and put the key in its X-Auth-Token header.",
      ].join("\n");
    },
  }),
  search: tool({
    description: "Search an OpenAPI document's operations by keyword; returns what call needs.",
    input: {
      type: "object",
      required: ["spec"],
      properties: { ...specArg, ...searchInput.properties },
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    run: async ({ spec, query, limit }) => {
      const r = await adHoc(spec);
      return isResult(r) ? r : doSearch(r.ix, query, limit);
    },
  }),
  call: {
    description:
      "Run one operation of the OpenAPI document at spec, against its first server, without any " +
      "credential. GET runs freely; any other method needs user_confirmed: true.",
    input: {
      type: "object",
      required: ["spec", "method", "path"],
      properties: { ...specArg, ...callProperties },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    run: async (args: RawCall & { spec?: string }) => {
      const r = await adHoc(args.spec);
      return isResult(r) ? r : doCall(r, args, "openapi_search");
    },
  },
};

/** The tools for the APIs a connector names. */
export const apiTools = (ready: Ready[], c: Ctx): Tools => {
  const mode = c.params.get("mode");
  const multi = ready.length > 1;
  const sets = ready.map((given) => {
    const r = given.api.readOnly ? { ...given, ix: readable(given.ix) } : given;
    const room = MAX_NAME - (multi ? r.api.key.length + 1 : 0);
    const big = mode === "search" || (mode !== "tools" && r.ix.ops.length > MAX_OP_TOOLS);
    const prefix = multi ? `${r.api.key}_` : "";
    const tools = big ? searchTools(r, `openapi_${prefix}search`) : opTools(r, room);
    return Object.entries(tools).map(([k, v]) => [prefix + k, v] as const);
  });
  return Object.fromEntries(sets.flat());
};
