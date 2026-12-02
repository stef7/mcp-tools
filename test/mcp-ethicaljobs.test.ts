/**
 * mcp-ethicaljobs, against trimmed copies of what ethicaljobs.com.au really sent (2 Dec 2026),
 * rebuilt in the shape the site's Next.js pages carry them. The site is never called: fetch is
 * stubbed per test.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import Worker from "../workers/mcp-ethicaljobs/src/index";
import {
  jobPath,
  melbDate,
  parseJob,
  parseSearch,
  resolve,
  searchPath,
  textRow,
} from "../workers/mcp-ethicaljobs/src/ej";

type Spec = { name: string; annotations: Record<string, boolean> };
type Out = { content: { text: string }[]; isError?: boolean };
const worker = () => new Worker(createExecutionContext(), env);
const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await worker().call(`ethicaljobs_${name}`, args)) as Out;
  return { ...r, json: () => JSON.parse(r.content[0]!.text) };
};

/** A page whose RSC payload is `rows`, pushed in two pieces as the site does. */
const page = (rows: string) => {
  const cut = Math.floor(rows.length / 2);
  return (
    "<html><head><title>x</title></head><body>" +
    [rows.slice(0, cut), rows.slice(cut)]
      .map((r) => `<script>self.__next_f.push([1,${JSON.stringify(r)}])</script>`)
      .join("") +
    "</body></html>"
  );
};

const SAVE = {
  id: 581668,
  title: "Full Stack Data Engineer",
  slug: "SaveTheChildren/full-stack-data-engineer-2",
  organisationName: "Save The Children",
  summary: "At Save the Children Australia, we’re using data to change lives.",
  expiresAt: "2026-12-07T06:00:00.000Z",
  isExpirationHidden: false,
  isFeatured: false,
  locations: [{ name: "Melbourne", locality: "Melbourne" }],
  applyMethod: "button",
  applyButton: "https://www.aptrack.co/uap/AAACwwAP84kAAQy7/",
};
const VLA = {
  ...SAVE,
  id: 581744,
  title: "AI Solutions Specialist",
  slug: "VLA/ai-solutions-specialist",
  organisationName: "Victoria Legal Aid",
  expiresAt: "2026-12-03T12:59:00.000Z",
  locations: [{ name: "Melbourne", locality: "CBD & Inner Suburbs Melbourne" }],
  applyMethod: "email",
  applyButton: null,
};
const searchRows = (jobs: unknown[], total: number) =>
  `7d:[34]\n9:["$","$L1b",null,${JSON.stringify({
    jobs,
    params: { locations: [1], categories: [34] },
    total,
    title: "Information Technology & Digital Jobs in Melbourne",
    taxonomies: { categories: "$1c" },
  })}]\n`;

const DESC =
  "<p>We’re looking for a <strong>Full Stack Data Engineer</strong>.</p><p>Apply now.</p>";
const jobRows =
  `1d:T${new TextEncoder().encode(DESC).length.toString(16)},${DESC}` +
  `1e:{"id":1,"title":"Melbourne","slug":"VIC"}\n` +
  `9:[["$","$L1c",null,${JSON.stringify({
    job: {
      id: 581668,
      title: "Full Stack Data Engineer",
      slug: "SaveTheChildren/full-stack-data-engineer-2",
      status: "APPROVED",
      summary: "At Save the Children Australia, we’re using data to change lives.",
      description: "$1d",
      applyButton: null,
      applyMethod: "button",
      isExpirationHidden: false,
      isExpired: false,
      expiresAt: "2026-12-07T06:00:00.000Z",
      approvedAt: "2026-11-24T06:10:30.000Z",
      salary: { displayText: "", minRange: 0, maxRange: 0, payScheduleType: "NOT_APPLICABLE" },
      organisation: { id: 4810, name: "Save The Children" },
      location: { id: 1, title: "Melbourne", slug: "VIC" },
      locality: { name: "Melbourne" },
      locations: [{ location: "$1e" }],
      categories: [{ id: 34, title: "Information Technology & Digital" }],
      sectors: [{ id: 4, title: "Not For Profit (NFP)" }],
      workTypes: [{ id: 3, title: "Full Time" }],
      workplaces: [],
    },
  })}]]\n`;

afterEach(() => vi.unstubAllGlobals());

describe("the tool list", () => {
  it("carries the worker's prefix and only reads", async () => {
    const specs = (await worker().tools({})) as Spec[];
    expect(specs.map((t) => t.name)).toEqual([
      "ethicaljobs_search",
      "ethicaljobs_get_job",
      "ethicaljobs_filters",
      "ethicaljobs_suggest",
    ]);
    expect(specs.every((t) => t.annotations.readOnlyHint)).toBe(true);
  });
});

describe("filters", () => {
  it("takes ids, slugs or unambiguous parts of names", () => {
    expect(resolve("categories", 34)).toBe(34);
    expect(resolve("categories", "Information Technology")).toBe(34);
    expect(resolve("locations", "melbourne")).toBe(1);
    expect(resolve("work_types", "contract")).toBe(2);
    expect(resolve("workplaces", "Remote")).toBe(1);
    expect(() => resolve("work_types", "time")).toThrow(/Full Time \(3\), Part Time \(5\)/);
    expect(() => resolve("categories", 9999)).toThrow(/No categories id/);
  });

  it("builds the query string the site's own search builds", () => {
    expect(searchPath({})).toBe("/jobs");
    expect(
      searchPath(
        { keywords: "web dev", categories: [34], locations: ["Melbourne"], work_types: [2, 3] },
        2,
      ),
    ).toBe("/jobs?keywords=web%20dev&categories=34&locations=1&workTypes=2,3&page=2");
  });
});

describe("parsing", () => {
  it("reads the job list and total out of a search page", () => {
    const r = parseSearch(page(searchRows([SAVE, VLA], 18)));
    expect(r.total).toBe(18);
    expect(r.jobs[0]).toEqual({
      id: 581668,
      source_id: "ethicaljobs:/members/savethechildren/full-stack-data-engineer-2",
      url: "https://www.ethicaljobs.com.au/members/savethechildren/full-stack-data-engineer-2",
      title: "Full Stack Data Engineer",
      employer: "Save The Children",
      summary: SAVE.summary,
      closes: "2026-12-07",
      locations: ["Melbourne"],
      apply: SAVE.applyButton,
    });
    // 12:59 UTC on 3 Dec is 11:59 pm on 3 Dec in Melbourne.
    expect(r.jobs[1]!.closes).toBe("2026-12-03");
    expect(r.jobs[1]!.locations).toEqual(["Melbourne (CBD & Inner Suburbs Melbourne)"]);
    expect(r.jobs[1]!.apply).toBe("by email (see the ad)");
  });

  it("knows an empty search from a page it cannot read", () => {
    expect(parseSearch("<h1>We found 0 Ethical Jobs</h1>").jobs).toEqual([]);
    expect(() => parseSearch("<html></html>")).toThrow(/site may have changed/);
  });

  it("reads a job page, description row included", () => {
    const j = parseJob(page(jobRows), "/members/savethechildren/full-stack-data-engineer-2");
    expect(j).toMatchObject({
      id: 581668,
      title: "Full Stack Data Engineer",
      employer: "Save The Children",
      posted: "2026-11-24",
      closes: "2026-12-07",
      expired: false,
      salary: null,
      location: "Melbourne",
      work_types: ["Full Time"],
      categories: ["Information Technology & Digital"],
      sectors: ["Not For Profit (NFP)"],
      apply: "on ethicaljobs.com.au",
    });
    expect(j!.description).toContain("Full Stack Data Engineer");
    expect(j!.description).not.toContain("<strong>");
  });

  it("measures text rows in bytes, not characters", () => {
    const t = "café ’quoted’";
    const rows = `5:T${new TextEncoder().encode(t).length.toString(16)},${t}6:["more"]`;
    expect(textRow(rows, "$5")).toBe(t);
  });

  it("accepts a job as URL, path, org/slug or source id", () => {
    const want = "/members/apnic/software-engineer-2";
    expect(
      jobPath("https://www.ethicaljobs.com.au/members/apnic/software-engineer-2?keywords=x"),
    ).toBe(want);
    expect(jobPath("ethicaljobs:/members/apnic/software-engineer-2")).toBe(want);
    expect(jobPath("apnic/software-engineer-2")).toBe(want);
    expect(() => jobPath("software-engineer-2")).toThrow(/No job/);
  });

  it("gives Melbourne dates", () => {
    expect(melbDate("2026-12-07T06:00:00.000Z")).toBe("2026-12-07");
    expect(melbDate(null)).toBeNull();
  });
});

describe("search", () => {
  it("reads every page with all_pages and drops jobs already seen", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (u: string) => {
      asked.push(u);
      const p = new URL(u).searchParams.get("page");
      return new Response(page(searchRows(p === "2" ? [VLA] : [SAVE], 31)));
    });
    const r = (
      await call("search", {
        categories: ["Information Technology"],
        locations: [1],
        all_pages: true,
        exclude_source_ids: ["ethicaljobs:/members/vla/ai-solutions-specialist"],
      })
    ).json();
    expect(asked).toEqual([
      "https://www.ethicaljobs.com.au/jobs?categories=34&locations=1",
      "https://www.ethicaljobs.com.au/jobs?categories=34&locations=1&page=2",
    ]);
    expect(r.total).toBe(31);
    expect(r.excluded).toBe(1);
    expect(r.jobs.map((j: { id: number }) => j.id)).toEqual([581668]);
  });

  it("says plainly when the site refuses", async () => {
    vi.stubGlobal("fetch", async () => new Response("no", { status: 503 }));
    const r = await call("search", { keywords: "react" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("503");
  });
});

describe("get_job", () => {
  it("returns an error object for a job that has gone", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const r = (await call("get_job", { job: "apnic/gone" })).json();
    expect(r.error).toContain("taken down");
  });
});
