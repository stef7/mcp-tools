/**
 * dav-todoist against the fake Todoist in scripts/mock-todoist.mjs.
 *
 * Two things are pinned down. CalDAV as calendar apps speak it: discovery, listing, ETags and
 * CTags, and every kind of write (an edit, a new event, a move, a delete) landing on the task the
 * way it should, with a repeating task keeping its rule. And what must not happen: a sign-in from
 * an account not on the list, a write over a newer change, a second task where a move was meant,
 * a repeating rule silently dropped, a task destroyed by a calendar delete, a token in output.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import worker from "../workers/dav-todoist/src/index";
import { handleDav } from "../workers/dav-todoist/src/dav";
import { parseXml } from "../workers/dav-todoist/src/xml";

const base = inject("todoistBase");
const TOKEN = inject("todoistToken");
const AUTH = { Authorization: `Basic ${btoa(`anyone:${TOKEN}`)}` };
const HOST = "https://todoist.example";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The worker's own fetch, which takes the environment as a second argument. */
const get = (request: Request) => worker.fetch(request, env);
const dav = (
  method: string,
  path: string,
  init: { body?: string; headers?: Record<string, string> } = {},
) =>
  get(
    new Request(`${HOST}${path}`, {
      method,
      headers: { ...AUTH, ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
    }),
  );
const plant = async (task: Json) =>
  (await (
    await fetch(`${base}/__mock/task`, { method: "POST", body: JSON.stringify(task) })
  ).json()) as Json;
const stored = async (id: string) =>
  (await (await fetch(`${base}/__mock/task/${id}`)).json()) as Json;
const requests = async () => (await (await fetch(`${base}/__mock/requests`)).json()) as Json[];

const PROPS = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:prop><d:displayname/><d:resourcetype/><cs:getctag/><d:getetag/><a:calendar-color/><c:supported-calendar-component-set/><d:current-user-principal/><c:calendar-home-set/></d:prop></d:propfind>`;
const query = (start?: string, end?: string, comp = "VEVENT") =>
  `<?xml version="1.0"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${comp}">${
    start ? `<c:time-range start="${start}" end="${end}"/>` : ""
  }</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

/** A multistatus -> {href: {prop name: text}} for the 200 propstats. */
const statuses = async (r: Response) => {
  expect(r.status).toBe(207);
  const doc = parseXml(await r.text())!;
  const out: Record<string, Record<string, string>> = {};
  for (const resp of doc.children) {
    const href = resp.children.find((c) => c.name === "href")!.text;
    out[href] = {};
    for (const ps of resp.children.filter((c) => c.name === "propstat")) {
      const status = ps.children.find((c) => c.name === "status")!.text;
      if (!status.includes("200")) continue;
      for (const p of ps.children.find((c) => c.name === "prop")!.children)
        out[href]![p.name] = p.text || p.children.map((c) => c.name).join(",");
    }
  }
  return out;
};
const event = (lines: string[], uid = "app-event-1") =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//a calendar app//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20261201T000000Z",
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

beforeEach(async () => {
  await fetch(`${base}/__mock/reset`, { method: "POST" });
});

describe("CalDAV: signing in and finding the calendars", () => {
  it("sends apps from /.well-known/caldav to /dav/", async () => {
    const r = await get(new Request(`${HOST}/.well-known/caldav`, { redirect: "manual" }));
    expect(r.status).toBe(301);
    expect(r.headers.get("Location")).toBe("/dav/");
  });

  it("asks for a login, and refuses a wrong token without repeating it", async () => {
    const none = await get(new Request(`${HOST}/dav/`, { method: "PROPFIND" }));
    expect(none.status).toBe(401);
    expect(none.headers.get("WWW-Authenticate")).toMatch(/^Basic/);
    const wrong = await get(
      new Request(`${HOST}/dav/`, {
        method: "PROPFIND",
        headers: { Authorization: `Basic ${btoa("x:wrong-token-123")}` },
      }),
    );
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).not.toContain("wrong-token-123");
  });

  it("accepts nobody until DAV_ALLOWED_EMAILS is set, and only the accounts it lists", async () => {
    const as = (list: string) =>
      handleDav(new Request(`${HOST}/dav/`, { method: "PROPFIND", headers: AUTH }), {
        ...env,
        DAV_ALLOWED_EMAILS: list,
      });
    const unset = await as("");
    expect(unset.status).toBe(403);
    expect(await unset.text()).toContain("set DAV_ALLOWED_EMAILS");
    expect((await as("someone@else.org")).status).toBe(403);
    expect((await as("someone@else.org, ME@example.com")).status).toBe(207);
  });

  it("says what it is at /, for a person who opens the URL", async () => {
    const r = await get(new Request(`${HOST}/`));
    expect(r.status).toBe(200);
    expect(await r.text()).toContain(`${HOST}/dav/`);
  });

  it("walks from / to the principal to one calendar per open project", async () => {
    const root = await statuses(
      await dav("PROPFIND", "/", { body: PROPS, headers: { Depth: "0" } }),
    );
    expect(root["/dav/"]!["current-user-principal"]).toBe("href");
    const principal = await dav("PROPFIND", "/dav/principal/", {
      body: PROPS,
      headers: { Depth: "0" },
    });
    expect(await principal.clone().text()).toContain("<d:href>/dav/calendars/</d:href>");
    const home = await statuses(
      await dav("PROPFIND", "/dav/calendars/", { body: PROPS, headers: { Depth: "1" } }),
    );
    expect(Object.keys(home)).toEqual([
      "/dav/calendars/",
      "/dav/calendars/inbox1/",
      "/dav/calendars/work1/",
    ]);
    const work = home["/dav/calendars/work1/"]!;
    expect(work["displayname"]).toBe("Work");
    expect(work["resourcetype"]).toBe("collection,calendar");
    expect(work["calendar-color"]).toBe("#4180ff");
    expect(work["getctag"]).toMatch(/^"[0-9a-f]+"$/);
  });

  it("follows Todoist's cursors past the first page", async () => {
    for (let i = 0; i < 7; i++)
      await plant({ content: `T${i}`, project_id: "work1", due: { date: "2026-12-10" } });
    const r = await statuses(
      await dav("REPORT", "/dav/calendars/work1/", { body: query(), headers: { Depth: "1" } }),
    );
    expect(Object.keys(r)).toHaveLength(7);
  });
});

describe("CalDAV: tasks as events", () => {
  it("shows floating, fixed, all-day and repeating tasks, and leaves out the rest", async () => {
    const floating = await plant({
      content: "Dentist",
      project_id: "work1",
      due: { date: "2026-12-03T10:00:00", string: "3 Dec 10am", is_recurring: false },
      duration: { amount: 60, unit: "minute" },
      labels: ["health"],
      description: "Bring the referral; ask, about x-rays",
    });
    const fixed = await plant({
      content: "Call Jakarta",
      project_id: "work1",
      due: { date: "2026-12-03T05:00:00Z", timezone: "Asia/Jakarta", string: "3 Dec 12pm" },
    });
    const allDay = await plant({
      content: "Conference",
      project_id: "work1",
      due: { date: "2026-12-07", string: "7 Dec" },
      duration: { amount: 3, unit: "day" },
    });
    const weekly = await plant({
      content: "Stand-up",
      project_id: "work1",
      due: { date: "2026-12-04T09:00:00", string: "every week at 9am", is_recurring: true },
    });
    await plant({ content: "No date", project_id: "work1" });
    await plant({
      content: "Done",
      project_id: "work1",
      due: { date: "2026-12-03" },
      checked: true,
    });

    const all = await (await dav("REPORT", "/dav/calendars/work1/", { body: query() })).text();
    const ids = [...all.matchAll(/X-TODOIST-ID:(\w+)/g)].map((m) => m[1]);
    expect(ids.sort()).toEqual([floating.id, fixed.id, allDay.id, weekly.id].sort());

    const get = async (id: string) => {
      const r = await dav("GET", `/dav/calendars/work1/${id}.ics`);
      expect(r.status).toBe(200);
      expect(r.headers.get("ETag")).toMatch(/^"[0-9a-f]+"$/);
      return (await r.text()).replace(/\r\n /g, "");
    };
    const f = await get(floating.id);
    // A floating 10:00 is 10:00 in the zone set in Todoist, and says so; an hour long.
    expect(f).toContain("DTSTART;TZID=Australia/Melbourne:20261203T100000");
    expect(f).toContain("DTEND;TZID=Australia/Melbourne:20261203T110000");
    // With the zone's rules beside it: daylight time (+11) from October, standard (+10) from April.
    expect(f).toContain("BEGIN:VTIMEZONE\r\nTZID:Australia/Melbourne");
    expect(f).toContain(
      "BEGIN:DAYLIGHT\r\nDTSTART:20261004T020000\r\nTZOFFSETFROM:+1000\r\nTZOFFSETTO:+1100",
    );
    expect(f).toContain(
      "BEGIN:STANDARD\r\nDTSTART:20260405T030000\r\nTZOFFSETFROM:+1100\r\nTZOFFSETTO:+1000",
    );
    expect(f).not.toMatch(/DTSTART:\d{8}T\d{6}Z/);
    expect(f).toContain("SUMMARY:Dentist");
    expect(f).toContain("DESCRIPTION:Bring the referral\\; ask\\, about x-rays");
    expect(f).toContain("CATEGORIES:health");
    expect(f).toContain(`UID:todoist-${floating.id}@dav-todoist`);
    // Fixed to Jakarta: shown in Jakarta's time, which the app turns into the viewer's. No
    // duration: the default half hour.
    const j = await get(fixed.id);
    expect(j).toContain(
      "DTSTART;TZID=Asia/Jakarta:20261203T120000\r\nDTEND;TZID=Asia/Jakarta:20261203T123000",
    );
    expect(j).toContain("TZID:Asia/Jakarta\r\nBEGIN:STANDARD\r\nDTSTART:20250101T070000");
    const a = await get(allDay.id);
    expect(a).toContain("DTSTART;VALUE=DATE:20261207");
    expect(a).toContain("DTEND;VALUE=DATE:20261210");
    const w = await get(weekly.id);
    expect(w).toContain("X-TODOIST-RECURRENCE:every week at 9am");
    expect(w).not.toContain("RRULE");
  });

  it("shows times in DAV_TIMEZONE when it is set, and as UTC only when the zone is UTC", async () => {
    const t = await plant({
      content: "Dentist",
      project_id: "work1",
      due: { date: "2026-12-03T10:00:00", string: "3 Dec 10am" },
    });
    const as = async (zone: string) =>
      (
        await (
          await handleDav(
            new Request(`${HOST}/dav/calendars/work1/${t.id}.ics`, { headers: AUTH }),
            { ...env, DAV_TIMEZONE: zone },
          )
        ).text()
      ).replace(/\r\n /g, "");
    // A floating time is read in DAV_TIMEZONE, and shown in it.
    const perth = await as("Australia/Perth");
    expect(perth).toContain("DTSTART;TZID=Australia/Perth:20261203T100000");
    expect(perth).toContain("TZID:Australia/Perth\r\nBEGIN:STANDARD");
    expect(perth).not.toContain("BEGIN:DAYLIGHT");
    // UTC by any name: a plain UTC time, no VTIMEZONE.
    const utc = await as("Etc/UTC");
    expect(utc).toContain("DTSTART:20261203T100000Z");
    expect(utc).not.toContain("VTIMEZONE");
    // Not a zone: ignored, and the zone set in Todoist is used.
    expect(await as("AUS Eastern Standard Time")).toContain(
      "DTSTART;TZID=Australia/Melbourne:20261203T100000",
    );
  });

  it("answers a time-range query with what overlaps it, and a VTODO query with nothing", async () => {
    await plant({ content: "In", project_id: "work1", due: { date: "2026-12-10" } });
    await plant({ content: "Out", project_id: "work1", due: { date: "2027-02-10" } });
    const r = await (
      await dav("REPORT", "/dav/calendars/work1/", {
        body: query("20261201T000000Z", "20270101T000000Z"),
      })
    ).text();
    expect(r).toContain("SUMMARY:In");
    expect(r).not.toContain("SUMMARY:Out");
    const todo = await statuses(
      await dav("REPORT", "/dav/calendars/work1/", { body: query(undefined, undefined, "VTODO") }),
    );
    expect(Object.keys(todo)).toHaveLength(0);
  });

  it("returns exactly the events a multiget names, and 404s for the rest", async () => {
    const t = await plant({ content: "One", project_id: "work1", due: { date: "2026-12-10" } });
    const body = `<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>/dav/calendars/work1/${t.id}.ics</d:href><d:href>/dav/calendars/work1/nothing.ics</d:href></c:calendar-multiget>`;
    const text = await (await dav("REPORT", "/dav/calendars/work1/", { body })).text();
    expect(text).toContain("SUMMARY:One");
    expect(text).toContain(
      "<d:href>/dav/calendars/work1/nothing.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status>",
    );
  });
});

describe("CalDAV: writing back", () => {
  it("moves a task when its event is dragged, keeping it floating and keeping its length", async () => {
    const t = await plant({
      content: "Dentist",
      project_id: "work1",
      due: { date: "2026-12-03T10:00:00", string: "3 Dec 10am" },
      duration: { amount: 60, unit: "minute" },
      labels: ["health"],
    });
    const before = await dav("GET", `/dav/calendars/work1/${t.id}.ics`);
    const etag = before.headers.get("ETag")!;
    const ctag = (
      await statuses(
        await dav("PROPFIND", "/dav/calendars/work1/", { body: PROPS, headers: { Depth: "0" } }),
      )
    )["/dav/calendars/work1/"]!["getctag"];
    const ics = (await before.text())
      .replace(
        "DTSTART;TZID=Australia/Melbourne:20261203T100000",
        "DTSTART;TZID=Australia/Melbourne:20261203T140000",
      )
      .replace(
        "DTEND;TZID=Australia/Melbourne:20261203T110000",
        "DTEND;TZID=Australia/Melbourne:20261203T150000",
      )
      .replace("SUMMARY:Dentist", "SUMMARY:Dentist (moved)");
    const put = await dav("PUT", `/dav/calendars/work1/${t.id}.ics`, {
      body: ics,
      headers: { "If-Match": etag },
    });
    expect(put.status).toBe(204);
    const after = await stored(t.id);
    expect(after.content).toBe("Dentist (moved)");
    expect(after.due.date).toBe("2026-12-03T14:00:00");
    expect(after.due.timezone).toBeNull();
    expect(after.duration).toEqual({ amount: 60, unit: "minute" });
    expect(after.labels).toEqual(["health"]);
    const ctag2 = (
      await statuses(
        await dav("PROPFIND", "/dav/calendars/work1/", { body: PROPS, headers: { Depth: "0" } }),
      )
    )["/dav/calendars/work1/"]!["getctag"];
    expect(ctag2).not.toBe(ctag);
  });

  it("moves one occurrence of a repeating task and keeps its rule", async () => {
    const t = await plant({
      content: "Stand-up",
      project_id: "work1",
      due: { date: "2026-12-04T09:00:00", string: "every week at 9am", is_recurring: true },
    });
    const ics = (await (await dav("GET", `/dav/calendars/work1/${t.id}.ics`)).text())
      .replace(":20261204T090000", ":20261204T100000")
      .replace(":20261204T093000", ":20261204T103000");
    expect((await dav("PUT", `/dav/calendars/work1/${t.id}.ics`, { body: ics })).status).toBe(204);
    const after = await stored(t.id);
    expect(after.due).toMatchObject({
      date: "2026-12-04T10:00:00",
      string: "every week at 9am",
      is_recurring: true,
    });
    expect(after.duration).toBeNull();
  });

  it("refuses an edit made against an older version of the task", async () => {
    const t = await plant({ content: "A", project_id: "work1", due: { date: "2026-12-10" } });
    const r = await dav("PUT", `/dav/calendars/work1/${t.id}.ics`, {
      body: event(["DTSTART;VALUE=DATE:20261211", "SUMMARY:B"], `todoist-${t.id}@dav-todoist`),
      headers: { "If-Match": '"stale"' },
    });
    expect(r.status).toBe(412);
    expect((await stored(t.id)).content).toBe("A");
  });

  it("makes a task from an event made in the app, under the app's own name and UID", async () => {
    const r = await dav("PUT", "/dav/calendars/work1/ABC-123.ics", {
      body: event(
        [
          "DTSTART;TZID=Australia/Melbourne:20261205T090000",
          "DTEND;TZID=Australia/Melbourne:20261205T103000",
          "SUMMARY:Coffee with Sam",
          "CATEGORIES:social",
        ],
        "ABC-123",
      ),
      headers: { "If-None-Match": "*" },
    });
    expect(r.status).toBe(201);
    const back = await dav("GET", "/dav/calendars/work1/ABC-123.ics");
    expect(back.status).toBe(200);
    const text = await back.text();
    expect(text).toContain("UID:ABC-123");
    const id = /X-TODOIST-ID:(\w+)/.exec(text)![1]!;
    const task = await stored(id);
    expect(task).toMatchObject({
      content: "Coffee with Sam",
      project_id: "work1",
      labels: ["social"],
      duration: { amount: 90, unit: "minute" },
    });
    expect(task.due.date).toBe("2026-12-05T09:00:00");
    // A second PUT of the same new event (an app retrying) does not make a second task.
    const again = await dav("PUT", "/dav/calendars/work1/ABC-123.ics", {
      body: event(
        ["DTSTART;TZID=Australia/Melbourne:20261205T090000", "SUMMARY:Coffee with Sam"],
        "ABC-123",
      ),
      headers: { "If-None-Match": "*" },
    });
    expect(again.status).toBe(412);
  });

  it("an app retrying a new event while the first save is still running gets one task", async () => {
    await fetch(`${base}/__mock/slow`, { method: "POST", body: JSON.stringify({ ms: 800 }) });
    const body = event(
      ["DTSTART;TZID=Australia/Melbourne:20261210T184500", "SUMMARY:Translation any luck?"],
      "RETRY-1",
    );
    const put = () =>
      dav("PUT", "/dav/calendars/inbox1/RETRY-1.ics", { body, headers: { "If-None-Match": "*" } });
    const first = put();
    // The retry goes out once the first save has reached Todoist, but before it has answered.
    while (!(await requests()).some((q) => q.body.includes("item_add")))
      await new Promise((r) => setTimeout(r, 20));
    const [a, b] = await Promise.all([first, put()]);
    expect(a.status).toBe(201);
    expect([201, 412]).toContain(b.status);
    expect((await requests()).filter((q) => q.body.includes("item_add"))).toHaveLength(1);
  });

  it("a retry finds the task by its UID before the name listing has caught up", async () => {
    const body = event(
      ["DTSTART;TZID=Australia/Melbourne:20261210T184500", "SUMMARY:Translation any luck?"],
      "LAG-1",
    );
    const path = "/dav/calendars/inbox1/LAG-1.ics";
    expect((await dav("PUT", path, { body })).status).toBe(201);
    // A KV listing can lag a write by up to a minute. Take away what it would not show yet.
    for (const k of (await env.DAV_MAP.list({ prefix: "names:" })).keys)
      await env.DAV_MAP.delete(k.name);
    expect((await dav("PUT", path, { body })).status).toBe(201);
    expect((await requests()).filter((q) => q.body.includes("item_add"))).toHaveLength(1);
  });

  it("refuses a repeating event Todoist could not hold, rather than dropping its rule", async () => {
    const r = await dav("PUT", "/dav/calendars/work1/rep.ics", {
      body: event(["DTSTART:20261205T090000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Gym"], "rep"),
    });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("valid-calendar-data");
    expect((await requests()).filter((q) => q.path.endsWith("/sync"))).toHaveLength(0);
  });

  it("deleting an event clears the task's date and keeps the task", async () => {
    const t = await plant({ content: "Maybe", project_id: "work1", due: { date: "2026-12-10" } });
    expect((await dav("DELETE", `/dav/calendars/work1/${t.id}.ics`)).status).toBe(204);
    const after = await stored(t.id);
    expect(after.due).toBeNull();
    expect(after.checked).toBe(false);
    expect(after.is_deleted).toBe(false);
  });

  it("deleting one occurrence of a repeating task moves it on to the next", async () => {
    const t = await plant({
      content: "Bins",
      project_id: "work1",
      due: { date: "2026-12-04", string: "every week", is_recurring: true },
    });
    expect((await dav("DELETE", `/dav/calendars/work1/${t.id}.ics`)).status).toBe(204);
    expect((await stored(t.id)).due).toMatchObject({ date: "2026-12-11", is_recurring: true });
  });

  it("moving an event by copy-then-delete moves the task, not duplicates or unschedules it", async () => {
    const t = await plant({ content: "Report", project_id: "work1", due: { date: "2026-12-10" } });
    const ics = await (await dav("GET", `/dav/calendars/work1/${t.id}.ics`)).text();
    expect(
      (
        await dav("PUT", `/dav/calendars/inbox1/${t.id}.ics`, {
          body: ics,
          headers: { "If-None-Match": "*" },
        })
      ).status,
    ).toBe(201);
    expect((await dav("DELETE", `/dav/calendars/work1/${t.id}.ics`)).status).toBe(204);
    const after = await stored(t.id);
    expect(after.project_id).toBe("inbox1");
    expect(after.due.date).toBe("2026-12-10");
    expect((await requests()).some((q) => q.body.includes("item_add"))).toBe(false);
  });

  it("MOVE carries a task to another project", async () => {
    const t = await plant({ content: "Report", project_id: "work1", due: { date: "2026-12-10" } });
    const r = await dav("MOVE", `/dav/calendars/work1/${t.id}.ics`, {
      headers: { Destination: `${HOST}/dav/calendars/inbox1/${t.id}.ics` },
    });
    expect(r.status).toBe(201);
    expect((await stored(t.id)).project_id).toBe("inbox1");
    expect((await dav("GET", `/dav/calendars/inbox1/${t.id}.ics`)).status).toBe(200);
  });

  it("recolours and renames a project when its calendar is", async () => {
    const patch = (path: string, props: string, verb = "set") =>
      dav("PROPPATCH", path, {
        body: `<d:propertyupdate xmlns:d="DAV:" xmlns:a="http://apple.com/ns/ical/"><d:${verb}><d:prop>${props}</d:prop></d:${verb}></d:propertyupdate>`,
      });
    const project = async (id: string) => {
      const all = await statuses(
        await dav("PROPFIND", "/dav/calendars/", { body: PROPS, headers: { Depth: "1" } }),
      );
      return all[`/dav/calendars/${id}/`]!;
    };
    // Apple sends its colour with an alpha byte; a red picked in the app lands on Todoist's red.
    const r = await patch(
      "/dav/calendars/work1/",
      "<a:calendar-color>#E0453AFF</a:calendar-color><d:displayname>Paid work</d:displayname>",
    );
    expect(await r.text()).toContain("200 OK");
    // Todoist holds the nearest of its own colours; the calendar keeps showing what was picked.
    expect(await project("work1")).toMatchObject({
      displayname: "Paid work",
      "calendar-color": "#E0453AFF",
    });
    const synced = (await requests()).filter((q) => q.path.endsWith("/sync"));
    const sent = new URLSearchParams(synced.at(-1)!.body).get("commands")!;
    expect(JSON.parse(sent)[0]).toMatchObject({
      type: "project_update",
      args: { id: "work1", name: "Paid work", color: "red" },
    });
  });

  it("shows Todoist's colour again once the project is recoloured in Todoist", async () => {
    await dav("PROPPATCH", "/dav/calendars/work1/", {
      body: `<d:propertyupdate xmlns:d="DAV:" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop><a:calendar-color>#E0453AFF</a:calendar-color></d:prop></d:set></d:propertyupdate>`,
    });
    // Someone picks green for the project in Todoist itself.
    await fetch(`${base}/__mock/project/work1`, {
      method: "POST",
      body: JSON.stringify({ color: "green" }),
    });
    const all = await statuses(
      await dav("PROPFIND", "/dav/calendars/", { body: PROPS, headers: { Depth: "1" } }),
    );
    expect(all["/dav/calendars/work1/"]!["calendar-color"]).toBe("#369307");
  });

  it("changes nothing when any part of a calendar change is refused", async () => {
    const before = (await requests()).length;
    // The Inbox keeps its name, so the colour sent with the new name is not applied either.
    const r = await dav("PROPPATCH", "/dav/calendars/inbox1/", {
      body: `<d:propertyupdate xmlns:d="DAV:" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop><a:calendar-color>#ff0000</a:calendar-color><d:displayname>Stuff</d:displayname></d:prop></d:set></d:propertyupdate>`,
    });
    const text = await r.text();
    expect(text).toContain("<d:displayname/></d:prop><d:status>HTTP/1.1 403 Forbidden");
    expect(text).toContain("<a:calendar-color/></d:prop><d:status>HTTP/1.1 424 Failed Dependency");
    const after = await requests();
    expect(after.slice(before).some((q) => q.path.endsWith("/sync"))).toBe(false);
    // A colour that is not a colour, and a property removed, are refused too.
    const bad = await dav("PROPPATCH", "/dav/calendars/work1/", {
      body: `<d:propertyupdate xmlns:d="DAV:" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop><a:calendar-color>purple</a:calendar-color></d:prop></d:set></d:propertyupdate>`,
    });
    expect(await bad.text()).toContain("403 Forbidden");
    // Workers cannot build a MKCALENDAR request; MKCOL takes the same path.
    expect((await dav("MKCOL", "/dav/calendars/new/")).status).toBe(403);
  });
});
