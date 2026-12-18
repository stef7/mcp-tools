/**
 * core/egress.ts: which route answers, and what the ones before it are recorded as saying. The
 * tunnel, the site (the fallback) and the two Actors are stand-ins; the Unblocker's own behaviour
 * is in proxy.test.ts, so here it is either unconfigured or a proxy that cannot be reached.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EPCTEX_URL,
  SHELVICK_URL,
  blockedBy,
  documentExtension,
  egress,
  resetTunnel,
} from "../core/egress";

const URL_ = "https://example.org/page";
const page = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });

/**
 * A tunnel that answers the way the relay does, or throws the way a dead tunnel does. `/health`
 * answers "ok" unless told otherwise; `seen` holds the pages asked for, `checks` the health checks.
 */
type Answer = (signal?: AbortSignal, input?: string) => Response | Promise<Response>;
const tunnel = (answer: Answer, health: Answer = () => page("ok")) => {
  const seen: string[] = [];
  let checks = 0;
  return {
    seen,
    get checks() {
      return checks;
    },
    async fetch(input: string, init?: RequestInit) {
      const signal = init?.signal ?? undefined;
      if (input.endsWith("/health")) {
        checks++;
        return health(signal);
      }
      seen.push(input);
      return answer(signal, input);
    },
  };
};
const relayed = (body: string, status = 200, headers: Record<string, string> = {}) =>
  page(body, status, { "x-cf-tunnel-relay-status": String(status), ...headers });
const lost = () => {
  throw new Error("Network connection lost.");
};
const dead = tunnel(lost, lost);
const timedOut = () => {
  throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
};
/** A page still loading: it answers only by failing, once it is dropped. */
const loading: Answer = (signal) =>
  new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

/** The fallback: the worker's own fetch, answering as the site. */
const site = () => {
  const seen: string[] = [];
  const get = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return page("from cloudflare");
  }) as typeof fetch;
  return { seen, get };
};

/** An Unblocker whose proxy cannot be reached at all. */
const unreachable = { APIFY_PROXY_PASSWORD: "secret" };
const noSocket = (() => {
  throw new Error("proxy request failed, cannot connect to the specified address");
}) as never;

beforeEach(resetTunnel);

const NO_UNBLOCKER = "unblocker-proxy: no APIFY_PROXY_PASSWORD";
const NO_PROXY = "unblocker-proxy: proxy request failed, cannot connect to the specified address";
const UNBLOCKER = { via: ["unblocker-proxy"] } as const;

/** The fallback, answering with this status. */
const siteSays = (status: number) => {
  const seen: string[] = [];
  const get = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return page(`cloudflare got ${status}`, status);
  }) as typeof fetch;
  return { seen, get };
};

/** A fallback that cannot connect at all. */
const broken = (async () => {
  throw new TypeError("fetch failed");
}) as unknown as typeof fetch;

describe("by default", () => {
  it("is smart: plain, and nothing else when the site lets it in", async () => {
    const t = tunnel(() => relayed("from home"));
    const s = site();
    const got = await egress({ TUNNEL: t, APIFY_TOKEN: "t" }, URL_, { fetch: s.get });
    expect(got.via).toBe("plain");
    expect(await got.response.text()).toBe("from cloudflare");
    expect(got.skipped).toEqual([]);
    expect(s.seen).toEqual([URL_]);
    expect(t.seen).toEqual([]);
  });

  it("blocked, without APIFY_TOKEN: plain's own answer stands, fetched once", async () => {
    const s = siteSays(403);
    const got = await egress({}, URL_, { fetch: s.get });
    expect(got.via).toBe("plain");
    expect(got.response.status).toBe(403);
    // The answer that stands is not listed as skipped.
    expect(got.skipped).toEqual([NO_UNBLOCKER, "shelvick: no APIFY_TOKEN"]);
    expect(s.seen).toHaveLength(1);
  });
});

describe("the fallback", () => {
  it.each([200, 301, 401, 403, 404, 429, 500, 503])(
    "stands, whatever it answers (HTTP %i)",
    async (status) => {
      const got = await egress(unreachable, URL_, {
        ...UNBLOCKER,
        fetch: siteSays(status).get,
        connect: noSocket,
      });
      expect(got.via).toBe("fallback");
      expect(got.response.status).toBe(status);
      expect(got.skipped).toEqual([NO_PROXY]);
    },
  );

  it("is not asked when a named route answers", async () => {
    const s = site();
    const got = await egress({ TUNNEL: tunnel(() => relayed("from home")) }, URL_, {
      via: ["tunnel"],
      fetch: s.get,
    });
    expect(got.via).toBe("tunnel");
    expect(s.seen).toEqual([]);
  });

  it("is asked after a blocked answer, and its own answer stands, blocked or not", async () => {
    const t = tunnel(() => relayed("home got 429", 429));
    const got = await egress({ TUNNEL: t }, URL_, { via: ["tunnel"], fetch: siteSays(403).get });
    expect(got.via).toBe("fallback");
    expect(got.response.status).toBe(403);
    expect(got.skipped).toEqual(["tunnel: blocked (HTTP 429)"]);
  });

  it("cannot connect: the last blocked answer comes back instead", async () => {
    const t = tunnel(() => relayed("home got 429", 429));
    const got = await egress({ TUNNEL: t }, URL_, { via: ["tunnel"], fetch: broken });
    expect(got.via).toBe("tunnel");
    expect(got.response.status).toBe(429);
    expect(await got.response.text()).toBe("home got 429");
    expect(got.skipped).toEqual(["fallback: fetch failed"]);
  });

  it("cannot connect, and nothing else answered: an error naming every route", async () => {
    await expect(
      egress(unreachable, URL_, { ...UNBLOCKER, fetch: broken, connect: noSocket }),
    ).rejects.toThrow(
      `No route could fetch https://example.org/page: ${NO_PROXY}; fallback: fetch failed`,
    );
  });

  it("silent from two networks or more: says the site is most likely down, not blocking", async () => {
    await expect(
      egress(unreachable, URL_, {
        via: ["plain", "unblocker-proxy"],
        fetch: broken,
        connect: noSocket,
      }),
    ).rejects.toThrow(
      `No route could fetch https://example.org/page: plain: fetch failed; ${NO_PROXY}. ` +
        "None of the 2 routes from different networks got any answer from example.org, and a " +
        "block would have answered (usually 403 or 429), so the site is most likely down or " +
        "not answering anyone. Try again later.",
    );
  });

  it("does not blame the site for the Mac being off", async () => {
    const err = await egress({ TUNNEL: dead }, URL_, { via: ["tunnel"], fetch: broken }).catch(
      (e: Error) => e,
    );
    expect(String(err)).not.toContain("most likely down");
  });
});

describe("a blocked answer", () => {
  const challenged = (status: number, headers: Record<string, string>) =>
    tunnel(() => relayed("challenge", status, headers));

  it.each([
    [200, { "cf-mitigated": "challenge" }, "Cloudflare challenge (HTTP 200)"],
    [202, { "x-amzn-waf-action": "challenge" }, "AWS WAF challenge (HTTP 202)"],
    [405, { "x-amzn-waf-action": "captcha" }, "AWS WAF captcha (HTTP 405)"],
  ])("is spotted from headers alone: %i %o", async (status, headers, note) => {
    const got = await egress({ TUNNEL: challenged(status, headers) }, URL_, {
      via: ["tunnel"],
      fetch: site().get,
    });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual([`tunnel: ${note}`]);
  });

  it("is not read to be spotted, so a good answer's body is still unread", async () => {
    const got = await egress({ TUNNEL: tunnel(() => relayed("from home")) }, URL_, {
      via: ["tunnel"],
      fetch: site().get,
    });
    expect(got.response.bodyUsed).toBe(false);
  });

  it("ignores other values of those headers", async () => {
    const got = await egress({ TUNNEL: challenged(200, { "x-amzn-waf-action": "allow" }) }, URL_, {
      via: ["tunnel"],
      fetch: site().get,
    });
    expect(got.via).toBe("tunnel");
  });

  it("gives way to the next route named, and is recorded as skipped", async () => {
    const t = tunnel((_, input) =>
      input?.includes("mode=browser") ? relayed("rendered") : relayed("blocked", 403),
    );
    const got = await egress({ TUNNEL: t }, URL_, {
      via: ["tunnel", "browser"],
      fetch: site().get,
    });
    expect(got.via).toBe("browser");
    expect(await got.response.text()).toBe("rendered");
    expect(got.skipped).toEqual(["tunnel: blocked (HTTP 403)"]);
  });
});

describe("the tunnel", () => {
  const alone = { via: ["tunnel"] } as const;

  it("is used first when named first, and asks the relay for the URL", async () => {
    const t = tunnel(() => relayed("from home"));
    const s = site();
    const got = await egress({ TUNNEL: t, ...unreachable }, URL_, {
      via: ["tunnel", "unblocker-proxy"],
      fetch: s.get,
      connect: noSocket,
    });
    expect(got.via).toBe("tunnel");
    expect(await got.response.text()).toBe("from home");
    expect(got.skipped).toEqual([]);
    expect(t.seen).toEqual([`http://cf-tunnel-relay/fetch?url=${encodeURIComponent(URL_)}`]);
    expect(s.seen).toEqual([]);
  });

  it("passes the site's own answer through", async () => {
    const t = tunnel(() => relayed("not found", 404));
    const got = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(got.via).toBe("tunnel");
    expect(got.response.status).toBe(404);
  });

  it("offline, gives way to the fallback, and remembers it is down", async () => {
    const s = site();
    const first = await egress({ TUNNEL: dead }, URL_, { ...alone, fetch: s.get });
    expect(first.via).toBe("fallback");
    expect(first.skipped).toEqual(["tunnel: Network connection lost."]);
    const up = tunnel(() => relayed("from home"));
    const second = await egress({ TUNNEL: up }, URL_, { ...alone, fetch: s.get });
    expect(second.skipped).toEqual(["tunnel: down in the last minute"]);
    expect(up.seen).toEqual([]);
    expect(s.seen).toHaveLength(2);
  });

  it("offline, hands over to the next route named, then the fallback", async () => {
    const got = await egress({ TUNNEL: dead, ...unreachable }, URL_, {
      via: ["tunnel", "unblocker-proxy"],
      fetch: site().get,
      connect: noSocket,
    });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual(["tunnel: Network connection lost.", NO_PROXY]);
  });

  it.each([502, 404])(
    "counts an answer the relay did not mark (HTTP %i) as the relay not answering",
    async (status) => {
      const t = tunnel(() => page("not the relay", status));
      const got = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
      expect(got.skipped).toEqual([`tunnel: cf-tunnel-relay not answering (HTTP ${status})`]);
    },
  );

  it("is not written off when only the site was unreachable", async () => {
    const t = tunnel(() =>
      page("ENOTFOUND", 502, { "x-cf-tunnel-relay-error": "getaddrinfo ENOTFOUND" }),
    );
    const get = site().get;
    const first = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: get });
    expect(first.skipped).toEqual(["tunnel: getaddrinfo ENOTFOUND"]);
    await egress({ TUNNEL: t }, URL_, { ...alone, fetch: get });
    expect(t.seen).toHaveLength(2);
  });

  it("checks /health with the page, and only once in 30 seconds", async () => {
    const t = tunnel(() => relayed("from home"));
    await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(t.checks).toBe(1);
    expect(t.seen).toHaveLength(2);
    const later = Date.now() + 31_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
      expect(t.checks).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("asks for /health alongside the page, and drops the page when /health does not answer", async () => {
    let dropped = false;
    const t = tunnel((signal) => {
      signal?.addEventListener("abort", () => (dropped = true));
      return loading(signal);
    }, timedOut);
    const got = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual(["tunnel: cf-tunnel-relay did not answer /health within 2s"]);
    expect(t.seen).toHaveLength(1);
    expect(t.checks).toBe(1);
    expect(dropped).toBe(true);
  });

  it("drops /health when the page answers first, and counts the Mac as there", async () => {
    let dropped = false;
    const t = tunnel(
      () => relayed("from home"),
      (signal) => {
        signal?.addEventListener("abort", () => (dropped = true));
        return loading(signal);
      },
    );
    const got = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(got.via).toBe("tunnel");
    expect(dropped).toBe(true);
    await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(t.checks).toBe(1);
  });

  it("passes on Cloudflare's own word when it knows the tunnel is down", async () => {
    const t = tunnel(loading, () => {
      throw new Error("destination_unavailable");
    });
    const first = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(first.skipped).toEqual(["tunnel: destination_unavailable"]);
    const second = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(second.skipped).toEqual(["tunnel: down in the last minute"]);
    expect(t.checks).toBe(1);
  });

  it("counts a /health that is not the relay's as the relay not answering", async () => {
    const t = tunnel(loading, () => page("File not found", 404));
    const got = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(got.skipped).toEqual(["tunnel: cf-tunnel-relay not answering (HTTP 404)"]);
  });

  it("is not written off when only the page was slow, but checks /health again", async () => {
    let slow = true;
    const t = tunnel(() => (slow ? timedOut() : relayed("from home")));
    const got = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual(["tunnel: no answer within 35s"]);
    slow = false;
    const next = await egress({ TUNNEL: t }, URL_, { ...alone, fetch: site().get });
    expect(next.via).toBe("tunnel");
    expect(t.checks).toBe(2);
  });

  it("says so when it is not bound", async () => {
    const got = await egress({}, URL_, { ...alone, fetch: site().get });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual(["tunnel: not bound"]);
  });
});

describe("a method other than GET", () => {
  it("skips the tunnel and the browser, which only fetch pages", async () => {
    const t = tunnel(() => relayed("from the mac"));
    const got = await egress({ TUNNEL: t }, URL_, {
      via: ["tunnel", "browser"],
      method: "POST",
      body: "a=1",
      fetch: site().get,
    });
    expect(got.via).toBe("fallback");
    expect(t.seen).toEqual([]);
    expect(got.skipped).toEqual([
      "tunnel: only fetches pages, not POST",
      "browser: only fetches pages, not POST",
    ]);
  });

  it("reaches the fallback with its method and body", async () => {
    const asked: RequestInit[] = [];
    const get = (async (_: RequestInfo | URL, init?: RequestInit) => {
      asked.push(init ?? {});
      return page("ok");
    }) as typeof fetch;
    await egress({}, URL_, {
      via: [],
      method: "POST",
      body: "a=1",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      fetch: get,
    });
    expect(asked[0]).toMatchObject({ method: "POST", body: "a=1" });
  });
});

describe("the browser", () => {
  it("asks the same relay for the page loaded in Chrome", async () => {
    const t = tunnel(() => relayed("rendered"));
    const got = await egress({ TUNNEL: t }, URL_, { via: ["browser"], fetch: site().get });
    expect(got.via).toBe("browser");
    expect(await got.response.text()).toBe("rendered");
    expect(t.seen).toEqual([
      `http://cf-tunnel-relay/fetch?url=${encodeURIComponent(URL_)}&mode=browser`,
    ]);
  });

  it("moves on when the relay will not open that domain", async () => {
    const no = "refusing example.org: not in BROWSER_ALLOW_DOMAINS";
    const t = tunnel(() => page(no, 502, { "x-cf-tunnel-relay-error": no }));
    const got = await egress({ TUNNEL: t }, URL_, { via: "browser", fetch: site().get });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual([`browser: ${no}`]);
  });
});

describe("via", () => {
  it("takes a comma-separated string as well as a list", async () => {
    const t = tunnel(() => relayed("from home"));
    const got = await egress({ TUNNEL: t }, URL_, { via: " Tunnel , smart", fetch: site().get });
    expect(got.via).toBe("tunnel");
  });

  it("is always followed by the fallback, even after a single route", async () => {
    const got = await egress({}, URL_, { via: "unblocker-proxy", fetch: site().get });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual([NO_UNBLOCKER]);
  });

  it("tries a route named twice only once", async () => {
    const t = tunnel(() => page("Bad Gateway", 502));
    await egress({ TUNNEL: t }, URL_, { via: ["tunnel", "tunnel"], fetch: site().get });
    expect(t.seen).toHaveLength(1);
  });

  it("refuses a name it does not know rather than skipping it", async () => {
    await expect(egress({}, URL_, { via: ["tunel"], fetch: site().get })).rejects.toThrow(
      "Unknown route tunel; use plain, epctex, shelvick, unblocker-proxy, smart, tunnel, browser.",
    );
  });

  it.each(["direct", "unblocker"])("no longer knows %s", async (name) => {
    await expect(egress({}, URL_, { via: [name], fetch: site().get })).rejects.toThrow(
      `Unknown route ${name}`,
    );
  });

  it("falls back to the worker's EGRESS_VIA, then to smart", async () => {
    const t = tunnel(() => relayed("from home"));
    const set = await egress({ TUNNEL: t, EGRESS_VIA: "tunnel" }, URL_, { fetch: site().get });
    expect(set.via).toBe("tunnel");
    const unset = await egress({ TUNNEL: t }, URL_, { fetch: site().get });
    expect(unset.via).toBe("plain");
    expect(unset.skipped).toEqual([]);
  });

  it("from the call wins over EGRESS_VIA", async () => {
    const t = tunnel(() => relayed("rendered"));
    const got = await egress({ TUNNEL: t, EGRESS_VIA: "tunnel" }, URL_, {
      via: ["browser"],
      fetch: site().get,
    });
    expect(got.via).toBe("browser");
  });
});

// ─── plain and the Actors ─────────────────────────────────────────────────────────────────────

type Call = { url: string; body?: unknown };
/**
 * One fetch for the site, epctex, shelvick and shelvick's signed link, answering by URL. `site`
 * answers the plain fetch; the others answer as each service does.
 */
const world = (o: {
  site?: () => Response;
  epctex?: (js: boolean) => Response;
  shelvick?: () => Response;
  stored?: () => Response;
}) => {
  const calls: Call[] = [];
  const get = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, body });
    if (url === EPCTEX_URL) return o.epctex!(Boolean(body?.js_render));
    if (url.startsWith(SHELVICK_URL)) return o.shelvick!();
    if (url.startsWith("https://api.apify.com/v2/key-value-stores/")) return o.stored!();
    return o.site!();
  }) as typeof fetch;
  return { calls, get, hosts: () => calls.map((c) => c.url.split("?")[0]) };
};
const epctexSays = (status: number, raw = `site said ${status}`, type = "text/html") =>
  Response.json({
    status: 200,
    data: { fetch: { httpStatusCode: status, contentType: type }, raw },
  });
const shelvickGot = (status = 200) =>
  Response.json([
    {
      status: "success",
      response_status: status,
      outputs: {
        html: "https://api.apify.com/v2/key-value-stores/k/records/html-0.html?signature=s",
      },
    },
  ]);
const TOKEN = { APIFY_TOKEN: "t" };

describe("plain, named", () => {
  it("answers on its own when the site lets it in, and is not asked twice", async () => {
    const w = world({ site: () => page("hello") });
    const r = await egress({}, URL_, { via: "plain", fetch: w.get });
    expect(r.via).toBe("plain");
    expect(await r.response.text()).toBe("hello");
    expect(w.calls).toHaveLength(1);
  });

  it("blocked, hands over to the next route, and the fallback is not run again", async () => {
    const w = world({ site: () => page("no", 403), epctex: () => epctexSays(200, "page") });
    const r = await egress(TOKEN, URL_, { via: "plain,epctex", fetch: w.get });
    expect(r.via).toBe("epctex");
    expect(r.skipped).toEqual(["plain: blocked (HTTP 403)"]);
    expect(w.hosts()).toEqual([URL_, EPCTEX_URL]);
  });

  it("blocked everywhere: plain's own blocked answer comes back, without a second plain fetch", async () => {
    const w = world({ site: () => page("no", 403), epctex: () => epctexSays(403) });
    const r = await egress(TOKEN, URL_, { via: "plain,epctex", fetch: w.get });
    expect(r.via).toBe("epctex");
    expect(r.response.status).toBe(403);
    expect(w.hosts().filter((h) => h === URL_)).toHaveLength(1);
  });
});

describe("epctex", () => {
  it("tries without a browser first, and returns the site's page and status", async () => {
    const w = world({ epctex: () => epctexSays(200, "<p>hi</p>") });
    const r = await egress(TOKEN, URL_, { via: "epctex", fetch: w.get });
    expect(r.via).toBe("epctex");
    expect(await r.response.text()).toBe("<p>hi</p>");
    expect(r.response.headers.get("content-type")).toBe("text/html");
    expect(w.calls[0]!.body).toEqual({ url: URL_, formats: ["raw"], js_render: false });
  });

  it("blocked without a browser, tries again with one", async () => {
    const w = world({ epctex: (js) => (js ? epctexSays(200, "rendered") : epctexSays(403)) });
    const r = await egress(TOKEN, URL_, { via: "epctex", fetch: w.get });
    expect(await r.response.text()).toBe("rendered");
    expect(r.skipped).toEqual(["epctex: blocked (HTTP 403) without a browser; tried with one"]);
    expect(w.calls.map((c) => (c.body as { js_render: boolean }).js_render)).toEqual([false, true]);
  });

  it("passes a 404 straight back: the site speaking, so no browser is bought", async () => {
    const w = world({ epctex: () => epctexSays(404) });
    const r = await egress(TOKEN, URL_, { via: "epctex", fetch: w.get });
    expect(r.response.status).toBe(404);
    expect(w.calls).toHaveLength(1);
  });

  it("moves on when the Actor itself refuses, saying why", async () => {
    const w = world({
      epctex: () => new Response("insufficient credit", { status: 402 }),
      site: () => page("fallback"),
    });
    const r = await egress(TOKEN, URL_, { via: "epctex", fetch: w.get });
    expect(r.via).toBe("fallback");
    expect(r.skipped).toEqual(["epctex: HTTP 402 insufficient credit"]);
  });

  it("leaves a file that is not text to the next route", async () => {
    const w = world({
      epctex: () => epctexSays(200, "%PDF", "application/pdf"),
      site: () => page("x"),
    });
    const r = await egress(TOKEN, URL_, { via: "epctex", fetch: w.get });
    expect(r.skipped).toEqual(["epctex: application/pdf is not text"]);
  });

  it("is skipped without APIFY_TOKEN, and for anything but GET", async () => {
    const w = world({ site: () => page("x") });
    expect((await egress({}, URL_, { via: "epctex", fetch: w.get })).skipped).toEqual([
      "epctex: no APIFY_TOKEN",
    ]);
    const post = await egress(TOKEN, URL_, { via: "epctex", method: "POST", fetch: w.get });
    expect(post.skipped).toEqual(["epctex: only fetches pages, not POST"]);
  });
});

describe("shelvick", () => {
  it("runs the Actor with a charge cap, then downloads the page from the signed link", async () => {
    const w = world({
      shelvick: () => shelvickGot(200),
      stored: () => page("<h1>Act</h1>", 200, { "content-type": "text/html" }),
    });
    const r = await egress(TOKEN, URL_, {
      via: "shelvick",
      fetch: w.get,
      headers: { Accept: "text/html", Cookie: "x" },
    });
    expect(r.via).toBe("shelvick");
    expect(await r.response.text()).toBe("<h1>Act</h1>");
    expect(w.calls[0]!.url).toContain("maxTotalChargeUsd=0.07");
    // None of the caller's headers go along: a pinned User-Agent gets its browser tiers refused.
    expect((w.calls[0]!.body as { urls: unknown[] }).urls).toEqual([URL_]);
  });

  it("calls a page HTML when the store serves it as text/plain", async () => {
    const stored = (body: string) => () => page(body, 200, { "content-type": "text/plain" });
    const html = world({ shelvick: () => shelvickGot(200), stored: stored(" <!DOCTYPE html><p>") });
    const r = await egress(TOKEN, URL_, { via: "shelvick", fetch: html.get });
    expect(r.response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const csv = world({ shelvick: () => shelvickGot(200), stored: stored("a,b\n1,2") });
    const c = await egress(TOKEN, URL_, { via: "shelvick", fetch: csv.get });
    expect(c.response.headers.get("content-type")).toBe("text/plain");
  });

  it("carries the site's own status, so a block is still seen as one", async () => {
    const w = world({
      shelvick: () => shelvickGot(403),
      stored: () => page("blocked"),
      site: () => page("fb"),
    });
    const r = await egress(TOKEN, URL_, { via: "shelvick", fetch: w.get });
    expect(r.via).toBe("fallback");
    expect(r.skipped).toEqual(["shelvick: blocked (HTTP 403)"]);
  });

  it("moves on when the run could not get the page, with the Actor's reason", async () => {
    const w = world({
      shelvick: () => Response.json([{ status: "failed", error: "stealth tier disabled" }]),
      site: () => page("fb"),
    });
    const r = await egress(TOKEN, URL_, { via: "shelvick", fetch: w.get });
    expect(r.skipped).toEqual(["shelvick: failed: stealth tier disabled"]);
  });
});

describe("unblocker-proxy", () => {
  it("is the Unblocker under its own name, and says so in what it skips", async () => {
    const { get } = site();
    const r = await egress(unreachable, URL_, {
      via: "unblocker-proxy",
      fetch: get,
      connect: noSocket,
    });
    expect(r.skipped).toEqual([NO_PROXY]);
  });
});

describe("smart", () => {
  it("stands for plain, then unblocker-proxy, then shelvick", async () => {
    const w = world({
      site: () => page("no", 403),
      shelvick: () => shelvickGot(200),
      stored: () => page("<p>page</p>", 200, { "content-type": "text/html" }),
    });
    const r = await egress({ ...TOKEN, ...unreachable }, URL_, {
      via: "smart",
      fetch: w.get,
      connect: noSocket,
    });
    expect(r.via).toBe("shelvick");
    expect(await r.response.text()).toBe("<p>page</p>");
    expect(r.skipped).toEqual(["plain: blocked (HTTP 403)", NO_PROXY]);
    expect(w.hosts()).toEqual([
      URL_,
      SHELVICK_URL,
      "https://api.apify.com/v2/key-value-stores/k/records/html-0.html",
    ]);
  });

  it("never sends a document to shelvick, whose browser tiers cannot open one", async () => {
    const pdf =
      "https://www.righttoknow.org.au/request/x/response/1/attach/3/Decision%20Notice.pdf?cookie_passthrough=1";
    const w = world({ site: () => page("no", 403), shelvick: () => shelvickGot(200) });
    const r = await egress({ ...TOKEN, ...unreachable }, pdf, {
      via: "smart",
      fetch: w.get,
      connect: noSocket,
    });
    expect(r.response.status).toBe(403);
    expect(r.skipped).toEqual([NO_PROXY, "shelvick: fetches web pages, and this is a .pdf file"]);
    expect(w.hosts()).toEqual([pdf.split("?")[0]]);
  });

  it("can sit among other routes, each still tried once", async () => {
    const w = world({ site: () => page("no", 403), shelvick: () => shelvickGot(403) });
    const r = await egress(TOKEN, URL_, { via: "plain,smart", fetch: w.get });
    expect(w.hosts().filter((h) => h === URL_)).toHaveLength(1);
    expect(r.response.status).toBe(403);
  });

  it("for anything but GET, is plain alone", async () => {
    const w = world({ site: () => page("ok") });
    const r = await egress(TOKEN, URL_, { via: "smart", method: "POST", body: "{}", fetch: w.get });
    expect(r.via).toBe("plain");
    expect(w.calls).toHaveLength(1);
  });
});

describe("documentExtension", () => {
  it("reads the path, decoded, and ignores the query", () => {
    expect(documentExtension("https://a.org/attach/FOI%20Docs.PDF?cookie_passthrough=1")).toBe(
      "pdf",
    );
    expect(documentExtension("https://a.org/x/report.docx")).toBe("docx");
    expect(documentExtension("https://a.org/request/foo")).toBeUndefined();
    expect(documentExtension("https://a.org/page?file=x.pdf")).toBeUndefined();
  });
});

describe("the budget", () => {
  afterEach(() => vi.useRealTimers());

  it("gives shelvick what is left, less the time to start and stop its run", async () => {
    const w = world({
      shelvick: () => shelvickGot(200),
      stored: () => page("<p>x</p>", 200, { "content-type": "text/html" }),
    });
    await egress(TOKEN, URL_, { via: "shelvick", fetch: w.get, budgetMs: 45_000 });
    const sent = (w.calls[0]!.body as { runtime_budget_ms: number }).runtime_budget_ms;
    expect(sent).toBeLessThanOrEqual(33_000);
    expect(sent).toBeGreaterThan(32_000);
  });

  it("caps shelvick's budget at 40 seconds", async () => {
    const w = world({
      shelvick: () => shelvickGot(200),
      stored: () => page("<p>x</p>", 200, { "content-type": "text/html" }),
    });
    await egress(TOKEN, URL_, { via: "shelvick", fetch: w.get });
    expect((w.calls[0]!.body as { runtime_budget_ms: number }).runtime_budget_ms).toBe(40_000);
    expect(w.calls[0]!.url).toContain("timeout=48");
  });

  it("does not start shelvick with too little left, and says so", async () => {
    const w = world({ shelvick: () => shelvickGot(200), site: () => page("fb") });
    const r = await egress(TOKEN, URL_, { via: "shelvick", fetch: w.get, budgetMs: 20_000 });
    expect(r.via).toBe("fallback");
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]).toMatch(
      /^shelvick: only 20s left of the budget, too little to start a run$/,
    );
    expect(w.hosts()).toEqual([URL_]);
  });

  it("stops waiting for plain after 4 seconds, so the routes after it get their turn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const get = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === EPCTEX_URL) return epctexSays(200, "page");
      const signal = init!.signal!;
      return new Promise<Response>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    }) as typeof fetch;
    // No race here: plain is waited out, as it is when nothing quick comes after it.
    const got = egress(TOKEN, URL_, { via: "plain,epctex", fetch: get, hedgeMs: 60_000 });
    await vi.advanceTimersByTimeAsync(4_000);
    const r = await got;
    expect(r.via).toBe("epctex");
    expect(r.skipped).toEqual(["plain: no answer within 4s"]);
  });
});

describe("shelvick, out of time", () => {
  it('says which tiers it tried, not Apify\'s "not attempted"', async () => {
    const w = world({
      shelvick: () =>
        Response.json([
          {
            status: "deferred",
            reason: "runtime_budget_exhausted",
            attempted_tiers: ["basic", "js", "basic"],
            error: "This URL was not attempted before the run's time budget ran out.",
          },
        ]),
      site: () => page("fb"),
    });
    const r = await egress(TOKEN, URL_, { via: "shelvick", fetch: w.get });
    expect(r.skipped).toEqual(["shelvick: ran out of time after trying basic, js, basic"]);
  });
});

describe("blockedBy", () => {
  it("counts a 520 as a block: a firewall dropping Cloudflare's fetch", () => {
    expect(blockedBy(page("", 520))).toBe("blocked (HTTP 520)");
  });

  it("leaves a 404, a 401 and a 500 as the site speaking", () => {
    for (const status of [404, 401, 500]) expect(blockedBy(page("", status))).toBeUndefined();
  });
});

describe("timings", () => {
  const recorder = () => {
    const points: { blobs?: string[]; doubles?: number[]; indexes?: string[] }[] = [];
    return {
      points,
      TIMINGS: { writeDataPoint: (p: (typeof points)[number]) => void points.push(p) },
    };
  };

  it("records one point for the route that answered: route, outcome, host, status, ms", async () => {
    const r = recorder();
    await egress({ TIMINGS: r.TIMINGS }, URL_, { fetch: site().get });
    expect(r.points).toHaveLength(1);
    const [p] = r.points;
    expect(p.blobs).toEqual(["plain", "answered", "example.org", "200"]);
    expect(p.indexes).toEqual(["example.org"]);
    expect(p.doubles?.[0]).toBeGreaterThanOrEqual(0);
  });

  it("records a blocked answer as blocked", async () => {
    const r = recorder();
    await egress({ TIMINGS: r.TIMINGS }, URL_, { fetch: siteSays(403).get });
    expect(r.points[0].blobs).toEqual(["plain", "blocked", "example.org", "403"]);
  });

  it("does not lose the page when the dataset throws", async () => {
    const TIMINGS = {
      writeDataPoint() {
        throw new Error("metrics down");
      },
    };
    const got = await egress({ TIMINGS }, URL_, { fetch: site().get });
    expect(got.response.status).toBe(200);
  });
});

describe("racing plain", () => {
  /** A site that answers plain only after `ms`, or never when `ms` is Infinity. */
  const slowSite = (ms: number, body = "from plain") =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === EPCTEX_URL) return epctexSays(200, "from epctex");
      const signal = init!.signal!;
      return new Promise<Response>((resolve, reject) => {
        if (ms !== Infinity) setTimeout(() => resolve(page(body)), ms);
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    }) as typeof fetch;
  afterEach(() => void vi.useRealTimers());

  it("asks the next route alongside after a second, and uses it when it answers first", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const got = egress(TOKEN, URL_, { via: "plain,epctex", fetch: slowSite(Infinity) });
    await vi.advanceTimersByTimeAsync(1_000);
    const r = await got;
    expect(r.via).toBe("epctex");
    expect(await r.response.text()).toBe("from epctex");
    expect(r.skipped).toEqual([
      "plain: no answer within 1s, so epctex was asked alongside and answered first",
    ]);
  });

  it("asks nothing else when plain answers within the second", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const w = world({ site: () => page("quick"), epctex: () => epctexSays(200, "x") });
    const r = await egress(TOKEN, URL_, { via: "plain,epctex", fetch: w.get });
    expect(r.via).toBe("plain");
    expect(w.hosts()).toEqual([URL_]);
  });

  it("still takes plain's answer when it comes before the rival's", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let rival: (r: Response) => void = () => {};
    const get = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === EPCTEX_URL) return new Promise<Response>((r) => (rival = r));
      return slowSite(1_500)(input, init);
    }) as typeof fetch;
    const got = egress(TOKEN, URL_, { via: "plain,epctex", fetch: get });
    await vi.advanceTimersByTimeAsync(1_500);
    const r = await got;
    expect(r.via).toBe("plain");
    expect(await r.response.text()).toBe("from plain");
    rival(epctexSays(200, "late"));
  });

  it("does not race shelvick, whose browsers are slow and dear", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const asked: string[] = [];
    const get = (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(String(input).split("?")[0]!);
      return slowSite(2_000)(input, init);
    }) as typeof fetch;
    const got = egress(TOKEN, URL_, { via: "plain,shelvick", fetch: get });
    await vi.advanceTimersByTimeAsync(2_000);
    const r = await got;
    expect(r.via).toBe("plain");
    expect(asked).toEqual([URL_]);
  });

  it("records the race in the timings: both routes, each once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const points: { blobs?: string[] }[] = [];
    const env = {
      ...TOKEN,
      TIMINGS: { writeDataPoint: (p: { blobs?: string[] }) => void points.push(p) },
    };
    const got = egress(env, URL_, { via: "plain,epctex", fetch: slowSite(Infinity) });
    await vi.advanceTimersByTimeAsync(1_000);
    await got;
    await vi.advanceTimersByTimeAsync(0);
    expect(points.map((p) => p.blobs!.slice(0, 2))).toEqual([
      ["epctex", "answered"],
      ["plain", "no answer"],
    ]);
  });
});
