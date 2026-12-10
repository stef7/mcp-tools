/**
 * A fake Todoist, as much of API v1 as dav-todoist uses, to test against without an account.
 *
 * It answers the way the real API does where that matters:
 *   - Bearer auth on everything under /api/v1/; anything else is a 401
 *   - lists come in pages of 3 with a next_cursor, so following cursors is tested
 *   - a due date is a whole object: "2026-12-02" (all day), "2026-12-02T10:00:00" (floating),
 *     or "...Z" with a timezone (fixed), and a recurring one keeps its string only when the
 *     write sends it back, as the docs describe
 *   - writes go through POST /api/v1/sync, each command answered in sync_status
 *   - project_update renames or recolours a project, but the Inbox keeps its name
 *   - item_close on a recurring task moves it to its next occurrence instead of completing it
 *
 * GET /__mock/requests lists every API request; POST /__mock/slow {ms} makes each sync wait that
 * long before answering; POST /__mock/reset clears everything back to an
 * Inbox and a Work project; POST /__mock/task plants a task as given (JSON body); POST
 * /__mock/project/<id> changes a project as Todoist's own apps would; GET /__mock/task/<id> shows
 * one as stored, completed and deleted ones included.
 *
 * Usage: node scripts/mock-todoist.mjs [port] [token]
 */
import { createServer } from "node:http";

const PORT = Number(process.argv[2] ?? 8793);
const TOKEN = process.argv[3] ?? "todoist-test-token";
const USER = {
  id: "u1",
  email: "me@example.com",
  full_name: "Test Person",
  tz_info: { timezone: "Australia/Melbourne" },
};
const PAGE = 3;

let projects;
let tasks;
let log;
let serial;
/** How long each sync waits before answering, to test a request still running. */
let slowMs;

const reset = () => {
  serial = 100;
  slowMs = 0;
  log = [];
  projects = [
    {
      id: "inbox1",
      name: "Inbox",
      color: "charcoal",
      inbox_project: true,
      is_archived: false,
      child_order: 0,
    },
    {
      id: "work1",
      name: "Work",
      color: "blue",
      inbox_project: false,
      is_archived: false,
      child_order: 1,
    },
    {
      id: "old1",
      name: "Old",
      color: "red",
      inbox_project: false,
      is_archived: true,
      child_order: 2,
    },
  ];
  tasks = new Map();
};
reset();

const now = () => new Date().toISOString();
const newId = () => `t${++serial}`;

/** A due object as a write sent it -> as Todoist stores it. */
const dueFrom = (d) => {
  if (d === null) return null;
  if (!d || typeof d.date !== "string")
    throw Object.assign(new Error("due needs a date"), { code: 20 });
  if (d.is_recurring && !d.string)
    throw Object.assign(new Error("recurring due needs a string"), { code: 20 });
  const fixed = d.date.endsWith("Z");
  return {
    date: d.date,
    timezone: fixed ? (d.timezone ?? USER.tz_info.timezone) : null,
    string: d.string ?? d.date,
    lang: d.lang ?? "en",
    is_recurring: !!d.is_recurring,
  };
};

const plant = (t) => {
  const task = {
    id: t.id ?? newId(),
    project_id: t.project_id ?? "inbox1",
    section_id: null,
    parent_id: null,
    content: t.content ?? "Task",
    description: t.description ?? "",
    labels: t.labels ?? [],
    priority: 1,
    due: t.due ?? null,
    duration: t.duration ?? null,
    checked: !!t.checked,
    is_deleted: false,
    added_at: now(),
    updated_at: t.updated_at ?? now(),
  };
  tasks.set(task.id, task);
  return task;
};

/** The next occurrence of a recurring due, for the two rules the tests use. */
const advance = (due) => {
  const step = /every week/i.test(due.string) ? 7 : 1;
  const [date, time] = due.date.split("T");
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + step);
  return { ...due, date: d.toISOString().slice(0, 10) + (time ? `T${time}` : "") };
};

const run = (c) => {
  const a = c.args ?? {};
  if (c.type === "project_update") {
    const project = projects.find((p) => p.id === a.id);
    if (!project) throw Object.assign(new Error("Project not found"), { code: 22, http: 404 });
    if (project.inbox_project && a.name !== undefined)
      throw Object.assign(new Error("Inbox cannot be renamed"), { code: 20 });
    if (a.name !== undefined) project.name = a.name;
    if (a.color !== undefined) project.color = a.color;
    return {};
  }
  const task = a.id ? tasks.get(a.id) : undefined;
  if (c.type !== "item_add" && (!task || task.is_deleted))
    throw Object.assign(new Error("Item not found"), { code: 22, http: 404 });
  switch (c.type) {
    case "item_add": {
      const t = plant({
        content: a.content,
        description: a.description,
        labels: a.labels,
        project_id: a.project_id,
        due: a.due === undefined ? null : dueFrom(a.due),
        duration: a.duration ?? null,
      });
      return { id: t.id };
    }
    case "item_update":
      for (const f of ["content", "description", "labels"]) if (a[f] !== undefined) task[f] = a[f];
      if (a.due !== undefined) task.due = dueFrom(a.due);
      if (a.duration !== undefined) task.duration = a.duration;
      task.updated_at = now();
      return {};
    case "item_move":
      task.project_id = a.project_id;
      task.updated_at = now();
      return {};
    case "item_close":
      if (task.due?.is_recurring) task.due = advance(task.due);
      else task.checked = true;
      task.updated_at = now();
      return {};
    case "item_delete":
      task.is_deleted = true;
      return {};
    default:
      throw Object.assign(new Error(`Unknown command ${c.type}`), { code: 1 });
  }
};

const page = (list, url) => {
  const start = Number(url.searchParams.get("cursor")?.split(".")[1] ?? 0);
  const results = list.slice(start, start + PAGE);
  return { results, next_cursor: start + PAGE < list.length ? `c.${start + PAGE}` : null };
};

const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const body = Buffer.concat(chunks).toString("utf8");

  if (url.pathname.startsWith("/__mock/")) {
    if (url.pathname === "/__mock/requests") return send(res, 200, log);
    if (url.pathname === "/__mock/reset") return (reset(), send(res, 200, {}));
    if (url.pathname === "/__mock/slow" && req.method === "POST")
      return ((slowMs = JSON.parse(body).ms ?? 0), send(res, 200, {}));
    if (url.pathname === "/__mock/task" && req.method === "POST")
      return send(res, 200, plant(JSON.parse(body)));
    const pm = /^\/__mock\/project\/(.+)$/.exec(url.pathname);
    if (pm && req.method === "POST") {
      const project = projects.find((p) => p.id === pm[1]);
      if (!project) return send(res, 404, {});
      Object.assign(project, JSON.parse(body));
      return send(res, 200, project);
    }
    const m = /^\/__mock\/task\/(.+)$/.exec(url.pathname);
    if (m) return tasks.has(m[1]) ? send(res, 200, tasks.get(m[1])) : send(res, 404, {});
    return send(res, 404, {});
  }
  log.push({ method: req.method, path: url.pathname, query: url.search, body });
  if (req.headers.authorization !== `Bearer ${TOKEN}`)
    return send(res, 401, { error: "Unauthorized" });

  const path = url.pathname.replace(/^\/api\/v1\//, "");
  if (req.method === "GET" && path === "user") return send(res, 200, USER);
  if (req.method === "GET" && path === "projects") return send(res, 200, page(projects, url));
  if (req.method === "GET" && path === "tasks") {
    const p = url.searchParams.get("project_id");
    const open = [...tasks.values()].filter(
      (t) => !t.checked && !t.is_deleted && (!p || t.project_id === p),
    );
    return send(res, 200, page(open, url));
  }
  const one = /^tasks\/([^/]+)$/.exec(path);
  if (req.method === "GET" && one) {
    const t = tasks.get(one[1]);
    return t && !t.is_deleted ? send(res, 200, t) : send(res, 404, { error: "Task not found" });
  }
  if (req.method === "POST" && path === "sync") {
    if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
    const commands = JSON.parse(new URLSearchParams(body).get("commands") ?? "[]");
    const sync_status = {};
    const temp_id_mapping = {};
    for (const c of commands) {
      try {
        const r = run(c);
        if (c.temp_id && r.id) temp_id_mapping[c.temp_id] = r.id;
        sync_status[c.uuid] = "ok";
      } catch (e) {
        sync_status[c.uuid] = {
          error: e.message,
          error_code: e.code ?? 0,
          http_code: e.http ?? 400,
        };
      }
    }
    return send(res, 200, { sync_status, temp_id_mapping, sync_token: "x" });
  }
  return send(res, 404, { error: "Not found" });
}).listen(PORT);
