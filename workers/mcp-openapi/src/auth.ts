/**
 * Where a call's credential comes from, and how it is attached.
 *
 * Two sources, the first that applies winning:
 *
 *  1. X-Auth-Token on the connector. Used only on a connector that names exactly one API (and no
 *     WordPress site, which reads the same header), so a key never reaches an API it was not
 *     meant for. Nothing is stored here; the key stays with whoever configured the connector.
 *  2. OPENAPI_KEYS: a named API's key, held in a secret, for the Cloudflare Access emails listed
 *     against it. Only for a named API whose server is pinned by its preset, so that neither the
 *     connector (?server=) nor the spec's own servers can send a stored key anywhere else.
 *
 * The spec's security schemes say how the key travels: Bearer, Basic, or an API key in a header,
 * the query or a cookie. A key that already starts "Bearer " or "Basic " is sent as written.
 */
import type { Ctx } from "../../../core/mcp";
import type { Index, Operation, Scheme } from "../../../core/openapi";
import { readJsonVar, type Api } from "./apis";

export type Credential = { token: string; source: string };

/** Why the header was or was not used, for the status page. */
export const headerVerdict = (c: Ctx, apis: Api[]): { use: boolean; why: string } => {
  const value = c.headers["x-auth-token"];
  if (value === undefined) return { use: false, why: "X-Auth-Token: not sent" };
  if (apis.length !== 1)
    return {
      use: false,
      why:
        "X-Auth-Token: sent but ignored — it is used only on a connector that names exactly " +
        "one API, so a key never reaches an API it was not meant for.",
    };
  if (c.params.get("wp"))
    return {
      use: false,
      why: "X-Auth-Token: sent but ignored — this connector also names a WordPress site (?wp=), which reads the same header.",
    };
  if (!value.trim()) return { use: false, why: "X-Auth-Token: sent but empty" };
  return { use: true, why: "X-Auth-Token: used" };
};

/** The credential for this API on this request, or why there is none. */
export const credentialFor = async (
  api: Api,
  apis: Api[],
  c: Ctx,
): Promise<{ credential?: Credential; why: string[] }> => {
  const header = headerVerdict(c, apis);
  const why = [header.why];
  if (header.use)
    return {
      credential: { token: c.headers["x-auth-token"]!.trim(), source: "X-Auth-Token" },
      why,
    };
  if (!api.named) {
    why.push("OPENAPI_KEYS: only named APIs (?api=) can use a stored key.");
    return { why };
  }
  if (!api.pinned) {
    why.push(
      `OPENAPI_KEYS: not used — ${api.key} has no server pinned by its preset` +
        (c.params.get("server") ? " (?server= replaced it)" : "") +
        ", so a stored key could be sent anywhere.",
    );
    return { why };
  }
  if (!c.env.OPENAPI_KEYS) {
    why.push("OPENAPI_KEYS: not set");
    return { why };
  }
  const { value, problem } = readJsonVar("OPENAPI_KEYS", c.env.OPENAPI_KEYS);
  if (problem) return { why: [...why, problem] };
  const email = await c.email();
  if (!email) return { why: [...why, "OPENAPI_KEYS: nobody is signed in (Cloudflare Access)."] };
  const mine = value?.[email] as Record<string, unknown> | undefined;
  const secret = mine?.[api.key];
  if (typeof secret !== "string")
    return { why: [...why, `OPENAPI_KEYS: no entry for ${api.key} under ${email}.`] };
  const token = (c.env as unknown as Record<string, string | undefined>)[secret]?.trim();
  if (!token)
    return {
      why: [...why, `OPENAPI_KEYS: ${api.key} names the secret ${secret}, which is not set.`],
    };
  why.push(`OPENAPI_KEYS: used — ${email} -> ${api.key} -> ${secret}`);
  return { credential: { token, source: `OPENAPI_KEYS (${secret})` }, why };
};

export type Attached = {
  headers: Record<string, string>;
  query: [string, string][];
  /** The scheme used, in words, or why none was. */
  how: string;
};

const usable = (s: Scheme | undefined) => !!s && s.kind !== "other";

/**
 * How the token goes on this operation. The first of the operation's (or the document's)
 * requirements whose schemes are all usable is followed; an operation that declares an empty
 * requirement needs no credential and gets none. A spec with no schemes at all gets Bearer,
 * which is what most token APIs want.
 */
export const attach = (token: string, op: Operation, ix: Index): Attached => {
  const out: Attached = { headers: {}, query: [], how: "" };
  const required = op.security ?? ix.security;
  if (op.security && (op.security.length === 0 || op.security.some((r) => r.length === 0))) {
    out.how = "the operation needs no credential, so none was sent";
    return out;
  }
  if (/^(bearer|basic)\s/i.test(token)) {
    out.headers["Authorization"] = token;
    out.how = "Authorization, as given";
    return out;
  }
  const names =
    required.find((r) => r.length && r.every((n) => usable(ix.schemes[n]))) ??
    Object.keys(ix.schemes)
      .filter((n) => usable(ix.schemes[n]))
      .slice(0, 1);
  const schemes = names.map((n) => ix.schemes[n]!).filter(Boolean);
  if (!schemes.length) {
    out.headers["Authorization"] = `Bearer ${token}`;
    out.how = "Bearer (the spec names no usable scheme)";
    return out;
  }
  for (const s of schemes) {
    if (s.kind === "basic") {
      out.headers["Authorization"] = `Basic ${token.includes(":") ? btoa(token) : token}`;
    } else if (s.kind === "apiKey") {
      if (s.in === "header") out.headers[s.name] = token;
      else if (s.in === "query") out.query.push([s.name, token]);
      else out.headers["Cookie"] = `${s.name}=${token}`;
    } else out.headers["Authorization"] = `Bearer ${token}`;
  }
  out.how = names.join(" + ");
  return out;
};
