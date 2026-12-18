import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./workers/mcp-wp/src/index.ts",
      wrangler: { configPath: "./workers/mcp-wp/wrangler.json" },
      miniflare: {
        // Stands in for Cloudflare Access, which only exists once deployed. Without it the
        // worker sees nobody signed in and, by design, offers no write tools at all.
        dev: { access: { aud: "test", identity: { email: "me@example.com" } } },
        // mcp-helios keeps administrators' sessions in SESSIONS; dav-todoist keeps the names
        // calendar apps gave their events in DAV_MAP.
        // mcp-wp keeps saved logins in WP_LOGINS; mcp-fetch keeps pages in CACHE.
        kvNamespaces: ["SESSIONS", "DAV_MAP", "WP_LOGINS", "CACHE"],
        // mcp-mail's inbox, and the bucket its raw messages and attachments go to.
        d1Databases: ["MAIL_DB"],
        r2Buckets: ["MAIL_FILES"],
        bindings: {
          // mcp-wp's key for saved logins: 32 bytes, base64url. Tests save their own logins.
          LOGIN_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
          MAIL_READERS: "me@example.com",
          MAIL_ALLOWED_FROM: "me@example.org, @example.org",
          // The fake Todoist that test/global-setup.ts starts.
          TODOIST_API_BASE: "http://localhost:8793",
          // The fake Todoist's one account, so dav-todoist lets it sign in.
          DAV_ALLOWED_EMAILS: "me@example.com",
        },
      },
    }),
  ],
  test: { globalSetup: ["./test/global-setup.ts"] },
});
