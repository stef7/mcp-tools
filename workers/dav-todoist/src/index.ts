/**
 * dav-todoist — Todoist's scheduled tasks as a calendar you can edit, for calendar apps.
 *
 * Not an MCP server: Claude already has Todoist's own connector. This is the one thing that
 * connector cannot be, a CalDAV account that Apple Calendar, Thunderbird or DAVx5 can add. An
 * event moved, retitled or deleted in the app changes the task in Todoist, and a task changed in
 * Todoist shows up in the app at its next sync. See dav.ts.
 *
 *   /.well-known/caldav    -> /dav/
 *   /dav/...               CalDAV. Any user name; a Todoist API token as the password.
 *   /                      a line saying what this is. A CalDAV method here is sent to /dav/,
 *                          for apps given only the bare host.
 *
 * Nothing about the calendars is stored: every answer is worked out from Todoist as it is then.
 * The one exception is optional: with a DAV_MAP KV namespace bound, an event made in a calendar
 * app keeps the file name and UID the app gave it.
 *
 * Calendar apps cannot sign in through Cloudflare Access, so the worker has no Access in front
 * of it. Basic auth with a Todoist token is the gate, and DAV_ALLOWED_EMAILS, which is required,
 * says whose tokens it accepts.
 */
import { handleDav, ROOT } from "./dav";

/** Methods only a calendar app sends. One of them at "/" is a CalDAV client looking for /dav/. */
const DAV_ONLY = new Set([
  "PROPFIND",
  "PROPPATCH",
  "REPORT",
  "PUT",
  "DELETE",
  "MOVE",
  "MKCALENDAR",
  "MKCOL",
]);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/.well-known/caldav" || path === "/.well-known/caldav/")
      return new Response(null, { status: 301, headers: { Location: ROOT } });
    if (path === "/dav" || path.startsWith("/dav/")) return handleDav(request, env);
    if (path === "/" && DAV_ONLY.has(request.method.toUpperCase())) {
      url.pathname = ROOT;
      return handleDav(new Request(url, request), env);
    }
    if (path === "/" && (request.method === "GET" || request.method === "HEAD"))
      return new Response(
        request.method === "HEAD"
          ? null
          : `Todoist as a CalDAV calendar. Add ${url.origin}/dav/ to a calendar app as a CalDAV ` +
              "account: any user name, and a Todoist API token (Todoist: Settings -> " +
              "Integrations -> Developer) as the password.\n",
        { headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    return new Response("Not here. The CalDAV root is /dav/.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
