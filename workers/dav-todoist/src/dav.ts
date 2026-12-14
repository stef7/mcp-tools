/**
 * Todoist as a CalDAV server, for calendar apps: Apple Calendar, Thunderbird, DAVx5 on Android,
 * GNOME, anything that adds a "CalDAV account".
 *
 *   /.well-known/caldav                  -> /dav/
 *   /dav/                                the service root
 *   /dav/principal/                      the signed-in Todoist account
 *   /dav/calendars/                      its calendar home: one calendar per project
 *   /dav/calendars/<project id>/         one project's scheduled tasks
 *   /dav/calendars/<project id>/<file>   one task, as an event
 *
 * A calendar app signs in with Basic auth: any user name, and a Todoist API token as the
 * password. The token is used for that request and kept nowhere. Nothing is stored about the
 * calendars either: every answer is worked out from Todoist as it is now, and an ETag is a hash
 * of the event as it would be written, so it changes exactly when the event does. A calendar's
 * CTag is a hash of its events' ETags.
 *
 * Renaming or recolouring a calendar renames or recolours its project (PROPPATCH; a colour is
 * snapped to the nearest of Todoist's own, and with DAV_MAP bound the exact one is kept and shown
 * for as long as the project keeps that Todoist colour). The Inbox keeps its name, as Todoist insists.
 *
 * Writes are kept small and safe: If-Match is honoured, so an edit made in Todoist since the app
 * last synced is a 412 rather than an overwrite; deleting an event does what DAV_DELETE says
 * (by default it clears the task's date and leaves the task in Todoist); and an event that
 * Todoist cannot hold (a repeating rule it did not make) is refused rather than half-saved.
 */
import { defaultHow, open, PENDING, type Cal, type Names } from "./calendar";
import { etagOf, fromIcs, toIcs, Unfit, type Span } from "./model";
import { COLOURS, TodoistError, type Project, type Task } from "./todoist";
import { escapeXml, kid, kids, parseXml, type El } from "./xml";

const D = "DAV:";
const C = "urn:ietf:params:xml:ns:caldav";
const CS = "http://calendarserver.org/ns/";
const A = "http://apple.com/ns/ical/";
const PREFIX: Record<string, string> = { [D]: "d", [C]: "c", [CS]: "cs", [A]: "a" };
const XMLNS = Object.entries(PREFIX)
  .map(([ns, p]) => `xmlns:${p}="${ns}"`)
  .join(" ");

export const ROOT = "/dav/";
const PRINCIPAL = "/dav/principal/";
const HOME = "/dav/calendars/";

const DAV_HEADERS = {
  DAV: "1, 3, calendar-access",
  Allow: "OPTIONS, GET, HEAD, PUT, DELETE, MOVE, PROPFIND, PROPPATCH, REPORT",
};

const respond = (
  status: number,
  body: string | null = null,
  headers: Record<string, string> = {},
) => new Response(body, { status, headers: { ...DAV_HEADERS, ...headers } });
const xmlResponse = (body: string, status = 207) =>
  respond(status, `<?xml version="1.0" encoding="utf-8"?>\n${body}`, {
    "Content-Type": "application/xml; charset=utf-8",
  });
/** A DAV error body naming the precondition that failed, as clients look for. */
const failed = (status: number, ns: string, name: string, why: string) =>
  xmlResponse(
    `<d:error ${XMLNS}><${PREFIX[ns]}:${name}/><d:responsedescription>${escapeXml(why)}</d:responsedescription></d:error>`,
    status,
  );
const unauthorised = (why: string) =>
  respond(401, why, {
    "WWW-Authenticate": 'Basic realm="Todoist (password: your API token)", charset="UTF-8"',
    "Content-Type": "text/plain; charset=utf-8",
  });

// ─── Where a path points ───────────────────────────────────────────────────────────────────────

type Where =
  | { kind: "root" }
  | { kind: "principal" }
  | { kind: "home" }
  | { kind: "calendar"; project: string }
  | { kind: "object"; project: string; file: string };

export const where = (pathname: string): Where | null => {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (path === "/dav" || path === ROOT) return { kind: "root" };
  if (path === PRINCIPAL || path === "/dav/principal") return { kind: "principal" };
  if (path === HOME || path === "/dav/calendars") return { kind: "home" };
  const m = /^\/dav\/calendars\/([A-Za-z0-9_-]+)(?:\/([^/]*))?$/.exec(path);
  if (!m) return null;
  if (!m[2]) return { kind: "calendar", project: m[1]! };
  return { kind: "object", project: m[1]!, file: m[2] };
};
const calendarHref = (project: string) => `${HOME}${project}/`;
const objectHref = (project: string, file: string) =>
  `${calendarHref(project)}${encodeURIComponent(file)}`;

// ─── Signing in ────────────────────────────────────────────────────────────────────────────────

const tokenOf = (request: Request) => {
  const h = request.headers.get("Authorization") ?? "";
  const m = /^Basic\s+(\S+)$/i.exec(h);
  if (!m) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  const token = (colon < 0 ? decoded : decoded.slice(colon + 1)).trim();
  return token || null;
};

/** Whose tokens are accepted. Nobody's until DAV_ALLOWED_EMAILS is set. */
const allowed = (env: Env, email: string) =>
  (env.DAV_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes(email.toLowerCase());

// ─── Events ────────────────────────────────────────────────────────────────────────────────────

type Obj = { task: Task; names: Names; ics: string; etag: string; span: Span };

const view = async (cal: Cal, task: Task): Promise<Obj> => {
  const names = await cal.names(task.id);
  const span = cal.span(task);
  const ics = toIcs(task, span, { uid: names.uid }, cal.tz);
  return { task, names, span, ics, etag: await etagOf(ics) };
};
const objects = async (cal: Cal, project: string) =>
  Promise.all((await cal.inProject(project)).map((t) => view(cal, t)));
const ctagOf = async (objs: Obj[]) =>
  etagOf(
    objs
      .map((o) => `${o.names.file} ${o.etag}`)
      .sort()
      .join("\n"),
  );

// ─── Properties ────────────────────────────────────────────────────────────────────────────────

/** Properties a resource has: "namespace name" -> inner XML. */
type Props = Map<string, string>;
const k = (ns: string, name: string) => `${ns} ${name}`;
const href = (h: string) => `<d:href>${escapeXml(h)}</d:href>`;

const PRIVILEGES =
  "<d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege>" +
  "<d:privilege><d:write-content/></d:privilege><d:privilege><d:bind/></d:privilege>" +
  "<d:privilege><d:unbind/></d:privilege><d:privilege><c:read-free-busy/></d:privilege>";

const common = (): [string, string][] => [
  [k(D, "current-user-principal"), href(PRINCIPAL)],
  [k(D, "principal-URL"), href(PRINCIPAL)],
  [k(D, "owner"), href(PRINCIPAL)],
];

const rootProps = (): Props =>
  new Map([
    [k(D, "resourcetype"), "<d:collection/>"],
    [k(D, "displayname"), "Todoist"],
    ...common(),
  ]);

const principalProps = (cal: Cal): Props =>
  new Map([
    [k(D, "resourcetype"), "<d:collection/><d:principal/>"],
    [k(D, "displayname"), escapeXml(cal.user.full_name || cal.user.email)],
    [k(C, "calendar-home-set"), href(HOME)],
    [k(C, "calendar-user-address-set"), href(`mailto:${cal.user.email}`)],
    ...common(),
  ]);

const homeProps = (): Props =>
  new Map([
    [k(D, "resourcetype"), "<d:collection/>"],
    [k(D, "displayname"), "Todoist projects"],
    [k(D, "current-user-privilege-set"), PRIVILEGES],
    ...common(),
  ]);

const calendarProps = async (cal: Cal, project: Project, objs: Obj[]): Promise<Props> => {
  const ctag = await ctagOf(objs);
  return new Map([
    [k(D, "resourcetype"), "<d:collection/><c:calendar/>"],
    [k(D, "displayname"), escapeXml(project.name)],
    [k(CS, "getctag"), escapeXml(ctag)],
    [k(D, "getetag"), escapeXml(ctag)],
    [k(C, "supported-calendar-component-set"), '<c:comp name="VEVENT"/>'],
    [
      k(C, "calendar-description"),
      escapeXml(`Scheduled tasks in the Todoist project ${project.name}`),
    ],
    [k(A, "calendar-color"), await cal.colourOf(project)],
    [k(A, "calendar-order"), String(project.inbox_project ? 0 : (project.child_order ?? 0) + 1)],
    [k(D, "current-user-privilege-set"), PRIVILEGES],
    [
      k(D, "supported-report-set"),
      "<d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report>" +
        "<d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>",
    ],
    ...common(),
  ]);
};

const objectProps = (o: Obj): Props =>
  new Map([
    [k(D, "resourcetype"), ""],
    [k(D, "getetag"), escapeXml(o.etag)],
    [k(D, "getcontenttype"), "text/calendar; charset=utf-8; component=vevent"],
    [k(D, "getcontentlength"), String(new TextEncoder().encode(o.ics).length)],
    [k(D, "getlastmodified"), new Date(Date.parse(o.task.updated_at ?? "") || 0).toUTCString()],
    [k(C, "calendar-data"), escapeXml(o.ics)],
  ]);

/** Which properties were asked for: a list, or null for all of them (allprop, or no body). */
const asked = (body: El | null): { ns: string; name: string }[] | null => {
  const prop = kid(body ?? undefined, D, "prop");
  if (!prop) return null;
  return prop.children.map((c) => ({ ns: c.ns, name: c.name }));
};

const tag = (ns: string, name: string, inner?: string) => {
  const p = PREFIX[ns];
  const open = p ? `${p}:${name}` : `x:${name} xmlns:x="${escapeXml(ns)}"`;
  const close = p ? `${p}:${name}` : `x:${name}`;
  return inner === undefined || inner === "" ? `<${open}/>` : `<${open}>${inner}</${close}>`;
};

const entry = (h: string, props: Props, wanted: { ns: string; name: string }[] | null) => {
  // calendar-data is only sent when it is asked for by name: allprop never includes it.
  const list =
    wanted ??
    [...props.keys()]
      .filter((key) => key !== k(C, "calendar-data"))
      .map((key) => {
        const i = key.indexOf(" ");
        return { ns: key.slice(0, i), name: key.slice(i + 1) };
      });
  const found: string[] = [];
  const missing: string[] = [];
  for (const w of list) {
    const v = props.get(k(w.ns, w.name));
    if (v === undefined) missing.push(tag(w.ns, w.name));
    else found.push(tag(w.ns, w.name, v));
  }
  const stat = (inner: string[], status: string) =>
    inner.length
      ? `<d:propstat><d:prop>${inner.join("")}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`
      : "";
  return `<d:response>${href(h)}${stat(found, "200 OK")}${stat(missing, "404 Not Found")}</d:response>`;
};
const multistatus = (responses: string[]) =>
  xmlResponse(`<d:multistatus ${XMLNS}>${responses.join("")}</d:multistatus>`);
const missingEntry = (h: string) =>
  `<d:response>${href(h)}<d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;

// ─── The handler ───────────────────────────────────────────────────────────────────────────────

export const handleDav = async (request: Request, env: Env): Promise<Response> => {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return respond(200);
  const at = where(url.pathname);
  if (!at) return respond(404, "Not here. The CalDAV root is /dav/.");
  const token = tokenOf(request);
  if (!token)
    return unauthorised(
      "Sign in with any user name and your Todoist API token as the password " +
        "(Todoist: Settings -> Integrations -> Developer).",
    );
  let cal: Cal;
  try {
    cal = await open(token, env, env.DAV_TIMEZONE);
  } catch (e) {
    if (e instanceof TodoistError && e.status === 401) return unauthorised(e.message);
    return respond(502, e instanceof Error ? e.message : String(e));
  }
  if (!allowed(env, cal.user.email))
    return respond(
      403,
      env.DAV_ALLOWED_EMAILS
        ? "This Todoist account is not on this server's list (DAV_ALLOWED_EMAILS)."
        : "This server accepts nobody yet: set DAV_ALLOWED_EMAILS on the worker.",
    );
  try {
    return await route(request, env, cal, at, url);
  } catch (e) {
    if (e instanceof Unfit) return failed(403, C, "valid-calendar-data", e.message);
    if (e instanceof TodoistError)
      return respond(e.status === 404 ? 404 : e.status === 429 ? 503 : 502, e.message, {
        ...(e.status === 429 ? { "Retry-After": "60" } : {}),
      });
    throw e;
  }
};

const route = async (request: Request, env: Env, cal: Cal, at: Where, url: URL) => {
  const method = request.method.toUpperCase();
  const body = ["PROPFIND", "REPORT", "PROPPATCH"].includes(method)
    ? parseXml(await request.text())
    : null;
  const depth = request.headers.get("Depth") ?? (method === "PROPFIND" ? "infinity" : "0");
  const deep = depth !== "0";

  if (method === "PROPPATCH") return proppatch(cal, at, body, url);
  if (method === "MKCALENDAR" || method === "MKCOL")
    return failed(403, D, "resource-must-be-null", "Make a project in Todoist instead.");

  switch (at.kind) {
    case "root":
    case "principal":
    case "home": {
      if (method === "GET" || method === "HEAD")
        return respond(
          200,
          method === "HEAD" ? null : "Todoist over CalDAV. Add /dav/ as a CalDAV account.",
          { "Content-Type": "text/plain; charset=utf-8" },
        );
      if (method !== "PROPFIND") return respond(405);
      const wanted = asked(body);
      const self =
        at.kind === "root"
          ? rootProps()
          : at.kind === "principal"
            ? principalProps(cal)
            : homeProps();
      const own = at.kind === "root" ? ROOT : at.kind === "principal" ? PRINCIPAL : HOME;
      const out = [entry(own, self, wanted)];
      if (deep && at.kind === "home") {
        const projects = await cal.projects();
        const all = await Promise.all(
          projects.map(async (p) => calendarProps(cal, p, await objects(cal, p.id))),
        );
        projects.forEach((p, i) => out.push(entry(calendarHref(p.id), all[i]!, wanted)));
      }
      return multistatus(out);
    }
    case "calendar":
      return calendar(request, method, cal, at.project, body, deep);
    case "object":
      return object(request, method, env, cal, at.project, at.file, url);
  }
};

const calendar = async (
  request: Request,
  method: string,
  cal: Cal,
  projectId: string,
  body: El | null,
  deep: boolean,
) => {
  const project = await cal.project(projectId);
  if (!project) return respond(404, "No such Todoist project.");
  const objs = await objects(cal, projectId);
  const wanted = asked(body);
  if (method === "GET" || method === "HEAD")
    return respond(
      200,
      method === "HEAD" ? null : `${project.name}: ${objs.length} scheduled tasks.`,
      { "Content-Type": "text/plain; charset=utf-8" },
    );
  if (method === "PROPFIND") {
    const out = [entry(calendarHref(projectId), await calendarProps(cal, project, objs), wanted)];
    if (deep)
      for (const o of objs)
        out.push(entry(objectHref(projectId, o.names.file), objectProps(o), wanted));
    return multistatus(out);
  }
  if (method !== "REPORT") return respond(405);
  if (!body) return failed(400, D, "valid-report", "A REPORT needs a body.");

  if (body.ns === C && body.name === "calendar-multiget") {
    const byFile = new Map(objs.map((o) => [o.names.file, o]));
    const out = kids(body, D, "href").map((h) => {
      const path = h.text.trim();
      let file = "";
      try {
        file = decodeURIComponent(new URL(path, request.url).pathname.split("/").pop() ?? "");
      } catch {
        // a malformed href is simply not found
      }
      const o = byFile.get(file);
      return o ? entry(objectHref(projectId, file), objectProps(o), wanted) : missingEntry(path);
    });
    return multistatus(out);
  }
  if (body.ns === C && body.name === "calendar-query") {
    const filter = kid(body, C, "filter");
    const inner = kid(kid(filter, C, "comp-filter"), C, "comp-filter");
    // A query for anything but events (tasks, journals) has nothing to find here.
    if (inner && (inner.attrs["name"] ?? "").toUpperCase() !== "VEVENT") return multistatus([]);
    const range = kid(inner, C, "time-range");
    const start = range ? icalUtc(range.attrs["start"], -Infinity) : -Infinity;
    const end = range ? icalUtc(range.attrs["end"], Infinity) : Infinity;
    const hits = objs.filter((o) => o.span.end > start && o.span.start < end);
    return multistatus(
      hits.map((o) => entry(objectHref(projectId, o.names.file), objectProps(o), wanted)),
    );
  }
  if (body.ns === D && body.name === "sync-collection")
    return failed(
      403,
      D,
      "valid-sync-token",
      "This server does not do sync-collection; use getctag.",
    );
  return failed(403, D, "supported-report", `${body.name} is not a report this server makes.`);
};

/** 20261201T000000Z -> epoch ms, as a time-range gives it. All-day spans compare as UTC days. */
const icalUtc = (v: string | undefined, fallback: number) => {
  const x = v && /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(v.trim());
  return x ? Date.UTC(+x[1]!, +x[2]! - 1, +x[3]!, +x[4]!, +x[5]!, +x[6]!) : fallback;
};

/**
 * A calendar app renaming or recolouring a calendar: the project's name or colour changes in
 * Todoist. A colour is snapped to the nearest of Todoist's own, since it holds no others; the
 * exact one is kept in KV (when bound), so the calendar keeps showing what was picked. Anything else (order, description, time zone,
 * removing a property) is refused, and as WebDAV asks, one refusal means nothing is changed.
 */
const proppatch = async (cal: Cal, at: Where, body: El | null, url: URL) => {
  const asked = (verb: "set" | "remove") =>
    kids(body ?? undefined, D, verb).flatMap((v) => kids(v, D, "prop").flatMap((p) => p.children));
  const sets = asked("set");
  const removes = asked("remove");
  const project = at.kind === "calendar" ? await cal.project(at.project) : undefined;
  if (at.kind === "calendar" && !project) return respond(404, "No such Todoist project.");

  const change: { name?: string; color?: string } = {};
  let exact: string | undefined;
  const refused = new Set<El>(removes);
  for (const p of sets) {
    const value = p.text.trim();
    if (project && p.ns === A && p.name === "calendar-color" && nearestColour(value)) {
      change.color = nearestColour(value)!;
      exact = value.startsWith("#") ? value : `#${value}`;
    } else if (project && p.ns === D && p.name === "displayname" && value && !project.inbox_project)
      change.name = value;
    else refused.add(p);
  }
  const all = [...sets, ...removes];
  const stat = (props: El[], status: string) =>
    props.length
      ? `<d:propstat><d:prop>${props.map((p) => tag(p.ns, p.name)).join("")}</d:prop>` +
        `<d:status>HTTP/1.1 ${status}</d:status></d:propstat>`
      : "";
  const out = (inner: string) =>
    multistatus([`<d:response>${href(url.pathname)}${inner}</d:response>`]);
  if (refused.size)
    return out(
      stat([...refused], "403 Forbidden") +
        stat(
          all.filter((p) => !refused.has(p)),
          "424 Failed Dependency",
        ),
    );
  if (project && (change.name || change.color))
    await cal.api.sync([{ type: "project_update", args: { id: project.id, ...change } }]);
  if (project && exact && change.color) await cal.recolour(project, exact, change.color);
  return out(stat(all, "200 OK"));
};

/** "#FF2968" or Apple's "#FF2968FF" -> the Todoist colour name nearest to it, or null. */
export const nearestColour = (hex: string) => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(hex.trim());
  if (!m) return null;
  const [r, g, b] = [m[1], m[2], m[3]].map((x) => parseInt(x!, 16)) as [number, number, number];
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const [name, h] of Object.entries(COLOURS)) {
    const [r2, g2, b2] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [
      number,
      number,
      number,
    ];
    // Weighted for how eyes see it ("redmean"), so a pick lands on the colour it looks like.
    const mean = (r + r2) / 2;
    const d =
      (2 + mean / 256) * (r - r2) ** 2 +
      4 * (g - g2) ** 2 +
      (2 + (255 - mean) / 256) * (b - b2) ** 2;
    if (d < bestDistance) [best, bestDistance] = [name, d];
  }
  return best;
};

const object = async (
  request: Request,
  method: string,
  env: Env,
  cal: Cal,
  projectId: string,
  file: string,
  url: URL,
) => {
  const id = await cal.idForFile(file);
  const found = id ? await cal.task(id) : null;
  const task = found?.due ? found : null;
  const here = task && task.project_id === projectId ? await view(cal, task) : null;

  switch (method) {
    case "GET":
    case "HEAD":
    case "PROPFIND": {
      if (!here) return respond(404);
      if (method === "PROPFIND")
        return multistatus([entry(objectHref(projectId, file), objectProps(here), asked(null))]);
      return respond(200, method === "HEAD" ? null : here.ics, {
        "Content-Type": "text/calendar; charset=utf-8",
        ETag: here.etag,
      });
    }
    case "DELETE": {
      // Already moved to another calendar (an app moving an event by copy, then delete): done.
      if (found && found.project_id !== projectId) return respond(204);
      if (!here) return respond(404);
      const ifMatch = request.headers.get("If-Match");
      if (ifMatch && ifMatch !== "*" && ifMatch !== here.etag) return respond(412);
      await cal.remove(here.task, defaultHow(env));
      return respond(204);
    }
    case "MOVE": {
      if (!here) return respond(404);
      const dest = request.headers.get("Destination");
      let to: Where | null = null;
      try {
        to = dest ? where(new URL(dest, url).pathname) : null;
      } catch {
        to = null;
      }
      if (!to || to.kind !== "object")
        return respond(400, "Destination must be an event in a calendar here.");
      if (!(await cal.project(to.project))) return respond(409, "No such Todoist project.");
      const ifMatch = request.headers.get("If-Match");
      if (ifMatch && ifMatch !== "*" && ifMatch !== here.etag) return respond(412);
      const taken = await cal.idForFile(to.file);
      if (taken && taken !== here.task.id && (await cal.task(taken))?.due)
        return respond(412, "Something is already there.");
      await cal.move(here.task, to.project);
      await cal.remember(here.task.id, { file: to.file, uid: here.names.uid });
      return respond(201);
    }
    case "PUT":
      return put(request, cal, projectId, file, here);
    default:
      return respond(405);
  }
};

const put = async (
  request: Request,
  cal: Cal,
  projectId: string,
  file: string,
  here: Obj | null,
) => {
  if (!(await cal.project(projectId))) return respond(409, "No such Todoist project.");
  const wanted = fromIcs(await request.text(), cal.tz);
  const ifMatch = request.headers.get("If-Match");
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch === "*" && here) return respond(412);
  if (ifMatch && (!here || (ifMatch !== "*" && ifMatch !== here.etag))) return respond(412);

  // An event whose UID is already a task (an app moving it by copy and delete, saving it again
  // under another name, or retrying a save) is that task, not a second one.
  let target = here?.task ?? null;
  if (!target) {
    const found = await taskForUid(cal, wanted.uid);
    if (found === "busy")
      return respond(503, "This event is still being saved. Try again shortly.", {
        "Retry-After": "5",
      });
    target = found;
  }

  if (wanted.repeats && !target?.due?.is_recurring)
    throw new Unfit(
      "Todoist cannot take a repeating event made in a calendar app. Make the repeating task " +
        'in Todoist ("every Monday at 10am"), and it will appear here.',
    );

  const change = {
    content: wanted.content,
    description: wanted.description,
    ...(wanted.labels ? { labels: wanted.labels } : {}),
    span: wanted.span,
  };
  if (target) {
    let t = await cal.update(target, change);
    t = await cal.move(t, projectId);
    await cal.remember(t.id, { file, uid: wanted.uid });
    return respond(here ? 204 : 201);
  }
  await cal.claim(wanted.uid);
  let made: Task;
  try {
    made = await cal.create(projectId, change);
  } catch (e) {
    await cal.release(wanted.uid);
    throw e;
  }
  await cal.remember(made.id, { file, uid: wanted.uid });
  return respond(201);
};

const WAITS = 8;
const WAIT_MS = 500;

/**
 * The open task an event's UID already stands for, or null. If another request is making that
 * task right now (an app retrying a PUT that timed out on its side), waits up to a few seconds
 * for it, and says "busy" if it is still not done.
 */
const taskForUid = async (cal: Cal, uid: string): Promise<Task | null | "busy"> => {
  for (let i = 0; (await cal.uidEntry(uid)) === PENDING; i++) {
    if (i >= WAITS) return "busy";
    await new Promise((r) => setTimeout(r, WAIT_MS));
  }
  const id = await cal.idForUid(uid);
  return (id && (await cal.task(id))) || null;
};
