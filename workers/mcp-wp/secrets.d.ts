/** Set in the dashboard, so `wrangler types` cannot see it. Declared here instead. */
interface Env {
  /**
   * The key that saved logins are encrypted with: 32 random bytes, base64url. A secret. The
   * /login page offers a fresh value when it is missing. Changing it makes every saved login
   * unreadable, so each has to be saved again.
   */
  LOGIN_KEY?: string;
}
