/**
 * mcp-ghost — Ghost publications, including the paid posts you subscribe to.
 *
 *   ghost_search_posts    filter by tag, author, date or visibility
 *   ghost_get_post        one post; a gated one comes back as its excerpt
 *   ghost_list_tags       tags with post counts, to find slugs for search_posts
 *   ghost_list_authors    authors with bios and post counts
 *
 * Nobody signs in here, and nothing is stored. The one way to a gated post's body is a member
 * session an entry of GHOST_SITES may carry (`cookie` and `cookie_sig`), which applies to
 * everybody on the connector.
 *
 *   POST /?site=https://www.lamestream.com.au   tools drop the `site` argument
 *   POST /                                      tools take `site` on every call
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, tool, type Ctx, type JSONSchema, type Tools } from "../../../core/mcp";
import {
  buildFilter,
  contentApi,
  formatAuthors,
  formatPost,
  formatTags,
  fullPostText,
  markdownish,
  type Session,
  type Author,
  type Post,
  type Site,
  type Tag,
} from "./ghost";

const SITE = {
  type: "string",
  description: 'Ghost site base URL, e.g. "https://www.lamestream.com.au".',
} as const;

type Entry = { key?: string; cookie?: string; cookie_sig?: string };
/** Spelled out rather than left as JSONSchema, so `run` still gets an indexable args object. */
type ObjSchema = { type: "object"; properties: Record<string, JSONSchema>; required: string[] };

/** GHOST_SITES arrives already parsed when the dashboard variable is typed JSON. */
const readSites = (v: unknown): Record<string, Entry> => {
  if (v && typeof v === "object") return v as Record<string, Entry>;
  if (typeof v !== "string") return {};
  try {
    return JSON.parse(v);
  } catch {
    return {};
  }
};

const entryFor = (host: string, env: Env) => readSites(env.GHOST_SITES)[host];

/** A site needs only its public Content API key. */
const siteFrom = (raw: string, env: Env): Site => {
  const url = (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).replace(/\/+$/, "");
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`Invalid site URL: ${raw}`);
  }
  const key = entryFor(host, env)?.key ?? env.GHOST_CONTENT_KEY;
  if (!key)
    throw new Error(
      `No Content API key for ${host}. Add it to the GHOST_SITES variable as ` +
        `{"${host}": {"key": "..."}}. Ghost calls the content key safe to expose, so it can be ` +
        "a plain variable rather than a secret.",
    );
  return { url, host, key };
};

/** The member session GHOST_SITES carries for this site, if it carries one. */
const sessionFor = (site: Site, env: Env): Session | null => {
  const shared = entryFor(site.host, env);
  return shared?.cookie && shared.cookie_sig
    ? { cookie: shared.cookie, sig: shared.cookie_sig }
    : null;
};

const sitesOf = (c: Ctx) => c.params.get("site") ?? c.params.get("ghost");

export default mcpWorker({
  ...cfg,
  version,
  info: () => ({
    title: "Ghost",
    description: "Read Ghost publications.",
    instructions:
      "The Content API returns an empty body for members-only and paid posts, so those come " +
      "back as an excerpt and there is no signing in here. Ghost has no full-text search — use " +
      "list_tags, then search_posts with a tag.",
  }),
  tools: (c: Ctx): Tools => {
    const fixed = sitesOf(c);
    // With the site fixed in the connector URL, every tool drops its `site` argument.
    const withSite = (props: Record<string, JSONSchema>, required: string[] = []): ObjSchema =>
      fixed
        ? { type: "object", properties: props, required }
        : { type: "object", properties: { site: SITE, ...props }, required: ["site", ...required] };
    const resolve = (args: Record<string, unknown>) =>
      siteFrom(String(fixed ?? args["site"] ?? ""), c.env);

    return {
      search_posts: tool({
        description:
          "Search Ghost posts by tag, author, date range or visibility. Ghost's Content API has " +
          "no full-text search, so filter by tag or author — call list_tags first to see what " +
          "there is. Returns titles, excerpts, dates, authors, tags and URLs. Works on any " +
          "Ghost publication: Lamestream, ETTE Media, Boiling Cold, Red Flag, The Betoota " +
          "Advocate, 404 Media, and many Australian regional papers.",
        input: withSite({
          tag: { type: "string", description: "Tag slug. list_tags has them." },
          author: { type: "string", description: 'Author slug, e.g. "osman".' },
          visibility: {
            type: "string",
            enum: ["public", "members", "paid"],
            description: "Filter by access level.",
          },
          date_from: {
            type: "string",
            description: 'ISO date; posts on or after, e.g. "2025-01-01".',
          },
          date_to: { type: "string", description: "ISO date; posts on or before." },
          filter: {
            type: "string",
            description:
              "Raw Ghost NQL, appended to the arguments above. See " +
              "https://ghost.org/docs/content-api/#filtering",
          },
          limit: { type: "integer", default: 15, description: "Per page, max 200." },
          page: { type: "integer", default: 1, description: "Page number." },
          order: { type: "string", default: "published_at desc", description: "Sort order." },
        }),
        async run(args) {
          const site = resolve(args);
          const limit = Math.min(Number(args["limit"]) || 15, 200);
          const page = Number(args["page"]) || 1;
          const data = await contentApi(site, "posts", {
            limit,
            page,
            order: args["order"] ?? "published_at desc",
            filter: buildFilter(args) || undefined,
            include: "tags,authors",
            fields: "id,slug,title,url,published_at,visibility,excerpt,html",
          });
          const posts = (data["posts"] ?? []) as Post[];
          if (!posts.length) return "No posts found matching those filters.";
          const meta = (data["meta"] as { pagination?: { total?: number; pages?: number } })
            ?.pagination;
          const total = meta?.total ?? posts.length;
          const pages = meta?.pages ?? 1;
          const body = posts.map((p, i) => `${(page - 1) * limit + i + 1}. ${formatPost(p)}`);
          const more = page < pages ? ["", `Call again with page=${page + 1} for more.`] : [];
          return [
            `Found ${total} post${total === 1 ? "" : "s"} (page ${page} of ${pages}):`,
            "",
            ...body,
            ...more,
          ].join("\n");
        },
      }),

      get_post: tool({
        description:
          "Read one post by slug or ID, in full. A members-only or paid post comes back as its " +
          "excerpt, because Ghost's Content API never serves gated content and there is no " +
          "signing in here.",
        input: withSite({
          slug: { type: "string", description: "Post slug from its URL. Preferred over id." },
          id: { type: "string", description: "Ghost post ID." },
        }),
        async run(args) {
          const site = resolve(args);
          const slug = args["slug"] as string | undefined;
          const id = args["id"] as string | undefined;
          if (!slug && !id) return "Provide either slug or id.";
          const data = await contentApi(site, slug ? `posts/slug/${slug}` : `posts/${id}`, {
            include: "tags,authors",
            fields: "id,slug,title,url,published_at,visibility,excerpt,html,plaintext",
          });
          const post = ((data["posts"] ?? []) as Post[])[0];
          if (!post) return "Post not found.";

          const session = sessionFor(site, c.env);
          const full = post.url ? await fullPostText(post.url, session) : undefined;
          // Reading one post means the whole thing: fall back to the API's body before the
          // excerpt, which is all `search_posts` wants.
          const body = full ?? (post.html ? markdownish(post.html) : undefined);
          if (body) return formatPost(post, body);
          if (post.visibility && post.visibility !== "public") {
            const why = session
              ? "This post is gated, and the member session in GHOST_SITES for this site did " +
                "not return the body: it has probably lapsed."
              : "This post is gated, so only its excerpt is available here.";
            return `${formatPost(post)}\n\n[${why}]`;
          }
          return formatPost(post);
        },
      }),

      list_tags: tool({
        description:
          "List the site's tags with post counts. Ghost has no full-text search, so this is how " +
          "you find something to filter search_posts by.",
        input: withSite({
          limit: { type: "integer", default: 50, description: "Max tags, up to 200." },
        }),
        async run(args) {
          const data = await contentApi(resolve(args), "tags", {
            limit: Math.min(Number(args["limit"]) || 50, 200),
            order: "count.posts desc",
            include: "count.posts",
          });
          return formatTags((data["tags"] ?? []) as Tag[]);
        },
      }),

      list_authors: tool({
        description: "List the site's authors, with bios and post counts.",
        input: withSite({}),
        async run(args) {
          const data = await contentApi(resolve(args), "authors", {
            limit: 50,
            include: "count.posts",
          });
          return formatAuthors((data["authors"] ?? []) as Author[]);
        },
      }),
    };
  },
});
