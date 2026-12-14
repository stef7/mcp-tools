/**
 * A VTIMEZONE for an IANA zone, built from the runtime's own tables.
 *
 * An event written as `DTSTART;TZID=Australia/Melbourne:20261203T100000` shows in a calendar app
 * as 10:00 Melbourne time, and opening it shows that zone. Written as a UTC time (`...Z`), the
 * same moment can show as GMT in an app. iCalendar asks for a VTIMEZONE beside every TZID used,
 * so the app need not know the zone's rules.
 *
 * Nothing here knows a daylight-saving rule. The zone's clock changes are found by asking the
 * runtime for its offset a day apart and narrowing in on each change, over a window of years
 * around the event, and each change is written as its own observance. The window depends only on
 * the event, so the same event always gives the same text (its ETag is a hash of it).
 */
import { DAY, icalDateTime, offsetAt } from "./time";
import type * as ical from "./ical";

/** Zones that are UTC by another name: an event in one is written as a plain UTC time. */
const UTC_NAMES = new Set([
  "UTC",
  "Etc/UTC",
  "GMT",
  "Etc/GMT",
  "Etc/UCT",
  "UCT",
  "Etc/Zulu",
  "Zulu",
]);
export const isUtc = (tz: string) => UTC_NAMES.has(tz);

/** +1100, -0330: how iCalendar spells an offset. */
const offsetText = (ms: number) => {
  const minutes = Math.round(Math.abs(ms) / 60_000);
  const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
  const mm = String(minutes % 60).padStart(2, "0");
  return `${ms < 0 ? "-" : "+"}${hh}${mm}`;
};

/** The instant, to the second, at which the offset stops being what it is at `lo`. */
const changeBetween = (lo: number, hi: number, tz: string) => {
  const before = offsetAt(lo, tz);
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (offsetAt(mid, tz) === before) lo = mid;
    else hi = mid;
  }
  return hi;
};

/** Every clock change in [from, to), with the offsets either side of it. */
const changes = (from: number, to: number, tz: string) => {
  const out: { at: number; from: number; to: number }[] = [];
  let prev = offsetAt(from, tz);
  for (let t = from + DAY; t <= to; t += DAY) {
    const now = offsetAt(t, tz);
    if (now === prev) continue;
    out.push({ at: changeBetween(t - DAY, t, tz), from: prev, to: now });
    prev = now;
  }
  return out;
};

/**
 * The VTIMEZONE for `tz`, covering the year of the instant `around` and the years either side:
 * enough for the event, and for an app that moves it a while either way.
 */
export const vtimezone = (tz: string, around: number) => {
  const year = new Date(around).getUTCFullYear();
  const key = `${tz} ${year}`;
  let made = built.get(key);
  if (!made) built.set(key, (made = build(tz, year)));
  return made;
};
/** Built once per zone and year for as long as the worker lives: most events share both. */
const built = new Map<string, ical.Comp>();

const build = (tz: string, year: number): ical.Comp => {
  const from = Date.UTC(year - 1, 0, 1);
  const to = Date.UTC(year + 2, 0, 1);
  const start = offsetAt(from, tz);
  const list = changes(from, to, tz);
  const lowest = Math.min(start, ...list.map((c) => c.to));
  const observance = (at: number, before: number, after: number): ical.Comp => ({
    name: after > lowest ? "DAYLIGHT" : "STANDARD",
    props: [
      // The moment of the change, as the clock read just before it.
      { name: "DTSTART", params: "", value: icalDateTime(at + before) },
      { name: "TZOFFSETFROM", params: "", value: offsetText(before) },
      { name: "TZOFFSETTO", params: "", value: offsetText(after) },
    ],
    comps: [],
  });
  return {
    name: "VTIMEZONE",
    props: [{ name: "TZID", params: "", value: tz }],
    comps: [observance(from, start, start), ...list.map((c) => observance(c.at, c.from, c.to))],
  };
};
