/** Set in the dashboard or with wrangler, so `wrangler types` cannot see them. Declared here. */
interface Env {
  /**
   * A Todoist API token (Settings -> Integrations -> Developer) for the MCP tools, used when the
   * connector sends none of its own in X-Auth-Token. A secret. CalDAV never uses it: a calendar
   * app signs in with its own token as the password.
   */
  TODOIST_TOKEN?: string;
  /**
   * Comma-separated Todoist account emails allowed to sign in over CalDAV. Unset, any valid
   * Todoist token is let through (the worker then works as a pass-through for whoever has one).
   */
  DAV_ALLOWED_EMAILS?: string;
  /**
   * What deleting an event in a calendar app does to its task: "unschedule" (the default: the
   * task loses its date and stays in Todoist; a repeating one is completed for this occurrence
   * instead, which moves it to the next), "complete", or "delete".
   */
  DAV_DELETE?: string;
  /** Where the Todoist API is. Only the tests set it. */
  TODOIST_API_BASE?: string;
  /**
   * Optional KV namespace. With it, an event made in a calendar app keeps the file name and UID
   * the app gave it; without it, the event comes back under the task's id after the next sync.
   */
  DAV_MAP?: KVNamespace;
}
