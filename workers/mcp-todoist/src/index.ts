/**
 * mcp-todoist — Todoist's scheduled tasks as a calendar you can edit, through two doors:
 *
 *   /dav/  CalDAV, for calendar apps. Sign in with any user name and a Todoist API token as the
 *          password. An event moved, retitled or deleted in the app changes the task in Todoist,
 *          and a task changed in Todoist shows up in the app at its next sync. See dav.ts.
 *   /      MCP, for Claude: todoist_list_events and friends, named and behaving like mcp-nc's
 *          nc_ tools. The token comes in the connector's X-Auth-Token header, or from the
 *          worker's TODOIST_TOKEN secret. See tools.ts.
 *
 *   …?tz=Australia/Melbourne   what a time without an offset means, for the MCP tools. Unset,
 *                              the time zone set in Todoist is used.
 *
 * Both doors make their changes through calendar.ts, so a change is the same whichever way it
 * came. Nothing about the calendars is stored: every answer is worked out from Todoist as it is
 * then. The one exception is optional: with a DAV_MAP KV namespace bound, an event made in a
 * calendar app keeps the file name and UID the app gave it.
 *
 * Who reaches the MCP door is Cloudflare Access's business, as for every worker here. A calendar
 * app cannot sign in through Access, so /dav/ and /.well-known/caldav need an Access bypass
 * (see the README); they ask for the Todoist token themselves, and DAV_ALLOWED_EMAILS can limit
 * which Todoist accounts may use them.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker } from "../../../core/mcp";
import { handleDav, ROOT } from "./dav";
import { report, todoistTools } from "./tools";

const Worker = mcpWorker({
  ...cfg,
  version,
  tools: todoistTools(),
  status: (c) => report(c),
  info: (c) => ({
    title: c.params.get("title") ?? "Todoist Calendar",
    description: "Todoist's scheduled tasks as calendar events, read and write.",
    websiteUrl: "https://app.todoist.com/app/upcoming",
    instructions:
      "Todoist's scheduled tasks, seen as calendar events: one calendar per Todoist project. " +
      "todoist_list_calendars for the projects, todoist_list_events for what is on, " +
      "todoist_get_event for one in full. Dates: 2026-12-02 is an all-day date, " +
      "2026-12-02T10:00 a clock time in the time zone in use, 2026-12-02T10:00+11:00 an exact " +
      "moment. The time zone in use is " +
      (c.params.get("tz")
        ? `${c.params.get("tz")}. `
        : "the one set in Todoist; todoist_status says which. ") +
      "An all-day event's end is its last day. A repeating task shows once, at its next " +
      "occurrence, with its rule in `repeats`; moving it moves that occurrence and keeps the " +
      "rule. Tools named create_, update_, delete_ and move_ change Todoist and need " +
      "user_confirmed: true, given only once the user has agreed to that exact change. " +
      "todoist_delete_event unschedules by default (the task stays in Todoist without a date); " +
      "`how: complete` ticks it off and `how: delete` deletes it. Read an event before changing " +
      "it, send only the fields that differ, and never guess an id. For anything beyond dates " +
      "(priorities, sections, comments, reminders), the Todoist connector is the tool.",
  }),
});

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

export default class extends Worker {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/.well-known/caldav" || path === "/.well-known/caldav/")
      return new Response(null, { status: 301, headers: { Location: ROOT } });
    if (path === "/dav" || path.startsWith("/dav/")) return handleDav(request, this.env);
    if (path === "/" && DAV_ONLY.has(request.method.toUpperCase())) {
      url.pathname = ROOT;
      return handleDav(new Request(url, request), this.env);
    }
    // The tools say where the CalDAV door is, which only the request knows.
    if (!url.searchParams.has("origin")) {
      url.searchParams.set("origin", url.origin);
      return super.fetch(new Request(url, request));
    }
    return super.fetch(request);
  }
}
