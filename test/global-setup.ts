/**
 * Starts the mock services once for the whole run. They have to live in Node rather than inside
 * the worker sandbox, so their ports are handed to the tests through vitest's provide/inject.
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import type { TestProject } from "vitest/node";

const MOCKS = [
  { name: "wp", script: "scripts/mock-wp.mjs", port: 8799, ready: "/wp-json/" },
  {
    name: "ghost",
    script: "scripts/mock-ghost.mjs",
    port: 8798,
    ready: "/members/api/integrity-token/",
  },
  { name: "proxy", script: "scripts/mock-proxy.mjs", port: 8797, ready: null },
  {
    name: "helios",
    script: "scripts/mock-helios.mjs",
    port: 8796,
    ready: "/helios/elections/params",
  },
  { name: "printify", script: "scripts/mock-printify.mjs", port: 8795, ready: "/__mock/requests" },
  {
    name: "nextcloud",
    script: "scripts/mock-nextcloud.mjs",
    port: 8794,
    ready: "/__mock/requests",
  },
  { name: "todoist", script: "scripts/mock-todoist.mjs", port: 8793, ready: "/__mock/requests" },
  { name: "openapi", script: "scripts/mock-openapi.mjs", port: 8792, ready: "/__mock/requests" },
  { name: "drupal", script: "scripts/mock-drupal.mjs", port: 8791, ready: "/__mock/ready" },
  { name: "ckan", script: "scripts/mock-ckan.mjs", port: 8790, ready: "/__mock/requests" },
] as const;

/** The one login the fake Nextcloud accepts: what a connector would send in X-Auth-Token. */
const NC_LOGIN = "stef:app-pass-12345";

/** The one token the fake Todoist accepts. vitest.config.mts points TODOIST_API_BASE at it. */
const TODOIST_TOKEN = "todoist-test-token";

/** The one key the fake API behind mcp-openapi's tests accepts. */
const OPENAPI_TOKEN = "openapi-test-token-5c1d";

/** The one token the fake Printify accepts, handed to the tests as the worker's secret. */
const PRINTIFY_TOKEN = "printify-test-token-9f3b";

/** The one session cookie the fake Helios accepts, handed to the tests as its admin login. */
const HELIOS_SESSION = "helios-test-session";

const waitFor = async (url: string) => {
  for (let i = 0; i < 50; i++) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false,
      )
    )
      return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

const waitForPort = async (port: number) => {
  for (let i = 0; i < 50; i++) {
    if (
      await fetch(`http://127.0.0.1:${port}/`).then(
        () => true,
        () => false,
      )
    )
      return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

export default async function setup(project: TestProject) {
  // The proxy accepts only the username production sends, so a passing test proves what that is.
  const args = {
    proxy: ["groups-UNBLOCKER:secret"],
    helios: [HELIOS_SESSION],
    printify: [PRINTIFY_TOKEN],
    nextcloud: [NC_LOGIN],
    todoist: [TODOIST_TOKEN],
    openapi: [OPENAPI_TOKEN],
  } as Record<string, string[]>;
  const children = MOCKS.map((m) =>
    spawn("node", [m.script, String(m.port), ...(args[m.name] ?? [])], { stdio: "ignore" }),
  );
  for (const m of MOCKS) {
    // The proxy answers every request, so any response at all means it is up.
    if (m.ready) await waitFor(`http://localhost:${m.port}${m.ready}`);
    else await waitForPort(m.port);
  }
  project.provide("mockBase", `http://localhost:${MOCKS[0].port}`);
  project.provide("ghostBase", `http://localhost:${MOCKS[1].port}`);
  project.provide("proxyPort", MOCKS[2].port);
  project.provide("heliosBase", `http://localhost:${MOCKS[3].port}`);
  project.provide("heliosSession", HELIOS_SESSION);
  project.provide("printifyBase", `http://localhost:${MOCKS[4].port}`);
  project.provide("printifyToken", PRINTIFY_TOKEN);
  // NC_TEST_BASE points the mcp-nc tests at a real CalDAV server that accepts NC_LOGIN and
  // serves it under /remote.php/dav/ (sabre/dav does, and it is the engine inside Nextcloud).
  // The tests that need the mock's request log or its misbehaving calendars are then skipped.
  project.provide("ncBase", process.env["NC_TEST_BASE"] ?? `http://localhost:${MOCKS[5].port}`);
  project.provide("ncReal", !!process.env["NC_TEST_BASE"]);
  project.provide("ncLogin", NC_LOGIN);
  project.provide("todoistBase", `http://localhost:${MOCKS[6].port}`);
  project.provide("todoistToken", TODOIST_TOKEN);
  project.provide("openapiBase", `http://localhost:${MOCKS[7].port}`);
  project.provide("openapiToken", OPENAPI_TOKEN);
  project.provide("drupalBase", `http://localhost:${MOCKS[8].port}`);
  project.provide("ckanBase", `http://localhost:${MOCKS[9].port}`);
  // The sandbox has no file system, so certificates come in as text.
  const fixtures = new URL("./fixtures/", import.meta.url);
  const read = (name: string) => readFileSync(new URL(name, fixtures), "utf8");
  project.provide("mockCa", read("mock-ca.pem"));
  project.provide(
    "apifyLeaves",
    readdirSync(fixtures)
      .filter((f) => f.startsWith("apify-leaf-"))
      .map(read),
  );
  return () => children.forEach((c) => c.kill());
}

declare module "vitest" {
  interface ProvidedContext {
    mockBase: string;
    ghostBase: string;
    proxyPort: number;
    heliosBase: string;
    heliosSession: string;
    printifyBase: string;
    printifyToken: string;
    ncBase: string;
    ncReal: boolean;
    ncLogin: string;
    todoistBase: string;
    todoistToken: string;
    openapiBase: string;
    openapiToken: string;
    drupalBase: string;
    ckanBase: string;
    mockCa: string;
    apifyLeaves: string[];
  }
}
