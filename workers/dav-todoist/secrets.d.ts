/** Set in the dashboard or with wrangler, so `wrangler types` cannot see them. Declared here. */
interface Env {
  /**
   * Comma-separated Todoist account emails allowed to sign in. Required: unset, every sign-in is
   * refused, since the worker is public and would otherwise serve anyone with a Todoist token.
   */
  DAV_ALLOWED_EMAILS?: string;
  /**
   * What deleting an event in a calendar app does to its task: "unschedule" (the default: the
   * task loses its date and stays in Todoist; a repeating one is completed for this occurrence
   * instead, which moves it to the next), "complete", or "delete".
   */
  DAV_DELETE?: string;
  /**
   * Optional IANA time zone, such as Australia/Melbourne, that events are shown in and that
   * floating Todoist times are read in. Unset (or not a zone the runtime knows), the zone set in
   * Todoist (Settings -> General) is used.
   */
  DAV_TIMEZONE?: string;
  /** Where the Todoist API is. Only the tests set it. */
  TODOIST_API_BASE?: string;
  /**
   * Optional KV namespace. With it, an event made in a calendar app keeps the file name and UID
   * the app gave it; without it, the event comes back under the task's id after the next sync.
   */
  DAV_MAP?: KVNamespace;
}
