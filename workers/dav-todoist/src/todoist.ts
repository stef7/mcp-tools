/**
 * The one place that talks to Todoist: API v1, with the token as a Bearer header.
 *
 * Reads use the REST endpoints. Every write goes through the Sync endpoint, because only there
 * does a due date travel as a whole object ({date, string, is_recurring}), which is the
 * documented way to move a repeating task to another time without losing its rule, and to write
 * a floating time ("10:00 wherever I am") rather than a UTC one.
 *
 * The token goes to Todoist and nowhere else, and no error that leaves this file repeats it.
 */
import { version } from "../package.json";

// identity: own UA — the owner chose to keep it, so Todoist sees this bridge by name (PR 85).
export const UA = `dav-todoist/${version} (Todoist as a CalDAV calendar, on Cloudflare Workers)`;
const API = "https://api.todoist.com";
const TIMEOUT_MS = 30_000;

export type Due = {
  date: string;
  datetime?: string | null;
  timezone?: string | null;
  string?: string;
  lang?: string | null;
  is_recurring?: boolean;
};
export type Task = {
  id: string;
  project_id: string;
  section_id?: string | null;
  parent_id?: string | null;
  content: string;
  description: string;
  labels: string[];
  priority: number;
  due: Due | null;
  duration: { amount: number; unit: "minute" | "day" } | null;
  checked?: boolean;
  is_deleted?: boolean;
  added_at?: string | null;
  updated_at?: string | null;
};
export type Project = {
  id: string;
  name: string;
  color: string;
  is_archived?: boolean;
  inbox_project?: boolean;
  parent_id?: string | null;
  child_order?: number;
};
export type User = {
  id: string;
  email: string;
  full_name?: string;
  tz_info?: { timezone?: string };
};

/** A Todoist answer that was not a success. `status` is Todoist's HTTP status. */
export class TodoistError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** One write, as the Sync endpoint takes it. */
export type Command = { type: string; args: Record<string, unknown>; temp_id?: string };

export const client = (token: string, env: Env) => {
  const base = (env.TODOIST_API_BASE || API).replace(/\/+$/, "");
  const scrub = (s: string) => (token ? s.split(token).join("[token]") : s);

  const request = async (path: string, init: RequestInit = {}) => {
    let r: Response;
    try {
      r = await fetch(`${base}/api/v1/${path}`, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, "User-Agent": UA, ...init.headers },
      });
    } catch (e) {
      throw new TodoistError(
        scrub(`Todoist did not answer: ${e instanceof Error ? e.message : e}`),
        502,
      );
    }
    if (r.status === 401 || r.status === 403)
      throw new TodoistError("Todoist refused the token: it is wrong, or was revoked.", 401);
    if (r.status === 404) throw new TodoistError("Todoist has no such item.", 404);
    if (r.status === 429)
      throw new TodoistError("Todoist says too many requests; try again in a minute.", 429);
    if (!r.ok) {
      const body = (await r.text().catch(() => "")).slice(0, 300);
      throw new TodoistError(scrub(`Todoist answered ${r.status}: ${body}`), r.status);
    }
    const text = await r.text();
    return text ? (JSON.parse(text) as unknown) : null;
  };

  /** Every page of a list endpoint. */
  const all = async <T>(path: string, query: Record<string, string> = {}): Promise<T[]> => {
    const out: T[] = [];
    let cursor: string | null = null;
    do {
      const q = new URLSearchParams({ ...query, limit: "200", ...(cursor ? { cursor } : {}) });
      const page = (await request(`${path}?${q}`)) as { results: T[]; next_cursor: string | null };
      out.push(...page.results);
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  };

  return {
    user: () => request("user") as Promise<User>,
    projects: async () => (await all<Project>("projects")).filter((p) => !p.is_archived),
    tasks: (projectId?: string) => all<Task>("tasks", projectId ? { project_id: projectId } : {}),
    task: (id: string) => request(`tasks/${encodeURIComponent(id)}`) as Promise<Task>,
    /**
     * Runs writes in order and fails on the first one Todoist refused. Returns the ids Todoist
     * gave to anything made with a temp_id.
     */
    sync: async (commands: Command[]) => {
      const withIds = commands.map((c) => ({ ...c, uuid: crypto.randomUUID() }));
      const r = (await request("sync", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ commands: JSON.stringify(withIds) }),
      })) as { sync_status?: Record<string, unknown>; temp_id_mapping?: Record<string, string> };
      for (const c of withIds) {
        const s = r.sync_status?.[c.uuid];
        if (s !== "ok") {
          const e = (s ?? {}) as { error?: string; http_code?: number; error_extra?: unknown };
          const extra = e.error_extra ? ` ${JSON.stringify(e.error_extra)}` : "";
          throw new TodoistError(
            scrub(`Todoist refused ${c.type}: ${e.error ?? "no answer"}${extra}`),
            e.http_code ?? 400,
          );
        }
      }
      return r.temp_id_mapping ?? {};
    },
  };
};
export type Client = ReturnType<typeof client>;

/** Todoist's named colours, as its apps draw them. */
export const COLOURS: Record<string, string> = {
  berry_red: "#b8255f",
  red: "#dc4c3e",
  orange: "#c77100",
  yellow: "#b29104",
  olive_green: "#949c31",
  lime_green: "#65a33a",
  green: "#369307",
  mint_green: "#42a393",
  teal: "#148fad",
  sky_blue: "#319dc0",
  light_blue: "#6988a4",
  blue: "#4180ff",
  grape: "#692ec2",
  violet: "#ca3fee",
  lavender: "#a4698c",
  magenta: "#e05095",
  salmon: "#c9766f",
  charcoal: "#808080",
  grey: "#999999",
  taupe: "#8f7a69",
};
export const colourOf = (name: string) => COLOURS[name] ?? "#808080";

export const taskUrl = (id: string) => `https://app.todoist.com/app/task/${id}`;
