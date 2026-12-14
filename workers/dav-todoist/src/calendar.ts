/**
 * Todoist as a set of calendars: one per project, holding that project's scheduled tasks, and
 * the few things a calendar app can do to them.
 */
import { addCommand, spanOf, updateCommand, type Change, type Span } from "./model";
import { validZone } from "./time";
import { client, colourOf, TodoistError } from "./todoist";
import type { Client, Project, Task, User } from "./todoist";

export type How = "unschedule" | "complete" | "delete";
export const HOWS: readonly How[] = ["unschedule", "complete", "delete"];

/** A colour picked in a calendar app, and the Todoist colour it was snapped to. */
export type Colour = { exact: string; todoist: string };

/** The file name and UID an event goes by. A calendar app's own, if it made the event. */
export type Names = { file: string; uid: string };

const UID = /^todoist-([A-Za-z0-9_-]+)@dav-todoist$/;
export const defaultNames = (id: string): Names => ({
  file: `${id}.ics`,
  uid: `todoist-${id}@dav-todoist`,
});
/** The task a UID of ours names, if it is one of ours. */
export const idFromUid = (uid: string) => UID.exec(uid)?.[1];
/** The task a file name of ours names, if it is one of ours. */
export const idFromFile = (file: string) => /^([A-Za-z0-9_-]+)\.ics$/.exec(file)?.[1];

/** What a UID's key holds while a request is still making its task. */
export const PENDING = "pending";

const hex = async (text: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

export const open = async (token: string, env: Env, zone?: string) => {
  const api: Client = client(token, env);
  const user: User = await api.user();
  // DAV_TIMEZONE, if set and real, else the zone set in Todoist, else UTC.
  const tz = [zone, user.tz_info?.timezone].find((z) => z && validZone(z)) || "UTC";
  const kv = env.DAV_MAP;
  const key = (id: string) => `names:${user.id}:${id}`;
  /** One key per app UID, read with get. Hashed: a UID can be longer than a KV key may be. */
  const uidKey = async (uid: string) => `uid:${user.id}:${await hex(uid)}`;

  let projects: Promise<Project[]> | undefined;
  let tasks: Promise<Task[]> | undefined;
  let kept: Promise<Map<string, Names>> | undefined;
  /** One KV read per project per request, at most. Not a listing: a listing can lag a write. */
  const colours = new Map<string, Promise<Colour | null>>();
  const colourKey = (projectId: string) => `colour:${user.id}:${projectId}`;

  const self = {
    api,
    user,
    tz,
    projects: () => (projects ??= api.projects()),
    async project(id: string) {
      return (await self.projects()).find((p) => p.id === id);
    },
    /** Every open task with a due date, across all projects, fetched once per request. */
    scheduled: () =>
      (tasks ??= api
        .tasks()
        .then((all) => all.filter((t) => t.due && !t.checked && !t.is_deleted))),
    async inProject(projectId: string) {
      return (await self.scheduled()).filter((t) => t.project_id === projectId);
    },
    span: (t: Task): Span => spanOf(t, tz)!,

    /**
     * The names calendar apps gave the events they made, by task id. Kept in KV as metadata on
     * one key per task, so a single listing reads them all instead of one read per event.
     */
    kept: () =>
      (kept ??= (async () => {
        const out = new Map<string, Names>();
        if (!kv) return out;
        let cursor: string | undefined;
        do {
          const page = await kv.list<Names>({ prefix: key(""), ...(cursor ? { cursor } : {}) });
          for (const k of page.keys)
            if (k.metadata) out.set(k.name.slice(key("").length), k.metadata);
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
        return out;
      })()),
    async names(id: string): Promise<Names> {
      return (await self.kept()).get(id) ?? defaultNames(id);
    },
    async remember(id: string, names: Names) {
      const ours = defaultNames(id);
      if (!kv) return;
      // Also by UID, as a key of its own: a retry finds it with a get, without waiting for the
      // listing below to catch up.
      if (names.uid !== ours.uid) await kv.put(await uidKey(names.uid), id);
      if (names.file === ours.file && names.uid === ours.uid) {
        if ((await self.kept()).has(id)) await kv.delete(key(id));
        return;
      }
      // KV metadata holds 1024 bytes. A name too long to keep falls back to ours after a sync.
      if (JSON.stringify(names).length > 1000) return;
      await kv.put(key(id), "", { metadata: names });
      (await self.kept()).set(id, names);
    },
    /**
     * The colour a calendar shows: the one picked in a calendar app, kept in KV with the Todoist
     * colour it was snapped to, for as long as the project still has that Todoist colour. Once
     * the colour is changed in Todoist, Todoist's wins and the kept one is forgotten.
     */
    async colourOf(project: Project) {
      if (!kv) return colourOf(project.color);
      let read = colours.get(project.id);
      if (!read) colours.set(project.id, (read = kv.get<Colour>(colourKey(project.id), "json")));
      const kept = await read;
      return kept && kept.todoist === project.color ? kept.exact : colourOf(project.color);
    },
    /** Keeps the exact colour an app asked for, with the Todoist colour it was snapped to. */
    async recolour(project: Project, exact: string, todoist: string) {
      if (!kv) return;
      const colour: Colour = { exact, todoist };
      await kv.put(colourKey(project.id), JSON.stringify(colour));
      colours.set(project.id, Promise.resolve(colour));
    },
    /** The task a file name stands for, if any: an app's own name from KV, else ours by shape. */
    async idForFile(file: string) {
      for (const [id, n] of await self.kept()) if (n.file === file) return id;
      return idFromFile(file);
    },
    /**
     * What a UID's own key holds: a task id, PENDING while a request is making the task, or
     * null. Read with get, not list. A listing can lag a write by up to a minute, so a calendar
     * app retrying a PUT a few seconds later was not matched to the task the first PUT made, and
     * Todoist got a second one.
     */
    async uidEntry(uid: string) {
      return kv ? kv.get(await uidKey(uid)) : null;
    },
    /** Marks a UID as being made, so a retry waits for this task rather than making another. */
    async claim(uid: string) {
      if (kv) await kv.put(await uidKey(uid), PENDING, { expirationTtl: 60 });
    },
    /** Lets go of a claim whose task was never made. */
    async release(uid: string) {
      if (kv) await kv.delete(await uidKey(uid));
    },
    /** The task a UID stands for, if any. */
    async idForUid(uid: string) {
      const direct = await self.uidEntry(uid);
      if (direct && direct !== PENDING) return direct;
      for (const [id, n] of await self.kept()) if (n.uid === uid) return id;
      return idFromUid(uid);
    },
    async task(id: string) {
      try {
        const t = await api.task(id);
        return t.checked || t.is_deleted ? null : t;
      } catch (e) {
        if (e instanceof TodoistError && (e.status === 404 || e.status === 400)) return null;
        throw e;
      }
    },

    async create(projectId: string, change: Change & { content: string }) {
      const cmd = addCommand(projectId, change, tz);
      const ids = await api.sync([cmd]);
      const id = ids[cmd.temp_id!];
      if (!id) throw new TodoistError("Todoist made the task but did not say its id.", 502);
      return api.task(id);
    },
    async update(task: Task, change: Change) {
      const cmd = updateCommand(task, change, tz);
      if (!cmd) return task;
      await api.sync([cmd]);
      return api.task(task.id);
    },
    async move(task: Task, projectId: string) {
      if (task.project_id === projectId) return task;
      await api.sync([{ type: "item_move", args: { id: task.id, project_id: projectId } }]);
      return api.task(task.id);
    },
    /**
     * Takes a task off the calendar. "unschedule" clears its date, except that a repeating task
     * is completed instead, which moves it on to its next occurrence: clearing the date would
     * throw away the rule, and "not this one" is what deleting one occurrence means.
     */
    async remove(task: Task, how: How) {
      if (how === "delete") {
        await api.sync([{ type: "item_delete", args: { id: task.id } }]);
        return "deleted";
      }
      if (how === "complete" || task.due?.is_recurring) {
        await api.sync([{ type: "item_close", args: { id: task.id } }]);
        return task.due?.is_recurring ? "completed this occurrence" : "completed";
      }
      await api.sync([{ type: "item_update", args: { id: task.id, due: null } }]);
      return "unscheduled";
    },
  };
  return self;
};
export type Cal = Awaited<ReturnType<typeof open>>;

/** What deleting does when nobody says: DAV_DELETE, else "unschedule". */
export const defaultHow = (env: Env): How =>
  HOWS.includes(env.DAV_DELETE as How) ? (env.DAV_DELETE as How) : "unschedule";
