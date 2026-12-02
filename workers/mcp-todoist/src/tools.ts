/**
 * The MCP side: Todoist's scheduled tasks as calendar events, with the same names and the same
 * rules as mcp-nc, so Claude treats the two calendars alike. Every write goes through calendar.ts,
 * which is also what the CalDAV side uses.
 */
import type { Ctx, Tools } from "../../../core/mcp";
import { tool } from "../../../core/mcp";
import { defaultHow, HOWS, open, type Cal, type How } from "./calendar";
import { showSpan, type Span } from "./model";
import { DAY, parseWhen, validZone, wallToInstant } from "./time";
import { colourOf, taskUrl, TodoistError, type Task } from "./todoist";

const SETUP =
  "Give the connector a Todoist API token (Todoist: Settings -> Integrations -> Developer) in " +
  "an X-Auth-Token header, or set it on the worker as the TODOIST_TOKEN secret.";

const tokenFor = (c: Ctx) => {
  const t = (c.headers["x-auth-token"] ?? c.env.TODOIST_TOKEN ?? "").trim();
  if (!t) throw new Error(`No Todoist token. ${SETUP}`);
  return t;
};
const zoneFor = (c: Ctx) => {
  const tz = c.params.get("tz")?.trim();
  if (tz && !validZone(tz)) throw new Error(`?tz=${tz} is not a time zone this knows.`);
  return tz || undefined;
};
const session = (c: Ctx) => open(tokenFor(c), c.env, zoneFor(c));

/** The CalDAV address for this worker, from the connector URL's own origin when known. */
const davUrl = (c: Ctx) => {
  const origin = c.params.get("origin");
  return origin ? `${origin}/dav/` : "/dav/ on this worker";
};

const event = async (cal: Cal, t: Task) => {
  const project = await cal.project(t.project_id);
  return {
    id: t.id,
    title: t.content,
    ...showSpan(cal.span(t), cal.tz),
    calendar: project?.name ?? t.project_id,
    calendar_id: t.project_id,
    ...(t.due?.is_recurring ? { repeats: t.due.string } : {}),
    ...(t.labels.length ? { labels: t.labels } : {}),
    ...(t.description ? { description: t.description } : {}),
    url: taskUrl(t.id),
  };
};

/** A calendar named by id or by name, case aside. */
const calendarOf = async (cal: Cal, named: string) => {
  const projects = await cal.projects();
  const want = named.trim().toLowerCase();
  const p =
    projects.find((x) => x.id === named.trim()) ??
    projects.find((x) => x.name.toLowerCase() === want) ??
    (want === "inbox" ? projects.find((x) => x.inbox_project) : undefined);
  if (!p)
    throw new Error(
      `No calendar "${named}". There is one per Todoist project: ${projects.map((x) => x.name).join(", ")}.`,
    );
  return p;
};

/** A start and end as typed -> a span. An all-day end is the last day, as in mcp-nc. */
const spanFrom = (cal: Cal, start: string, end?: string, keepLength?: Span): Span => {
  const s = parseWhen(start, "start");
  if (s.kind === "date") {
    let last = s.wall;
    if (end) {
      const e = parseWhen(end, "end");
      if (e.kind !== "date") throw new Error("end: an all-day event ends on a date, not a time.");
      if (e.wall < s.wall) throw new Error("end: before the start.");
      last = e.wall;
    } else if (keepLength?.allDay) last = s.wall + (keepLength.end - keepLength.start) - DAY;
    return { allDay: true, start: s.wall, end: last + DAY };
  }
  const ms = s.kind === "instant" ? s.ms : wallToInstant(s.wall, cal.tz);
  let until = ms;
  if (end) {
    const e = parseWhen(end, "end");
    if (e.kind === "date") throw new Error("end: a timed event ends at a time, not a date.");
    until = e.kind === "instant" ? e.ms : wallToInstant(e.wall, cal.tz);
    if (until < ms) throw new Error("end: before the start.");
  } else if (keepLength && !keepLength.allDay) until = ms + (keepLength.end - keepLength.start);
  return { allDay: false, start: ms, end: until };
};

const liveTask = async (cal: Cal, id: string) => {
  const t = await cal.task(id);
  if (!t) throw new Error(`No open task ${id}. It may have been completed or deleted.`);
  return t;
};

const ID = { type: "string", description: "The task id, from todoist_list_events." } as const;

export const todoistTools = (): Tools => ({
  status: tool({
    description:
      "Whether the connector reaches Todoist, as whom, in which time zone, and the CalDAV " +
      "address a calendar app can add.",
    async run(_, c) {
      return report(c);
    },
  }),

  list_calendars: tool({
    description:
      "The calendars: one per Todoist project, each holding that project's scheduled tasks.",
    async run(_, c) {
      const cal = await session(c);
      const tasks = await cal.scheduled();
      return {
        timezone: cal.tz,
        calendars: (await cal.projects()).map((p) => ({
          id: p.id,
          name: p.name,
          colour: colourOf(p.color),
          ...(p.inbox_project ? { inbox: true } : {}),
          scheduled: tasks.filter((t) => t.project_id === p.id).length,
        })),
      };
    },
  }),

  list_events: tool({
    description:
      "Scheduled tasks between two dates, as events: one calendar or all, optionally searched. " +
      "A repeating task appears once, at its next occurrence, with its rule in `repeats`.",
    input: {
      type: "object",
      required: ["from", "to"],
      properties: {
        from: { type: "string", description: "First day, 2026-12-01." },
        to: { type: "string", description: "Last day, 2026-12-31." },
        calendar: { type: "string", description: "A project name or id. Omit for all." },
        search: {
          type: "string",
          description: "Words that must appear in the title or description.",
        },
      },
    },
    async run({ from, to, calendar, search }, c) {
      const cal = await session(c);
      const a = parseWhen(from, "from");
      const b = parseWhen(to, "to");
      const startMs = a.kind === "instant" ? a.ms : wallToInstant(a.wall, cal.tz);
      const endMs =
        b.kind === "instant" ? b.ms : wallToInstant(b.wall + (b.kind === "date" ? DAY : 0), cal.tz);
      const project = calendar ? await calendarOf(cal, calendar) : null;
      const words = (search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hits = (await cal.scheduled()).filter((t) => {
        if (project && t.project_id !== project.id) return false;
        const s = cal.span(t);
        const [s0, s1] = s.allDay
          ? [wallToInstant(s.start, cal.tz), wallToInstant(s.end, cal.tz)]
          : [s.start, s.end];
        if (!(s1 > startMs && s0 < endMs)) return false;
        const hay = `${t.content}\n${t.description}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      hits.sort((x, y) => cal.span(x).start - cal.span(y).start);
      return { timezone: cal.tz, events: await Promise.all(hits.map((t) => event(cal, t))) };
    },
  }),

  get_event: tool({
    description: "One scheduled task in full, as an event.",
    input: { type: "object", required: ["id"], properties: { id: ID } },
    async run({ id }, c) {
      const cal = await session(c);
      const t = await liveTask(cal, id);
      if (!t.due) return { id: t.id, title: t.content, scheduled: false, url: taskUrl(t.id) };
      return { timezone: cal.tz, ...(await event(cal, t)) };
    },
  }),

  create_event: tool({
    description:
      "Adds a task with a date, which then shows as an event. A date (2026-12-02) makes an " +
      "all-day event; a time makes a timed one, its length from `end`.",
    confirm: "Creates a task in Todoist.",
    input: {
      type: "object",
      required: ["title", "start"],
      properties: {
        title: { type: "string" },
        start: { type: "string", description: "2026-12-02, 2026-12-02T10:00, or with an offset." },
        end: { type: "string", description: "Optional. For an all-day event, its last day." },
        calendar: { type: "string", description: "A project name or id. Omit for the Inbox." },
        description: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
      },
    },
    async run({ title, start, end, calendar, description, labels }, c) {
      const cal = await session(c);
      const project = calendar
        ? await calendarOf(cal, calendar)
        : (await cal.projects()).find((p) => p.inbox_project);
      if (!project) throw new Error("No Inbox found; name a calendar.");
      const made = await cal.create(project.id, {
        content: title,
        ...(description ? { description } : {}),
        ...(labels ? { labels } : {}),
        span: spanFrom(cal, start, end),
      });
      return { created: await event(cal, made) };
    },
  }),

  update_event: tool({
    description:
      "Changes a scheduled task's title, time, description or labels. Moving the start keeps " +
      "the length unless `end` is given. A repeating task keeps its rule: only this occurrence " +
      "moves.",
    confirm: "Changes a task in Todoist.",
    input: {
      type: "object",
      required: ["id"],
      properties: {
        id: ID,
        title: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        description: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
      },
    },
    async run({ id, title, start, end, description, labels }, c) {
      const cal = await session(c);
      const t = await liveTask(cal, id);
      const now = t.due ? cal.span(t) : undefined;
      if (end && !start && !now) throw new Error("The task has no date; give a start too.");
      const span = start
        ? spanFrom(cal, start, end, now)
        : end && now
          ? spanFrom(cal, showSpan(now, cal.tz).start, end)
          : undefined;
      const next = await cal.update(t, {
        ...(title !== undefined ? { content: title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(labels !== undefined ? { labels } : {}),
        ...(span ? { span } : {}),
      });
      return { updated: next.due ? await event(cal, next) : { id: next.id, title: next.content } };
    },
  }),

  delete_event: tool({
    description:
      "Takes a task off the calendar. `unschedule` (the default) clears its date and keeps the " +
      "task; a repeating task is completed for this occurrence instead, which moves it to the " +
      "next. `complete` ticks it off. `delete` deletes the task from Todoist.",
    confirm: "Changes or deletes a task in Todoist.",
    input: {
      type: "object",
      required: ["id"],
      properties: {
        id: ID,
        how: { type: "string", enum: HOWS, description: "unschedule (default), complete, delete." },
      },
    },
    async run({ id, how }, c) {
      const cal = await session(c);
      const t = await liveTask(cal, id);
      const done = await cal.remove(t, (how as How | undefined) ?? defaultHow(c.env));
      return { id: t.id, title: t.content, done };
    },
  }),

  move_event: tool({
    description: "Moves a task to another calendar, which is another Todoist project.",
    confirm: "Moves a task to another Todoist project.",
    input: {
      type: "object",
      required: ["id", "calendar"],
      properties: { id: ID, calendar: { type: "string", description: "A project name or id." } },
    },
    async run({ id, calendar }, c) {
      const cal = await session(c);
      const project = await calendarOf(cal, calendar);
      const t = await cal.move(await liveTask(cal, id), project.id);
      return {
        moved: t.due ? await event(cal, t) : { id: t.id, title: t.content },
        to: project.name,
      };
    },
  }),
});

/** For todoist_status and the GET page: never throws, never repeats the token. */
export const report = async (c: Ctx) => {
  let cal: Cal;
  try {
    cal = await session(c);
  } catch (e) {
    return {
      ok: false,
      problem: e instanceof TodoistError || e instanceof Error ? e.message : String(e),
      ...(e instanceof Error && e.message.startsWith("No Todoist token") ? {} : { setup: SETUP }),
    };
  }
  const projects = await cal.projects();
  return {
    ok: true,
    account: cal.user.email,
    timezone: cal.tz,
    token_from: c.headers["x-auth-token"] ? "X-Auth-Token header" : "TODOIST_TOKEN secret",
    calendars: projects.length,
    caldav: { url: davUrl(c), user: "anything", password: "a Todoist API token" },
  };
};
