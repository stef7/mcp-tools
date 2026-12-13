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
 *
 * A host can be given another icon from `other-icons/` instead. `ICON_HOSTS`, a JSON variable set
 * on the worker in the dashboard, maps part of a host name to an icon's name there, such as
 * `{"docs.": "folders"}`. The first entry whose text appears in the host name wins; with no match,
 * or no `ICON_HOSTS`, the toolkit's icon is served.
 */
import { type IconSet, TOOLKIT_ICON, iconResponse } from "../../../core/icon";
import { OTHER_ICONS, isOtherIcon } from "./other-icons";

interface Env {
  /** Part of a host name → the name of an icon in `other-icons/`. */
  ICON_HOSTS?: Record<string, unknown>;
}

/** The icon for a host: the first `ICON_HOSTS` entry it contains, else the toolkit's. */
export function iconFor(host: string, iconHosts: unknown) {
  if (typeof iconHosts !== "object" || iconHosts === null) return TOOLKIT_ICON;
  for (const [part, name] of Object.entries(iconHosts)) {
    if (part && host.includes(part) && isOtherIcon(name)) return OTHER_ICONS[name];
  }
  return TOOLKIT_ICON;
}

const page = (svg: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Toolkit</title>
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.192.png" type="image/png" sizes="192x192">
<link rel="apple-touch-icon" href="/favicon.apple-touch.png">
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#fff}svg{width:50vmin}</style>
</head><body>${svg}</body></html>`;

export default {
  fetch(req, env: Env) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const { hostname, pathname } = new URL(req.url);
    const icon = iconFor(hostname, env.ICON_HOSTS);
    if (pathname === "/") {
      return new Response(page(icon.svg), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=3600",
        },
      });
    }
    return iconResponse(pathname, icon) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
