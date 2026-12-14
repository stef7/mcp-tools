/**
 * A scheduled Todoist task, seen as a calendar event, and back.
 *
 *   task                                 event
 *   content                              SUMMARY
 *   description                          DESCRIPTION
 *   labels                               CATEGORIES
 *   due date ("2026-12-02")              an all-day event; a duration in days makes it longer
 *   due time, floating or fixed          a timed event, its length the task's duration
 *   project                              which calendar it is in
 *
 * A task with no due date is not an event. A repeating task appears once, at its current
 * occurrence, since that is the one date Todoist holds; its rule rides along as
 * X-TODOIST-RECURRENCE and moving the event moves that occurrence without touching the rule.
 *
 */
import { DAY, isoDate, isoIn, parseWhen, validZone, wallToInstant } from "./time";
import { icalDate, icalDateTime, instantToWall, parseDuration, parseIcal } from "./time";
import { isUtc, vtimezone } from "./vtimezone";
import * as ical from "./ical";
import type { Command, Due, Task } from "./todoist";
import { taskUrl } from "./todoist";

/** How long a timed task with no duration of its own looks in a calendar. */
export const DEFAULT_MINUTES = 30;

/** When an event happens: whole days (wall dates, end exclusive) or two instants. */
export type Span =
  { allDay: true; start: number; end: number } | { allDay: false; start: number; end: number };

/** The task's due date as a span, read in `tz` when it is a floating time. Null: unscheduled. */
export const spanOf = (task: Task, tz: string): Span | null => {
  const due = task.due;
  if (!due) return null;
  const timed = due.datetime || (due.date.includes("T") ? due.date : null);
  const d = task.duration;
  if (timed) {
    const w = parseWhen(timed, "due");
    const start = w.kind === "instant" ? w.ms : wallToInstant(w.wall, due.timezone || tz);
    const length =
      d?.unit === "minute" ? d.amount * 60_000 : d?.unit === "day" ? d.amount * DAY : 0;
    return { allDay: false, start, end: start + (length || DEFAULT_MINUTES * 60_000) };
  }
  const start = dateWall(due.date);
  const days = d?.unit === "day" && d.amount > 1 ? d.amount : 1;
  return { allDay: true, start, end: start + days * DAY };
};
const dateWall = (s: string) => (parseWhen(s.slice(0, 10), "due") as { wall: number }).wall;

const sameSpan = (a: Span | null, b: Span | null) =>
  a === b || (!!a && !!b && a.allDay === b.allDay && a.start === b.start && a.end === b.end);

// ─── Writing an event ──────────────────────────────────────────────────────────────────────────

export type Names = { uid: string };

const stamp = (task: Task) => {
  const t = Date.parse(task.updated_at ?? task.added_at ?? "") || Date.UTC(2000, 0, 1);
  return `${icalDateTime(Math.floor(t / 1000) * 1000)}Z`;
};

/**
 * The zone a timed task's event is written in: the task's own, if it is fixed to one, else `tz`
 * (the zone set in Todoist, or DAV_TIMEZONE). Null: write it as a UTC time.
 */
export const zoneFor = (task: Task, tz: string) => {
  const own = task.due?.timezone;
  const zone = own && validZone(own) ? own : tz;
  return validZone(zone) && !isUtc(zone) ? zone : null;
};

/**
 * The calendar object for a task. Deterministic, so a hash of it is a fair ETag. A timed event
 * is written in its zone, with that zone's VTIMEZONE, so apps show and edit it in that zone.
 */
export const toIcs = (task: Task, span: Span, names: Names, tz: string) => {
  const zone = span.allDay ? null : zoneFor(task, tz);
  const e: ical.Comp = { name: "VEVENT", props: [], comps: [] };
  const add = (name: string, value: string, params = "") => e.props.push({ name, params, value });
  add("UID", names.uid);
  add("DTSTAMP", stamp(task));
  add("LAST-MODIFIED", stamp(task));
  if (span.allDay) {
    add("DTSTART", icalDate(span.start), ";VALUE=DATE");
    add("DTEND", icalDate(span.end), ";VALUE=DATE");
  } else if (zone) {
    add("DTSTART", icalDateTime(instantToWall(span.start, zone)), `;TZID=${zone}`);
    add("DTEND", icalDateTime(instantToWall(span.end, zone)), `;TZID=${zone}`);
  } else {
    add("DTSTART", `${icalDateTime(span.start)}Z`);
    add("DTEND", `${icalDateTime(span.end)}Z`);
  }
  add("SUMMARY", ical.escapeText(task.content));
  if (task.description) add("DESCRIPTION", ical.escapeText(task.description));
  if (task.labels.length) add("CATEGORIES", task.labels.map(ical.escapeText).join(","));
  add("URL", taskUrl(task.id));
  add("X-TODOIST-ID", task.id);
  if (task.due?.is_recurring && task.due.string)
    add("X-TODOIST-RECURRENCE", ical.escapeText(task.due.string));
  const cal: ical.Comp = {
    name: "VCALENDAR",
    props: [
      { name: "VERSION", params: "", value: "2.0" },
      { name: "PRODID", params: "", value: "-//dav-todoist//Todoist as CalDAV//EN" },
      { name: "CALSCALE", params: "", value: "GREGORIAN" },
    ],
    comps: zone ? [vtimezone(zone, span.start), e] : [e],
  };
  return ical.serialise(cal);
};

export const etagOf = async (ics: string) => {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ics));
  const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `"${hex.slice(0, 24)}"`;
};

// ─── Reading an event ──────────────────────────────────────────────────────────────────────────

/** What a calendar app sent, reduced to what a task can hold. */
export type Wanted = {
  uid: string;
  content: string;
  description: string;
  /** Undefined when the event has no CATEGORIES, which leaves the labels alone. */
  labels?: string[];
  span: Span;
  repeats: boolean;
};

export class Unfit extends Error {}

/** A time from an iCalendar property, read in its TZID, else in `tz`. */
const instantOf = (p: ical.Prop, tz: string) => {
  const w = parseIcal(p.value);
  if (!w) throw new Unfit(`${p.name} "${p.value}" is not a date or time.`);
  if (w.kind === "instant") return w;
  if (w.kind === "date") return w;
  const zone = ical.param(p, "TZID");
  return {
    kind: "instant" as const,
    ms: wallToInstant(w.wall, zone && validZone(zone) ? zone : tz),
  };
};

export const fromIcs = (text: string, tz: string): Wanted => {
  const cal = ical.parse(text).find((c) => c.name === "VCALENDAR");
  const events = cal?.comps.filter((c) => c.name === "VEVENT") ?? [];
  if (!events.length) throw new Unfit("Only events (VEVENT) can be saved to Todoist.");
  // Overridden occurrences (RECURRENCE-ID) cannot exist in Todoist, which has one date per task.
  const e = events.find((x) => !ical.get(x, "RECURRENCE-ID")) ?? events[0]!;
  const uid = ical.text(e, "UID")?.trim();
  if (!uid) throw new Unfit("The event has no UID.");
  const dtstart = ical.get(e, "DTSTART");
  if (!dtstart) throw new Unfit("The event has no start (DTSTART).");
  const start = instantOf(dtstart, tz);
  const dtend = ical.get(e, "DTEND");
  const duration = ical.text(e, "DURATION");
  let span: Span;
  if (start.kind === "date") {
    let end = start.wall + DAY;
    if (dtend) {
      const w = parseIcal(dtend.value);
      if (w?.kind === "date" && w.wall > start.wall) end = w.wall;
    } else if (duration) {
      const ms = parseDuration(duration);
      if (ms && ms >= DAY) end = start.wall + Math.round(ms / DAY) * DAY;
    }
    span = { allDay: true, start: start.wall, end };
  } else {
    let end = start.ms;
    if (dtend) {
      const w = instantOf(dtend, tz);
      if (w.kind === "instant") end = w.ms;
    } else if (duration) end = start.ms + (parseDuration(duration) ?? 0);
    span = { allDay: false, start: start.ms, end: Math.max(end, start.ms) };
  }
  const categories = ical.all(e, "CATEGORIES");
  return {
    uid,
    content: ical.text(e, "SUMMARY")?.trim() || "(untitled)",
    description: ical.text(e, "DESCRIPTION") ?? "",
    ...(categories.length ? { labels: categories.flatMap((c) => ical.splitList(c.value)) } : {}),
    span,
    repeats: !!ical.get(e, "RRULE") || !!ical.get(e, "RDATE"),
  };
};

// ─── The change to make ────────────────────────────────────────────────────────────────────────

/** What should change on a task. Undefined leaves a field alone; span null unschedules. */
export type Change = {
  content?: string;
  description?: string;
  labels?: string[];
  span?: Span | null;
};

/** The due object and duration that put a task at `span`, keeping what kind of due it was. */
export const dueFor = (span: Span, tz: string, task: Task | null) => {
  const old: Due | null = task?.due ?? null;
  const keepRule = old?.is_recurring && old.string;
  const rule = keepRule
    ? { string: old.string, is_recurring: true, ...(old.lang ? { lang: old.lang } : {}) }
    : {};
  if (span.allDay) {
    const days = Math.round((span.end - span.start) / DAY);
    return {
      due: { date: isoDate(span.start), ...rule },
      duration: days > 1 ? { amount: days, unit: "day" } : null,
    };
  }
  // A task fixed to a zone stays fixed (UTC, with its zone); anything else is written floating,
  // as a clock time in the user's zone, which is what Todoist makes by default.
  const fixed = old?.timezone;
  const date = fixed ? `${icalToIso(span.start)}Z` : isoIn(span.start, tz).slice(0, 19);
  const minutes = Math.round((span.end - span.start) / 60_000);
  const hadDuration = task?.duration?.unit === "minute";
  const duration =
    minutes <= 0 || (minutes === DEFAULT_MINUTES && !hadDuration)
      ? null
      : { amount: minutes, unit: "minute" };
  return { due: { date, ...(fixed ? { timezone: fixed } : {}), ...rule }, duration };
};
const icalToIso = (ms: number) => new Date(ms).toISOString().slice(0, 19);

const sameDuration = (task: Task, d: { amount: number; unit: string } | null) =>
  (task.duration ?? null) === null
    ? d === null
    : !!d && d.amount === task.duration!.amount && d.unit === task.duration!.unit;

/** The Sync command for a change to `task`, or null when nothing would change. */
export const updateCommand = (task: Task, change: Change, tz: string): Command | null => {
  const args: Record<string, unknown> = {};
  if (change.content !== undefined && change.content !== task.content)
    args["content"] = change.content;
  if (change.description !== undefined && change.description !== task.description)
    args["description"] = change.description;
  if (change.labels !== undefined) {
    const a = [...change.labels].sort().join("\n");
    if (a !== [...task.labels].sort().join("\n")) args["labels"] = change.labels;
  }
  if (change.span !== undefined) {
    const now = spanOf(task, tz);
    if (change.span === null) {
      if (task.due) args["due"] = null;
    } else if (!sameSpan(now, change.span)) {
      const { due, duration } = dueFor(change.span, tz, task);
      const sameStart = now && now.allDay === change.span.allDay && now.start === change.span.start;
      if (!sameStart) args["due"] = due;
      if (!sameDuration(task, duration)) args["duration"] = duration;
    }
  }
  return Object.keys(args).length ? { type: "item_update", args: { id: task.id, ...args } } : null;
};

/** The Sync command that makes a new task. */
export const addCommand = (
  projectId: string,
  change: Required<Pick<Change, "content">> & Change,
  tz: string,
): Command => {
  const args: Record<string, unknown> = { content: change.content, project_id: projectId };
  if (change.description) args["description"] = change.description;
  if (change.labels?.length) args["labels"] = change.labels;
  if (change.span) {
    const { due, duration } = dueFor(change.span, tz, null);
    args["due"] = due;
    if (duration) args["duration"] = duration;
  }
  return { type: "item_add", temp_id: crypto.randomUUID(), args };
};
