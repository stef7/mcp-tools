/**
 * Set in the dashboard under Settings -> Variables and Secrets.
 *
 * GHOST_SITES maps a hostname to its Content API key, which Ghost itself calls safe to expose —
 * it only ever reaches public data — so this can be a plain variable rather than a secret:
 *
 *   { "www.lamestream.com.au": { "key": "79b548ddd5142126203cac8f8f" } }
 *
 * The optional `cookie` and `cookie_sig` on an entry are a member session for that site (the
 * values of its `ghost-members-ssr` and `ghost-members-ssr.sig` cookies), which is what lets a
 * gated post be read in full. They apply to everybody on the connector, and they are a login:
 * with them in it, make GHOST_SITES a secret rather than a plain variable.
 */
interface Env {
  GHOST_SITES?: string | Record<string, unknown>;
  /** Older single-site setup, honoured when GHOST_SITES has no entry for the host. */
  GHOST_CONTENT_KEY?: string;
}
