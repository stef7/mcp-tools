/**
 * mcp-un-docs. UNISPAL, the Digital Library, ODS and RightDocs are all live third-party
 * services, so what is tested here is the parsing either side of them and the tool list.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import Worker from "../workers/mcp-un-docs/src/index";
import { symbolFromFile, symbolIn, toMarkdown } from "../workers/mcp-un-docs/src/backends";
import {
  parseUnispalDocument,
  parseUnispalSearch,
  parseUnispalRest,
  parseUnispalTerms,
  unispalDocPath,
  unispalSearchUrl,
  unispalSlug,
} from "../workers/mcp-un-docs/src/unispal";

type Spec = { name: string; description: string; inputSchema: { properties?: object } };

const tools = () => new Worker(createExecutionContext(), env).tools({}) as Promise<Spec[]>;

describe("the tool list", () => {
  it("carries the worker's prefix", async () => {
    expect((await tools()).map((t) => t.name)).toEqual([
      "un_docs_unispal_search",
      "un_docs_unispal_document",
      "un_docs_unispal_terms",
      "un_docs_undl_search",
      "un_docs_undocs_resolve",
      "un_docs_rightdocs_search",
    ]);
  });

  it("is entirely read-only, so nothing asks for confirmation", async () => {
    const specs = (await tools()) as unknown as { annotations: Record<string, boolean> }[];
    expect(specs.every((t) => t.annotations.readOnlyHint)).toBe(true);
  });

  it("gives every tool a description and some arguments", async () => {
    for (const t of await tools()) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(Object.keys(t.inputSchema.properties ?? {}).length).toBeGreaterThan(0);
    }
  });
});

describe("document symbols", () => {
  it("finds one in a title", () => {
    expect(symbolIn("Report of the Special Rapporteur (A/HRC/60/CRP.3)")).toBe("A/HRC/60/CRP.3");
    expect(symbolIn("Resolution S/RES/2334 (2016)")).toBe("S/RES/2334");
    expect(symbolIn("Views adopted CCPR/C/130/D/2728/2016")).toBe("CCPR/C/130/D/2728/2016");
  });

  it("returns nothing when there is none", () => {
    expect(symbolIn("A statement on the situation in Gaza")).toBeUndefined();
    expect(symbolIn()).toBeUndefined();
  });

  it("reads one back out of a Digital Library filename", () => {
    expect(symbolFromFile("A_HRC_55_73-EN.pdf")).toBe("A/HRC/55/73");
    expect(symbolFromFile("A_80_492-EN")).toBe("A/80/492");
  });
});

// Cut down from the live pages on 14 December 2026, markup as served.
const SEARCH_PAGE = `<div>Showing 1-30 of 1,060 results found.</div><table><thead><tr><th>Date</th></tr></thead><tbody><tr><td headers="view-uw-publication-date-1-table-column" class="views-field views-field-uw-publication-date-1 is-active"><time datetime="2026-05-18T00:00:00Z" class="datetime">18 May 2026</time></td><td headers="view-title-table-column" class="views-field views-field-title"><a href="/unispal/en/document/overview-report-on-practices-and-policies-affecting-human-rights-in-the-opt-18may26" hreflang="en">OHCHR report on practices &amp; policies</a></td><td headers="view-field-document-source-table-column" class="views-field views-field-field-document-source"><a href="/unispal/en/documents?field_document_source%5B%5D=714">Office of the United Nations High Commissioner for Human Rights (OHCHR)</a></td><td headers="view-field-document-category-table-column" class="views-field views-field-field-document-category"><a href="/unispal/en/documents?field_document_category%5B%5D=312">Report</a></td></tr></tbody></table>`;

const FILTER_FORM = `<select class="form-select" name="field_document_source[]" multiple><option value="All">- Any -</option><option value="1204">7amleh (NGO)</option><option value="768">B&#039;Tselem</option></select><select name="field_document_category[]"><option value="All">- Any -</option><option value="312">Report</option></select><select name="uw_location[]"><option value="664">Afghanistan</option></select><select name="field_document_source[]"><option value="1">a second copy of the form</option></select>`;

const DOCUMENT_PAGE = `<article class="node--type-document" about="/unispal/en/document/overview-report-18may26"></article><h1 class="pattern-headline"><span>OHCHR report on practices</span></h1><div class="clearfix text-formatted field field--name-body field--type-text-with-summary"><div class="field__item"><p>18 May 2026</p><p>1. This report provides an overview.</p><iframe class="desktoppdf" src="/unispal/sites/default/files/2026/05/report-en.pdf"></iframe></div></div><div class="field field--name-field-document-category field--type-entity-reference"><div class="field__label">Resource Type : </div><div class="field field--name-field-document-category field__items"><span class="field__item"><a href="/unispal/documents?field_document_category[]=312">Report</a></span></div></div><div class="field field--name-field-entity"><span class="field__item"><a href="/unispal/documents?field_entity%5B%5D=503">United Nations system</a></span></div><div class="field field--name-field-document-subject"><span><a href="/unispal/documents?field_document_subject[]=254">Genocide</a></span>, <span><a href="/unispal/documents?field_document_subject[]=152">Occupation</a></span></div><div class="field field--name-uw-publication-date"><time datetime="2026-05-18T00:00:00Z">18 May 2026</time></div><div class="field field--name-field-document-url"><div class="field__item"><a href="https://www.ohchr.org/en/documents/x?a=1&amp;b=2" class="red">https://www.ohchr.org/en/documents/x</a></div></div><div class="field field--name-field-document-media"><a href="/unispal/sites/default/files/2026/05/report-en.pdf" class="pdf-link">report-en.pdf</a><a href="/unispal/sites/default/files/2026/05/infographics.pdf" class="pdf-link">infographics.pdf</a></div>`;

describe("UNISPAL search", () => {
  it("builds the search page URL, counting pages from 1", () => {
    const url = unispalSearchUrl({
      search: "genocide",
      symbol: "A/HRC/61/71",
      after: "2026-01-01",
      terms: { "document-source": [1281], "document-category": [312] },
      page: 3,
    });
    expect(url.origin + url.pathname).toBe("https://www.un.org/unispal/en/documents");
    expect(url.searchParams.get("search_api_fulltext")).toBe("genocide");
    expect(url.searchParams.get("uw_symbol")).toBe("A/HRC/61/71");
    expect(url.searchParams.get("uw_publication_date")).toBe("2026-01-01");
    expect(url.searchParams.getAll("field_document_source[]")).toEqual(["1281"]);
    expect(url.searchParams.getAll("field_document_category[]")).toEqual(["312"]);
    expect(url.searchParams.get("sort")).toBe("desc");
    expect(url.searchParams.get("page")).toBe("2");
  });

  it("leaves the page off for page 1", () => {
    expect(unispalSearchUrl({ page: 1 }).searchParams.has("page")).toBe(false);
  });

  it("reads the total and each row's slug, date, sources and categories", () => {
    const out = parseUnispalSearch(SEARCH_PAGE);
    expect(out.total).toBe(1060);
    expect(out.total_pages).toBe(36);
    expect(out.results).toEqual([
      {
        slug: "overview-report-on-practices-and-policies-affecting-human-rights-in-the-opt-18may26",
        title: "OHCHR report on practices & policies",
        date: "2026-05-18",
        link: "https://www.un.org/unispal/en/document/overview-report-on-practices-and-policies-affecting-human-rights-in-the-opt-18may26",
        sources: [
          {
            id: 714,
            name: "Office of the United Nations High Commissioner for Human Rights (OHCHR)",
          },
        ],
        categories: [{ id: 312, name: "Report" }],
      },
    ]);
  });

  it("finds nothing, without failing, on a page with no results table", () => {
    expect(parseUnispalSearch("<p>No results.</p>")).toEqual({
      total: 0,
      total_pages: 0,
      results: [],
    });
  });
});

describe("UNISPAL terms", () => {
  it("reads each filter's options once, without the 'Any' entry", () => {
    expect(parseUnispalTerms(FILTER_FORM)).toEqual({
      "document-source": [
        { id: 1204, name: "7amleh (NGO)" },
        { id: 768, name: "B'Tselem" },
      ],
      "document-category": [{ id: 312, name: "Report" }],
      country: [{ id: 664, name: "Afghanistan" }],
    });
  });
});

describe("UNISPAL documents", () => {
  it("takes a slug, a path or a full link", () => {
    expect(unispalSlug("coi-report-23jun26")).toBe("coi-report-23jun26");
    expect(unispalSlug("/unispal/en/document/coi-report-23jun26")).toBe("coi-report-23jun26");
    expect(unispalSlug("https://www.un.org/unispal/en/document/coi-report-23jun26/?x=1")).toBe(
      "coi-report-23jun26",
    );
  });

  it("refuses anything that would leave the document path", () => {
    expect(unispalSlug("../../admin")).toBeNull();
    expect(unispalSlug("https://www.un.org/unispal/en/documents")).toBeNull();
    expect(unispalSlug("")).toBeNull();
  });

  it("sends a node ID to /node/ and anything else to /document/", () => {
    expect(unispalDocPath("47845")).toBe("node/47845");
    expect(unispalDocPath("https://www.un.org/unispal/en/node/47845")).toBe("node/47845");
    expect(unispalDocPath("coi-report-23jun26")).toBe("document/coi-report-23jun26");
    expect(unispalDocPath("../x")).toBeNull();
  });

  it("takes the node ID and symbol from the REST copy, and copes without one", () => {
    expect(
      parseUnispalRest({ nid: [{ value: 47845 }], uw_symbol: [{ value: "A/HRC/62/CRP.2" }] }),
    ).toEqual({ node_id: 47845, symbol: "A/HRC/62/CRP.2" });
    expect(parseUnispalRest({ nid: [{ value: 1 }], uw_symbol: [{ value: " " }] })).toEqual({
      node_id: 1,
      symbol: null,
    });
    expect(parseUnispalRest(null)).toEqual({ node_id: null, symbol: null });
  });

  it("reads the slug, title, date, terms, source link, PDFs and text", async () => {
    const doc = await parseUnispalDocument(DOCUMENT_PAGE);
    expect(doc.slug).toBe("overview-report-18may26");
    expect(doc.title).toBe("OHCHR report on practices");
    expect(doc.date).toBe("2026-05-18");
    expect(doc.categories).toEqual([{ id: 312, name: "Report" }]);
    expect(doc.entities).toEqual([{ id: 503, name: "United Nations system" }]);
    expect(doc.subjects).toEqual([
      { id: 254, name: "Genocide" },
      { id: 152, name: "Occupation" },
    ]);
    expect(doc.sources).toEqual([]);
    expect(doc.source_url).toBe("https://www.ohchr.org/en/documents/x?a=1&b=2");
    expect(doc.pdfs).toEqual([
      "https://www.un.org/unispal/sites/default/files/2026/05/report-en.pdf",
      "https://www.un.org/unispal/sites/default/files/2026/05/infographics.pdf",
    ]);
    expect(doc.content).toContain("1. This report provides an overview.");
  });
});

describe("HTML to text", () => {
  it("keeps link targets and list bullets", () => {
    const out = toMarkdown('<p>See <a href="https://un.org/x">the report</a>.</p><li>One</li>');
    expect(out).toContain("[the report](https://un.org/x)");
    expect(out).toContain("• One");
  });

  it("decodes the entities WordPress emits", () => {
    expect(toMarkdown("Israel&#8217;s obligations &amp; the Court&#8230;")).toBe(
      "Israel’s obligations & the Court…",
    );
  });

  it("drops scripts entirely rather than leaving their source", () => {
    expect(toMarkdown("<script>alert(1)</script><p>Text</p>")).toBe("Text");
  });
});
