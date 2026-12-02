/** Set in the dashboard, so `wrangler types` cannot see them. Declared here instead. */
interface Env {
  /**
   * More named APIs, beside the built-in ones in src/apis.ts, as JSON. A plain variable, since
   * none of it is secret. The name is what a connector asks for with `?api=`:
   *
   *   {
   *     "petstore": {
   *       "spec": "https://petstore3.swagger.io/api/v3/openapi.json",
   *       "server": "https://petstore3.swagger.io/api/v3",
   *       "title": "Petstore",
   *       "arrays": "repeat"
   *     }
   *   }
   *
   * `server`, when given, is where every call goes, whatever the spec says: a credential stored
   * here is only ever sent to it. `arrays` is "repeat" (ids=1&ids=2), "brackets" (ids[]=1) or
   * "comma" (ids=1,2); leave it out to follow the spec.
   */
  OPENAPI_PRESETS?: string | Record<string, unknown>;
  /**
   * Who may use a stored API key, as JSON: Cloudflare Access email, then API name, then the NAME
   * OF THE SECRET holding the key (never the key itself):
   *
   *   { "you@example.com": { "openai-ads": "OPENAI_ADS_KEY" } }
   *
   * Then a secret OPENAI_ADS_KEY holds the key. As with WP_SITES in mcp-wp there is no shared
   * fallback: someone not listed has no stored key, and nor does anyone when Access is off.
   */
  OPENAPI_KEYS?: string | Record<string, unknown>;
}
// The key secrets are looked up by a name read from OPENAPI_KEYS at runtime, so they cannot be
// declared here; auth.ts reads them through a single narrow cast.
