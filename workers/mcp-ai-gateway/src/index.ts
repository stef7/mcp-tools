/**
 * mcp-ai-gateway — what model calls through Cloudflare AI Gateway are costing you.
 *
 *   ai_gateway_spend   cost, calls and tokens over a window, by model, day or gateway
 *
 * Read-only. The figures are the gateway's own cost estimates (what it logged for each call it
 * passed on), not the provider's bill: Anthropic's Cost API needs an organisation account and an
 * Admin key, which an individual account cannot have. Needs CF_API_TOKEN and CF_ACCOUNT_ID; see
 * secrets.d.ts.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, tool } from "../../../core/mcp";

const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

export type Row = {
  count?: number;
  sum?: { cost?: number; uncachedTokensIn?: number; uncachedTokensOut?: number };
  dimensions?: { date?: string; model?: string; gateway?: string };
};
type Body = {
  data?: { viewer?: { accounts?: { aiGatewayRequestsAdaptiveGroups?: Row[] }[] } };
  errors?: { message?: string }[] | null;
};

export type By = "model" | "day" | "gateway";

const QUERY = `query($a: String!, $s: Date!, $e: Date!) {
  viewer { accounts(filter: { accountTag: $a }) {
    aiGatewayRequestsAdaptiveGroups(limit: 10000, filter: { date_geq: $s, date_leq: $e }) {
      count
      sum { cost uncachedTokensIn uncachedTokensOut }
      dimensions { date model gateway }
    }
  } }
}`;

const notSet =
  "CF_API_TOKEN and CF_ACCOUNT_ID must both be set on this worker (Settings -> Variables and " +
  "Secrets). The token needs Account Analytics Read on the account whose gateway you want.";

const money = (n: number) => `$${n.toFixed(2)}`;
const tokens = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);

/** Rows summed under the chosen key, biggest cost first (days in date order). */
export const group = (rows: Row[], by: By) => {
  const acc = new Map<string, { calls: number; cost: number; tin: number; tout: number }>();
  for (const r of rows) {
    const d = r.dimensions ?? {};
    const key = (by === "day" ? d.date : by === "gateway" ? d.gateway : d.model) || "unknown";
    const a = acc.get(key) ?? { calls: 0, cost: 0, tin: 0, tout: 0 };
    a.calls += r.count ?? 0;
    a.cost += r.sum?.cost ?? 0;
    a.tin += r.sum?.uncachedTokensIn ?? 0;
    a.tout += r.sum?.uncachedTokensOut ?? 0;
    acc.set(key, a);
  }
  const out = [...acc.entries()].map(([key, a]) => ({ key, ...a }));
  return by === "day"
    ? out.sort((x, y) => x.key.localeCompare(y.key))
    : out.sort((x, y) => y.cost - x.cost);
};

export const format = (rows: Row[], by: By, from: string, to: string) => {
  const g = group(rows, by);
  const total = g.reduce((s, r) => s + r.cost, 0);
  const calls = g.reduce((s, r) => s + r.calls, 0);
  if (!calls) return `No AI Gateway calls logged from ${from} to ${to}.`;
  const days = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1);
  const lines = g.map(
    (r) =>
      `  ${money(r.cost).padStart(9)}  ${r.key}  (${r.calls} call${r.calls === 1 ? "" : "s"}, ` +
      `${tokens(r.tin)} in / ${tokens(r.tout)} out)`,
  );
  return [
    `AI Gateway spend ${from} to ${to}: ${money(total)} across ${calls} calls ` +
      `(about ${money(total / days)} a day)`,
    "",
    `By ${by}:`,
    ...lines,
    "",
    "Gateway cost estimates, not the provider's invoice. Cached calls cost nothing and are " +
      "counted in calls only.",
  ].join("\n");
};

export default mcpWorker({
  ...cfg,
  prefix: "ai_gateway",
  version,
  info: () => ({
    title: "AI Gateway spend",
    description: "What model calls through Cloudflare AI Gateway cost, by model, day or gateway.",
    websiteUrl: "https://dash.cloudflare.com/?to=/:account/ai/ai-gateway",
    instructions:
      "ai_gateway_spend answers 'what is the AI analysis costing'. Figures are the gateway's " +
      "estimates; the provider's billing page is the final word.",
  }),
  tools: {
    spend: tool({
      description:
        "What model calls through Cloudflare AI Gateway cost over a window: total, daily " +
        "average, and a breakdown by model (default), by day, or by gateway, with call and " +
        "token counts. Use it to see what Watchdog's AI analysis is costing and which model " +
        "drives it. Read-only.",
      input: {
        type: "object",
        properties: {
          days: {
            type: "integer",
            default: 30,
            description: "How many days back from today (UTC) to cover, 1 to 90.",
          },
          by: {
            type: "string",
            enum: ["model", "day", "gateway"],
            default: "model",
            description: "How to break the total down.",
          },
        },
      },
      async run({ days = 30, by = "model" }, { env }) {
        if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return notSet;
        const n = Math.min(Math.max(Math.trunc(days), 1), 90);
        const to = new Date().toISOString().slice(0, 10);
        const from = new Date(Date.now() - (n - 1) * 86400000).toISOString().slice(0, 10);
        const res = await fetch(GRAPHQL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.CF_API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: QUERY,
            variables: { a: env.CF_ACCOUNT_ID, s: from, e: to },
          }),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`Cloudflare ${res.status}: ${text.slice(0, 300)}`);
        const body = JSON.parse(text) as Body;
        if (body.errors?.length)
          throw new Error(`Cloudflare GraphQL: ${body.errors.map((e) => e.message).join("; ")}`);
        const rows = body.data?.viewer?.accounts?.[0]?.aiGatewayRequestsAdaptiveGroups ?? [];
        return format(rows, by as By, from, to);
      },
    }),
  },
});
