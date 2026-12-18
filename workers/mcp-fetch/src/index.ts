/**
 * mcp-fetch — fetch one URL, in the format you ask for, and remember it.
 *
 * No crawling, no sitemaps, no following attachments, no guessing what a page "really" wants:
 * you name a URL and a format, you get that URL in that format. Everything fetched is kept, so
 * `search` can look across whatever you have fetched before without going back to the network.
 *
 * Every download goes out through core/egress.ts — by default the smart route (plain, then
 * Apify's Unblocker, then the shelvick Actor), then Cloudflare itself as the fallback; `via` picks the routes and their order — and
 * `egress` offers the same to other workers.
 *
 * Storage (unchanged from the previous version, so existing cached documents still work):
 *   KV  raw:<url>   the original bytes, forever — re-formatting never re-downloads
 *   D1  docs        one row per URL: the extracted text and where it came from
 *   D1  docs_fts    FTS5 index over docs.text, for ranked search
 */
import { base64, pdfImages } from "../../../core/pdf-images";
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, tool, type Ctx } from "../../../core/mcp";
import {
  BROWSER_UA as UA,
  fragmentSelector,
  selectHtml,
  stripHtml,
  withBase,
} from "../../../core/web";
import { egress, parseVia, ROUTES, type Via } from "../../../core/egress";

const FORMATS = ["auto", "markdown", "text", "raw", "images"] as const;
type Format = (typeof FORMATS)[number];

/** Kept byte-for-byte from the previous version so no migration is needed. */
const DDL = `
CREATE TABLE IF NOT EXISTS docs (
  url TEXT PRIMARY KEY CHECK (url LIKE 'http%'),
  kind TEXT NOT NULL CHECK (kind IN ('docx','pdf','html','sitemap','other')),
  content_type TEXT CHECK (content_type IS NULL OR
    (content_type = lower(content_type) AND instr(content_type,';') = 0)),
  source TEXT CHECK (source IS NULL OR source LIKE 'http%'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ok','error')),
  error TEXT, title TEXT,
  published_at TEXT CHECK (published_at IS NULL OR
    published_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
  text TEXT, bytes_len INTEGER CHECK (bytes_len IS NULL OR bytes_len >= 0),
  meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json)),
  fetched_at INTEGER CHECK (fetched_at IS NULL OR fetched_at >= 0),
  updated_at INTEGER CHECK (updated_at IS NULL OR updated_at >= 0)
);
CREATE INDEX IF NOT EXISTS docs_kind ON docs(kind);
CREATE INDEX IF NOT EXISTS docs_status ON docs(status);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts
  USING fts5(url UNINDEXED, text, tokenize = 'unicode61');
`;

let ready = false;
const ensureSchema = async (env: Env) => {
  if (ready) return;
  await env.DB.exec(DDL.replace(/\n\s*/g, " ").replace(/; /g, ";\n").trim());
  ready = true;
};

// ─── Pictures ──────────────────────────────────────────────────────────────────────────────────

/** Image types a model can be shown as they are. */
const SHOWABLE = ["image/jpeg", "image/png", "image/gif", "image/webp"];
/** Larger than this, a model will not take an image. */
const IMAGE_MAX = 5 * 1024 * 1024;
/** What one answer carries at most, so a long scan does not swamp the reply. */
const IMAGES_BUDGET = 8 * 1024 * 1024;

/**
 * A scanned PDF's page images, or an image file itself, as image content: the pages a model
 * reads by eye when there is no text layer. `from` is 1-based; `max` caps how many come back.
 */
const asImages = async (
  bytes: Uint8Array,
  ct: string | null,
  kind: string,
  url: string,
  from: number,
  max: number,
) => {
  if (ct && SHOWABLE.includes(ct)) {
    if (bytes.length > IMAGE_MAX)
      return {
        content: [{ type: "text" as const, text: `${url} is an image over 5 MB.` }],
        isError: true,
      };
    return {
      content: [
        { type: "text" as const, text: `${url} (${ct}, ${bytes.length} bytes)` },
        { type: "image" as const, data: base64(bytes), mimeType: ct },
      ],
    };
  }
  if (kind !== "pdf")
    return {
      content: [
        {
          type: "text" as const,
          text: `format "images" is for PDFs and image files; ${url} is ${ct ?? kind}.`,
        },
      ],
      isError: true,
    };
  const got = await pdfImages(bytes);
  const chosen = got.images.slice(Math.max(from, 1) - 1);
  const content: (
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  )[] = [];
  const notes: string[] = [];
  let used = 0;
  let shown = 0;
  let last = 0;
  for (const img of chosen) {
    if (shown >= max) break;
    if (img.data.length > IMAGE_MAX) {
      notes.push(`image ${img.index}: over 5 MB (${img.width}×${img.height}), left out`);
      continue;
    }
    if (used + img.data.length > IMAGES_BUDGET && shown > 0) break;
    content.push({ type: "image", data: base64(img.data), mimeType: img.mimeType });
    used += img.data.length;
    shown += 1;
    last = img.index;
  }
  const remaining = got.images.filter((i) => i.index > last).length;
  const head = [
    `${url}: ${got.found} embedded image(s), ${got.images.length} usable; ` +
      (shown
        ? `showing ${shown}, ending at image ${last}, in stored order (for a scan, page order).`
        : "none shown."),
    ...(remaining && shown
      ? [
          `${remaining} more: ask again with from_image ${got.images.findIndex((i) => i.index > last) + 1}.`,
        ]
      : []),
    ...got.skipped,
    ...notes,
    ...(got.found === 0
      ? [
          "No embedded images: this PDF draws its pages as text and shapes, so read it with format auto.",
        ]
      : []),
  ].join("\n");
  return {
    content: [{ type: "text" as const, text: head }, ...content],
    ...(shown ? {} : { isError: true }),
  };
};

// ─── Fetching ──────────────────────────────────────────────────────────────────────────────────
const basename = (u: string) => {
  const last = u.split("?")[0]?.split("/").pop() ?? u;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
};
const normCt = (ct: string | null) => ct?.split(";")[0]?.trim().toLowerCase() ?? null;

/** What the bytes are, from the content type first and the extension only as a fallback. */
const kindOf = (url: string, ct: string | null) => {
  if (ct?.includes("pdf")) return "pdf";
  if (ct?.includes("wordprocessingml") || ct?.includes("msword")) return "docx";
  if (ct?.includes("html")) return "html";
  const ext = basename(url).toLowerCase();
  if (ext.endsWith(".pdf")) return "pdf";
  if (ext.endsWith(".docx")) return "docx";
  if (ext.endsWith(".html") || ext.endsWith(".htm")) return "html";
  return "other";
};
const isBinary = (kind: string) => kind === "pdf" || kind === "docx";

const browserHeaders = (url: string) => ({
  "User-Agent": UA,
  Accept: "*/*",
  Referer: new URL(url).origin + "/",
});

/** A KV key: KV keys stop at 512 bytes, so a longer one is named by its hash, and two never meet. */
const kvKey = async (prefix: string, text: string) => {
  if (prefix.length + text.length <= 480) return prefix + text;
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `${prefix}#${[...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
};

/** How long a URL that no route got any answer from is left alone: a week, in seconds. */
const SILENT_URL_FOR = 7 * 86400;
/** How long a site whose front page got no answer either is left alone: a day, as sites come back. */
const SILENT_SITE_FOR = 86400;
type Silence = { at: number; error: string };
/** One key per route list: what is silent to plain may still answer the Unblocker. */
const routesOf = (via?: Via) => (parseVia(via) ?? ["smart"]).join(",");
const silentUrlKey = (url: string, via?: Via) => kvKey("silent:", `${routesOf(via)}|${url}`);
const silentSiteKey = (url: string, via?: Via) =>
  kvKey("silent-site:", `${routesOf(via)}|${new URL(url).host}`);
const remember = async (env: Env, key: string, error: string, ttl: number) =>
  env.CACHE.put(key, "", {
    expirationTtl: ttl,
    metadata: { at: Date.now(), error: error.slice(0, 500) } satisfies Silence,
  });

/** Why `url` is being left alone without asking, if it is. */
const silenceFor = async (env: Env, url: string, via?: Via) => {
  const when = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const site = await env.CACHE.getWithMetadata<Silence>(await silentSiteKey(url, via));
  if (site.metadata)
    return (
      `Skipped, not asked: neither this page nor ${new URL(url).host}'s front page got any ` +
      `answer at ${when(site.metadata.at)}, so the site is left alone for a day. Then: ` +
      `${site.metadata.error} Pass force: true to try now.`
    );
  const page = await env.CACHE.getWithMetadata<Silence>(await silentUrlKey(url, via));
  if (page.metadata)
    return (
      `Skipped, not asked: this URL got no answer at ${when(page.metadata.at)}, so it is ` +
      `left alone for a week. Then: ${page.metadata.error} ` +
      `Pass force: true to try now.`
    );
  return null;
};

/**
 * Remembers a URL nothing answered for a week, and asks the site's front page, after the answer
 * has gone back, whether the whole site is silent; if it is, the site is left alone for a day.
 */
const rememberSilence = async (
  env: Env,
  url: string,
  via: Via | undefined,
  error: string,
  later: (p: Promise<unknown>) => void,
) => {
  const front = new URL("/", url).href;
  if (url === front) return remember(env, await silentSiteKey(url, via), error, SILENT_SITE_FOR);
  await remember(env, await silentUrlKey(url, via), error, SILENT_URL_FOR);
  later(
    egress(env, front, { headers: browserHeaders(front), ...(via && { via }) }).then(
      async (got) => void (await got.response.body?.cancel()),
      async (e: Error) =>
        remember(env, await silentSiteKey(url, via), `${error} ${e.message}`, SILENT_SITE_FOR),
    ),
  );
};

const download = async (
  env: Env,
  url: string,
  via?: Via,
  later: (p: Promise<unknown>) => void = () => {},
) => {
  const got = await egress(env, url, { headers: browserHeaders(url), ...(via && { via }) }).catch(
    async (e: Error) => {
      // egress throws only when nothing answered at all; a refusal comes back as a response.
      await rememberSilence(env, url, via, e.message, later);
      throw e;
    },
  );
  const res = got.response;
  const route = got.skipped.length ? `${got.via} (${got.skipped.join("; ")})` : got.via;
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url} via ${route}`);
  return {
    bytes: new Uint8Array(await res.arrayBuffer()),
    ct: normCt(res.headers.get("content-type")),
    route,
  };
};

/**
 * Original bytes, from KV unless `force` says to go back to the origin, or `maxAge` (seconds)
 * says the cached copy is too old. A copy cached before downloads were dated counts as too old.
 */
const bytesFor = async (
  env: Env,
  url: string,
  force: boolean,
  via?: Via,
  maxAge?: number,
  later?: (p: Promise<unknown>) => void,
) => {
  if (!force) {
    const at = maxAge === undefined ? null : Number(await env.CACHE.get(`at:${url}`));
    const fresh = maxAge === undefined || (!!at && Date.now() - at <= maxAge * 1000);
    const hit = fresh ? await env.CACHE.get(`raw:${url}`, "arrayBuffer") : null;
    const ct = hit ? await env.CACHE.get(`ct:${url}`) : null;
    if (hit) return { bytes: new Uint8Array(hit), ct, cached: true, route: "cache" };
    const silent = await silenceFor(env, url, via);
    if (silent) throw new Error(silent);
  }
  const { bytes, ct, route } = await download(env, url, via, later);
  // A forced try that got through ends the silence it was asked past.
  if (force)
    await Promise.all([
      env.CACHE.delete(await silentUrlKey(url, via)),
      env.CACHE.delete(await silentSiteKey(url, via)),
    ]);
  await env.CACHE.put(`raw:${url}`, bytes);
  await env.CACHE.put(`at:${url}`, String(Date.now()));
  if (ct) await env.CACHE.put(`ct:${url}`, ct);
  return { bytes, ct, cached: false, route };
};

// ─── Formatting ───────────────────────────────────────────────────────────────────────────────
/**
 * The converter decides what a file is from its name alone, and hands an HTML page named
 * `publications` or `index.php` back unconverted. So an HTML page is always named .html, and a
 * PDF or Word file with no extension at all gets the one its content type says.
 */
const nameFor = (url: string, kind: string) => {
  const base = basename(url) || "document";
  if (kind === "html") return /\.html$/i.test(base) ? base : base + ".html";
  if (isBinary(kind) && !/\.\w{2,5}$/.test(base)) return `${base}.${kind}`;
  return base;
};

const toMarkdown = async (env: Env, bytes: Uint8Array, url: string, kind: string) => {
  const name = nameFor(url, kind);
  const html = kind === "html";
  const body = html ? withBase(new TextDecoder().decode(bytes), url) : bytes;
  const out = await env.AI.toMarkdown(
    [
      {
        name,
        blob: new Blob([body as string | BufferSource], { type: "application/octet-stream" }),
      },
    ],
    // Left to itself the converter drops every <header> and <footer>, including an article's
    // own, which is where its headline and date usually are. Selecting the body keeps them.
    html ? { conversionOptions: { html: { cssSelector: "body" } } } : undefined,
  );
  const first = Array.isArray(out) ? out[0] : out;
  if (!first || first.format === "error") throw new Error(first?.error ?? "conversion failed");
  return first.data;
};

/** Turn the bytes into text the way the caller asked. Nothing here inspects the URL. */
const render = async (env: Env, bytes: Uint8Array, url: string, kind: string, format: Format) => {
  const decoded = () => new TextDecoder().decode(bytes);
  if (format === "raw") {
    if (isBinary(kind)) throw new Error(`${kind} is binary; ask for markdown or auto instead.`);
    return { text: decoded(), via: "raw" };
  }
  if (format === "markdown") {
    return { text: await toMarkdown(env, bytes, url, kind), via: "toMarkdown" };
  }
  if (format === "text") {
    if (isBinary(kind)) throw new Error(`${kind} is binary; ask for markdown or auto instead.`);
    return kind === "html"
      ? { text: stripHtml(decoded()), via: "html-strip" }
      : { text: decoded(), via: "plain" };
  }
  // auto: whatever reads best for this content type. HTML goes to markdown so its links
  // survive, falling back to stripped text rather than failing if the converter does.
  if (isBinary(kind)) return { text: await toMarkdown(env, bytes, url, kind), via: "toMarkdown" };
  if (kind === "html") {
    try {
      return { text: await toMarkdown(env, bytes, url, kind), via: "toMarkdown" };
    } catch (e) {
      return { text: stripHtml(decoded()), via: `html-strip (toMarkdown failed: ${String(e)})` };
    }
  }
  return { text: decoded(), via: "plain" };
};

/**
 * Cut an HTML page down to what `select` matches, before any format sees it, so markdown, text
 * and raw all get the same piece. With no `select`, the URL's #fragment picks the element with
 * that id. A fragment that names no element (an old `name=` anchor, a script route) leaves the
 * page whole, with a note saying so; a `select` that matches nothing is an error, since it was
 * asked for outright.
 */
const narrow = async (bytes: Uint8Array, url: string, kind: string, select?: string) => {
  const selector = select?.trim() || fragmentSelector(url);
  if (!selector) return { bytes };
  const explicit = Boolean(select?.trim());
  if (kind !== "html") {
    if (explicit) throw new Error(`select only applies to HTML; this is ${kind}.`);
    return { bytes }; // a PDF's #page=3 and the like
  }
  let parts: string[];
  try {
    parts = await selectHtml(new TextDecoder().decode(bytes), selector);
  } catch (e) {
    throw new Error(
      `select ${JSON.stringify(selector)} is not a selector HTMLRewriter accepts: ${e}`,
    );
  }
  if (!parts.length) {
    if (explicit) throw new Error(`Nothing on the page matches ${JSON.stringify(selector)}.`);
    return {
      bytes,
      selector,
      matches: 0,
      note: `(No element has the id in the URL's #fragment, so this is the whole page.)\n\n`,
    };
  }
  return { bytes: new TextEncoder().encode(parts.join("\n")), selector, matches: parts.length };
};

// ─── Storage ───────────────────────────────────────────────────────────────────────────────────
type Row = {
  url: string;
  kind: string;
  content_type: string | null;
  status: "ok" | "error";
  error?: string;
  text?: string;
  bytes_len?: number;
  meta_json?: string;
};

const store = async (env: Env, r: Row) => {
  const now = Math.floor(Date.now() / 1000);
  const upsert = env.DB.prepare(
    `INSERT INTO docs (url,kind,content_type,status,error,text,bytes_len,meta_json,
       fetched_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(url) DO UPDATE SET
       kind=excluded.kind,
       content_type=COALESCE(excluded.content_type,docs.content_type),
       status=excluded.status, error=excluded.error, text=excluded.text,
       bytes_len=COALESCE(excluded.bytes_len,docs.bytes_len),
       meta_json=excluded.meta_json,
       fetched_at=COALESCE(excluded.fetched_at,docs.fetched_at),
       updated_at=excluded.updated_at`,
  ).bind(
    r.url,
    r.kind,
    r.content_type ?? null,
    r.status,
    r.error ?? null,
    r.text ?? null,
    r.bytes_len ?? null,
    r.meta_json ?? null,
    r.status === "ok" ? now : null,
    now,
  );
  await env.DB.batch([
    upsert,
    env.DB.prepare(`DELETE FROM docs_fts WHERE url = ?`).bind(r.url),
    env.DB.prepare(
      `INSERT INTO docs_fts(url,text) SELECT url,text FROM docs WHERE url = ? AND text IS NOT NULL`,
    ).bind(r.url),
  ]);
};

/** Lines around each hit, so a match arrives with enough context to judge it. */
const grep = (text: string, q: string, ctx: number) => {
  if (ctx < 0) return [text];
  const lines = text.split("\n");
  const needle = q.toLowerCase();
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (!line.toLowerCase().includes(needle)) return;
    out.push(lines.slice(Math.max(0, i - ctx), i + ctx + 1).join("\n"));
  });
  return out;
};

const range = (prefix: string) => [prefix, prefix + "￿"] as const;

// ─── Tools ─────────────────────────────────────────────────────────────────────────────────────
const schema = async (c: Ctx) => {
  await ensureSchema(c.env);
  return c.env;
};

const Tools = mcpWorker({
  ...cfg,
  version,
  tools: {
    url: tool({
      description:
        "Fetch one URL and return its content. The original bytes are cached (until `force` or " +
        "`max_age` says otherwise), so asking " +
        "for a different format later never re-downloads. PDFs and Word documents are converted " +
        "with Workers AI. Nothing is followed, crawled or inferred: you get the URL you asked for.",
      input: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", description: "Absolute URL." },
          format: {
            type: "string",
            enum: [...FORMATS],
            description:
              "auto (default): markdown for HTML, PDF and Word, so links are kept; as-is for " +
              "anything else. markdown: always convert with Workers AI. text: plain text with " +
              "tags and links stripped, no conversion. raw: exactly what the server sent. images: " +
              "a PDF's embedded page images (a scan with no text layer), or an image file, " +
              "returned as images to look at.",
          },
          force: {
            type: "boolean",
            description:
              "Re-download instead of using the cached bytes, and ask again a URL that got no " +
              "answer at all (one is left alone for a week, and its whole site for a day when " +
              "the site's front page got none either). Default false.",
          },
          max_age: {
            type: "integer",
            description:
              "Re-download if the cached copy is older than this many seconds (604800 is a week). " +
              "Default: the cached copy is used however old it is.",
          },
          cache_only: {
            type: "boolean",
            description:
              "Never go to the network: answer from the cached copy, or say there is none. For " +
              "checking what is already cached without fetching it. Default false.",
          },
          from_image: {
            type: "integer",
            minimum: 1,
            description: "With format images: the first image to return, 1-based. Default 1.",
          },
          max_images: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description:
              "With format images: how many to return at most, default 4. Answers stop at about " +
              "8 MB of images whatever this says.",
          },
          select: {
            type: "string",
            description:
              "CSS selector: keep only the elements it matches, cut from the HTML before any " +
              "format is applied, e.g. `#incoming-51471` or `div.correspondence`. Without it, a " +
              "#fragment in `url` keeps just the element with that id, or the whole page if no " +
              "element has it. HTML only.",
          },
          via: {
            type: "array",
            items: { type: "string", enum: [...ROUTES] },
            description:
              "Routes to try, in order. The next is tried when one cannot connect or the site " +
              "answers 403, 429, 451 or 503 or with a challenge header; after the last, a plain " +
              "fetch from Cloudflare is the fallback, and its answer stands. `smart` (the " +
              "default): plain, then unblocker-proxy, then shelvick, all within 55 seconds. `plain`: " +
              "that same fetch, as a step of its own. `shelvick`: an Apify Actor that escalates to " +
              "a browser and then a stealth browser, $0.001-0.01 a page, about 5-40 seconds, web " +
              "pages only (not PDF or Word files). `epctex`: an Apify Server Actor, without " +
              "then with a browser, $0.0004-0.0008 a page, free when it fails, though its browser " +
              "can be slow. `unblocker-proxy`: Apify's Unblocker proxy, $0.0015 a request. " +
              "`tunnel`: an Australian home connection, only while that Mac is on. `browser`: the " +
              "same Mac's browser (Brave), for challenge pages and sign-ins, only for domains the " +
              'Mac allows. Default ["smart"].',
          },
        },
      },
      async run(
        { url, format, force, max_age, cache_only, via, select, from_image, max_images },
        c,
      ) {
        const env = await schema(c);
        const fmt: Format = FORMATS.includes(format as Format) ? (format as Format) : "auto";
        // The server never sees a #fragment, so every fragment of a page shares one download.
        const page = url.split("#")[0] ?? url;
        // Answered before anything is stored: a miss here is a question, not a failed fetch.
        if (cache_only && !(await env.CACHE.get(`raw:${page}`, "arrayBuffer")))
          return { content: [{ type: "text", text: `Not cached: ${page}` }], isError: true };
        try {
          const { bytes, ct, cached, route } = await bytesFor(
            env,
            page,
            force === true && !cache_only,
            via,
            cache_only ? undefined : (max_age ?? undefined),
            (p) => c.exec.waitUntil(p),
          );
          const kind = kindOf(page, ct ?? null);
          // Pictures go back as they are; nothing is stored as text for them.
          if (fmt === "images")
            return asImages(
              bytes,
              ct ?? null,
              kind,
              page,
              from_image ?? 1,
              Math.min(max_images ?? 4, 20),
            );
          const cut = await narrow(bytes, url, kind, select);
          const rendered = await render(env, cut.bytes, page, kind, fmt);
          const text = (cut.note ?? "") + rendered.text;
          const how = rendered.via;
          await store(env, {
            url,
            kind,
            content_type: ct ?? null,
            status: "ok",
            text,
            bytes_len: bytes.length,
            meta_json: JSON.stringify({
              format: fmt,
              via: how,
              cached,
              route,
              ...(cut.selector && { select: cut.selector, matches: cut.matches }),
            }),
          });
          return text;
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await store(env, {
            url,
            kind: "other",
            content_type: null,
            status: "error",
            error: message,
          });
          return { content: [{ type: "text", text: message }], isError: true };
        }
      },
    }),

    list: tool({
      description:
        "List what has been fetched, optionally narrowed to URLs starting with a prefix.",
      input: {
        type: "object",
        properties: {
          prefix: { type: "string", description: "URL prefix. Omit for everything." },
          limit: { type: "integer", description: "Rows to return (default 200)." },
        },
      },
      async run({ prefix, limit }, c) {
        const env = await schema(c);
        const [lo, hi] = range(prefix ?? "");
        const { results } = await env.DB.prepare(
          `SELECT url, kind, status, bytes_len, updated_at FROM docs
           WHERE url >= ? AND url < ? ORDER BY updated_at DESC LIMIT ?`,
        )
          .bind(lo, hi, Math.min(limit ?? 200, 1000))
          .all<{ url: string; kind: string; status: string; bytes_len: number | null }>();
        if (!results.length) return "Nothing fetched yet under that prefix.";
        const lines = results.map(
          (r) => `${r.status === "ok" ? "✓" : "✗"} ${r.kind.padEnd(5)} ${r.url}`,
        );
        return `${results.length} document(s):\n\n${lines.join("\n")}\n`;
      },
    }),

    search: tool({
      description:
        "Full-text search across everything already fetched. Ranked, with the matching lines in " +
        "context. Never goes to the network — fetch a URL first to make it searchable.",
      input: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Phrase to find, case-insensitive." },
          prefix: { type: "string", description: "Only search URLs starting with this." },
          context_lines: {
            type: "integer",
            description: "Lines of context around each hit (default 2). -1 for whole documents.",
          },
        },
      },
      async run({ query, prefix, context_lines }, c) {
        const env = await schema(c);
        const [lo, hi] = range(prefix ?? "");
        const ctx = context_lines ?? 2;
        const { results } = await env.DB.prepare(
          `SELECT d.url, d.text, snippet(docs_fts,1,'»','«','…',12) AS snip
           FROM docs_fts f JOIN docs d ON d.url = f.url
           WHERE docs_fts MATCH ? AND d.url >= ? AND d.url < ?
           ORDER BY bm25(docs_fts) LIMIT 50`,
        )
          .bind(`"${query.replace(/"/g, "")}"`, lo, hi)
          .all<{ url: string; text: string | null; snip: string }>();
        if (!results.length) return `No matches for "${query}".`;
        let hits = 0;
        const blocks = results.map((r) => {
          const found = grep(r.text ?? "", query, ctx);
          hits += found.length;
          const body = found.length
            ? found.map((h) => "  " + h.replace(/\n/g, "\n  ")).join("\n  …\n")
            : "  " + r.snip;
          return `▸ ${r.url}\n${body}`;
        });
        return (
          `${hits} line match(es) for "${query}" across ${results.length} document(s):\n\n` +
          blocks.join("\n\n")
        );
      },
    }),

    otter_poll: tool({
      description:
        "Poll a live or public Otter.ai transcript by otid. Returns only the lines after `since` " +
        "seconds, plus `next` to pass back on the following call. Start with since=0.",
      input: {
        type: "object",
        required: ["otid"],
        properties: {
          otid: { type: "string", description: "Otter share id, from the otter.ai/u/… link." },
          since: {
            type: "integer",
            description: "Only lines starting after this many seconds. Pass the previous `next`.",
          },
        },
      },
      async run({ otid, since }) {
        const from = since ?? 0;
        const res = await fetch(
          `https://otter.ai/forward/api/v1/speech?otid=${encodeURIComponent(otid)}`,
          { headers: { "User-Agent": UA, Accept: "application/json" } },
        );
        if (!res.ok) {
          return {
            content: [{ type: "text", text: `Otter said HTTP ${res.status}` }],
            isError: true,
          };
        }
        type Line = { start_offset?: number; transcript?: string; speaker_model_label?: string };
        const speech = ((await res.json()) as { speech?: { transcripts?: Line[] } }).speech ?? {};
        const lines = (speech.transcripts ?? [])
          // start_offset is in 1/16 ms units (16000 per second).
          .map((t) => ({
            at: Math.round((t.start_offset ?? 0) / 16000),
            text: (t.transcript ?? "").trim(),
            who: t.speaker_model_label ?? null,
          }))
          .filter((l) => l.text && l.at > from)
          .sort((a, b) => a.at - b.at);
        const mmss = (n: number) => `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
        const next = lines.at(-1)?.at ?? from;
        const body = lines.map((l) => `[${mmss(l.at)}]${l.who ? ` ${l.who}:` : ""} ${l.text}`);
        return `next:${next} new_lines:${lines.length}\n${body.join("\n") || "(no new speech)"}`;
      },
    }),
  },
  info: () => ({
    title: "Cached Fetch",
    description: "Fetch a URL in the format you ask for, keep it, and search what you have kept.",
    instructions:
      "Fetch one URL at a time with `url`. Formats: auto, markdown, text, raw. Everything " +
      "fetched stays searchable through `search` without hitting the network again.",
  }),
});

// ─── Egress cache, for the workers that bind this one ─────────────────────────────────────────
/** Routes whose answers anyone could get, so a copy is safe to share. */
const PUBLIC_ROUTES = new Set(["plain", "fallback", "unblocker-proxy", "shelvick", "epctex"]);
/** A refusal is not the site's answer: the next call should try again. */
const BLOCKED_STATUS = new Set([403, 429, 451, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
/** The headers discovery reads (CMS fingerprints, API links); the rest are not kept. */
const KEPT_HEADERS = new Set([
  "content-type",
  "link",
  "location",
  "x-generator",
  "x-drupal-cache",
  "x-drupal-dynamic-cache",
  "x-ghost-cache-status",
  "x-powered-by",
]);
/** KV takes up to 25 MiB; discovery's pages and indexes are far smaller. */
const MAX_CACHED_BYTES = 5 * 1024 * 1024;
/** How long a URL that no route could reach is taken as unreachable, in seconds. */
const FAILURE_MAX_AGE = 3600;
type Stored = { at: number; status: number; headers: [string, string][]; error?: string };
/** The same URL asked for as JSON and as HTML is two answers, so Accept is part of the key. */
const egressKey = async (url: string, headers: Record<string, string> = {}) => {
  const accept = Object.entries(headers).find(([k]) => k.toLowerCase() === "accept")?.[1] ?? "";
  return kvKey("egress:", `${url}|${accept}`);
};

/**
 * The same routes for any worker that binds this one — `{ "binding": "FETCH", "service":
 * "mcp-fetch" }` — and calls `await env.FETCH.egress(url, { via: ["tunnel", "smart"] })`. It
 * gets the site's Response back, untouched and, unless it passes `maxAge`, uncached, with `x-egress-via` saying which route
 * served it (`fallback` for Cloudflare's own fetch) and `x-egress-skipped` why the ones before it
 * did not. The tunnel, the proxy password
 * and the cost of both stay here.
 */
export default class extends Tools {
  async egress(
    url: string,
    opts: {
      headers?: Record<string, string>;
      via?: Via;
      /** Default GET; another method goes by the smart route and the fallback only. */
      method?: string;
      body?: string;
      /** A non-GET request that is safe to repeat, so the smart route may try it twice. */
      idempotent?: boolean;
      /**
       * Seconds a GET's answer may be served from KV instead of the site. Unset, nothing is
       * cached. Only answers from the public routes are kept, never the tunnel's or the
       * browser's, which can carry the owner's sign-ins.
       */
      maxAge?: number;
    } = {},
  ) {
    const method = (opts.method ?? "GET").toUpperCase();
    const key = opts.maxAge && method === "GET" ? await egressKey(url, opts.headers) : null;
    if (key) {
      const hit = await this.env.CACHE.getWithMetadata<Stored>(key, "arrayBuffer");
      if (hit.value && hit.metadata && Date.now() - hit.metadata.at <= opts.maxAge! * 1000) {
        if (hit.metadata.error) throw new Error(`${hit.metadata.error} (cached)`);
        const out = new Response(hit.value, {
          status: hit.metadata.status,
          headers: hit.metadata.headers,
        });
        out.headers.set("x-egress-via", "cache");
        return out;
      }
    }
    const got = await egress(this.env, url, opts).catch(async (e: Error) => {
      // A site that never answers a path (a firewall that drops it, say) would cost the whole
      // budget on every visit, so that is remembered too, for at most an hour.
      if (key)
        await this.env.CACHE.put(key, "", {
          expirationTtl: Math.max(60, Math.min(opts.maxAge!, FAILURE_MAX_AGE)),
          metadata: { at: Date.now(), status: 0, headers: [], error: e.message.slice(0, 300) },
        });
      throw e;
    });
    const { response, via, skipped } = got;
    let out = new Response(response.body, response);
    if (key && PUBLIC_ROUTES.has(via) && !BLOCKED_STATUS.has(response.status)) {
      const body = await out.arrayBuffer();
      const headers: [string, string][] = [];
      out.headers.forEach((v, k) => KEPT_HEADERS.has(k) && headers.push([k, v.slice(0, 300)]));
      if (body.byteLength <= MAX_CACHED_BYTES)
        await this.env.CACHE.put(key, body, {
          expirationTtl: Math.max(60, opts.maxAge!),
          metadata: { at: Date.now(), status: response.status, headers } satisfies Stored,
        });
      out = new Response(body, out);
    }
    out.headers.set("x-egress-via", via);
    if (skipped.length) out.headers.set("x-egress-skipped", skipped.join("; "));
    return out;
  }

  /**
   * When `url` was last downloaded, in epoch milliseconds: null if nothing is cached, 0 if it was
   * cached before downloads were dated. Never goes to the network.
   */
  async cachedAt(url: string): Promise<number | null> {
    const page = url.split("#")[0] ?? url;
    const at = await this.env.CACHE.get(`at:${page}`);
    if (at) return Number(at);
    // Listing reads the key's name only, never the cached bytes.
    const { keys } = await this.env.CACHE.list({ prefix: `raw:${page}`, limit: 1 });
    return keys[0]?.name === `raw:${page}` ? 0 : null;
  }
}
