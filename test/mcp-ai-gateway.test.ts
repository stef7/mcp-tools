/**
 * mcp-ai-gateway. Cloudflare's API is not called; what is worth pinning down is the grouping and
 * the summary line, and that a missing token says so instead of throwing.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import Worker, { format, group, type Row } from "../workers/mcp-ai-gateway/src/index";

const ROWS: Row[] = [
  {
    count: 2,
    sum: { cost: 1.5, uncachedTokensIn: 20000, uncachedTokensOut: 4000 },
    dimensions: { date: "2026-12-01", model: "anthropic/claude-opus-5.5", gateway: "default" },
  },
  {
    count: 5,
    sum: { cost: 0.1, uncachedTokensIn: 50000, uncachedTokensOut: 1000 },
    dimensions: { date: "2026-12-01", model: "anthropic/claude-haiku-4.5", gateway: "default" },
  },
  {
    count: 1,
    sum: { cost: 2, uncachedTokensIn: 1500000, uncachedTokensOut: 900 },
    dimensions: { date: "2026-12-02", model: "anthropic/claude-opus-5.5", gateway: "default" },
  },
];

describe("group", () => {
  it("sums by model, biggest cost first", () => {
    const g = group(ROWS, "model");
    expect(g.map((r) => r.key)).toEqual([
      "anthropic/claude-opus-5.5",
      "anthropic/claude-haiku-4.5",
    ]);
    expect(g[0]).toMatchObject({ calls: 3, cost: 3.5, tin: 1520000 });
  });

  it("sums by day in date order", () => {
    expect(group(ROWS, "day").map((r) => [r.key, r.calls])).toEqual([
      ["2026-12-01", 7],
      ["2026-12-02", 1],
    ]);
  });
});

describe("format", () => {
  it("leads with the total and a daily average", () => {
    const out = format(ROWS, "model", "2026-12-01", "2026-12-02");
    expect(out.split("\n")[0]).toBe(
      "AI Gateway spend 2026-12-01 to 2026-12-02: $3.60 across 8 calls (about $1.80 a day)",
    );
    expect(out).toContain("$3.50  anthropic/claude-opus-5.5  (3 calls, 1.5M in / 5k out)");
  });

  it("says when nothing was logged", () => {
    expect(format([], "model", "2026-12-01", "2026-12-02")).toBe(
      "No AI Gateway calls logged from 2026-12-01 to 2026-12-02.",
    );
  });
});

describe("worker", () => {
  it("lists one read-only tool, ai_gateway_spend", async () => {
    const tools = (await new Worker(createExecutionContext(), env).tools({})) as {
      name: string;
      annotations: Record<string, boolean>;
    }[];
    expect(tools.map((t) => t.name)).toEqual(["ai_gateway_spend"]);
    expect(tools[0]!.annotations.readOnlyHint).toBe(true);
  });

  it("explains a missing token rather than throwing", async () => {
    const r = (await new Worker(createExecutionContext(), env).call(
      "ai_gateway_spend",
      {},
      {},
    )) as { content: { text: string }[] };
    expect(r.content[0]!.text).toMatch(/CF_API_TOKEN and CF_ACCOUNT_ID must both be set/);
  });
});
