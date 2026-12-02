/**
 * OpenAPI documents read into something tools can use: an index of operations to search, a call
 * resolved against it, and arguments checked against its schemas before a byte is sent.
 *
 * It reads OpenAPI 3.0 and 3.1, and Swagger 2.0 by translating it on the way in. `$ref`s are
 * followed as JSON pointers within the one document; a reference to another file is reported
 * rather than fetched. Used by mcp-printify (a vendored spec, three tools) and mcp-openapi (any
 * spec by URL, one tool per operation).
 *
 * Nothing here throws at a caller. A document that cannot be read becomes `{ problem }`, which
 * the status page and every tool result report in words.
 */

export type Schema = {
  $ref?: string;
  type?: string | string[];
  nullable?: boolean;
  description?: string;
  title?: string;
  enum?: unknown[];
  const?: unknown;
  format?: string;
  pattern?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  oneOf?: Schema[];
  anyOf?: Schema[];
  allOf?: Schema[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  readOnly?: boolean;
  writeOnly?: boolean;
  default?: unknown;
  [extra: string]: unknown;
};

export type Param = {
  name: string;
  in: "path" | "query" | "header";
  required: boolean;
  description?: string;
  schema: Schema;
  /** How an array or object is written into the query: OpenAPI's `style`, `explode`. */
  style?: string;
  explode?: boolean;
};

/** How a body travels. `multipart` and `form` are built from an object's fields. */
export type BodyKind = "json" | "multipart" | "form";

export type Operation = {
  method: string;
  /** The path as the spec writes it, placeholders and all: /v1/shops/{shop_id}/products.json */
  path: string;
  operationId?: string;
  summary: string;
  description?: string;
  tag?: string;
  deprecated?: boolean;
  params: Param[];
  body?: { kind: BodyKind; schema: Schema; required: boolean; example?: unknown };
  /** A body the spec describes only in a media type this cannot send (XML, octet-stream…). */
  unsupportedBody?: string;
  /** Alternatives, each naming schemes that must all apply. Undefined: the document default. */
  security?: string[][];
  /** Matches a path with its placeholders filled in, capturing each value. */
  filled: RegExp;
  /** How many segments are literal: the tie-break when a filled-in path fits two templates. */
  literals: number;
};

/** A security scheme, reduced to what decides how a credential is attached to a request. */
export type Scheme =
  | { kind: "bearer" }
  | { kind: "basic" }
  | { kind: "apiKey"; in: "header" | "query" | "cookie"; name: string }
  | { kind: "oauth2" | "openIdConnect" | "other"; note: string };

export type Index = {
  ops: Operation[];
  /** components.schemas (or Swagger's definitions), by name. */
  schemas: Record<string, Schema>;
  /** Follows a local `$ref`, or undefined when it points at nothing. */
  ref(ref: string): Schema | undefined;
  /** The first server, absolute, without a trailing slash. Empty when the spec names none. */
  server: string;
  title: string;
  description?: string;
  version?: string;
  schemes: Record<string, Scheme>;
  /** The document-wide security requirement. */
  security: string[][];
  /** Where the copy came from, for the status page. */
  origin: string;
};
export type Loaded = Index | { problem: string };

type Doc = {
  openapi?: string;
  swagger?: string;
  info?: { title?: string; description?: string; version?: string };
  "x-vendored"?: { source?: string; retrieved?: string };
  servers?: { url?: string; variables?: Record<string, { default?: string }> }[];
  host?: string;
  basePath?: string;
  schemes?: string[];
  consumes?: string[];
  security?: Record<string, string[]>[];
  securityDefinitions?: Record<string, RawScheme>;
  paths?: Record<string, Record<string, unknown>>;
  definitions?: Record<string, Schema>;
  components?: { schemas?: Record<string, Schema>; securitySchemes?: Record<string, RawScheme> };
};
type RawScheme = { type?: string; scheme?: string; in?: string; name?: string };
type RawOp = {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  deprecated?: boolean;
  parameters?: unknown[];
  requestBody?: unknown;
  consumes?: string[];
  security?: Record<string, string[]>[];
};
type RawParam = Omit<Partial<Param>, "in"> & {
  in?: string;
  type?: string;
  items?: Schema;
  enum?: unknown[];
  format?: string;
  collectionFormat?: string;
  default?: unknown;
};
type RawBody = {
  required?: boolean;
  content?: Record<string, { schema?: Schema; example?: unknown }>;
};

const METHODS = ["get", "post", "put", "patch", "delete"];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Headers a tool never takes from its caller: the transport and the credential own these. */
const RESERVED_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-length",
  "accept",
  "host",
  "cookie",
  "user-agent",
]);

/** A JSON pointer within `root`, as `#/a/b~1c`. */
const pointer = (root: unknown, ref: string): unknown => {
  if (!ref.startsWith("#")) throw new Error(`${ref} points into another document`);
  let at: unknown = root;
  for (const raw of ref.slice(1).split("/").slice(1)) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
};

const requirements = (list: Record<string, string[]>[] | undefined): string[][] | undefined =>
  list?.map((r) => Object.keys(r));

const schemeOf = (raw: RawScheme): Scheme => {
  const type = raw.type ?? "";
  if (type === "http" && /^bearer$/i.test(raw.scheme ?? "")) return { kind: "bearer" };
  if ((type === "http" && /^basic$/i.test(raw.scheme ?? "")) || type === "basic")
    return { kind: "basic" };
  if (
    type === "apiKey" &&
    raw.name &&
    (raw.in === "header" || raw.in === "query" || raw.in === "cookie")
  )
    return { kind: "apiKey", in: raw.in, name: raw.name };
  // Most OAuth2 APIs take the access token as a bearer token; the note says where to get one.
  if (type === "oauth2") return { kind: "oauth2", note: "OAuth2: send an access token as Bearer." };
  if (type === "openIdConnect") return { kind: "openIdConnect", note: "OpenID Connect token." };
  return { kind: "other", note: `${type || "unknown"} scheme` };
};

/** The first server as an absolute URL: variables at their defaults, relative ones resolved. */
const serverOf = (d: Doc, source?: string): string => {
  let url = "";
  if (d.servers?.length) {
    const s = d.servers[0]!;
    url = (s.url ?? "").replace(/\{([^}]+)\}/g, (_, v: string) => s.variables?.[v]?.default ?? "");
  } else if (d.host || d.basePath) {
    const scheme = d.schemes?.includes("https") ? "https" : (d.schemes?.[0] ?? "https");
    url = d.host ? `${scheme}://${d.host}${d.basePath ?? ""}` : (d.basePath ?? "");
  }
  if (!url && source) url = "/";
  try {
    return new URL(url, source).href.replace(/\/+$/, "");
  } catch {
    return url.replace(/\/+$/, "");
  }
};

/** The Swagger 2.0 way of writing a parameter's type, as a schema. */
const v2Schema = (p: RawParam): Schema => {
  const out: Schema = {};
  const raw = p as Record<string, unknown>;
  for (const k of ["type", "items", "enum", "format", "default", "minimum", "maximum"])
    if (raw[k] !== undefined) out[k] = raw[k];
  if (p.type === "file") return { type: "string", format: "binary" };
  return out;
};

const PREFERRED: [RegExp, BodyKind][] = [
  [/^application\/(.+\+)?json\b/i, "json"],
  [/^multipart\/form-data\b/i, "multipart"],
  [/^application\/x-www-form-urlencoded\b/i, "form"],
  [/^\*\/\*$/, "json"],
];

export type BuildOptions = {
  /** What the document is called in a problem: "The vendored spec", "The spec at …". */
  label?: string;
  /** The URL it was read from: relative server URLs resolve against it. */
  source?: string;
};

/** Turns an OpenAPI or Swagger document into an index, or says what is wrong with it. */
export const buildIndex = (doc: unknown, opts: BuildOptions = {}): Loaded => {
  const label = opts.label ?? "The spec";
  try {
    const d = doc as Doc;
    if (!d || typeof d !== "object" || Array.isArray(d))
      return { problem: `${label} is not an object.` };
    if (!d.openapi && !d.swagger && !d.paths)
      return { problem: `${label} is not an OpenAPI document: it has no openapi or paths.` };
    if (!d.paths || !Object.keys(d.paths).length) return { problem: `${label} has no paths.` };
    const server = serverOf(d, opts.source);
    if (!server) return { problem: `${label} names no server.` };
    const v2 = !!d.swagger;

    const follow = <T>(v: unknown, depth = 0): T => {
      const ref = (v as { $ref?: string } | undefined)?.$ref;
      if (!ref) return v as T;
      if (depth > 20) throw new Error(`${ref} refers to itself`);
      const target = pointer(d, ref);
      if (target === undefined) throw new Error(`nothing at ${ref}`);
      return follow<T>(target, depth + 1);
    };

    const ops: Operation[] = [];
    for (const [path, rawItem] of Object.entries(d.paths)) {
      const item = follow<Record<string, unknown>>(rawItem);
      const shared = (item["parameters"] as unknown[] | undefined) ?? [];
      for (const method of METHODS) {
        const op = item[method] as RawOp | undefined;
        if (!op) continue;
        // An operation's own parameter replaces a path-level one of the same name and place.
        const params = new Map<string, Param>();
        let body: Operation["body"];
        let unsupportedBody: string | undefined;
        const formFields: Record<string, Schema> = {};
        const formRequired: string[] = [];
        for (const raw of [...shared, ...(op.parameters ?? [])]) {
          const p = follow<RawParam>(raw);
          if (!p.name || !p.in) continue;
          if (v2 && p.in === "body") {
            body = { kind: "json", schema: p.schema ?? {}, required: p.required === true };
            continue;
          }
          if (v2 && p.in === "formData") {
            formFields[p.name] = {
              ...v2Schema(p),
              ...(p.description ? { description: p.description } : {}),
            };
            if (p.required) formRequired.push(p.name);
            continue;
          }
          if (p.in !== "path" && p.in !== "query" && p.in !== "header") continue;
          if (p.in === "header" && RESERVED_HEADERS.has(p.name.toLowerCase())) continue;
          const style =
            p.style ??
            (v2 && p.collectionFormat
              ? { multi: "form", csv: "form", ssv: "spaceDelimited", pipes: "pipeDelimited" }[
                  p.collectionFormat
                ]
              : undefined);
          const explode = p.explode ?? (v2 ? p.collectionFormat === "multi" : undefined);
          params.set(`${p.in}:${p.name}`, {
            name: p.name,
            in: p.in,
            required: p.in === "path" || p.required === true,
            ...(p.description ? { description: String(p.description).trim() } : {}),
            schema: v2 ? v2Schema(p) : (p.schema ?? {}),
            ...(style ? { style } : {}),
            ...(explode === undefined ? {} : { explode }),
          });
        }
        const names = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
        for (const n of names)
          if (!params.has(`path:${n}`))
            params.set(`path:${n}`, { name: n, in: "path", required: true, schema: {} });

        if (Object.keys(formFields).length) {
          const multipart = [...(op.consumes ?? d.consumes ?? [])].some((c) =>
            /multipart/i.test(c),
          );
          body = {
            kind:
              multipart || Object.values(formFields).some((f) => f.format === "binary")
                ? "multipart"
                : "form",
            schema: { type: "object", properties: formFields, required: formRequired },
            required: formRequired.length > 0,
          };
        }
        if (!v2 && op.requestBody) {
          const rb = follow<RawBody>(op.requestBody);
          const types = Object.keys(rb.content ?? {});
          let chosen: [string, BodyKind] | undefined;
          for (const [re, kind] of PREFERRED) {
            const t = types.find((x) => re.test(x));
            if (t) {
              chosen = [t, kind];
              break;
            }
          }
          if (chosen) {
            const media = rb.content![chosen[0]]!;
            body = {
              kind: chosen[1],
              schema: media.schema ?? {},
              required: rb.required === true,
              ...(media.example === undefined ? {} : { example: media.example }),
            };
          } else if (types.length) unsupportedBody = types.join(", ");
        }

        const security = requirements(op.security);
        ops.push({
          method: method.toUpperCase(),
          path,
          ...(op.operationId ? { operationId: op.operationId } : {}),
          summary: (op.summary ?? op.description ?? "").trim(),
          ...(op.description ? { description: op.description.trim() } : {}),
          ...(op.tags?.[0] ? { tag: op.tags[0] } : {}),
          ...(op.deprecated ? { deprecated: true } : {}),
          params: [...params.values()],
          ...(body ? { body } : {}),
          ...(unsupportedBody ? { unsupportedBody } : {}),
          ...(security ? { security } : {}),
          filled: new RegExp(
            "^" +
              path
                .split(/\{[^}]+\}/)
                .map(escape)
                .join("([^/]+?)") +
              "$",
          ),
          literals: path.split("/").filter((s) => s && !s.includes("{")).length,
        });
      }
    }
    if (!ops.length) return { problem: `${label} has paths but no operations.` };
    const rawSchemes = (v2 ? d.securityDefinitions : d.components?.securitySchemes) ?? {};
    const schemes = Object.fromEntries(
      Object.entries(rawSchemes).map(([k, v]) => [k, schemeOf(follow<RawScheme>(v))]),
    );
    const v = d["x-vendored"];
    const version = d.openapi
      ? `OpenAPI ${d.openapi}`
      : d.swagger
        ? `Swagger ${d.swagger}`
        : "OpenAPI ?";
    return {
      ops,
      schemas: (v2 ? d.definitions : d.components?.schemas) ?? {},
      ref: (r) => {
        try {
          return follow<Schema | undefined>({ $ref: r });
        } catch {
          return undefined;
        }
      },
      server,
      title: d.info?.title?.trim() || new URL(server || "https://unknown.invalid").hostname,
      ...(d.info?.description ? { description: d.info.description.trim() } : {}),
      ...(d.info?.version ? { version: d.info.version } : {}),
      schemes,
      security: requirements(d.security) ?? [],
      origin: v
        ? `${version} from ${v.source ?? "an unknown source"}, retrieved ${v.retrieved ?? "?"}`
        : `${version}${opts.source ? ` from ${opts.source}` : ""}`,
    };
  } catch (e) {
    return { problem: `${label} could not be read: ${e instanceof Error ? e.message : e}` };
  }
};

// ─── Reading schemas ───────────────────────────────────────────────────────────────────────────

export const deref = (s: Schema | undefined, ix: Index): Schema => {
  let at = s ?? {};
  for (let i = 0; at.$ref && i < 20; i++) at = ix.ref(at.$ref) ?? {};
  return at;
};

export type InlineOptions = {
  /** A request is being described: drop readOnly properties, and vendor `x-` keys. */
  request?: boolean;
  /** Below this depth a schema is summarised by its type and description. */
  maxDepth?: number;
};

const DROP = new Set(["discriminator", "xml", "externalDocs", "example", "examples"]);
const refName = (ref: string) => ref.split("/").pop() ?? ref;

/** A schema with every `$ref` written out, so a reader needs nothing else. Cycles are cut. */
export const inline = (
  s: Schema | undefined,
  ix: Index,
  opts: InlineOptions = {},
  seen: string[] = [],
  depth = 0,
): Schema => {
  if (!s) return {};
  if (s.$ref) {
    const name = refName(s.$ref);
    if (seen.includes(s.$ref)) return { description: `(${name}, as above)` };
    const target = ix.ref(s.$ref);
    if (!target) return { description: `(${name}: not found in the spec)` };
    return inline(target, ix, opts, [...seen, s.$ref], depth);
  }
  if (opts.maxDepth !== undefined && depth >= opts.maxDepth) {
    const out: Schema = {};
    if (s.type) out.type = s.type;
    else if (s.properties) out.type = "object";
    out.description = [s.description, "(nested fields not shown: see the API docs)"]
      .filter(Boolean)
      .join(" ");
    return out;
  }
  const next = (x: Schema) => inline(x, ix, opts, seen, depth + 1);
  const many = (list?: Schema[]) => list?.map(next);
  const base: Schema = {};
  for (const [k, v] of Object.entries(s)) {
    if (opts.request && (k.startsWith("x-") || DROP.has(k))) continue;
    base[k] = v;
  }
  let properties: Record<string, Schema> | undefined;
  if (s.properties) {
    properties = {};
    for (const [k, v] of Object.entries(s.properties)) {
      if (opts.request && deref(v, ix).readOnly) continue;
      properties[k] = next(v);
    }
  }
  return {
    ...base,
    ...(properties ? { properties } : {}),
    ...(properties && s.required ? { required: s.required.filter((r) => r in properties!) } : {}),
    ...(s.items ? { items: next(s.items) } : {}),
    ...(typeof s.additionalProperties === "object"
      ? { additionalProperties: next(s.additionalProperties) }
      : {}),
    ...(s.oneOf ? { oneOf: many(s.oneOf)! } : {}),
    ...(s.anyOf ? { anyOf: many(s.anyOf)! } : {}),
    ...(s.allOf ? { allOf: many(s.allOf)! } : {}),
  };
};

// ─── Finding an operation ──────────────────────────────────────────────────────────────────────

/** Every property name a body schema mentions, at any depth: what a keyword may be hiding in. */
const propertyNames = (s: Schema | undefined, ix: Index, seen = new Set<Schema>()): string[] => {
  const at = deref(s, ix);
  if (seen.has(at)) return [];
  seen.add(at);
  return [
    ...Object.entries(at.properties ?? {}).flatMap(([k, v]) => [k, ...propertyNames(v, ix, seen)]),
    ...(at.items ? propertyNames(at.items, ix, seen) : []),
    ...[...(at.oneOf ?? []), ...(at.anyOf ?? []), ...(at.allOf ?? [])].flatMap((x) =>
      propertyNames(x, ix, seen),
    ),
  ];
};

/** camelCase and snake_case split apart, so "blueprint" finds blueprint_id and listBlueprints. */
export const words = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
/** "variants" and "variant" should find each other. */
const stem = (w: string) => (w.length > 3 && !w.endsWith("ss") ? w.replace(/s$/, "") : w);

/**
 * Operations matching every keyword, best first. A word in the path or summary counts for more
 * than one buried in a description or a body field. With no keywords, every operation.
 */
export const search = (ix: Index, query: string): Operation[] => {
  const wanted = words(query).map(stem);
  if (!wanted.length) return ix.ops;
  const scored = ix.ops.map((op) => {
    const strong = words(
      `${op.method} ${op.path} ${op.summary} ${op.tag ?? ""} ${op.operationId ?? ""}`,
    ).map(stem);
    const weak = words(
      [
        op.description ?? "",
        ...op.params.flatMap((p) => [p.name, p.description ?? ""]),
        ...propertyNames(op.body?.schema, ix),
      ].join(" "),
    ).map(stem);
    let score = 0;
    for (const w of wanted) {
      const hit = (list: string[]) =>
        list.some((x) => x.startsWith(w) || (x.length > 3 && w.startsWith(x)));
      if (hit(strong)) score += 3;
      else if (hit(weak)) score += 1;
      else return { op, score: 0 };
    }
    // Among equals, the shorter path is the more general operation, which is usually the one meant.
    return { op, score: score - op.path.length / 1000 };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((s) => s.op);
};

export type Resolved = { op: Operation; fromPath: Record<string, string> };

/**
 * The operation a method and path name. The path may be the spec's template
 * (/v1/shops/{shop_id}/products.json, values in path_params) or already filled in
 * (/v1/shops/123/products.json), in which case the values are read back out of it.
 * `notFound` is appended when nothing matches: where to look instead.
 */
export const resolve = (
  ix: Index,
  method: string,
  path: string,
  notFound = "",
): Resolved | { problem: string } => {
  const m = method.trim().toUpperCase();
  const clean = "/" + (path.trim().split(/[?#]/)[0] ?? "").replace(/^\/+/, "");
  const exact = ix.ops.find((o) => o.method === m && o.path === clean);
  if (exact) return { op: exact, fromPath: {} };
  const fits = ix.ops.filter((o) => o.filled.test(clean)).sort((a, b) => b.literals - a.literals);
  const op = fits.find((o) => o.method === m);
  if (op) {
    const values = clean.match(op.filled)!.slice(1);
    const names = [...op.path.matchAll(/\{([^}]+)\}/g)].map((x) => x[1]!);
    const fromPath: Record<string, string> = {};
    try {
      names.forEach((n, i) => (fromPath[n] = decodeURIComponent(values[i] ?? "")));
    } catch {
      return { problem: `${clean} has a malformed percent-escape.` };
    }
    return { op, fromPath };
  }
  const others = [...new Set(fits.map((o) => o.method))];
  return {
    problem: others.length
      ? `${clean} exists, but not with ${m}: it takes ${others.join(", ")}.`
      : `No operation at ${m} ${clean}.${notFound ? ` ${notFound}` : ""}`,
  };
};

// ─── Validating a call ─────────────────────────────────────────────────────────────────────────

const kind = (v: unknown) =>
  v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
const fitsType = (type: string, v: unknown) => {
  const k = kind(v);
  return type === "number" ? k === "integer" || k === "number" : type === k;
};
const typesOf = (s: Schema): string[] | undefined => {
  const t = s.type ?? (s.properties ? "object" : s.items ? "array" : undefined);
  return t === undefined ? undefined : [t].flat();
};

export type Findings = { errors: string[]; unknown: string[] };

/**
 * Checks a value against a schema, using the keywords specs commonly use. `errors` are reasons
 * not to send it. `unknown` are fields the spec does not describe: most specs do not forbid
 * extra fields, so they are passed on, and reported so a typo does not go unseen.
 */
export const check = (schema: Schema | undefined, v: unknown, at: string, ix: Index): Findings => {
  const s = deref(schema, ix);
  const out: Findings = { errors: [], unknown: [] };
  const bad = (msg: string) => void out.errors.push(`${at}: ${msg}`);
  const merge = (f: Findings) => {
    out.errors.push(...f.errors);
    out.unknown.push(...f.unknown);
  };
  const types = typesOf(s);
  if (v === null) {
    if (!s.nullable && types && !types.includes("null"))
      bad(`must be ${types.join(" or ")}, not null`);
    return out;
  }
  for (const part of s.allOf ?? []) merge(check(part, v, at, ix));
  const alternatives = s.oneOf ?? s.anyOf;
  if (alternatives?.length) {
    // Alternatives often overlap (a line item by product, by blueprint or by SKU), so one fitting
    // is enough; when none does, the closest one's complaints are the useful ones.
    const tried = alternatives.map((a) => check(a, v, at, ix));
    const best = tried.reduce((a, b) => (b.errors.length < a.errors.length ? b : a));
    if (best.errors.length)
      bad(
        `fits none of the ${alternatives.length} accepted shapes. Closest: ` +
          best.errors.join("; "),
      );
    else out.unknown.push(...best.unknown);
  }
  if (types && !types.some((t) => fitsType(t, v))) {
    bad(`must be ${types.filter((t) => t !== "null").join(" or ")}, got ${kind(v)}`);
    return out;
  }
  if (s.const !== undefined && JSON.stringify(s.const) !== JSON.stringify(v))
    bad(`must be ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.includes(v))
    bad(`must be one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  if (typeof v === "number") {
    if (s.minimum !== undefined && v < s.minimum) bad(`must be at least ${s.minimum}`);
    if (s.maximum !== undefined && v > s.maximum) bad(`must be at most ${s.maximum}`);
  }
  if (typeof v === "string") {
    if (s.minLength !== undefined && v.length < s.minLength)
      bad(`must be at least ${s.minLength} characters`);
    if (s.maxLength !== undefined && v.length > s.maxLength)
      bad(`must be at most ${s.maxLength} characters, is ${v.length}`);
    if (s.format === "uri" && !URL.canParse(v)) bad("must be an absolute URL");
    if (s.pattern) {
      let re: RegExp | undefined;
      try {
        re = new RegExp(s.pattern, "u");
      } catch {
        // A pattern in a dialect JavaScript cannot read is the server's to enforce.
      }
      if (re && !re.test(v)) bad(`must match ${s.pattern}`);
    }
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems)
      bad(`needs at least ${s.minItems} items`);
    if (s.maxItems !== undefined && v.length > s.maxItems)
      bad(`takes at most ${s.maxItems} items, has ${v.length}`);
    if (s.items) v.forEach((item, i) => merge(check(s.items, item, `${at}[${i}]`, ix)));
  } else if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    for (const name of s.required ?? [])
      if (obj[name] === undefined) bad(`is missing required "${name}"`);
    for (const [name, value] of Object.entries(obj)) {
      if (value === undefined) continue;
      const prop = s.properties?.[name];
      if (prop) merge(check(prop, value, `${at}.${name}`, ix));
      else if (typeof s.additionalProperties === "object")
        merge(check(s.additionalProperties, value, `${at}.${name}`, ix));
      else if (s.additionalProperties === false) bad(`does not take "${name}"`);
      else if (s.properties && !alternatives?.length && !s.allOf?.length)
        out.unknown.push(`${at}.${name}`);
    }
  }
  return out;
};

/**
 * A path, query or header value arrives as whatever JSON type the caller found natural, and
 * leaves as text, so `5`, `"5"` and (for a "0"/"1" flag) `1` are all acceptable ways to say the
 * same thing. An object given where the spec wants a string is JSON-encoded, which is how APIs
 * that take filter objects in the query (OpenAI Ads' `filters[]`) expect them. Returns the value
 * as the schema types it, or the original for `check` to complain about.
 */
const coerce = (schema: Schema, v: unknown, ix: Index): unknown => {
  const s = deref(schema, ix);
  const types = typesOf(s) ?? [];
  if (types.includes("array") && !Array.isArray(v) && v !== undefined && v !== null)
    return [coerce(s.items ?? {}, v, ix)];
  if (Array.isArray(v) && s.items) return v.map((x) => coerce(s.items!, x, ix));
  if ((types.includes("integer") || types.includes("number")) && typeof v === "string") {
    const n = Number(v);
    return v.trim() !== "" && Number.isFinite(n) ? n : v;
  }
  if (types.includes("string") && !types.includes("object")) {
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (v && typeof v === "object") return JSON.stringify(v);
  }
  if (types.includes("boolean") && (v === "true" || v === "false")) return v === "true";
  return v;
};

/**
 * How arrays go into a query string when the spec's own `style` is not to be trusted:
 *   repeat     ids=1&ids=2       (OpenAPI's default, form + explode)
 *   brackets   ids[]=1&ids[]=2   (Rails, PHP, and OpenAI's Ads API)
 *   comma      ids=1,2
 * Undefined follows each parameter's own `style` and `explode`.
 */
export type ArrayStyle = "repeat" | "brackets" | "comma";

const scalar = (v: unknown) => (typeof v === "object" ? JSON.stringify(v) : String(v));

/** One query parameter as name/value pairs. */
const queryPairs = (p: Param, v: unknown, override?: ArrayStyle): [string, string][] => {
  if (Array.isArray(v)) {
    const style =
      override ??
      (p.explode === false || (p.style && p.style !== "form")
        ? p.style === "spaceDelimited"
          ? "space"
          : p.style === "pipeDelimited"
            ? "pipe"
            : "comma"
        : "repeat");
    const items = v.map(scalar);
    if (style === "brackets") {
      const name = p.name.endsWith("[]") ? p.name : `${p.name}[]`;
      return items.map((x) => [name, x]);
    }
    if (style === "repeat") return items.map((x) => [p.name, x]);
    const sep = style === "space" ? " " : style === "pipe" ? "|" : ",";
    return [[p.name, items.join(sep)]];
  }
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    if (p.style === "deepObject") return entries.map(([k, x]) => [`${p.name}[${k}]`, scalar(x)]);
    if (p.style === "form" && p.explode !== false) return entries.map(([k, x]) => [k, scalar(x)]);
    return [[p.name, JSON.stringify(v)]];
  }
  return [[p.name, String(v)]];
};

export type Checked = {
  errors: string[];
  unknown: string[];
  /** The path with its placeholders filled, and the query string appended. Empty on error. */
  target: string;
  /** The same, without the query string: what a result restates as "the path". */
  path: string;
  /** The query as sent; a parameter given several values has a list. */
  query: Record<string, string | string[]>;
  /** Header parameters the operation declares, as sent. */
  headers: Record<string, string>;
};

export type Given = {
  pathParams?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  body?: unknown;
};

/** Everything about a call that the spec can judge, before a byte is sent. */
export const checkCall = (
  ix: Index,
  { op, fromPath }: Resolved,
  given: Given,
  opts: {
    arrays?: ArrayStyle;
    /** Judge a missing body as an empty one even where the spec does not mark it required. */
    bodyAlwaysChecked?: boolean;
  } = {},
): Checked => {
  const errors: string[] = [];
  const unknown: string[] = [];
  const add = (f: Findings) => {
    errors.push(...f.errors);
    unknown.push(...f.unknown);
  };

  const inPath = op.params.filter((p) => p.in === "path");
  const values: Record<string, unknown> = { ...fromPath, ...given.pathParams };
  for (const name of Object.keys(given.pathParams ?? {})) {
    if (!inPath.some((p) => p.name === name))
      errors.push(
        `path_params.${name}: ${op.path} has no such placeholder` +
          (inPath.length ? ` (it has ${inPath.map((p) => p.name).join(", ")})` : ""),
      );
    else if (name in fromPath && String(fromPath[name]) !== String(given.pathParams![name]))
      errors.push(`path_params.${name}: the path already says ${fromPath[name]}`);
  }
  let path = op.path;
  for (const p of inPath) {
    const raw = values[p.name];
    if (raw === undefined || raw === null || raw === "") {
      errors.push(`path_params.${p.name}: required by ${op.path}`);
      continue;
    }
    const v = coerce(p.schema, raw, ix);
    add(check(p.schema, v, `path_params.${p.name}`, ix));
    const text = String(v);
    if (typeof v === "object" || /^\.{1,2}$/.test(text) || /[/\\?#\s]/.test(text))
      errors.push(`path_params.${p.name}: must be a plain ID`);
    path = path.replace(`{${p.name}}`, encodeURIComponent(text));
  }

  const inQuery = op.params.filter((p) => p.in === "query");
  const query: Record<string, string | string[]> = {};
  const pairs: [string, string][] = [];
  const takenQuery = new Set<string>();
  for (const [name, raw] of Object.entries(given.query ?? {})) {
    if (raw === undefined || raw === null) continue;
    const p = inQuery.find((q) => q.name === name || q.name === `${name}[]`);
    if (!p) {
      errors.push(
        `query.${name}: ${op.method} ${op.path} takes ` +
          (inQuery.length
            ? `only ${inQuery.map((q) => q.name).join(", ")}`
            : "no query parameters"),
      );
      continue;
    }
    takenQuery.add(p.name);
    const v = coerce(p.schema, raw, ix);
    add(check(p.schema, v, `query.${name}`, ix));
    for (const [k, x] of queryPairs(p, v, opts.arrays)) {
      pairs.push([k, x]);
      const had = query[k];
      // A list, even of one, is restated as a list, so the restatement reads as it was given.
      query[k] = had === undefined ? (Array.isArray(v) ? [x] : x) : [had].flat().concat(x);
    }
  }
  for (const p of inQuery)
    if (p.required && !takenQuery.has(p.name)) errors.push(`query.${p.name}: required`);

  const inHeader = op.params.filter((p) => p.in === "header");
  const headers: Record<string, string> = {};
  for (const [name, raw] of Object.entries(given.headers ?? {})) {
    if (raw === undefined || raw === null) continue;
    const p = inHeader.find((h) => h.name.toLowerCase() === name.toLowerCase());
    if (!p) {
      errors.push(`headers.${name}: ${op.method} ${op.path} declares no such header`);
      continue;
    }
    const v = coerce(p.schema, raw, ix);
    add(check(p.schema, v, `headers.${p.name}`, ix));
    const text = scalar(v);
    if (/[\r\n]/.test(text)) errors.push(`headers.${p.name}: must be one line`);
    headers[p.name] = text;
  }
  for (const p of inHeader)
    if (p.required && !(p.name in headers)) errors.push(`headers.${p.name}: required`);

  if (given.body !== undefined && !op.body)
    errors.push(
      op.unsupportedBody
        ? `body: ${op.method} ${op.path} takes a ${op.unsupportedBody} body, which cannot be sent from here`
        : `body: ${op.method} ${op.path} takes no body`,
    );
  // A body left out is judged as an empty one, so "you forgot the body" names what it needs.
  else if (op.body && (given.body !== undefined || op.body.required || opts.bodyAlwaysChecked))
    add(check(op.body.schema, given.body ?? {}, "body", ix));

  const qs = pairs.map(([k, x]) => `${encodeURIComponent(k)}=${encodeURIComponent(x)}`).join("&");
  return {
    errors,
    unknown,
    path,
    target: errors.length ? "" : path + (qs ? `?${qs}` : ""),
    query,
    headers,
  };
};

// ─── Shrinking a response to what was asked for ────────────────────────────────────────────────

/** Past this, a result is cut down: a catalogue listing runs to megabytes. */
export const MAX_CHARS = 60_000;

export type Shaping = { find?: string | undefined; fields?: string[] | undefined };

/**
 * The list inside a response: the response itself, the `data` of a paginated one, or the one
 * array a small wrapper exists to carry (`{ id, title, variants }`). A single thing with many
 * fields that happens to hold one array is left whole.
 */
const listIn = (data: unknown): { items: unknown[]; put(items: unknown[]): unknown } | null => {
  if (Array.isArray(data)) return { items: data, put: (items) => items };
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  const arrays = Object.keys(obj).filter((k) => Array.isArray(obj[k]));
  const key = Array.isArray(obj["data"])
    ? "data"
    : arrays.length === 1 && Object.keys(obj).length <= 3
      ? arrays[0]
      : undefined;
  return key ? { items: obj[key] as unknown[], put: (items) => ({ ...obj, [key]: items }) } : null;
};

const pick = (item: unknown, fields: string[]) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(fields.filter((f) => f in item).map((f) => [f, (item as never)[f]]))
    : item;

/**
 * Applies `find` and `fields`, then cuts a list that is still too long to hand back. The notes
 * say what was left out, so a short answer is never mistaken for a complete one.
 */
export const shape = (data: unknown, { find, fields }: Shaping, max = MAX_CHARS) => {
  const notes: string[] = [];
  const list = listIn(data);
  if (!list) {
    if (find) notes.push("find was ignored: the response is not a list.");
    const one = fields?.length ? pick(data, fields) : data;
    const size = JSON.stringify(one ?? null).length;
    if (size <= max) return { data: one, notes };
    notes.push(`The response is ${size} characters; only the start is shown. Use fields.`);
    return { data: JSON.stringify(one).slice(0, max) + "…", notes };
  }
  let items = list.items;
  const total = items.length;
  if (find) {
    const needle = find.toLowerCase();
    items = items.filter((i) => JSON.stringify(i).toLowerCase().includes(needle));
    notes.push(`find "${find}" kept ${items.length} of ${total} items.`);
  }
  if (fields?.length) items = items.map((i) => pick(i, fields));
  const kept = items.length;
  while (items.length > 1 && JSON.stringify(items).length > max)
    items = items.slice(0, Math.ceil(items.length / 2));
  if (items.length < kept)
    notes.push(
      `Too long to show in full: the first ${items.length} of ${kept} items are here. ` +
        "Narrow it with find (text an item must contain) or fields (the keys to keep).",
    );
  return { data: list.put(items), notes };
};
