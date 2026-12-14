/**
 * mcp-un-docs — four UN document sources behind one connector.
 *
 *   un_docs_unispal_search    UNISPAL, the Palestine-specific curated collection (its search page)
 *   un_docs_unispal_document  one UNISPAL document, full text plus resolved taxonomy names
 *   un_docs_unispal_terms     UNISPAL taxonomy terms, to find the IDs the search filters take
 *   un_docs_undl_search       the UN Digital Library, everything official since 1946 (Invenio)
 *   un_docs_undocs_resolve    a document symbol -> its PDF on ODS, in one of the six languages
 *   un_docs_rightdocs_search  Human Rights Council resolutions, with sponsors and vote counts
 *
 * All six read public pages or APIs; none needs a key.
 */
import cfg from "../wrangler.json";
import { version } from "../package.json";
import { mcpWorker, tool } from "../../../core/mcp";
import {
  get,
  head,
  symbolFromFile,
  symbolIn,
  toMarkdown,
  truncate,
  UNDL,
  UNDL_LANG,
} from "./backends";
import {
  parseUnispalDocument,
  parseUnispalSearch,
  parseUnispalTerms,
  UNISPAL_FILTER,
  UNISPAL_SITE,
  UNISPAL_TAXONOMY,
  parseUnispalRest,
  unispalDocPath,
  unispalSearchUrl,
  type UnispalTaxonomy,
} from "./unispal";

const TAXONOMIES = Object.keys(UNISPAL_TAXONOMY) as UnispalTaxonomy[];

type UndlFile = { name?: string; description?: string; url?: string };
type UndlRec = {
  recid?: number;
  files?: UndlFile[];
  filenames?: string[];
  imprint?: { date?: string };
  creation_date?: string;
  physical_description?: { pagination?: string };
  subject?: { term?: string }[];
};

export default mcpWorker({
  ...cfg,
  version,
  info: () => ({
    title: "UN Docs",
    description: "UNISPAL, the UN Digital Library, ODS symbol resolution and RightDocs.",
    instructions:
      "UNISPAL filters take numeric term IDs — look them up with unispal_terms rather than " +
      "guessing. undocs_resolve answers for one language at a time.",
  }),
  tools: {
    unispal_search: tool({
      description:
        "Search UNISPAL, the UN Information System on the Question of Palestine: a curated " +
        "collection of Palestine-related UN and NGO documents kept by the Division for " +
        "Palestinian Rights. Newest first, 30 a page. Filters take taxonomy term IDs.\n" +
        "Sources: SR OPT=1281 (older entries 730), COI OPT=1253 (also 1355), ICJ=711, ICC=779, " +
        "OHCHR=714, Security Council=702, General Assembly=703, Secretary-General=902, " +
        "Amnesty=758, HRW=774, B'Tselem=768, Al-Haq=915, Al Mezan=946, Addameer=1067, " +
        "Badil=826, SR Torture=1032, SR Food=1272, SR Housing=892, SR Expression=1089, " +
        "SR Executions=922, SR Racism=1212, SR Counter-terrorism=1211, SR IDPs=1217, " +
        "SR Human Rights Defenders=874, SR Violence against Women=881, SR Health=1258.\n" +
        "Categories: Report=312, Special Rapporteur Report=445, Advisory Opinion=321, " +
        "Order=474, Statement=315, Press Release=314, GA resolution=447, SC resolution=442, " +
        "Letter=369, Briefing=325, Annual report=399, Monthly Bulletin=316, " +
        "Meeting record=347, Non-UN Document=494.\n" +
        "Subjects include Genocide=254, Occupation=152, Gaza Strip=171, West Bank=244, " +
        "Settlements=181, Torture=208.\n" +
        "Use unispal_terms for anything not listed here. The IDs changed when UNISPAL moved " +
        "from WordPress in December 2026, so IDs from before then do not work.",
      input: {
        type: "object",
        properties: {
          search: { type: "string", description: "Free text query." },
          symbol: { type: "string", description: "UN document symbol, e.g. A/HRC/61/71." },
          source: { type: "integer", description: "document-source term ID, e.g. 1281." },
          subject: { type: "integer", description: "document-subject term ID, e.g. 254." },
          category: { type: "integer", description: "document-category term ID, e.g. 312." },
          country: { type: "integer", description: "country term ID." },
          entity: { type: "integer", description: "entity term ID." },
          language: { type: "integer", description: "document-language term ID." },
          after: { type: "string", description: "Published on or after this date, YYYY-MM-DD." },
          before: { type: "string", description: "Published on or before this date, YYYY-MM-DD." },
          page: { type: "integer", description: "Page number, 30 results a page. Default 1." },
          oldest_first: { type: "boolean", description: "Sort oldest first. Default false." },
        },
      },
      async run({ search, symbol, after, before, page = 1, oldest_first, ...filters }) {
        const terms: Partial<Record<UnispalTaxonomy, number[]>> = {};
        for (const [arg, tax] of Object.entries(UNISPAL_FILTER)) {
          const id = filters[arg as keyof typeof UNISPAL_FILTER];
          if (id !== undefined) terms[tax] = [id];
        }
        const url = unispalSearchUrl({ search, symbol, after, before, terms, page, oldest_first });
        const res = await get(url);
        if (!res.ok) return { error: `UNISPAL ${res.status}`, url: url.href };
        return { page, url: url.href, ...parseUnispalSearch(await res.text()) };
      },
    }),

    unispal_document: tool({
      description:
        "Fetch one UNISPAL document: full text, the name and ID of every taxonomy term on it, " +
        "its UN symbol, date, node ID, the original source URL and its PDFs. Pass the slug or " +
        "link that unispal_search returned, or a node ID.",
      input: {
        type: "object",
        required: ["slug"],
        properties: {
          slug: {
            type: "string",
            description:
              "The document's slug, e.g. coi-report-23jun26, its full " +
              "https://www.un.org/unispal/en/document/... link, or its node ID, e.g. 47845.",
          },
        },
      },
      async run({ slug: input }) {
        const path = unispalDocPath(input);
        if (!path) return { error: `Not a UNISPAL document slug, link or node ID: ${input}` };
        const url = `${UNISPAL_SITE}/${path}`;
        // The REST copy only adds the node ID and symbol, so if it fails the page still answers.
        const [res, rest] = await Promise.all([
          get(url),
          get(`${url}?_format=hal_json`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
        ]);
        if (!res.ok) return { error: `UNISPAL ${res.status}`, link: url };
        const { content, slug, ...doc } = await parseUnispalDocument(await res.text());
        const { node_id, symbol } = parseUnispalRest(rest);
        return {
          slug,
          node_id,
          link: slug ? `${UNISPAL_SITE}/document/${slug}` : url,
          symbol: symbol ?? symbolIn(doc.title) ?? null,
          ...doc,
          content: truncate(content, 150000),
          content_chars: content.length,
        };
      },
    }),

    unispal_terms: tool({
      description:
        "List or search UNISPAL taxonomy terms, to find the IDs the search filters want. " +
        "Terms come in alphabetical order, as the site's own filter lists give them.",
      input: {
        type: "object",
        required: ["taxonomy"],
        properties: {
          taxonomy: { type: "string", enum: TAXONOMIES, description: "Which taxonomy to read." },
          search: { type: "string", description: "Keep terms whose name contains this." },
        },
      },
      async run({ taxonomy, search }) {
        const res = await get(`${UNISPAL_SITE}/documents`);
        if (!res.ok) return { error: `UNISPAL ${res.status}` };
        const all = parseUnispalTerms(await res.text())[taxonomy] ?? [];
        const q = search?.toLowerCase();
        const results = q ? all.filter((t) => t.name.toLowerCase().includes(q)) : all;
        return { taxonomy, total: results.length, results };
      },
    }),

    undl_search: tool({
      description:
        "Search the UN Digital Library, the official repository of UN documents since 1946. " +
        "Returns record IDs, document symbols, PDF URLs in every available language and " +
        "UNBIST subject terms.\n" +
        'Query syntax: bare words match any field; "partial phrase" wants them in one field ' +
        "in order; [exact phrase] wants a field containing only those words; field searches " +
        'look like author:albanese, subject:"human rights", 245:"genocide", ' +
        '24510a:"exact title"; AND / OR / NOT must be uppercase; child* truncates at the end ' +
        "or middle but never the start; year:2023->2024 is a range.",
      input: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Search query, using the syntax above." },
          results_per_page: { type: "integer", description: "Default 10, capped around 50." },
          start_from: { type: "integer", description: "Result offset for paging. Default 1." },
          sort: {
            type: "string",
            enum: ["year_desc", "year_asc", "relevance"],
            description: "Sort order. Default year_desc.",
          },
        },
      },
      async run({ query, results_per_page = 10, start_from = 1, sort = "year_desc" }) {
        const url = new URL(`${UNDL}/search`);
        url.searchParams.set("p", query);
        url.searchParams.set("of", "recjson");
        url.searchParams.set("rg", String(Math.min(results_per_page, 50)));
        url.searchParams.set("jrec", String(start_from));
        if (sort !== "relevance") {
          url.searchParams.set("sf", "year");
          url.searchParams.set("so", sort === "year_asc" ? "a" : "d");
        }
        const res = await get(url);
        const body = await res.text();
        if (!res.ok)
          return {
            error: `UNDL HTTP ${res.status} ${res.statusText}`,
            url: url.href,
            response_length: body.length,
            response_preview: body.slice(0, 500),
          };
        if (!body.trim())
          return {
            error: "UNDL returned an empty body",
            status: res.status,
            content_type: res.headers.get("Content-Type"),
            url: url.href,
          };

        // The body is a JSON array wrapped in headers, so take it from the first [ to the last ].
        const open = body.indexOf("[");
        const close = body.lastIndexOf("]");
        let records: UndlRec[];
        try {
          records = JSON.parse(open >= 0 && close > open ? body.slice(open, close + 1) : body);
        } catch (e) {
          return {
            error: `Could not parse UNDL JSON: ${e instanceof Error ? e.message : String(e)}`,
            response_length: body.length,
            content_type: res.headers.get("Content-Type"),
            response_preview: body.slice(0, 500),
          };
        }
        if (!Array.isArray(records)) records = [records];

        const total = body.match(/Search-Engine-Total-Number-Of-Results:\s*(\d+)/)?.[1] ?? "?";
        return {
          total,
          query,
          results: records.map((r) => {
            const files = r.files ?? [];
            const english = files.find(
              (f) => f.description === "English" || f.name?.endsWith("-EN"),
            );
            const named = english?.name ?? r.filenames?.[0];
            const pdfs: Record<string, string> = {};
            for (const f of files)
              if (f.url && f.description) pdfs[UNDL_LANG[f.description] ?? f.description] = f.url;
            return {
              recid: r.recid,
              doc_symbol: named ? symbolFromFile(named) : "",
              date: r.imprint?.date ?? r.creation_date ?? "",
              pages: r.physical_description?.pagination ?? "",
              subjects: (r.subject ?? []).flatMap((s) => (s.term ? [s.term] : [])),
              pdfs,
              url: `${UNDL}/record/${r.recid}`,
            };
          }),
        };
      },
    }),

    undocs_resolve: tool({
      description:
        "Resolve a UN document symbol to its PDF in one language, by following the ODS API's " +
        "redirect. Documents move through DGACM: advance unedited, then advance edited (both " +
        "English only, on OHCHR), then final (all six languages, on ODS). Conference Room " +
        "Papers skip that pipeline and never reach ODS. When the PDF is not there you get " +
        "search links to OHCHR, UNISPAL and the Digital Library instead. One language per call.",
      input: {
        type: "object",
        required: ["symbol", "lang"],
        properties: {
          symbol: { type: "string", description: "UN document symbol, e.g. A/80/492." },
          lang: {
            type: "string",
            enum: ["ar", "zh", "en", "fr", "ru", "es"],
            description: "Arabic, Chinese, English, French, Russian or Spanish.",
          },
        },
      },
      async run({ symbol: raw, lang }) {
        const symbol = raw.trim();
        // The ODS API wants literal slashes in `s`, so this one is deliberately not encoded.
        const api_url = `https://documents.un.org/api/symbol/access?s=${symbol}&l=${lang}&t=pdf`;
        let probe_status: number | string = "";
        let probe_content_type = "";
        try {
          const probe = await head(api_url); // HEAD: the point is the redirect, not the PDF
          probe_status = probe.status;
          probe_content_type = probe.headers.get("Content-Type") ?? "";
          if (probe.ok && probe_content_type.includes("pdf"))
            return { symbol, lang, found: true, pdf_url: probe.url, api_url };
        } catch (e) {
          probe_status = `fetch error: ${e instanceof Error ? e.message : String(e)}`;
        }
        const crp = /CRP\.\d+/i.test(symbol)
          ? " This is a Conference Room Paper: CRPs bypass the DGACM translation pipeline and " +
            "are never on ODS."
          : "";
        const q = encodeURIComponent(symbol);
        return {
          symbol,
          lang,
          found: false,
          reason:
            `No ${lang} PDF via the ODS API. The document may still be at advance unedited or ` +
            `advance edited stage, or otherwise outside this endpoint.` +
            crp,
          probe_status,
          probe_content_type,
          api_url,
          search_ohchr: `https://www.ohchr.org/en/search?query=${q}`,
          search_unispal: `${UNISPAL_SITE}/documents?uw_symbol=${q}`,
          search_undl: `${UNDL}/search?p=${q}`,
        };
      },
    }),

    rightdocs_search: tool({
      description:
        "Search Human Rights Council resolutions, decisions and president's statements on " +
        "RightDocs. Returns sponsors, cosponsors, vote counts and text. Every argument is a " +
        "structured filter, passed through to right-docs.org with &api=1.\n" +
        "Topics (tp): Palestine=237, Journalists=215, Freedom of Opinion/Expression/" +
        "Association=194, Genocide=195, Golan Heights=267, Torture=270, Children=164, " +
        "Discrimination=180, Self-determination=256, Racism=250, Right to health=200, " +
        "Armed Conflict=156.\n" +
        "States (sp/csp/vf/vc/va): Australia=407, Israel=502, US=629, UK=628, France=469, " +
        "Germany=476, Canada=433, South Africa=599, Palestine=563, Egypt=459, Pakistan=561.\n" +
        "Agenda items: Item 7 (Palestine)=126, Item 3=122, Item 4=123, Item 10=129.",
      input: {
        type: "object",
        properties: {
          tp: { type: "integer", description: "Topic ID, e.g. 237 for Palestine." },
          q: {
            type: "string",
            description:
              "Case-insensitive substring of the resolution text. Single or hyphenated words " +
              "work best; several words only match where they appear adjacent, in that order.",
          },
          sp: { type: "integer", description: "Main sponsor state ID." },
          csp: { type: "integer", description: "Co-sponsor state ID." },
          vf: { type: "integer", description: "State that voted in favour." },
          vc: { type: "integer", description: "State that voted against." },
          va: { type: "integer", description: "State that abstained." },
          vt: { type: "integer", description: "147 = adopted by vote, 148 = without a vote." },
          ss: { type: "integer", description: "Session ID from the facets, not a session number." },
          t1: {
            type: "integer",
            description: "304 = Resolution, 305 = Decision, 306 = President's Statement.",
          },
          agenda: { type: "integer", description: "Agenda item ID, e.g. 126 for Item 7." },
          yr: { type: "integer", description: "Year, e.g. 2024." },
          p: { type: "integer", description: "Page number." },
        },
      },
      async run(args) {
        const url = new URL("https://www.right-docs.org/");
        for (const [k, v] of Object.entries(args))
          if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
        url.searchParams.set("api", "1");
        const res = await get(url);
        if (!res.ok) return { error: `RightDocs ${res.status}` };
        const data = (await res.json()) as {
          SearchResults?: unknown;
          pagination?: { activePage?: number; totalPages?: number };
          docs?: unknown;
        };
        // The facets and comparison blocks are enormous and nobody reads them; drop them.
        return {
          total: data.SearchResults,
          page: data.pagination?.activePage,
          total_pages: data.pagination?.totalPages,
          docs: data.docs,
        };
      },
    }),
  },
});
