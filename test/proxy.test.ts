/**
 * core/proxy.ts against scripts/mock-proxy.mjs: the HTTP parsing, what the proxy's own refusals
 * turn into, and TLS inside the tunnel the way Unblocker does it, with a certificate signed by a
 * CA no runtime trusts. The runtime's own TLS (no `trust`) needs a real site with a real
 * certificate, so it is not covered here; see the README for trying it by hand.
 */
import { connect } from "cloudflare:sockets";
import { inject } from "vitest";
import { beforeEach, describe, expect, it } from "vitest";
import { APIFY_PROXY_CA } from "../core/apify-ca";
import { ProxyError, proxyFetch } from "../core/proxy";
import { egress, resetTunnel } from "../core/egress";

const port = () => inject("proxyPort");
const proxy = () => ({
  hostname: "127.0.0.1",
  port: port(),
  username: "groups-UNBLOCKER",
  password: "secret",
});

describe("proxyFetch over plain http", () => {
  it("returns the body and status", async () => {
    const res = await proxyFetch(proxy(), "http://site.test/plain");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("x-proxy-final-url")).toBe("http://site.test/plain");
  });

  it("undoes chunking and gzip", async () => {
    const res = await proxyFetch(proxy(), "http://site.test/chunked");
    const text = await res.text();
    expect(text.startsWith("<p>chunk chunk")).toBe(true);
    expect(text.length).toBe("<p>".length + "chunk ".length * 2000 + "</p>".length);
    expect(res.headers.has("content-encoding")).toBe(false);
  });

  it("follows redirects", async () => {
    const res = await proxyFetch(proxy(), "http://site.test/redirect");
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("x-proxy-final-url")).toBe("http://site.test/plain");
  });

  it("reports the proxy's own failure codes as ProxyError", async () => {
    const e = await proxyFetch(proxy(), "http://site.test/upstream").catch((e: unknown) => e);
    expect(e).toBeInstanceOf(ProxyError);
    expect((e as ProxyError).status).toBe(595);
  });

  it("reports a wrong password as a 407", async () => {
    const bad = { ...proxy(), password: "wrong" };
    const e = await proxyFetch(bad, "http://site.test/plain").catch((e: unknown) => e);
    expect((e as ProxyError).status).toBe(407);
  });

  it("gives up on a response past maxBytes", async () => {
    await expect(proxyFetch(proxy(), "http://site.test/chunked", { maxBytes: 50 })).rejects.toThrow(
      "larger than 50 bytes",
    );
  });
});

describe("proxyFetch with a method and a body", () => {
  it("sends them, with a Content-Length", async () => {
    const res = await proxyFetch(proxy(), "http://site.test/echo", {
      method: "POST",
      body: "a=1&b=two",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(await res.text()).toBe("POST a=1&b=two");
  });

  it("follows a 303 as a GET without the body, as browsers do", async () => {
    const res = await proxyFetch(proxy(), "http://site.test/see-other", {
      method: "POST",
      body: "a=1",
    });
    expect(await res.text()).toBe("GET ");
  });

  it("repeats the method and body after a 307", async () => {
    const res = await proxyFetch(proxy(), "http://site.test/temporary", {
      method: "POST",
      body: "a=1",
    });
    expect(await res.text()).toBe("POST a=1");
  });

  it("sends them inside the tunnel too", async () => {
    const res = await proxyFetch(proxy(), "https://tls.test/echo", {
      method: "POST",
      body: "isCurrent=true",
      trust: inject("mockCa"),
    });
    expect(await res.text()).toBe("POST isCurrent=true");
  });
});

describe("proxyFetch over https", () => {
  it("fails when CONNECT is refused, before any TLS", async () => {
    const bad = { ...proxy(), password: "wrong" };
    const e = await proxyFetch(bad, "https://site.test/").catch((e: unknown) => e);
    expect((e as ProxyError).status).toBe(407);
    const e2 = await proxyFetch(proxy(), "https://site.test/").catch((e: unknown) => e);
    expect((e2 as ProxyError).status).toBe(595);
  });
});

describe("proxyFetch over https, trusting the proxy's CA", () => {
  const trust = () => ({ trust: inject("mockCa") });

  it("returns the body and status", async () => {
    const res = await proxyFetch(proxy(), "https://tls.test/plain", trust());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("x-proxy-final-url")).toBe("https://tls.test/plain");
  });

  it("undoes chunking and gzip", async () => {
    const res = await proxyFetch(proxy(), "https://tls.test/chunked", trust());
    const text = await res.text();
    expect(text.length).toBe("<p>".length + "chunk ".length * 2000 + "</p>".length);
  });

  it("follows redirects, staying on https", async () => {
    const res = await proxyFetch(proxy(), "https://tls.test/redirect", trust());
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("x-proxy-final-url")).toBe("https://tls.test/plain");
  });

  it("gives up on a response past maxBytes", async () => {
    await expect(
      proxyFetch(proxy(), "https://tls.test/chunked", { ...trust(), maxBytes: 50 }),
    ).rejects.toThrow("larger than 50 bytes");
  });

  it("refuses a certificate from any other CA", async () => {
    await expect(
      proxyFetch(proxy(), "https://tls.test/plain", { trust: APIFY_PROXY_CA }),
    ).rejects.toThrow("trusted root");
  });

  it("refuses a certificate for another host", async () => {
    await expect(proxyFetch(proxy(), "https://other.test/plain", trust())).rejects.toThrow(
      "No matching subjectAltName for other.test",
    );
  });
});

describe("unblocker-proxy in the cascade", () => {
  beforeEach(resetTunnel);
  // Points the fixed Apify address at the mock; everything else is what production sends.
  const toMock: typeof connect = (_, opts) =>
    connect({ hostname: "127.0.0.1", port: port() }, opts);
  const site = (async () => new Response("from cloudflare")) as unknown as typeof fetch;

  it("gets the page through the proxy, as the Unblocker username", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "secret" }, "http://site.test/plain", {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
    });
    expect(got.via).toBe("unblocker-proxy");
    expect(await got.response.text()).toBe("hello");
  });

  it("gets an https page through the proxy, trusting the CA it is given", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "secret" }, "https://tls.test/plain", {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
      trust: inject("mockCa"),
    });
    expect(got.via).toBe("unblocker-proxy");
    expect(await got.response.text()).toBe("hello");
  });

  it("trusts Apify's CA by default, and says what a refused certificate may mean", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "secret" }, "https://tls.test/plain", {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
    });
    expect(got.via).toBe("fallback");
    expect(got.skipped[0]).toMatch(
      /^unblocker-proxy: .*trusted root.*Apify may have changed its signing key/,
    );
  });

  it("falls back to Cloudflare's own fetch when the proxy refuses", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "wrong" }, "http://site.test/plain", {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
    });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual([
      "unblocker-proxy: refused (407): wrong password, or no paid plan or units left",
    ]);
  });

  it("falls back when the proxy cannot reach the site", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "secret" }, "http://site.test/upstream", {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
    });
    expect(got.via).toBe("fallback");
    expect(got.skipped).toEqual([
      "unblocker-proxy: 595 Connection Reset; tried again",
      "unblocker-proxy: 595 Connection Reset",
    ]);
  });

  // Each test's own id, since the mock counts requests per id for the whole run.
  const unblocker = (url: string) =>
    egress({ APIFY_PROXY_PASSWORD: "secret" }, url, {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
      trust: inject("mockCa"),
    });

  it("tries once more after an error status, and takes the second answer", async () => {
    const got = await unblocker("http://site.test/flaky?id=http");
    expect(got.response.status).toBe(200);
    expect(await got.response.text()).toBe("hello after 2");
    expect(got.skipped).toEqual(["unblocker-proxy: HTTP 502; tried again"]);
  });

  it("tries once more over https too, on a new connection", async () => {
    const got = await unblocker("https://tls.test/flaky?id=https");
    expect(await got.response.text()).toBe("hello after 2");
    expect(got.skipped).toEqual(["unblocker-proxy: HTTP 502; tried again"]);
  });

  it("tries a 404 once more, and no more than once", async () => {
    const got = await unblocker("https://tls.test/missing?id=once");
    expect(got.response.status).toBe(404);
    expect(await got.response.text()).toBe("missing 2");
    expect(got.skipped).toEqual(["unblocker-proxy: HTTP 404; tried again"]);
  });

  it("does not try again after a 407", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "wrong" }, "https://tls.test/flaky?id=407", {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
      trust: inject("mockCa"),
    });
    expect(got.skipped).toEqual([
      "unblocker-proxy: refused (407): wrong password, or no paid plan or units left",
    ]);
  });

  it("does not repeat a POST after an error status unless told it is safe to", async () => {
    const post = (id: string, idempotent?: boolean) =>
      egress({ APIFY_PROXY_PASSWORD: "secret" }, `https://tls.test/missing?id=${id}`, {
        via: ["unblocker-proxy"],
        method: "POST",
        body: "x=1",
        connect: toMock,
        fetch: site,
        trust: inject("mockCa"),
        ...(idempotent && { idempotent }),
      });
    const once = await post("post-once");
    expect(await once.response.text()).toBe("missing 1");
    expect(once.skipped).toEqual([]);
    const twice = await post("post-twice", true);
    expect(await twice.response.text()).toBe("missing 2");
    expect(twice.skipped).toEqual(["unblocker-proxy: HTTP 404; tried again"]);
  });

  it("carries a POST's body through the Unblocker", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "secret" }, "https://tls.test/echo", {
      via: ["unblocker-proxy"],
      method: "POST",
      body: "draw=1",
      connect: toMock,
      fetch: site,
      trust: inject("mockCa"),
    });
    expect(got.via).toBe("unblocker-proxy");
    expect(await got.response.text()).toBe("POST draw=1");
  });

  it("does not try again after a failure with no status", async () => {
    const got = await egress({ APIFY_PROXY_PASSWORD: "secret" }, "https://other.test/plain", {
      via: ["unblocker-proxy"],
      connect: toMock,
      fetch: site,
      trust: inject("mockCa"),
    });
    expect(got.skipped).toHaveLength(1);
    expect(got.skipped[0]).toMatch(/^unblocker-proxy: No matching subjectAltName/);
  });
});
