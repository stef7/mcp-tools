/**
 * site-icon: a one-page site whose only job is to have the toolkit's icon.
 *
 * Claude shows a custom connector's icon by asking Google's favicon service about the connector
 * URL's domain, and it takes the domain as the last two labels of the host name: for
 * `https://toolkit.example.org/` it looks up `example.org`, and for any `*.workers.dev` URL it
 * looks up `workers.dev` and shows Cloudflare's icon. Nothing the MCP server itself sends is used.
 * So the icon has to be served at the root of the domain the connectors live under.
 *
 * Give this worker a route for that root (`example.org/*`) in the Cloudflare dashboard, not here:
 * the domain is the owner's and this repository is public. Every connector on a subdomain of it
 * then shows this icon, once each connector is removed and added again (Claude looks it up when a
 * connector is added).
 */
import { ICON_SVG, iconResponse } from "../../../core/icon";

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Toolkit</title>
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fff}svg{width:min(40vmin,240px)}</style>
</head><body>${ICON_SVG}</body></html>`;

export default {
  fetch(req: Request): Response {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const { pathname } = new URL(req.url);
    if (pathname === "/") {
      return new Response(PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=3600",
        },
      });
    }
    return iconResponse(pathname) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;
