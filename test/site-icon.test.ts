/** site-icon: the page and files a favicon service looks for at a domain's root. */
import { describe, expect, it } from "vitest";
import worker, { iconFor } from "../workers/site-icon/src/index";
import { TOOLKIT_ICON } from "../core/icon";
import { OTHER_ICONS } from "../workers/site-icon/src/other-icons";

const get = (
  path: string,
  method = "GET",
  host = "example.org",
  ICON_HOSTS?: Record<string, unknown>,
) => worker.fetch(new Request(`https://${host}${path}`, { method }), { ICON_HOSTS });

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

  describe("another icon for some hosts", () => {
    const hosts = { "docs.": "folders" };

    it("serves the mapped icon to a host that contains the text", async () => {
      const res = get("/favicon.svg", "GET", "docs.example.org", hosts);
      expect(await res.text()).toBe(OTHER_ICONS.folders?.svg);
      expect(await get("/", "GET", "docs.example.org", hosts).text()).toContain('fill="#EE2A35"');
    });

    it("serves the toolkit's icon to every other host", async () => {
      expect(await get("/favicon.svg", "GET", "example.org", hosts).text()).toBe(TOOLKIT_ICON.svg);
    });

    it.each([
      ["no mapping", undefined],
      ["text, not an object", '{"docs.": "folders"}'],
      ["a list", ["folders"]],
      ["an icon that does not exist", { "docs.": "nope" }],
      ["a name inherited from Object", { "docs.": "constructor" }],
      ["a name that is not text", { "docs.": 1 }],
      ["an empty key", { "": "folders" }],
    ])("falls back to the toolkit's icon given %s", (_, map) => {
      expect(iconFor("docs.example.org", map)).toBe(TOOLKIT_ICON);
    });

    it.each([
      "/favicon.ico",
      "/favicon.png",
      "/favicon.192.png",
      "/apple-touch-icon.png",
      "/favicon.apple-touch.png",
    ])("has every file for the other icon: %s", async (path) => {
      const res = get(path, "GET", "docs.example.org", hosts);
      expect(res.status).toBe(200);
      const other = new Uint8Array(await res.arrayBuffer());
      const own = new Uint8Array(await get(path).arrayBuffer());
      expect(other).not.toEqual(own);
    });
  });
});
