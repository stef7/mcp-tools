/**
 * Getting a URL off the open web past whatever blocks a Cloudflare IP, through whichever routes
 * the caller names, in the order it names them:
 *
 *   smart            the default: plain, then unblocker-proxy, then shelvick. Free when the site
 *                    lets plain in, $0.0015 when the Unblocker gets it, and shelvick only for what
 *                    the Unblocker cannot get past.
 *   plain            the worker's own `fetch`, from whichever Cloudflare colo ran it. Free.
 *   epctex           epctex/web-fetch-api, a multi-tenant Apify Server Actor: one request in, the
 *                    page out. Tried without a browser ($0.00039), then with one ($0.00079) if the
 *                    first is blocked. Failed requests are free. Its browser can take minutes,
 *                    so it is left out of smart. Needs APIFY_TOKEN.
 *   shelvick         shelvick/smart-page-fetcher, an Apify Actor run in this account: plain HTTP,
 *                    then a browser, then a stealth browser on residential IPs, charged only for
 *                    the tier that got the page ($0.0005 to $0.0095 and up; its browser tier cost
 *                    $0.0029 for a Right to Know page). About 5 to 40 seconds, since it starts a
 *                    run. Fetches web pages only: a URL that names a document (.pdf, .docx and so
 *                    on) is left to other routes, since its browser tiers cannot open one and
 *                    spend the whole budget finding that out. Capped per run. Needs APIFY_TOKEN.
 *   unblocker-proxy  Apify Proxy's Unblocker, through core/proxy.ts: it routes each request to get
 *                    past bot checks, CAPTCHAs and geo-blocks and picks the country itself. $0.0015
 *                    a request, and a refused one seems to count. The only paid route for a
 *                    method other than GET. Needs APIFY_PROXY_PASSWORD.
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
 * string; `smart` stands for plain, unblocker-proxy, shelvick. Unset, it is the worker's `EGRESS_VIA`, and
 * failing that `smart`.
 *
 * The next route is tried when one cannot get an answer at all, or when the answer is one of
 * `blockedBy` — a status a bot check or geo-block hands out, or a challenge header. Any other
 * answer, a 404 included, is the site speaking and is returned. What was passed over comes back in
 * `skipped`, so a caller can see why the fallback answered. The Unblocker also tries once more on
 * any error status before its answer stands; that goes in `skipped` too.
 *
 * The two Actors fetch pages (GET) and send none of the caller's headers: a browser tier with a
 * caller's User-Agent pinned on it looks more like a bot, not less.
 *
 * All the routes share one budget, EGRESS_BUDGET_MS from the start, so the whole fits a 60-second
 * tool call and the last route is not left to time out unseen. Each route waits only as long as
 * is left (plain at most PLAIN_TIMEOUT_MS for the site to start answering), and shelvick, which
 * needs a run started and stopped around its own budget, is skipped with that said when too little
 * is left for it to be worth starting. `tunnel` and `browser` keep their own timeouts.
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

/** What `smart` stands for, and so the order when nothing names one. */
export const SMART: readonly Route[] = ["plain", "unblocker-proxy", "shelvick"];
export const DEFAULT_VIA = SMART;

/** What answered: a named route, or the worker's own fetch after them. */
export type Answered = Route | "fallback";

/**
 * Answers that mean "not you", not "not here": 403 and 429 from bot checks and rate limits, 451
 * from geo-blocks, 503 from challenge pages (Cloudflare's "Just a moment…" among them), and 520,
 * which is what Cloudflare's own fetch gets from a firewall that drops its connections (some
 * government sites do). A 401 is left out — a login wall is not something another IP gets past.
 */
export const BLOCKED = new Set([403, 429, 451, 503, 520]);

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

/** Routes in order, as a list or as `"tunnel,smart"`; `smart` comes back as what it stands for. */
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
  const routes = (names as Route[]).flatMap((n) => (n === "smart" ? SMART : [n]));
  return routes.length ? [...new Set(routes)] : undefined;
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
  /** Workers Analytics Engine dataset for each route's timing; see `timed`. Optional. */
  TIMINGS?: {
    writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
  };
};

/**
 * One data point per route tried: which route, what came of it, the host, the status, and how
 * many milliseconds it took to answer (headers, not the body). Enough to set each route's wait
 * from what sites really do. Query it with the Analytics Engine SQL API, e.g.
 *
 *   SELECT blob1 AS route, quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms
 *   FROM egress_timings WHERE blob2 = 'answered' GROUP BY route
 *
 * Writing never waits and never fails the fetch.
 */
const timed =
  (env: EgressEnv, route: string, host: string, started: number) =>
  (outcome: "answered" | "blocked" | "no answer", status = 0) => {
    try {
      env.TIMINGS?.writeDataPoint({
        blobs: [route, outcome, host, String(status)],
        doubles: [Date.now() - started],
        indexes: [host],
      });
    } catch {
      // A metrics hiccup is not worth losing the page over.
    }
  };

export type EgressOptions = {
  headers?: Record<string, string>;
  /**
   * Default GET. Anything else goes by unblocker-proxy, plain and the fallback only: the relay behind
   * `tunnel` and `browser` fetches pages, so those are skipped, saying why.
   */
  method?: string;
  body?: string;
  /**
   * The Unblocker tries once more after an error status. That is safe for GET and HEAD; say
   * so here for another method that is just as safe to repeat, such as a POST that only reads.
   */
  idempotent?: boolean;
  /** Routes to try, in order; see the top of this file. */
  via?: Via;
  /** The fetch used by plain, the fallback and the two Actors; tests replace it. */
  fetch?: typeof fetch;
  /** The Unblocker's TCP connect; tests replace it. */
  connect?: ProxyFetchOptions["connect"];
  /** The certificate the Unblocker trusts; tests replace it. */
  trust?: string;

  /** The time all the routes share, in milliseconds; tests shorten it. */
  budgetMs?: number;
  /** How long plain has before the next route is raced against it; tests shorten it. */
  hedgeMs?: number;
};

export type Egress = { response: Response; via: Answered; skipped: string[] };

/** What all the routes share: 55 seconds leaves a 60-second tool call time to hand the page on. */
export const EGRESS_BUDGET_MS = 55_000;
/**
 * How long plain waits for the site to start answering. A site that lets a Cloudflare IP in
 * answers in a second or two; one that is stalling it is better left to the routes after it.
 * Only the wait for headers is timed, so a large file that has started arriving is not cut off.
 */
const PLAIN_TIMEOUT_MS = 4_000;
/**
 * How long plain has before the route after it is asked alongside. Plain's answers have come in
 * under 0.3 seconds and its refusals under 1.2, so a second's silence is worth hedging against.
 */
const HEDGE_MS = 1_000;
/** The routes quick and cheap enough to race against plain; shelvick's browsers are neither. */
const RACED: ReadonlySet<Route> = new Set(["unblocker-proxy", "epctex"]);
/** Plain is still worth a short try as the fallback when the routes before it used the budget. */
const PLAIN_FLOOR_MS = 2_000;

const secs = (ms: number) => `${Math.round(ms / 100) / 10}s`;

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

/**
 * Nothing answered at all. When two or more routes from the open internet tried (plain from
 * Cloudflare, the Unblocker's IPs, an Actor's), they reach the site from different networks, and a
 * block answers, usually 403 or 429: silence from all of them means the site is down or not
 * answering anyone, which is worth saying so a caller does not go looking for a block.
 */
const noAnswer = (url: string, skipped: string[], unanswered: number) => {
  const all = `No route could fetch ${url}: ${skipped.join("; ")}`;
  if (unanswered < 2) return new Error(all);
  const host = new URL(url).host;
  return new Error(
    `${all}. None of the ${unanswered} routes from different networks got any answer from ` +
      `${host}, and a block would have answered (usually 403 or 429), so the site is most ` +
      `likely down or not answering anyone. Try again later.`,
  );
};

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

// ─── unblocker-proxy ──────────────────────────────────────────────────────────────────────────
/**
 * unblocker-proxy is Apify Proxy's Unblocker. The group rides in the username; the password is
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
const unblockerPass = (e: unknown, name: string) => {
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
 * At most 12 seconds a try, and never more than is left of the budget: long enough for most
 * challenges, short enough that a stall leaves the routes after it time to answer.
 */
const UNBLOCKER_TIMEOUT_MS = 12_000;
/** Below this, a try (or the second try) is not started: it would only time out. */
const UNBLOCKER_MIN_MS = 3_000;

const viaUnblocker = async (
  password: string,
  url: string,
  opts: EgressOptions,
  notes: string[],
  name: string,
  left: () => number = () => UNBLOCKER_TIMEOUT_MS,
) => {
  if (left() < UNBLOCKER_MIN_MS) throw new Pass(`${name}: only ${secs(left())} left of the budget`);
  const again = isRead(opts.method) || opts.idempotent === true;
  const canTryAgain = () => again && left() >= UNBLOCKER_MIN_MS;
  const attempt = () =>
    proxyFetch({ ...APIFY_PROXY, password }, url, {
      ...(opts.method && { method: opts.method }),
      ...(opts.body !== undefined && { body: opts.body }),
      ...(opts.headers && { headers: opts.headers }),
      ...(opts.connect && { connect: opts.connect }),
      trust: opts.trust ?? APIFY_PROXY_CA,
      timeoutMs: Math.min(UNBLOCKER_TIMEOUT_MS, left()),
    });
  let first: Response;
  try {
    first = await attempt();
    if (first.status < 400 || !canTryAgain()) return first;
  } catch (e) {
    if (!(e instanceof ProxyError) || e.status === 407 || !canTryAgain())
      throw unblockerPass(e, name);
    notes.push(`${unblockerPass(e, name).message}; tried again`);
    try {
      return await attempt();
    } catch (again) {
      throw unblockerPass(again, name);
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

const viaEpctex = async (
  token: string,
  url: string,
  get: typeof fetch,
  notes: string[],
  left: () => number,
) => {
  for (const js of [false, true]) {
    const wait = Math.min(js ? EPCTEX_TIMEOUT_MS.browser : EPCTEX_TIMEOUT_MS.plain, left());
    if (wait < UNBLOCKER_MIN_MS) throw new Pass(`epctex: only ${secs(wait)} left of the budget`);
    let res: Response;
    try {
      res = await get(EPCTEX_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url, formats: ["raw"], js_render: js }),
        signal: AbortSignal.timeout(wait),
      });
    } catch (e) {
      throw new Pass(`epctex: ${isTimeout(e) ? `no answer within ${secs(wait)}` : message(e)}`);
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
/**
 * The Actor's own budget: at most 40 seconds, and no more than is left after the routes before it,
 * less SHELVICK_OVERHEAD_MS for the run to start and stop and the page to be downloaded. A browser
 * fetch has taken it 28 seconds, and with 35 the run gave up before trying, so with less than
 * SHELVICK_MIN_MS to spend it is not started at all: only its plain tier could finish, and that is
 * one more plain fetch from another IP.
 */
const SHELVICK_BUDGET_MS = 40_000;
const SHELVICK_OVERHEAD_MS = 12_000;
const SHELVICK_MIN_MS = 15_000;

/** Files a browser downloads rather than shows, so shelvick's browser tiers cannot get them. */
const DOCUMENT = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|zip)$/i;
/** The extension `url` names a document by, or undefined for a page. */
export const documentExtension = (url: string) => {
  try {
    return DOCUMENT.exec(decodeURIComponent(new URL(url).pathname))?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
};

/**
 * The type to hand on for the page. Apify's store serves the page as text/plain, which would keep
 * it from being read as HTML (no `select`, no tags stripped), so a body that starts like a web page
 * is called one. Anything else keeps the store's type.
 */
const storedType = (headers: Headers, text: string) => {
  const type = headers.get("content-type") ?? undefined;
  if (type && !/^text\/plain\b/i.test(type)) return type;
  return /^\s*(<!doctype html|<html[\s>])/i.test(text) ? "text/html; charset=utf-8" : type;
};

type ShelvickItem = {
  status?: string;
  reason?: string;
  attempted_tiers?: string[];
  response_status?: number;
  error?: string | null;
  outputs?: { html?: string };
};

/** Why the run did not get the page. Its "deferred" says "not attempted" even after trying. */
const shelvickFailed = (item: ShelvickItem) => {
  const tiers = item.attempted_tiers?.length ? item.attempted_tiers.join(", ") : undefined;
  if (item.status === "deferred")
    return tiers
      ? `shelvick: ran out of time after trying ${tiers}`
      : `shelvick: ran out of time before trying${item.reason ? ` (${item.reason})` : ""}`;
  return `shelvick: ${item.status ?? "no status"}${item.error ? `: ${item.error}` : ""}`;
};

const viaShelvick = async (token: string, url: string, get: typeof fetch, left: () => number) => {
  const ext = documentExtension(url);
  if (ext) throw new Pass(`shelvick: fetches web pages, and this is a .${ext} file`);
  const budget = Math.min(SHELVICK_BUDGET_MS, left() - SHELVICK_OVERHEAD_MS);
  if (budget < SHELVICK_MIN_MS)
    throw new Pass(
      `shelvick: only ${secs(Math.max(0, left()))} left of the budget, too little to start a run`,
    );
  // Apify stops the run 8 seconds after its own budget; the request waits 2 more for the answer.
  const runTimeout = budget + 8_000;
  const query = new URLSearchParams({
    timeout: String(Math.ceil(runTimeout / 1000)),
    memory: "1024",
    maxTotalChargeUsd: "0.07",
  });
  let res: Response;
  try {
    res = await get(`${SHELVICK_URL}?${query}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ urls: [url], outputs: ["html"], runtime_budget_ms: budget }),
      signal: AbortSignal.timeout(runTimeout + 2_000),
    });
  } catch (e) {
    throw new Pass(
      `shelvick: ${isTimeout(e) ? `no answer within ${secs(runTimeout + 2_000)}` : message(e)}`,
    );
  }
  if (!res.ok) {
    const said = (await res.text()).slice(0, 200).replace(/\s+/g, " ");
    throw new Pass(`shelvick: HTTP ${res.status}${said ? ` ${said}` : ""}`);
  }
  const items = (await res.json().catch(() => [])) as ShelvickItem[];
  const item = Array.isArray(items) ? items[0] : undefined;
  if (!item) throw new Pass("shelvick: the run returned nothing");
  if (item.status !== "success" || !item.outputs?.html) throw new Pass(shelvickFailed(item));
  let page: Response;
  try {
    const wait = Math.max(PLAIN_FLOOR_MS, Math.min(15_000, left()));
    page = await get(item.outputs.html, { signal: AbortSignal.timeout(wait) });
  } catch (e) {
    throw new Pass(`shelvick: the page could not be downloaded from the run: ${message(e)}`);
  }
  if (!page.ok) {
    await page.body?.cancel();
    throw new Pass(`shelvick: the page could not be downloaded from the run (HTTP ${page.status})`);
  }
  const text = await page.text();
  return rebuilt(text, item.response_status ?? 200, storedType(page.headers, text));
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
  const end = Date.now() + (opts.budgetMs ?? EGRESS_BUDGET_MS);
  const left = () => end - Date.now();
  const method = (opts.method ?? "GET").toUpperCase();
  const pageOnly = method === "GET" ? undefined : `only fetches pages, not ${method}`;
  /** Aborts plain once a route raced against it has answered. */
  const stopPlain = new AbortController();
  /** Timed until the site starts answering, not while the body arrives. */
  const plain = async () => {
    const wait = Math.max(PLAIN_FLOOR_MS, Math.min(PLAIN_TIMEOUT_MS, left()));
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(new Error(`no answer within ${secs(wait)}`)), wait);
    stopPlain.signal.addEventListener("abort", () => stop.abort(stopPlain.signal.reason));
    try {
      return await get(url, {
        headers,
        signal: stop.signal,
        ...(method !== "GET" && { method }),
        ...(opts.body !== undefined && { body: opts.body }),
      });
    } catch (e) {
      throw stop.signal.aborted ? stop.signal.reason : e;
    } finally {
      clearTimeout(timer);
    }
  };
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
        ? () => viaEpctex(env.APIFY_TOKEN!, url, get, skipped, left)
        : "epctex: no APIFY_TOKEN",
    shelvick: pageOnly
      ? `shelvick: ${pageOnly}`
      : env.APIFY_TOKEN
        ? () => viaShelvick(env.APIFY_TOKEN!, url, get, left)
        : "shelvick: no APIFY_TOKEN",
    "unblocker-proxy": env.APIFY_PROXY_PASSWORD
      ? () => viaUnblocker(env.APIFY_PROXY_PASSWORD!, url, opts, skipped, "unblocker-proxy", left)
      : "unblocker-proxy: no APIFY_PROXY_PASSWORD",
    // parseVia has already put what it stands for in its place.
    smart: "smart: stands for plain, unblocker-proxy, shelvick",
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
  const host = new URL(url).host;
  /** Routes from the open internet that got no answer at all; the Mac's two are left out. */
  let unanswered = 0;
  type Outcome = { response: Response } | { error: unknown };
  /** Each route's call, started once: a raced route may be started before the loop reaches it. */
  const launched = new Map<Route, Promise<Outcome>>();
  const launch = (via: Route, route: () => Promise<Response>) => {
    let p = launched.get(via);
    if (!p) {
      const done = timed(env, via, host, Date.now());
      p = route().then(
        (response) => {
          done(blockedBy(response) ? "blocked" : "answered", response.status);
          return { response };
        },
        (error: unknown) => {
          done("no answer");
          return { error };
        },
      );
      launched.set(via, p);
    }
    return p;
  };
  /** The calls still running for the routes that lost: their answers are not wanted. */
  const dropAllBut = (winner: Route) => {
    if (winner !== "plain") stopPlain.abort(new Error("another route answered first"));
    for (const [via, p] of launched)
      if (via !== winner)
        void p.then(async (o) => {
          if ("response" in o) await o.response.body?.cancel();
        });
  };
  for (const [i, via] of order.entries()) {
    const route = routes[via];
    if (typeof route === "string") {
      skipped.push(route);
      continue;
    }
    const pending = launch(via, route);
    // A site slow to answer plain may be stalling it: after a moment, the next route that is
    // quick and cheap is asked alongside, and whichever lets the page through first is used.
    const next = via === "plain" && !pageOnly ? order[i + 1] : undefined;
    const rival = next && RACED.has(next) ? routes[next] : undefined;
    if (next && typeof rival === "function") {
      const hedgeMs = opts.hedgeMs ?? HEDGE_MS;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const slow = await Promise.race([
        pending.then(() => false),
        new Promise<boolean>((done) => (timer = setTimeout(() => done(true), hedgeMs))),
      ]);
      if (timer !== null) clearTimeout(timer);
      if (slow) {
        const other = launch(next, rival);
        const first = await Promise.race([pending.then(() => via), other.then(() => next)]);
        const got = first === next ? await other : undefined;
        if (got && "response" in got && !blockedBy(got.response)) {
          skipped.push(
            `plain: no answer within ${secs(hedgeMs)}, so ${next} was asked alongside and answered first`,
          );
          dropAllBut(next);
          return { response: got.response, via: next, skipped };
        }
      }
    }
    const outcome = await pending;
    if ("error" in outcome) {
      const e = outcome.error;
      if (!(e instanceof Pass)) throw e;
      skipped.push(e.message);
      if (via !== "tunnel" && via !== "browser") unanswered++;
      continue;
    }
    const { response } = outcome;
    const why = blockedBy(response);
    if (!why) {
      dropAllBut(via);
      return { response, via, skipped };
    }
    // Kept, not read: the fallback is next, and if it cannot connect this is the answer.
    await blocked?.response.body?.cancel();
    blocked = { response, via, at: skipped.length };
    skipped.push(`${via}: ${why}`);
  }
  // Plain was named and has had its turn, so asking it again would only get the same answer.
  if (order.includes("plain")) {
    if (!blocked) throw noAnswer(url, skipped, unanswered);
    skipped.splice(blocked.at, 1);
    return { response: blocked.response, via: blocked.via, skipped };
  }
  let response: Response;
  const done = timed(env, "fallback", host, Date.now());
  try {
    response = await plain();
    done("answered", response.status);
  } catch (e) {
    done("no answer");
    skipped.push(`fallback: ${e instanceof Error ? e.message : String(e)}`);
    if (!blocked) throw noAnswer(url, skipped, unanswered + 1);
    // Its note describes the very answer being returned, so it was not skipped.
    skipped.splice(blocked.at, 1);
    return { response: blocked.response, via: blocked.via, skipped };
  }
  await blocked?.response.body?.cancel();
  return { response, via: "fallback", skipped };
};
