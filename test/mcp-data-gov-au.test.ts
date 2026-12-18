/**
 * mcp-data-gov-au. data.gov.au is not called; what is pinned down here is the row-echo cap, the
 * dataset listing, the tool list, and reading another CKAN portal named with ?ckan=, against the
 * fake one in scripts/mock-ckan.mjs.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, inject, it } from "vitest";
import Worker from "../workers/mcp-data-gov-au/src/index";
import { describeDatasets, echoRecords, fieldLine } from "../workers/mcp-data-gov-au/src/ckan";

type Spec = { name: string; description: string; annotations: Record<string, boolean> };

const tools = () => new Worker(createExecutionContext(), env).tools({}) as Promise<Spec[]>;

describe("the tool list", () => {
  it("carries the worker's prefix and reads only", async () => {
    const specs = await tools();
    expect(specs.map((t) => t.name)).toEqual([
      "data_gov_au_datastore_sql",
      "data_gov_au_datastore_search",
      "data_gov_au_datastore_fields",
      "data_gov_au_package_search",
    ]);
    expect(specs.every((t) => t.annotations.readOnlyHint)).toBe(true);
  });

  it("shows the ACNC resource ID in the SQL example, so it can be copied", async () => {
    const sql = (await tools()).find((t) => t.name === "data_gov_au_datastore_sql");
    expect(sql!.description).toContain('"8fb32972-24e9-4c95-885e-7140be51be8a"');
  });
});

describe("echoing records", () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ _id: i }));

  it("says how many it held back", () => {
    const out = echoRecords(rows, 2);
    expect(out).toContain("[showing 2 of 5 fetched");
    expect(JSON.parse(out.split("\n\n[")[0]!)).toHaveLength(2);
  });

  it("adds no note when everything fitted", () => {
    expect(echoRecords(rows, 10)).not.toContain("showing");
  });
});

describe("field lists", () => {
  it("pairs each column with its type", () => {
    expect(
      fieldLine([
        { id: "ABN", type: "text" },
        { id: "_id", type: "int" },
      ]),
    ).toBe("ABN:text, _id:int");
  });

  it("copes with a resource that reported no fields", () => {
    expect(fieldLine()).toBe("");
  });
});

describe("listing datasets", () => {
  it("marks which resources can actually be queried", () => {
    const out = describeDatasets(
      {
        count: 2,
        results: [
          {
            title: "ACNC Register",
            name: "acnc-register",
            resources: [
              { id: "abc", name: "Main register", format: "CSV", datastore_active: true },
              { id: "def", format: "PDF" },
            ],
          },
        ],
      },
      "ACNC",
      0,
    );
    expect(out).toContain('2 dataset(s) match "ACNC". Showing 1 (start=0).');
    expect(out).toContain("resource_id=abc  datastore_active=true");
    expect(out).toContain("resource_id=def  datastore_active=false");
  });

  it("says a dataset has no resources rather than leaving a blank", () => {
    expect(describeDatasets({ count: 1, results: [{ title: "Empty" }] }, "x", 0)).toContain(
      "(none)",
    );
  });
});

describe("a portal named with ?ckan=", () => {
  const base = inject("ckanBase");
  // No FETCH binding, so requests go out plainly; the token is set to prove it is not sent.
  const worker = () =>
    new Worker(createExecutionContext(), {
      ...env,
      FETCH: undefined,
      CKAN_API_TOKEN: "data-gov-au-only",
    } as unknown as Env);
  const call = async (name: string, args: object, search = `?ckan=${base}`) =>
    (await worker().call(name, args, { search })) as {
      content: { text: string }[];
      isError?: boolean;
    };
  const requests = async () =>
    (await (await fetch(`${base}/__mock/requests`)).json()) as {
      method: string;
      path: string;
      authorization: string | null;
    }[];

  it("finds the catalogue under the address from its front page's links, and lists datasets", async () => {
    const r = await call("data_gov_au_package_search", { q: "trusts" });
    expect(r.isError).toBeFalsy();
    expect(r.content[0]!.text).toContain("Register of trusts");
    expect(r.content[0]!.text).toContain("6a7b8c9d-0000-4000-8000-00000000c4a1");
  });

  it("passes filters as JSON in a GET, as CKAN reads them, and never sends the token", async () => {
    const r = await call("data_gov_au_datastore_search", {
      resource_id: "6a7b8c9d-0000-4000-8000-00000000c4a1",
      filters: { State: "VIC" },
    });
    expect(r.content[0]!.text).toContain("total matching: 2");
    expect(r.content[0]!.text).not.toContain("Beta Fund");
    const asked = (await requests()).filter((q) => q.path.startsWith("/data/api/"));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((q) => q.method === "GET" && q.authorization === null)).toBe(true);
  });

  it("needs a resource ID there, since the ACNC default is data.gov.au's", async () => {
    const r = await call("data_gov_au_datastore_fields", {});
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("resource_id is required");
  });

  it("takes the portal in the path too", async () => {
    const res = await worker().fetch(
      new Request(`https://worker.example/${base}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "data_gov_au_package_search", arguments: { q: "trusts" } },
        }),
      }),
    );
    expect(await res.text()).toContain("Register of trusts");
  });
});
