/** site-icon: the page and files a favicon service looks for at a domain's root. */
import { describe, expect, it } from "vitest";
import worker from "../workers/site-icon/src/index";

const get = (path: string, method = "GET") =>
  worker.fetch(new Request(`https://example.org${path}`, { method }));

describe("site-icon", () => {
  it("links every icon from its home page", async () => {
    const res = get("/");
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    for (const href of [
      "/favicon.ico",
      "/favicon.svg",
      "/favicon.192.png",
      "/favicon.apple-touch.png",
    ]) {
      expect(html).toContain(`href="${href}"`);
    }
  });

  it.each([
    ["/favicon.ico", "image/x-icon", [0, 0, 1, 0]],
    ["/favicon.png", "image/png", [0x89, 0x50, 0x4e, 0x47]],
    ["/favicon.192.png", "image/png", [0x89, 0x50, 0x4e, 0x47]],
    ["/apple-touch-icon.png", "image/png", [0x89, 0x50, 0x4e, 0x47]],
    ["/favicon.apple-touch.png", "image/png", [0x89, 0x50, 0x4e, 0x47]],
  ])("serves %s as %s", async (path, type, magic) => {
    const res = get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.headers.get("cache-control")).toContain("max-age");
    expect([...new Uint8Array(await res.arrayBuffer()).slice(0, 4)]).toEqual(magic);
  });

  it("serves the SVG source", async () => {
    const res = get("/favicon.svg");
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(await res.text()).toMatch(/^<svg /);
  });

  it("has nothing else, and takes no writes", async () => {
    expect(get("/mcp").status).toBe(404);
    expect(get("/", "POST").status).toBe(405);
  });
});
