/**
 * Getting a URL off the open web past whatever blocks a Cloudflare IP, through whichever routes
 * the caller names, in the order it names them:
 *
 *   plain            the worker's own `fetch`, from whichever Cloudflare colo ran it. Free.
 *   epctex           epctex/web-fetch-api, a multi-tenant Apify Server Actor: one request in, the
 *                    page out. Tried without a browser ($0.00039), then with one ($0.00079) if the
 *                    first is blocked. Failed requests are free. Needs APIFY_TOKEN.
 *   shelvick         shelvick/smart-page-fetcher, an Apify Actor run in this account: plain HTTP,
 *                    then a browser, then a stealth browser on residential IPs, charged only for
 *                    the tier that got the page ($0.0005 to $0.0095 and up). About 5 to 30
 *                    seconds, since it starts a run. Capped per run. Needs APIFY_TOKEN.
 *   unblocker-proxy  Apify Proxy's Unblocker, through core/proxy.ts: it routes each request to get
 *                    past bot checks, CAPTCHAs and geo-blocks and picks the country itself. $0.0015
 *                    a request, and a refused one seems to count. Needs APIFY_PROXY_PASSWORD.
 *   smart            for now the old name of unblocker-proxy, kept until every caller has moved.
 *                    It is to become plain, epctex, shelvick.
 *   tunnel           the Mac behind Cloudflare Tunnel, via scripts/cf-tunnel-relay.mjs: a home
 *                    connection in Australia. Only as good as the Mac is awake.
 *   browser          the same Mac, the page loaded in its browser (Brave): gets past challenges
 *                    that clear themselves, and has the sign-ins made there. The relay refuses it
 *                    for every domain it has not been told to allow.
 *
 * Whatever they cannot get, plain is tried last unless it was named and already tried. Its answer
 * stands, whatever it is. Only if it cannot connect at all does the last blocked answer from a
 * named route come back instead, and failing that an error.
 *
 * `via` is the order of the named routes: `["tunnel", "smart"]`, or the same as a comma-separated
 * string. Unset, it is the worker's `EGRESS_VIA`, and failing that `smart`.
 *
 * The next route is tried when one cannot get an answer at all, or when the answer is one of
 * `blockedBy` — a status a bot check or geo-block hands out, or a challenge header. Any other
 * answer, a 404 included, is the site speaking and is returned. What was passed over comes back in
 * `skipped`, so a caller can see why the fallback answered. The Unblocker also tries once more on
 * any error status before its answer stands; that goes in `skipped` too.
 *
 * The two Actors fetch pages (GET) and send none of the caller's headers but Accept,
 * Accept-Language, User-Agent and Referer (shelvick only); epctex sends none.
 */

import { APIFY_PROXY_CA } from "./apify-ca";
import { ProxyError, proxyFetch, type ProxyFetchOptions } from "./proxy";

export const ROUTES = [
  "plain",
  "epctex",
  "shelvick",
  "unblocker-proxy",
  "smart",
  "tunnel",
  "browser",
] as const;
export type Route = (typeof ROUTES)[number];

export const DEFAULT_VIA: readonly Route[] = ["smart"];

/** What answered: a named route, or the worker's own fetch after them. */
export type Answered = Route | "fallback";

/**
 * Answers that mean "not you", not "not here": 403 and 429 from bot checks and rate limits, 451
 * from geo-blocks, 503 from challenge pages (Cloudflare's "Just a moment…" among them). A 401 is
 * left out — a login wall is not something another IP gets past.
 */
export const BLOCKED = new Set([403, 429, 451, 503]);

/**
 * Why this answer is a block, or undefined when it is the site speaking. Headers and status only:
 * the body is never read, so a good answer streams on untouched.
 *
 *   cf-mitigated: challenge       Cloudflare's own marker on every Challenge Page
 *   x-amzn-waf-action             AWS WAF: `challenge` comes as a 202 and `captcha` as a 405,
 *                                 neither of which the status list would catch
 */
export const blockedBy = (res: Response): string | undefined => {
  if (res.headers.get("cf-mitigated")?.toLowerCase() === "challenge")
    return `Cloudflare challenge (HTTP ${res.status})`;
  const aws = res.headers.get("x-amzn-waf-action")?.toLowerCase();
  if (aws === "challenge" || aws === "captcha") return `AWS WAF ${aws} (HTTP ${res.status})`;
  if (BLOCKED.has(res.status)) return `blocked (HTTP ${res.status})`;
  return undefined;
};

/** Routes in order, as a list or as `"tunnel,smart"`. */
export type Via = string | readonly string[];

/**
 * The order to try, from `via`: names checked, duplicates dropped, empty meaning "not given".
 * An unknown name is an error rather than something to skip, since a typo would otherwise
 * quietly fall through to a route the caller never asked for.
 */
export const parseVia = (via: Via | undefined): Route[] | undefined => {
  const names = (typeof via === "string" ? via.split(",") : (via ?? []))
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);
  const bad = names.filter((n) => !(ROUTES as readonly string[]).includes(n));
  if (bad.length) throw new Error(`Unknown route ${bad.join(", ")}; use ${ROUTES.join(", ")}.`);
  return names.length ? [...new Set(names as Route[])] : undefined;
};

const orderFor = (env: EgressEnv, opts: EgressOptions) =>
  parseVia(opts.via) ?? parseVia(env.EGRESS_VIA) ?? DEFAULT_VIA;

/** Just the part of a VPC Service binding this uses, so a test can pass a plain object. */
type Fetcher = { fetch(input: string, init?: RequestInit): Promise<Response> };

export type EgressEnv = {
  TUNNEL?: Fetcher;
  APIFY_PROXY_PASSWORD?: string;
  /** An Apify API token, for the epctex and shelvick routes. */
  APIFY_TOKEN?: string;
  /** This worker's default order, e.g. "tunnel,smart". */
  EGRESS_VIA?: string;
};

export type EgressOptions = {
  headers?: Record<string, string>;
  /**
   * Default GET. Anything else goes by the smart route and the fallback only: the relay behind
   * `tunnel` and `browser` fetches pages, so those are skipped, saying why.
   */
  method?: string;
  body?: string;
  /**
   * The smart route tries once more after an error status. That is safe for GET and HEAD; say
   * so here for another method that is just as safe to repeat, such as a POST that only reads.
   */
  idempotent?: boolean;
  /** Routes to try, in order; see the top of this file. */
  via?: Via;
  /** The fetch used by plain, the fallback and the two Actors; tests replace it. */
  fetch?: typeof fetch;
  /** The smart route's TCP connect; tests replace it. */
  connect?: ProxyFetchOptions["connect"];
  /** The certificate the smart route trusts; tests replace it. */
  trust?: string;
};

export type Egress = { response: Response; via: Answered; skipped: string[] };

/** A route that could not serve this URL, and why, in words that go straight into `skipped`. */
class Pass extends Error {}

// ─── tunnel ───────────────────────────────────────────────────────────────────────────────────
/**
 * The page and the relay's `/health` are asked for together. `/health` answers at once, so it
 * tells a Mac that is not there from a site that is slow, which the page alone cannot: the relay
 * sends nothing back until it has the whole page, so a slow site and a Mac that has just gone to
 * sleep both look like silence.
 *
 * Whichever settles first decides. The page answering means the Mac is there, and the check is
 * dropped. A failed check — Cloudflare's own `destination_unavailable` at once, silence for
 * HEALTH_TIMEOUT_MS, or something other than the relay answering — means it is not, and the page
 * is dropped. A good check leaves the page to take as long as it takes, up to its own timeout,
 * which then costs that request only.
 *
 * Both outcomes are remembered, per isolate, so they are hints that cost one check per isolate,
 * not shared switches: the Mac missing skips the tunnel for DOWN_FOR_MS, and the Mac there skips
 * the check for UP_FOR_MS. A page that times out forgets the latter, in case the Mac went to sleep.
 */
const HEALTH_TIMEOUT_MS = 2_000;
const DOWN_FOR_MS = 60_000;
const UP_FOR_MS = 30_000;
/** The relay gives up on a site after 30 seconds and says so; this is for when it cannot. */
const PAGE_TIMEOUT_MS = 35_000;
/** Chrome loads the page and waits out a challenge; the relay gives up on its own before this. */
const BROWSER_TIMEOUT_MS = 60_000;
let tunnelDownUntil = 0;
let tunnelUpUntil = 0;

/** For tests, which would otherwise inherit one another's outage. */
export const resetTunnel = () => {
  tunnelDownUntil = 0;
  tunnelUpUntil = 0;
};

const tunnelDown = (route: string, why: string) => {
  tunnelDownUntil = Date.now() + DOWN_FOR_MS;
  tunnelUpUntil = 0;
  return new Pass(`${route}: ${why}`);
};

const isTimeout = (e: unknown) => e instanceof Error && e.name === "TimeoutError";
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Why cf-tunnel-relay is not there to ask, or nothing if it is. Never throws. */
const unhealthy = async (tunnel: Fetcher, stop: AbortSignal): Promise<string | undefined> => {
  try {
    // The VPC Service fixes host and port (localhost:8811 on the Mac); only the path matters.
    const res = await tunnel.fetch("http://cf-tunnel-relay/health", {
      signal: AbortSignal.any([stop, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]),
    });
    // Anything else is not the relay: a 5xx is cloudflared finding nothing listening on the
    // port, and a 404 some other program on it (`python -m http.server` answers every URL so).
    if (res.ok && (await res.text()).trim() === "ok") return undefined;
    await res.body?.cancel();
    return `cf-tunnel-relay not answering (HTTP ${res.status})`;
  } catch (e) {
    return isTimeout(e)
      ? `cf-tunnel-relay did not answer /health within ${HEALTH_TIMEOUT_MS / 1000}s`
      : message(e);
  }
};

const viaTunnel = async (
  tunnel: Fetcher,
  url: string,
  headers: Record<string, string>,
  route: "tunnel" | "browser" = "tunnel",
) => {
  if (Date.now() < tunnelDownUntil) throw new Pass(`${route}: down in the last minute`);
  const browser = route === "browser";
  const timeout = browser ? BROWSER_TIMEOUT_MS : PAGE_TIMEOUT_MS;
  // Two switches, since dropping the check must not cut off a page already being read.
  const dropPage = new AbortController();
  const dropCheck = new AbortController();
  const mode = browser ? "&mode=browser" : "";
  const page = tunnel.fetch(`http://cf-tunnel-relay/fetch?url=${encodeURIComponent(url)}${mode}`, {
    headers,
    signal: AbortSignal.any([dropPage.signal, AbortSignal.timeout(timeout)]),
  });
  let res: Response;
  try {
    if (Date.now() >= tunnelUpUntil) {
      const first = await Promise.race([
        page.then((r) => ({ page: r })),
        unhealthy(tunnel, dropCheck.signal).then((why) => ({ why })),
      ]);
      if ("why" in first && first.why) {
        dropPage.abort();
        page.catch(() => {});
        throw tunnelDown(route, first.why);
      }
      dropCheck.abort();
    }
    res = await page;
  } catch (e) {
    dropCheck.abort();
    if (e instanceof Pass) throw e;
    // The Mac was there a moment ago, so a timeout is most likely the site. Check again next time.
    if (isTimeout(e)) {
      tunnelUpUntil = 0;
      throw new Pass(`${route}: no answer within ${timeout / 1000}s`);
    }
    throw tunnelDown(route, message(e));
  }
  // The relay marks everything it says itself, so an unmarked answer is not the relay.
  const relayError = res.headers.get("x-cf-tunnel-relay-error");
  if (!relayError && !res.headers.has("x-cf-tunnel-relay-status")) {
    await res.body?.cancel();
    throw tunnelDown(route, `cf-tunnel-relay not answering (HTTP ${res.status})`);
  }
  // Either way the relay answered, so the Mac is there.
  tunnelUpUntil = Date.now() + UP_FOR_MS;
  if (relayError) throw new Pass(`${route}: ${relayError}`);
  return res;
};

// ─── smart ────────────────────────────────────────────────────────────────────────────────────
/**
 * The smart route is Apify Proxy's Unblocker. The group rides in the username; the password is
 * the proxy password from Apify Console -> Proxy, not the API token. External connections need a
 * paid Apify plan.
 *
 * No country: Apify says pinning one "can reduce how effectively Unblocker bypasses anti-bot
 * protection", and getting past the block is the point. The tunnel is the Australian route.
 *
 * Unblocker re-signs HTTPS with its own key, so https goes through subtls trusting that key
 * (core/apify-ca.ts) rather than through the runtime's TLS, which cannot accept it.
 */
const APIFY_PROXY = { hostname: "proxy.apify.com", port: 8000, username: "groups-UNBLOCKER" };

/** What a failed attempt through Unblocker goes into `skipped` as. */
const smartPass = (e: unknown, name: string) => {
  // Apify does not document what it answers once Unblocker units run out, so every refusal
  // moves on; the status says which it was.
  if (e instanceof ProxyError && e.status === 407)
    return new Pass(`${name}: refused (407): wrong password, or no paid plan or units left`);
  const message = e instanceof Error ? e.message : String(e);
  // subtls's words for a certificate that does not lead to the one trusted.
  const cert = /trusted root|certificate|subjectAltName/i.test(message)
    ? " (if every https URL fails like this, Apify may have changed its signing key: see core/apify-ca.ts)"
    : "";
  return new Pass(`${name}: ${message}${cert}`);
};

/**
 * Unblocker's answers are uneven: the same URL can be a 502 once and the page a moment later. So
 * any error status (400 and up, a 404 included) and any failure code from Apify itself (its 59x,
 * a refused CONNECT) gets one more try, and the second answer stands. A 407 is not retried, since
 * the password or the units will not change in a second, nor is a failure with no code (TLS, a
 * timeout, a dropped connection). A retry is noted in `notes`, which is `skipped`.
 */
const isRead = (method?: string) => {
  const m = (method ?? "GET").toUpperCase();
  return m === "GET" || m === "HEAD";
};

/**
 * 25 seconds a try: long enough for most challenges, short enough that a stall leaves the routes
 * after it time to answer inside a 60-second tool call.
 */
const UNBLOCKER_TIMEOUT_MS = 25_000;

const viaSmart = async (
  password: string,
  url: string,
  opts: EgressOptions,
  notes: string[],
  name: string,
) => {
  const again = isRead(opts.method) || opts.idempotent === true;
  const attempt = () =>
    proxyFetch({ ...APIFY_PROXY, password }, url, {
      ...(opts.method && { method: opts.method }),
      ...(opts.body !== undefined && { body: opts.body }),
      ...(opts.headers && { headers: opts.headers }),
      ...(opts.connect && { connect: opts.connect }),
      trust: opts.trust ?? APIFY_PROXY_CA,
      timeoutMs: UNBLOCKER_TIMEOUT_MS,
    });
  let first: Response;
  try {
    first = await attempt();
    if (first.status < 400 || !again) return first;
  } catch (e) {
    if (!(e instanceof ProxyError) || e.status === 407 || !again) throw smartPass(e, name);
    notes.push(`${smartPass(e, name).message}; tried again`);
    try {
      return await attempt();
    } catch (again) {
      throw smartPass(again, name);
    }
  }
  notes.push(`${name}: HTTP ${first.status}; tried again`);
  try {
    const second = await attempt();
    await first.body?.cancel();
    return second;
  } catch {
    // The retry could not get an answer at all, so the first one is still the best there is.
    return first;
  }
};

// ─── the Actors ───────────────────────────────────────────────────────────────────────────────
/** A page as the site sent it, rebuilt from what an Actor reported. */
const rebuilt = (body: BodyInit | null, status: number, type: string | undefined) => {
  // A Response cannot carry a body with these, nor be built with a status outside 200-599.
  const empty = status === 204 || status === 205 || status === 304;
  return new Response(empty ? null : body, {
    status: status >= 200 && status <= 599 ? status : 502,
    headers: type ? { "content-type": type } : {},
  });
};

/** Only text comes back as text; a PDF or image is left to a route that hands over bytes. */
const isText = (type: string | undefined) => !type || /^text\/|json|xml|javascript|csv/i.test(type);

/**
 * epctex/web-fetch-api. Multi-tenant, so its requests count against no run limit of ours and it
 * charges only for pages it gets. Its own answer is 200 whatever the site said; the site's status
 * is `data.fetch.httpStatusCode`, and the page itself is `data.raw`.
 */
export const EPCTEX_URL = "https://epctex--web-fetch-api.apify.actor/api/fetch";
const EPCTEX_TIMEOUT_MS = { plain: 15_000, browser: 30_000 };

type EpctexBody = {
  data?: { fetch?: { httpStatusCode?: number; contentType?: string }; raw?: unknown };
};

const viaEpctex = async (token: string, url: string, get: typeof fetch, notes: string[]) => {
  for (const js of [false, true]) {
    const wait = js ? EPCTEX_TIMEOUT_MS.browser : EPCTEX_TIMEOUT_MS.plain;
    let res: Response;
    try {
      res = await get(EPCTEX_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url, formats: ["raw"], js_render: js }),
        signal: AbortSignal.timeout(wait),
      });
    } catch (e) {
      throw new Pass(`epctex: ${isTimeout(e) ? `no answer within ${wait / 1000}s` : message(e)}`);
    }
    if (!res.ok) {
      const said = (await res.text()).slice(0, 200).replace(/\s+/g, " ");
      throw new Pass(`epctex: HTTP ${res.status}${said ? ` ${said}` : ""}`);
    }
    const body = (await res.json().catch(() => ({}))) as EpctexBody;
    const status = body.data?.fetch?.httpStatusCode;
    const type = body.data?.fetch?.contentType;
    if (typeof status !== "number" || typeof body.data?.raw !== "string")
      throw new Pass("epctex: no page in its answer");
    if (!isText(type)) throw new Pass(`epctex: ${type} is not text`);
    const page = rebuilt(body.data.raw, status, type);
    const why = blockedBy(page);
    if (why && !js) {
      notes.push(`epctex: ${why} without a browser; tried with one`);
      continue;
    }
    return page;
  }
  throw new Pass("epctex: unreachable");
};

/**
 * shelvick/smart-page-fetcher, run synchronously: the run's dataset comes back in the answer.
 * The raw page is a signed link to the run's key-value store, needing no token. Apify will not
 * start this Actor with a charge cap under $0.07; the dearest single page is far below it.
 */
export const SHELVICK_URL =
  "https://api.apify.com/v2/acts/shelvick~smart-page-fetcher/run-sync-get-dataset-items";
/** The Actor's own budget, then a margin for the run to start and stop. */
const SHELVICK_BUDGET_MS = 35_000;
const SHELVICK_TIMEOUT_MS = 50_000;
const SHELVICK_HEADERS = ["accept", "accept-language", "user-agent", "referer"];

type ShelvickItem = {
  status?: string;
  response_status?: number;
  error?: string | null;
  outputs?: { html?: string };
};

const viaShelvick = async (
  token: string,
  url: string,
  headers: Record<string, string>,
  get: typeof fetch,
) => {
  const sent = Object.fromEntries(
    Object.entries(headers).filter(([k]) => SHELVICK_HEADERS.includes(k.toLowerCase())),
  );
  const query = new URLSearchParams({
    timeout: String(SHELVICK_TIMEOUT_MS / 1000),
    memory: "1024",
    maxTotalChargeUsd: "0.07",
  });
  let res: Response;
  try {
    res = await get(`${SHELVICK_URL}?${query}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        urls: [Object.keys(sent).length ? { url, headers: sent } : url],
        outputs: ["html"],
        runtime_budget_ms: SHELVICK_BUDGET_MS,
      }),
      signal: AbortSignal.timeout(SHELVICK_TIMEOUT_MS + 5_000),
    });
  } catch (e) {
    throw new Pass(
      `shelvick: ${isTimeout(e) ? `no answer within ${SHELVICK_TIMEOUT_MS / 1000}s` : message(e)}`,
    );
  }
  if (!res.ok) {
    const said = (await res.text()).slice(0, 200).replace(/\s+/g, " ");
    throw new Pass(`shelvick: HTTP ${res.status}${said ? ` ${said}` : ""}`);
  }
  const items = (await res.json().catch(() => [])) as ShelvickItem[];
  const item = Array.isArray(items) ? items[0] : undefined;
  if (!item) throw new Pass("shelvick: the run returned nothing");
  if (item.status !== "success" || !item.outputs?.html)
    throw new Pass(`shelvick: ${item.status ?? "no status"}${item.error ? `: ${item.error}` : ""}`);
  let page: Response;
  try {
    page = await get(item.outputs.html, { signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new Pass(`shelvick: the page could not be downloaded from the run: ${message(e)}`);
  }
  if (!page.ok) {
    await page.body?.cancel();
    throw new Pass(`shelvick: the page could not be downloaded from the run (HTTP ${page.status})`);
  }
  return rebuilt(
    page.body,
    item.response_status ?? 200,
    page.headers.get("content-type") ?? undefined,
  );
};

// ─── the cascade ──────────────────────────────────────────────────────────────────────────────
export const egress = async (
  env: EgressEnv,
  url: string,
  opts: EgressOptions = {},
): Promise<Egress> => {
  const headers = opts.headers ?? {};
  const get = opts.fetch ?? fetch;
  const skipped: string[] = [];
  const method = (opts.method ?? "GET").toUpperCase();
  const pageOnly = method === "GET" ? undefined : `only fetches pages, not ${method}`;
  const unblocker = (name: Route) =>
    env.APIFY_PROXY_PASSWORD
      ? () => viaSmart(env.APIFY_PROXY_PASSWORD!, url, opts, skipped, name)
      : `${name}: no APIFY_PROXY_PASSWORD`;
  const plain = () =>
    get(url, {
      headers,
      ...(method !== "GET" && { method }),
      ...(opts.body !== undefined && { body: opts.body }),
    });
  const routes: Record<Route, (() => Promise<Response>) | string> = {
    plain: async () => {
      try {
        return await plain();
      } catch (e) {
        throw new Pass(`plain: ${message(e)}`);
      }
    },
    epctex: pageOnly
      ? `epctex: ${pageOnly}`
      : env.APIFY_TOKEN
        ? () => viaEpctex(env.APIFY_TOKEN!, url, get, skipped)
        : "epctex: no APIFY_TOKEN",
    shelvick: pageOnly
      ? `shelvick: ${pageOnly}`
      : env.APIFY_TOKEN
        ? () => viaShelvick(env.APIFY_TOKEN!, url, headers, get)
        : "shelvick: no APIFY_TOKEN",
    "unblocker-proxy": unblocker("unblocker-proxy"),
    smart: unblocker("smart"),
    tunnel: pageOnly
      ? `tunnel: ${pageOnly}`
      : env.TUNNEL
        ? () => viaTunnel(env.TUNNEL!, url, headers)
        : "tunnel: not bound",
    browser: pageOnly
      ? `browser: ${pageOnly}`
      : env.TUNNEL
        ? () => viaTunnel(env.TUNNEL!, url, headers, "browser")
        : "browser: not bound",
  };
  /** The latest blocked answer, and where its note sits in `skipped`. */
  let blocked: { response: Response; via: Route; at: number } | undefined;
  const order = orderFor(env, opts);
  for (const via of order) {
    const route = routes[via];
    if (typeof route === "string") {
      skipped.push(route);
      continue;
    }
    let response: Response;
    try {
      response = await route();
    } catch (e) {
      if (!(e instanceof Pass)) throw e;
      skipped.push(e.message);
      continue;
    }
    const why = blockedBy(response);
    if (!why) return { response, via, skipped };
    // Kept, not read: the fallback is next, and if it cannot connect this is the answer.
    await blocked?.response.body?.cancel();
    blocked = { response, via, at: skipped.length };
    skipped.push(`${via}: ${why}`);
  }
  // Plain was named and has had its turn, so asking it again would only get the same answer.
  if (order.includes("plain")) {
    if (!blocked) throw new Error(`No route could fetch ${url}: ${skipped.join("; ")}`);
    skipped.splice(blocked.at, 1);
    return { response: blocked.response, via: blocked.via, skipped };
  }
  let response: Response;
  try {
    response = await plain();
  } catch (e) {
    skipped.push(`fallback: ${e instanceof Error ? e.message : String(e)}`);
    if (!blocked) throw new Error(`No route could fetch ${url}: ${skipped.join("; ")}`);
    // Its note describes the very answer being returned, so it was not skipped.
    skipped.splice(blocked.at, 1);
    return { response: blocked.response, via: blocked.via, skipped };
  }
  await blocked?.response.body?.cancel();
  return { response, via: "fallback", skipped };
};
