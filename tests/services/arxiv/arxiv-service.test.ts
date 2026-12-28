/**
 * @fileoverview Tests for ArxivService — search, metadata lookup, and HTML content fetching.
 * Mocks fetch globally and uses zero request delay for fast tests.
 * @module services/arxiv/arxiv-service.test
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { pdfParser } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arxivSearchPapers } from '@/mcp-server/tools/definitions/arxiv-search-papers.tool.js';
import { getArxivService, initArxivService } from '@/services/arxiv/arxiv-service.js';
import {
  buildOutline,
  collapseMathML,
  isConversionFailurePage,
  isPlaceholderRender,
  resolveRelativeUrls,
  stripHtmlHead,
  stripLatexmlNoise,
} from '@/services/arxiv/html-body.js';
import { extractInThread, extractInWorker } from '@/services/arxiv/pdf-text.js';
import { PaperMetadataSchema, type SearchOptions } from '@/services/arxiv/types.js';
import { readCommonMarkText } from '../../helpers/commonmark-text.js';
import { makePdfBytes, pdfResponse } from '../../helpers/pdf-fixture.js';
import { type RecordedMetrics, recordMetrics } from '../../helpers/recorded-metrics.js';

/** `ARXIV_NORMALIZE_CATEGORY_CASE`, on as shipped; a test turns it off to pin the old behavior (#118). */
const categoryCase = vi.hoisted(() => ({ normalize: true }));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://export.arxiv.org/api',
    requestDelayMs: 0,
    contentTimeoutMs: 5000,
    apiTimeoutMs: 5000,
    readTimeoutMs: 50_000,
    normalizeCategoryCase: categoryCase.normalize,
    optionalQuery: true,
  }),
}));

// ---------------------------------------------------------------------------
// Mock fetch
// ---------------------------------------------------------------------------

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ATOM_SINGLE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <title>Test Paper Title</title>
    <summary>Test abstract.</summary>
    <author><name>Alice</name></author>
    <author><name>Bob</name></author>
    <arxiv:primary_category term="cs.AI" />
    <category term="cs.AI" />
    <category term="cs.LG" />
    <published>2024-01-22T00:00:00Z</published>
    <updated>2024-01-22T00:00:00Z</updated>
    <link href="http://arxiv.org/abs/2401.12345v1" rel="alternate" type="text/html" />
    <link href="http://arxiv.org/pdf/2401.12345v1" title="pdf" type="application/pdf" />
    <arxiv:comment>10 pages</arxiv:comment>
  </entry>
</feed>`;

const ATOM_EMPTY = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <opensearch:totalResults>0</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
</feed>`;

// Sparse entry: omits arxiv:comment, arxiv:journal_ref, arxiv:doi,
// arxiv:primary_category, and link elements entirely.
const ATOM_SPARSE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.99999v1</id>
    <title>Sparse Paper</title>
    <summary>Minimal abstract.</summary>
    <author><name>Single Author</name></author>
    <category term="cs.AI" />
    <published>2024-01-22T00:00:00Z</published>
    <updated>2024-01-22T00:00:00Z</updated>
  </entry>
</feed>`;

function atomResponse(xml: string): Response {
  return new Response(xml, {
    status: 200,
    headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
  });
}

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=UTF-8' },
  });
}

/**
 * An HTML page as served from `url`. `new Response()` leaves `url` empty, so the
 * served-URL base the service resolves relative links against is set by hand.
 */
function servedPage(html: string, url: string): Response {
  const response = htmlResponse(html);
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

/** Single-entry Atom feed for an arbitrary versioned paper ID. */
function atomFor(versionedId: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/${versionedId}</id>
    <title>Fixture ${versionedId}</title><summary>x</summary>
    <author><name>X</name></author>
    <published>2020-01-01T00:00:00Z</published><updated>2020-01-01T00:00:00Z</updated>
  </entry>
</feed>`;
}

/** Every value of `attr="…"` in `html`, in document order. */
function attrValues(html: string, attr: string): string[] {
  return [...html.matchAll(new RegExp(`\\s${attr}="([^"]*)"`, 'g'))].map((m) => m[1] ?? '');
}

/** An HTML fixture of the read-path corpus, `tests/corpus/<kind>/<fixture-id>/`. */
type CorpusHtmlFixture =
  | 'empty/arxiv-2411.15218v2'
  | 'render/ar5iv-1906.00591'
  | 'render/arxiv-2405.03599v3'
  | 'render/arxiv-2409.09856v3';

const corpusPages = new Map<CorpusHtmlFixture, string>();

/** A corpus fixture's page as served: its `source.html.gz`, gunzipped once per run. */
function corpusPage(fixture: CorpusHtmlFixture): string {
  let page = corpusPages.get(fixture);
  if (page === undefined) {
    const path = new URL(`../../corpus/${fixture}/source.html.gz`, import.meta.url);
    page = gunzipSync(readFileSync(path)).toString('utf8');
    corpusPages.set(fixture, page);
  }
  return page;
}

/** `page` with `markup` added just before its last `</article>`. */
function beforeArticleEnd(page: string, markup: string): string {
  const end = page.lastIndexOf('</article>');
  return `${page.slice(0, end)}${markup}${page.slice(end)}`;
}

/**
 * Serve `html` for `versionedId` on the requested HTML rung and read it back
 * through the real cleaning pipeline.
 */
async function readPage(
  versionedId: string,
  html: string,
  rung: 'arxiv_html' | 'ar5iv',
  options: { maxCharacters?: number | null; start?: number } = { maxCharacters: null },
) {
  mockFetch.mockResolvedValueOnce(atomResponse(atomFor(versionedId)));
  if (rung === 'ar5iv') {
    mockFetch
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(servedPage(html, `https://ar5iv.labs.arxiv.org/html/${versionedId}`));
  } else {
    mockFetch.mockResolvedValueOnce(servedPage(html, `https://arxiv.org/html/${versionedId}`));
  }
  return getArxivService().readContent(versionedId, options, createMockContext());
}

// ---------------------------------------------------------------------------
// Synthetic LaTeXML pages: the markup a read-path behavior depends on, in the
// shape arXiv's HTML rungs serve it, for behaviors no corpus fixture carries
// ---------------------------------------------------------------------------

/**
 * `article` inside the page arxiv.org/html serves around a render, cut to its
 * structure: the site header and license infobox before the article, the
 * build-log footer (with its own `<h2>` and relative link) and the site footer
 * after it. The shell's text and links stay out of a body only because
 * `stripHtmlHead` cuts to the article.
 */
function nativePage(versionedId: string, article: string): string {
  return `<!DOCTYPE html><html lang="en">
<head>
<meta http-equiv="content-type" content="text/html; charset=UTF-8">
<title>${versionedId}</title>
<link rel="stylesheet" href="/static/browse/0.3.4/css/arxiv-html-papers-20260823.css" type="text/css">
</head>
<body>
<header class="arxiv-html-header">
  <nav class="html-header-nav">
    <a class="header-button hover-effect desktop-only" href="https://info.arxiv.org/about/accessible_HTML.html" target="_blank">Why HTML?</a>
    <a class="header-button" title="Back to abstract page" href="/abs/${versionedId}"><span class="desktop-only">Back to Abstract</span></a>
    <a class="header-button" title="Download PDF" href="/pdf/${versionedId}" target="_blank"><span class="desktop-only">Download PDF</span></a>
  </nav>
</header><nav class="ltx_page_navbar">
</nav>
<div class="ltx_page_main">
<div id="infobox" class="infobox">
  <a id="license-tr" href="https://info.arxiv.org/help/license/index.html#licenses-available">
    License: CC BY 4.0
  </a>
  <div id="watermark-tr">
arXiv:${versionedId} [cs.LG] 01 Jan 2024</div>
</div><div class="ltx_page_content">
${article}
</div>
</div>
<footer class="arxiv-html-footer">
  <div class="ltx_page_logo">
    Experimental support, please
    <a href="./${versionedId}/__stdout.txt" class="ltx_ref" target="_blank" rel="nofollow">view the build logs</a>
    for errors.
  </div>
  <div class="keyboard-glossary">
    <h2>Instructions for reporting errors</h2>
    <p>We are continuing to improve HTML versions of papers.</p>
  </div>
</footer><footer class="ds-site-footer">
  <nav class="ds-site-footer-links" aria-label="Site navigation">
    <a href="https://info.arxiv.org/about">About</a>
    <a href="https://info.arxiv.org/help">Help</a>
  </nav>
  <svg role="presentation" height="1.25rem" viewBox="0 0 448 512"><path d="M0 0h448v512H0z"/></svg>
</footer>
</body>
</html>`;
}

/**
 * ar5iv's page around `article`, cut to its structure: the article inside
 * `ltx_page_content`, then `trailing` (whatever ar5iv writes after that div),
 * the nav footer, the page footer, and a script. `paperId` is unversioned, as
 * ar5iv's own links are.
 */
function ar5ivPage(
  paperId: string,
  article: string,
  { title = paperId, trailing = '' }: { title?: string; trailing?: string } = {},
): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8" />
    <title> ${title} </title>
<link media="all" rel="stylesheet" href="/assets/ar5iv.0.9.1.css">
</head>
<body>
    <div class="ltx_page_main">
      <div class="ltx_page_content">
        ${article}
      </div>
      ${trailing}<div class="ar5iv-footer"><a href="/html/${paperId}" class="ar5iv-nav-button ar5iv-nav-button-prev">◄</a>
    <a class="ar5iv-home-button" href="/"><img height="40" alt="ar5iv homepage" src="/assets/ar5iv.png"></a>
    <a href="/feeling_lucky" class="ar5iv-text-button">Feeling<br>lucky?</a>
    <a href="/log/${paperId}" class="ar5iv-text-button ar5iv-severity-ok">Conversion<br>report</a>
    <a href="https://arxiv.org/abs/${paperId}" class="ar5iv-text-button arxiv-ui-theme">View&nbsp;original<br>on&nbsp;arXiv</a>
</div><footer class="ltx_page_footer">
<a class="ar5iv-footer-button" href="https://arxiv.org/help/license" target="_blank">Copyright</a>
<a class="ar5iv-footer-button" href="https://arxiv.org/help/policies/privacy_policy" target="_blank">Privacy Policy</a>
</footer>
    </div>
    <script>
      var canMathML = typeof(MathMLElement) == "function";
    </script>
    </body>
</html>`;
}

/** The `ltx_ERROR` span LaTeXML writes its fatal-error notice into. */
const FATAL_NOTICE =
  '<span class="ltx_ERROR">\nConversion to HTML had a Fatal error and exited abruptly. This document may be truncated or damaged.\n</span>';

/**
 * ar5iv's answer to an aborted conversion (#54): HTTP 200, an empty article
 * closed inside `ltx_page_content`, then the notice in a second `ltx_document`
 * that the page's last `</article>` closes, then the footer.
 */
function ar5ivFailurePage(paperId: string): string {
  return ar5ivPage(paperId, '<article class="ltx_document">\n        </article>', {
    title: 'No content available',
    trailing: `\n<div class="ltx_document"><div class="ltx_para"><div class="ltx_p">${FATAL_NOTICE}</div></div></div>\n</article>\n`,
  });
}

/** ar5iv's "No content available" page: HTTP 200 with an empty article (#57). */
function ar5ivEmptyPage(paperId: string): string {
  return ar5ivPage(paperId, '<article class="ltx_document">\n        </article>', {
    title: 'No content available',
  });
}

/**
 * LaTeXML's rendering of a `pdfpages` `\includepdf` (#57): "See pages R of" and
 * a link classed `ltx_ref` to the included file. arxiv.org writes the file name
 * as an `https://` link; ar5iv leaves it relative.
 */
const includepdf = (pages: string, href: string) =>
  `See pages ${pages} of <a href="${href}" title="" class="ltx_ref">${href.replace('https://', '')}</a>`;

/** An article of `\includepdf` paragraphs, each `<div class="ltx_para">` holding one sentence run. */
const includepdfArticle = (...paragraphs: string[]) =>
  `<article class="ltx_document">\n${paragraphs
    .map(
      (run, i) =>
        `<div id="p${i + 1}" class="ltx_para">\n<p id="p${i + 1}.1" class="ltx_p">${run}</p>\n</div>`,
    )
    .join('\n<div class="ltx_pagination ltx_role_newpage"></div>\n')}\n</article>`;

/** Whole-paper `\includepdf` articles as arxiv.org/html serves them. */
const NATIVE_INCLUDEPDF_ARTICLES = [
  ['one included file', includepdfArticle(includepdf('1-last', 'https://main.pdf'))],
  [
    'three included files in one paragraph',
    includepdfArticle(
      ['part1', 'part2', 'part3']
        .map((name) => includepdf('1-last', `https://${name}.pdf`))
        .join(''),
    ),
  ],
] as const;

/** Whole-paper `\includepdf` articles as ar5iv serves them. */
const AR5IV_INCLUDEPDF_ARTICLES = [
  ['one included file', includepdfArticle(includepdf('1-last', 'main.pdf'))],
  ['"See pages - of" one file', includepdfArticle(includepdf('-', 'supplement.pdf'))],
  [
    'two included files across a page break',
    includepdfArticle(includepdf('1-last', 'main.pdf'), includepdf('1-last', 'supplement.pdf')),
  ],
  [
    'one sentence per included page',
    includepdfArticle(
      Array.from({ length: 9 }, (_, i) => includepdf(String(i + 1), 'main.pdf')).join(''),
    ),
  ],
] as const;

/**
 * A paper that is front matter and nine included parts, written for `href`:
 * centered title and author lines, an abstract paragraph with inline math, a
 * keyword block, each one styled text rather than a heading, then the
 * `\includepdf` sentences and the `ltx_rdf` metadata LaTeXML closes with.
 */
const frontMatterArticle = (
  href: (part: number) => string,
) => `<article class="ltx_document ltx_leqno">
<div id="id1" class="ltx_logical-block">
<div id="p1" class="ltx_para">
<p id="p1.1" class="ltx_p ltx_align_center"><span id="p1.1.1" class="ltx_text ltx_font_bold">Front-matter title line</span></p>
<p id="p1.2" class="ltx_p ltx_align_center"><span id="p1.2.1" class="ltx_text" style="font-size:144%;">Author Name</span></p>
</div>
</div>
<div class="ltx_pagination ltx_role_newpage"></div>
<div id="p2" class="ltx_para">
<p id="p2.1" class="ltx_p ltx_align_center"><span id="p2.1.1" class="ltx_text ltx_font_smallcaps" style="font-size:120%;">Front-matter abstract heading</span></p>
</div>
<div id="p3" class="ltx_para ltx_noindent">
<p id="p3.1" class="ltx_p">Let <math id="p3.m1" class="ltx_Math" alttext="p&gt;0" display="inline" intent=":literal"><semantics><mrow><mi>p</mi><mo>&gt;</mo><mn>0</mn></mrow><annotation encoding="application/x-tex">p&gt;0</annotation></semantics></math> be front-matter abstract text.</p>
</div>
<div id="id2" class="ltx_logical-block ltx_minipage ltx_align_middle" style="width:345.0pt;">
<div id="p4" class="ltx_para">
<p id="p4.1" class="ltx_p"><span id="p4.1.1" class="ltx_text ltx_font_bold" style="font-size:90%;">Keywords.<span id="p4.1.1.1" class="ltx_text ltx_font_medium"> front matter</span></span></p>
</div>
</div>
<div class="ltx_pagination ltx_role_newpage"></div>
<div id="p5" class="ltx_para">
<p id="p5.1" class="ltx_p">${Array.from({ length: 9 }, (_, i) => includepdf('-', href(i + 1))).join('')}</p>
</div><div class="ltx_rdf" about="" property="dcterms:creator" content="Author Name"></div>
<div class="ltx_rdf" about="" property="dcterms:title" content="Front-matter title line"></div>

</article>`;

/**
 * A thesis whose cover is an included PDF, its headings resized: LaTeXML gives
 * a resized heading a `style` beside its class, and a font class among the
 * title classes (#66). Each case is the article, the titles its outline lists
 * in order with their levels, and one styled title.
 */
const STYLED_THESIS_ARTICLES = [
  [
    'sans-serif headings at 144% and 120%',
    `<article class="ltx_document" lang="en">
<div id="p1" class="ltx_para">
<p id="p1.1" class="ltx_p">${includepdf('-', 'https://cover.pdf')}</p>
</div>
<div class="ltx_TOC"><h6 class="ltx_title ltx_title_contents">Contents</h6></div>
<section id="Ch1" class="ltx_chapter">
<h3 class="ltx_title ltx_title_chapter"><span class="ltx_tag ltx_tag_chapter">Chapter 1 </span>Introduction</h3>
<section id="Ch1.S1" class="ltx_section">
<h4 class="ltx_title ltx_font_sansserif ltx_title_section" style="font-size:144%;">1.1  Scope</h4>
<div id="Ch1.S1.p1" class="ltx_para"><p id="Ch1.S1.p1.1" class="ltx_p">Body text.</p></div>
<section id="Ch1.S1.SS1" class="ltx_subsection">
<h5 class="ltx_title ltx_font_sansserif ltx_title_subsection" style="font-size:120%;">1.1.1  Detail</h5>
<section id="Ch1.S1.SS1.SSS0.Px1" class="ltx_paragraph">
<h6 class="ltx_title ltx_title_paragraph">Note</h6>
<div id="Ch1.S1.SS1.SSS0.Px1.p1" class="ltx_para"><p id="Ch1.S1.SS1.SSS0.Px1.p1.1" class="ltx_p">Body text.</p></div>
</section>
</section>
</section>
</section>
<section id="bib" class="ltx_bibliography">
<h3 class="ltx_title ltx_title_bibliography">Bibliography</h3>
</section>
</article>`,
    [
      { level: 2, title: 'Chapter 1 Introduction' },
      { level: 3, title: '1.1 Scope' },
      { level: 4, title: '1.1.1 Detail' },
      { level: 5, title: 'Note' },
      { level: 2, title: 'Bibliography' },
    ],
    '1.1 Scope',
  ],
  [
    'every heading at 90%',
    `<article class="ltx_document">
<div id="p1" class="ltx_para">
<p id="p1.1" class="ltx_p">${includepdf('-', 'https://covers/front')}</p>
</div>
<section id="Sx1" class="ltx_section">
<h4 class="ltx_title ltx_title_section" style="font-size:90%;">Abstract</h4>
<div id="Sx1.p1" class="ltx_para"><p id="Sx1.p1.1" class="ltx_p">Body text.</p></div>
</section>
<div class="ltx_TOC"><h6 class="ltx_title ltx_title_contents">Contents</h6></div>
<section id="Pt1" class="ltx_part">
<h2 class="ltx_title ltx_title_part" style="font-size:90%;"><span class="ltx_tag ltx_tag_part">Part I </span>Introduction</h2>
<section id="Ch1" class="ltx_chapter">
<h3 class="ltx_title ltx_title_chapter" style="font-size:90%;"><span class="ltx_tag ltx_tag_chapter">Chapter 1 </span>Overview</h3>
<section id="Ch1.S1" class="ltx_section">
<h4 class="ltx_title ltx_title_section" style="font-size:90%;"><span class="ltx_tag ltx_tag_section">1 </span>Motivation</h4>
<section id="Ch1.S1.SS1" class="ltx_subsection">
<h5 class="ltx_title ltx_title_subsection" style="font-size:90%;"><span class="ltx_tag ltx_tag_subsection">1 </span>Setting</h5>
<section id="Ch1.S1.SS1.SSS1" class="ltx_subsubsection">
<h6 class="ltx_title ltx_title_subsubsection" style="font-size:90%;">Case</h6>
<div id="Ch1.S1.SS1.SSS1.p1" class="ltx_para"><p id="Ch1.S1.SS1.SSS1.p1.1" class="ltx_p">Body text.</p></div>
</section>
</section>
</section>
</section>
</section>
<section id="bib" class="ltx_bibliography">
<h3 class="ltx_title ltx_title_bibliography" style="font-size:80%;">Bibliography</h3>
</section>
</article>`,
    [
      { level: 3, title: 'Abstract' },
      { level: 1, title: 'Part I Introduction' },
      { level: 2, title: 'Chapter 1 Overview' },
      { level: 3, title: '1 Motivation' },
      { level: 4, title: '1 Setting' },
      { level: 5, title: 'Case' },
      { level: 2, title: 'Bibliography' },
    ],
    '1 Motivation',
  ],
] as const;

/**
 * A sectioned paper as both HTML rungs render it: title and abstract (which no
 * outline lists), sections whose numbers sit in `ltx_tag` spans, a subsection
 * with a run-in paragraph heading, a subsubsection, and the bibliography; a
 * figure and an SVG object whose paths start with `assets`; a citation, the
 * empty `mailto:` link LaTeXML writes for an author email, and an absolute
 * code link.
 */
const sectionedArticle = (assets: string) => `<article class="ltx_document ltx_authors_1line">
<h1 class="ltx_title ltx_title_document">Document title</h1>
<div class="ltx_authors">
<span class="ltx_creator ltx_role_author"><span class="ltx_personname">Author Name</span><span class="ltx_author_notes"><span class="ltx_author_notes_content">
<span class="ltx_contact ltx_role_email"><span class="ltx_contact_name">Email: </span><a href="mailto:"><span id="id2" class="ltx_text ltx_font_typewriter">author@example.org</span></a>
</span></span></span></span></div>
<div class="ltx_abstract">
<h6 class="ltx_title ltx_title_abstract">Abstract</h6>
<p id="id1.id1" class="ltx_p">Abstract text.</p>
</div>
<section id="S1" class="ltx_section">
<h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Introduction</h2>
<div id="S1.p1" class="ltx_para"><p id="S1.p1.1" class="ltx_p">Body text <cite class="ltx_cite ltx_citemacro_citep">[<a href="#bib.bib1" title="" class="ltx_ref">1</a>]</cite>.</p></div>
</section>
<section id="S2" class="ltx_section">
<h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">2 </span>Method</h2>
<figure id="S2.F1" class="ltx_figure"><img src="${assets}Figures/x1.png" id="S2.F1.g1" class="ltx_graphics ltx_centering ltx_img_portrait" style="aspect-ratio:912/1344;" width="912" height="1344" alt="Refer to caption">
<figcaption class="ltx_caption ltx_centering"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Caption text.</figcaption>
</figure>
<section id="S2.SS1" class="ltx_subsection">
<h3 class="ltx_title ltx_title_subsection"><span class="ltx_tag ltx_tag_subsection">2.1 </span>Setup</h3>
<section id="S2.SS1.SSS0.Px1" class="ltx_paragraph">
<h5 class="ltx_title ltx_title_paragraph">First:</h5>
<div id="S2.SS1.SSS0.Px1.p1" class="ltx_para"><p id="S2.SS1.SSS0.Px1.p1.1" class="ltx_p">Code at <a href="https://github.com/example/code" title="" class="ltx_ref ltx_url ltx_font_typewriter">https://github.com/example/code</a>.</p></div>
</section>
</section>
<section id="S2.SS2" class="ltx_subsection">
<h3 class="ltx_title ltx_title_subsection"><span class="ltx_tag ltx_tag_subsection">2.2 </span>Analysis</h3>
<section id="S2.SS2.SSS1" class="ltx_subsubsection">
<h4 class="ltx_title ltx_title_subsubsection"><span class="ltx_tag ltx_tag_subsubsection">2.2.1 </span>Bounds</h4>
<figure id="S2.F2" class="ltx_figure"><object type="image/svg+xml" data="${assets}x2.svg" id="S2.F2.g1" class="ltx_graphics ltx_img_landscape" style="aspect-ratio:476/241;" width="476" height="241"></object>
<figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 2: </span>Caption text.</figcaption>
</figure>
</section>
</section>
</section>
<section id="bib" class="ltx_bibliography">
<h2 class="ltx_title ltx_title_bibliography">References</h2>
<ul class="ltx_biblist">
<li id="bib.bib1" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[1]</span><span class="ltx_bibblock">A. Author. Cited work.</span></li>
</ul>
</section>
</article>`;

/** The outline `sectionedArticle` gives on either rung, as level and title. */
const SECTIONED_OUTLINE = [
  { level: 1, title: '1 Introduction' },
  { level: 1, title: '2 Method' },
  { level: 2, title: '2.1 Setup' },
  { level: 4, title: 'First:' },
  { level: 2, title: '2.2 Analysis' },
  { level: 3, title: '2.2.1 Bounds' },
  { level: 1, title: 'References' },
];

/** `sectionedArticle` as arxiv.org/html serves 2401.12345v1, its asset paths relative. */
const SECTIONED_NATIVE_PAGE = nativePage('2401.12345v1', sectionedArticle('2401.12345v1/'));
/** `sectionedArticle` as ar5iv serves 2401.12345, its asset paths root-relative. */
const SECTIONED_AR5IV_PAGE = ar5ivPage('2401.12345', sectionedArticle('/html/2401.12345/assets/'));

/**
 * A paper with no `\section`: LaTeXML renders its subsections as `<h2>`. Its
 * theorems carry `ltx_title_theorem` headings, and its bibliography an
 * `ltx_ERROR undefined` span where a macro was undefined.
 */
const SUBSECTIONS_ONLY_ARTICLE = `<article class="ltx_document">
<h1 class="ltx_title ltx_title_document">Document title</h1>
<div class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6>
<p id="id1.id1" class="ltx_p">Abstract text.</p>
</div>
<section id="C0.S0.SSx1" class="ltx_subsection">
<h2 class="ltx_title ltx_title_subsection">1</h2>

</section>
<div id="id38" class="ltx_para">
<p id="id38.1" class="ltx_p">Body text with <math id="id38.1.1" class="ltx_Math" alttext="E" display="inline" intent=":literal"><semantics><mi>E</mi><annotation encoding="application/x-tex">E</annotation></semantics></math>.</p>
</div>
<div id="id39" class="ltx_theorem ltx_theorem_proclaim">
<h6 class="ltx_title ltx_title_theorem">Theorem</h6>
<div id="id39.1" class="ltx_para"><p id="id39.1.1" class="ltx_p">Theorem text.</p></div>
</div>
<section id="C0.S0.SSx2" class="ltx_subsection">
<h2 class="ltx_title ltx_title_subsection">2</h2>

</section>
<section id="bib" class="ltx_bibliography">
<h2 class="ltx_title ltx_title_bibliography">References</h2>

<ul class="ltx_biblist">
<li id="bibliography0.bibx1" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">1</span>
<span class="ltx_bibblock"><span id="bibliography0.bibx1.1" class="ltx_text ltx_bib_authors">A. Author</span>, <span id="bibliography0.bibx1.3" class="ltx_text">(<span id="bibliography0.bibx1.3.3.1" class="ltx_ERROR undefined">\\customcmd</span>Translated.</span>)</span></li>
</ul>
</section>
</article>`;

/**
 * A legacy-ID paper's render: arxiv.org/html writes a figure path under the
 * ID's last segment (`0601001v2/f1.png`), which resolves under the archive. Its
 * appendix and bibliography sit inside the article.
 */
const LEGACY_FIGURE_ARTICLE = `<article class="ltx_document ltx_authors_1line">
<section id="S1" class="ltx_section">
<h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">I </span>Introduction</h2>
<figure id="S1.F1" class="ltx_figure"><img src="0601001v2/f1.png" id="S1.F1.g1" class="ltx_graphics ltx_centering ltx_img_landscape" style="aspect-ratio:598/300;" width="598" height="300" alt="Refer to caption">
<figcaption class="ltx_caption ltx_centering"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Caption text.</figcaption>
</figure>
</section>
<section id="A1" class="ltx_appendix">
<h2 class="ltx_title ltx_title_appendix"><span class="ltx_tag ltx_tag_appendix">Appendix A </span>Derivation
</h2>
<div id="A1.p1" class="ltx_para"><p id="A1.p1.1" class="ltx_p">Appendix text.</p></div>
</section>
<section id="bib" class="ltx_bibliography">
<h2 class="ltx_title ltx_title_bibliography">References</h2>
<ul class="ltx_biblist"><li id="bib.bib1" class="ltx_bibitem"><span class="ltx_bibblock">A. Author. Cited work.</span></li></ul>
</section>
</article>`;

type HtmlRung = 'arxiv_html' | 'ar5iv';

/** Pages that are renders, each with the rung that serves it: the corpus renders, then synthetic ones. */
const RENDER_PAGES: ReadonlyArray<readonly [string, HtmlRung, string]> = [
  ['corpus render/arxiv-2405.03599v3', 'arxiv_html', corpusPage('render/arxiv-2405.03599v3')],
  ['corpus render/arxiv-2409.09856v3', 'arxiv_html', corpusPage('render/arxiv-2409.09856v3')],
  ['corpus render/ar5iv-1906.00591', 'ar5iv', corpusPage('render/ar5iv-1906.00591')],
  ['a sectioned paper', 'arxiv_html', SECTIONED_NATIVE_PAGE],
  ['a sectioned paper', 'ar5iv', SECTIONED_AR5IV_PAGE],
  [
    'subsections as <h2> beside an undefined-macro error span',
    'arxiv_html',
    nativePage('2401.12345v1', SUBSECTIONS_ONLY_ARTICLE),
  ],
  [
    'subsections as <h2> beside an undefined-macro error span',
    'ar5iv',
    ar5ivPage('2401.12345', SUBSECTIONS_ONLY_ARTICLE),
  ],
  [
    'a legacy-ID paper with an appendix',
    'arxiv_html',
    nativePage('astro-ph/0601001v2', LEGACY_FIGURE_ARTICLE),
  ],
  ...STYLED_THESIS_ARTICLES.map(
    ([name, article]) =>
      [
        `an included cover beside headings with ${name}`,
        'arxiv_html',
        nativePage('2401.12345v1', article),
      ] as const,
  ),
];

/** Pages whose article is `\includepdf` placeholders, at most beside front matter (#57). */
const PLACEHOLDER_PAGES: ReadonlyArray<readonly [string, HtmlRung, string]> = [
  ...NATIVE_INCLUDEPDF_ARTICLES.map(
    ([name, article]) => [name, 'arxiv_html', nativePage('2401.12345v1', article)] as const,
  ),
  ...AR5IV_INCLUDEPDF_ARTICLES.map(
    ([name, article]) => [name, 'ar5iv', ar5ivPage('2401.12345', article)] as const,
  ),
  [
    'front matter beside nine included parts',
    'arxiv_html',
    nativePage(
      '2401.12345v1',
      frontMatterArticle((n) => `https://parts/part${n}.pdf`),
    ),
  ],
  [
    'front matter beside nine included parts',
    'ar5iv',
    ar5ivPage(
      '2401.12345',
      frontMatterArticle((n) => `parts/part${n}.pdf`),
    ),
  ],
];

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockFetch.mockReset();
  // A request no test mocked is refused rather than answered with `undefined`.
  mockFetch.mockImplementation(async (url) => {
    throw new Error(`Unmocked request: ${url}`);
  });
  initArxivService();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// search()
// ---------------------------------------------------------------------------

describe('ArxivService.search', () => {
  it('parses search results from Atom feed', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.search('all:testing', {}, ctx);

    expect(result.total_results).toBe(1);
    expect(result.start).toBe(0);
    expect(result.papers).toHaveLength(1);
    expect(result.papers[0]).toMatchObject({
      id: '2401.12345v1',
      title: 'Test Paper Title',
      abstract: 'Test abstract.',
      authors: ['Alice', 'Bob'],
      primary_category: 'cs.AI',
      categories: ['cs.AI', 'cs.LG'],
      comment: '10 pages',
    });
  });

  it('sends a descriptive User-Agent identifying this client to arXiv', async () => {
    // arXiv community convention (cf. arxiv.py): include a UA so operators can
    // identify and contact maintainers if a client misbehaves.
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('all:test', {}, ctx);

    const init = mockFetch.mock.calls[0]?.[1];
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers['user-agent']).toMatch(/arxiv-mcp-server/);
    expect(headers['user-agent']).toMatch(/github\.com\/cyanheads\/arxiv-mcp-server/);
  });

  it('builds URL with correct query params', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('ti:attention', { maxResults: 5, sortBy: 'submitted', start: 10 }, ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/api/query');
    expect(url.searchParams.get('search_query')).toBe('ti:attention');
    expect(url.searchParams.get('max_results')).toBe('5');
    expect(url.searchParams.get('sortBy')).toBe('submittedDate');
    expect(url.searchParams.get('start')).toBe('10');
  });

  it("sends each sort criterion as arXiv's sortBy name, relevance when none is given", async () => {
    const ctx = createMockContext();
    const service = getArxivService();
    for (const sortBy of ['relevance', 'submitted', 'updated', undefined] as const) {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      await service.search('ti:attention', sortBy ? { sortBy } : {}, ctx);
    }
    expect(
      mockFetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('sortBy')),
    ).toEqual(['relevance', 'submittedDate', 'lastUpdatedDate', 'relevance']);
  });

  it("sends the sortBy for arXiv's own name given to the tool as sort_by (#105)", async () => {
    for (const sort_by of ['submittedDate', 'LastUpdatedDate', ' Updated ']) {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await runToolContract(arxivSearchPapers, {
        query: 'ti:transformer',
        sort_by,
      } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }
    expect(
      mockFetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('sortBy')),
    ).toEqual(['submittedDate', 'lastUpdatedDate', 'lastUpdatedDate']);
  });

  it('appends category filter to query with user query wrapped in parens', async () => {
    // Parens scope AND to the whole expression, not just the last bare token —
    // prevents "mixture of experts AND cat:cs.CL" from leaking across categories.
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('all:testing', { category: 'cs.AI' }, ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('search_query')).toBe('(all:testing) AND cat:cs.AI');
  });

  // Issue #20: the echo is the string that actually went on the wire. Before the
  // fix the handler echoed the raw input query, so a category filter vanished
  // from the reported query while still shaping the results.
  it('returns the wire query as effective_query, category wrapper included', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.search('all:testing', { category: 'cs.AI' }, ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(result.effective_query).toBe(url.searchParams.get('search_query'));
    expect(result.effective_query).toBe('(all:testing) AND cat:cs.AI');
  });

  // Issue #20 acceptance: replaying the echo as the bare query, with no filter
  // options at all, has to reach arXiv as the identical search_query — otherwise
  // a caller replaying it gets a different result set than was reported.
  it('replays effective_query to the identical wire query (category + date window)', async () => {
    // Fresh Response per call — a shared one throws ERR_BODY_ALREADY_USED.
    mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();

    const first = await service.search(
      'all:transformer',
      { category: 'cs.CL', submittedFrom: '2020-01-01', submittedTo: '2020-01-31' },
      ctx,
    );
    await service.search(first.effective_query, {}, ctx);

    const originalQuery = new URL(String(mockFetch.mock.calls[0]?.[0])).searchParams.get(
      'search_query',
    );
    const replayedQuery = new URL(String(mockFetch.mock.calls[1]?.[0])).searchParams.get(
      'search_query',
    );
    expect(replayedQuery).toBe(originalQuery);
    expect(originalQuery).toBe(
      '(all:transformer) AND cat:cs.CL AND submittedDate:[202001010000 TO 202002010000]',
    );
  });

  // Issue #121: a search with no query sends its filter clauses alone, joined
  // with AND and wrapped in nothing, and echoes that string.
  it('sends the filter clauses alone, AND-joined, for a search with no query', async () => {
    // Fresh Response per call — a shared one throws ERR_BODY_ALREADY_USED.
    mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    const window = 'submittedDate:[202611010000 TO 300001010000]';
    const cases: [SearchOptions, string][] = [
      [{ category: 'q-bio.GN' }, 'cat:q-bio.GN'],
      [{ submittedFrom: '2026-11-01' }, window],
      [{ category: 'q-bio.GN', submittedFrom: '2026-11-01' }, `cat:q-bio.GN AND ${window}`],
      [{ category: 'cs' }, '(cat:cs* OR cat:math.NA OR cat:eess.SY)'],
    ];

    const echoes: string[] = [];
    for (const [options] of cases) {
      echoes.push((await service.search(undefined, options, ctx)).effective_query);
    }

    const sent = mockFetch.mock.calls.map(([url]) => new URL(String(url)));
    expect(sent.map((url) => url.hostname)).toEqual(cases.map(() => 'export.arxiv.org'));
    expect(sent.map((url) => url.searchParams.get('search_query'))).toEqual(
      cases.map(([, wire]) => wire),
    );
    expect(echoes).toEqual(cases.map(([, wire]) => wire));
  });

  it('replays a no-query effective_query to the identical wire query', async () => {
    mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();

    const first = await service.search(
      undefined,
      { category: 'q-bio.GN', submittedFrom: '2026-11-01' },
      ctx,
    );
    await service.search(first.effective_query, {}, ctx);

    const [original, replayed] = mockFetch.mock.calls.map(([url]) =>
      new URL(String(url)).searchParams.get('search_query'),
    );
    expect(original).toBe('cat:q-bio.GN AND submittedDate:[202611010000 TO 300001010000]');
    expect(replayed).toBe(original);
  });

  it('serves arxiv_search_papers on a category and date window alone, on both surfaces', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    const result = await runToolContract(arxivSearchPapers, {
      category: 'q-bio.GN',
      submitted_from: '2026-11-01',
      sort_by: 'submitted',
      max_results: 10,
    } as never);

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.hostname).toBe('export.arxiv.org');
    const effective = 'cat:q-bio.GN AND submittedDate:[202611010000 TO 300001010000]';
    expect(Object.fromEntries(url.searchParams)).toStrictEqual({
      search_query: effective,
      start: '0',
      max_results: '10',
      sortBy: 'submittedDate',
      sortOrder: 'descending',
    });
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: effective,
      totalFound: 1,
      papers: [expect.objectContaining({ id: '2401.12345v1' })],
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain(`**Query:** \`${effective}\``);
    expect(text).toContain('2401.12345v1');
  });

  // Issue #32: a bare archive code has to reach the whole subtree. `cat:astro-ph`
  // alone is only the 105,380 legacy flat papers, not the 388,854-paper archive.
  it('wildcards a bare archive code to its subtree', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('dark matter', { category: 'astro-ph' }, ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('search_query')).toBe('(dark matter) AND cat:astro-ph*');
  });

  // Issue #32: `cat:math*` also prefix-matches math-ph, a physics archive with
  // 91,063 papers of its own. The spelled-out subtree keeps the prefix out;
  // math-ph comes back only as the canonical code of the math.MP alias (#99).
  it('avoids the math / math-ph prefix collision', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('manifold', { category: 'math' }, ctx);

    const searchQuery = new URL(String(mockFetch.mock.calls[0]?.[0])).searchParams.get(
      'search_query',
    );
    expect(searchQuery).toBe('(manifold) AND (cat:math.* OR cat:math OR cat:cs.IT OR cat:math-ph)');
    expect(searchQuery).not.toContain('cat:math*');
  });

  it('keeps a leaf code an exact match', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('folding', { category: 'q-bio.BM' }, ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('search_query')).toBe('(folding) AND cat:q-bio.BM');
  });

  it('accepts bare archive and group codes that used to be rejected', async () => {
    const ctx = createMockContext();
    const service = getArxivService();
    for (const category of ['astro-ph', 'cond-mat', 'cs', 'econ', 'q-fin', 'physics']) {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      await expect(service.search('anything', { category }, ctx)).resolves.toBeDefined();
    }
  });

  // Issue #27 — the date window reaches arXiv as a submittedDate clause, and the
  // upper bound is midnight of the day AFTER submitted_to. A same-day 2359 bound
  // would drop that day's last 59 seconds: arXiv compares the bound against the
  // full-precision submission timestamp, not a minute bucket.
  it('folds an inclusive date window into the wire query', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search(
      'all:transformer',
      { submittedFrom: '2020-01-01', submittedTo: '2020-01-31' },
      ctx,
    );

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('search_query')).toBe(
      '(all:transformer) AND submittedDate:[202001010000 TO 202002010000]',
    );
  });

  it('substitutes a sentinel for an omitted bound so the range stays well-formed', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('all:transformer', { submittedFrom: '2020-01-01' }, ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('search_query')).toBe(
      '(all:transformer) AND submittedDate:[202001010000 TO 300001010000]',
    );
  });

  it('emits adjacent windows that meet at one instant, leaving no gap', async () => {
    // Fresh Response per call — a shared one throws ERR_BODY_ALREADY_USED.
    mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('q', { submittedFrom: '2020-01-01', submittedTo: '2020-01-15' }, ctx);
    await service.search('q', { submittedFrom: '2020-01-16', submittedTo: '2020-01-31' }, ctx);

    const first = new URL(String(mockFetch.mock.calls[0]?.[0])).searchParams.get('search_query');
    const second = new URL(String(mockFetch.mock.calls[1]?.[0])).searchParams.get('search_query');
    expect(first).toContain('TO 202001160000]');
    expect(second).toContain('submittedDate:[202001160000 ');
  });

  it('rejects a date that is not a real calendar date', async () => {
    const ctx = createMockContext();
    const service = getArxivService();
    await expect(service.search('q', { submittedFrom: '2020-02-31' }, ctx)).rejects.toThrow(
      /not a real UTC calendar date/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects an inverted date window', async () => {
    const ctx = createMockContext();
    const service = getArxivService();
    await expect(
      service.search('q', { submittedFrom: '2024-05-01', submittedTo: '2024-04-01' }, ctx),
    ).rejects.toThrow(/is after submitted_to/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // Issue #132: arXiv answers HTTP 500 to a range holding a date that does not
  // exist, and nothing to one that ends before it starts. Which stamps count as
  // dates is tabled in date-window.test.ts; these prove the wiring.
  describe('date ranges written in the query (#132)', () => {
    const NOW_REFUSED = [
      'ti:attention AND submittedDate:[201702300000 TO 201712310000]',
      'submittedDate:[202301010000 TO 202301010061]',
      'lastUpdatedDate:[201702300000 TO 201712310000]',
      'lastUpdatedDate:[202301012400 TO 202301020000]',
      'submittedDate:[20230230 TO 20230331]',
      'submittedDate:[202312310000 TO 202301010000]',
      'lastUpdatedDate:[202312310000 TO 202301010000]',
      // Anywhere in the query, in any spelling arXiv is sent.
      'ti:graph OR submittedDate:[201702300000 TO 201712310000]',
      'ti:graph ANDNOT (cat:cs.CL AND (lastUpdatedDate:[201702300000 TO 201712310000]))',
      'SUBMITTEDDATE:[ 201702300000 to 201712310000 ]',
      // A bound that is not a stamp at all.
      'submittedDate:[2023-01-01 TO 2023-12-31]',
      'lastUpdatedDate:[2023-01-01T00:00:00Z TO NOW]',
      'submittedDate:[* TO 202301010000]',
    ];

    it.each(NOW_REFUSED)('refuses %s before any request', async (query) => {
      mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
      await expect(getArxivService().search(query, {}, createMockContext())).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_date_range' },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('names the range, the bound at fault, and a form that works', async () => {
      const failure = (query: string) =>
        getArxivService()
          .search(query, {}, createMockContext())
          .catch((err: unknown) => err as McpError);

      const impossible = await failure('lastUpdatedDate:[ 201702280000 TO 201702300000 ]');
      expect(impossible).toMatchObject({
        message:
          "'201702300000' in lastUpdatedDate:[201702280000 TO 201702300000] is not a date arXiv can read. Write each bound as YYYYMMDDHHMM in UTC, with a day that exists, hour 00-23, and minute 00-59, e.g. lastUpdatedDate:[202401010000 TO 202401312359].",
        data: {
          range: 'lastUpdatedDate:[201702280000 TO 201702300000]',
          bound: '201702300000',
          reason: 'invalid_date_range',
        },
      });
      const open = await failure('submittedDate:[20230101 TO *]');
      expect(open).toMatchObject({
        message:
          "'*' in submittedDate:[20230101 TO *] is not a date arXiv can read. Write each bound as YYYYMMDDHHMM in UTC, with a day that exists, hour 00-23, and minute 00-59, e.g. submittedDate:[202401010000 TO 202401312359]. For an open end, write 190001010000 as the first bound or 300001010000 as the second.",
        data: { bound: '*', reason: 'invalid_date_range' },
      });
      // The first unreadable bound is named, and the open end beside it is still answered.
      const both = await failure('submittedDate:[2023-01-01 TO *]');
      expect(both).toMatchObject({
        message:
          "'2023-01-01' in submittedDate:[2023-01-01 TO *] is not a date arXiv can read. Write each bound as YYYYMMDDHHMM in UTC, with a day that exists, hour 00-23, and minute 00-59, e.g. submittedDate:[202401010000 TO 202401312359]. For an open end, write 190001010000 as the first bound or 300001010000 as the second.",
        data: { bound: '2023-01-01', reason: 'invalid_date_range' },
      });
      const reversed = await failure('ti:x AND submittedDate:[2024 TO 202301]');
      expect(reversed).toMatchObject({
        message:
          'submittedDate:[2024 TO 202301] starts after it ends. Put the earlier bound first: submittedDate:[202301 TO 2024].',
        data: {
          range: 'submittedDate:[2024 TO 202301]',
          bound: '2024',
          reason: 'invalid_date_range',
        },
      });
    });

    it('fails the tool call on both surfaces, with a recovery that covers the query', async () => {
      const result = await runToolContract(arxivSearchPapers, {
        query: 'submittedDate:[201702300000 TO 201712310000]',
      });
      const recovery = arxivSearchPapers.errors?.find(
        (entry) => entry.reason === 'invalid_date_range',
      )?.recovery;
      expect(recovery).toContain('[YYYYMMDDHHMM TO YYYYMMDDHHMM]');
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining("'201702300000' in submittedDate:["),
          data: {
            bound: '201702300000',
            reason: 'invalid_date_range',
            recovery: { hint: recovery },
          },
        },
      });
      const text = readCommonMarkText(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      );
      expect(text).toContain("'201702300000' in submittedDate:[201702300000 TO 201712310000]");
      expect(text).toContain(`Recovery: ${recovery}`);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each([
      'submittedDate:[2023 TO 202301]',
      'submittedDate:[20230101 TO 20230131]',
      'submittedDate:[2023010125 TO 2023010300]',
      'submittedDate:[20230101000061 TO 20230131000000]',
      'submittedDate:[202301010000 TO 202301010000]',
      'lastUpdatedDate:[202402290000 TO 202403010000]',
      'submittedDate:[199101010000 TO 300001010000]',
      // No date to check: quoted text, a name in another case, a range with text
      // on its end, and a range arXiv's syntax does not close.
      'ti:"submittedDate:[201702300000 TO 201712310000]"',
      'LASTUPDATEDDATE:[201702300000 TO 201712310000]',
      'submittedDate:[201702300000 TO 201712310000]x',
      'submittedDate:[201702300000 TO',
    ])('still sends %s as written', async (query) => {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await getArxivService().search(query, {}, createMockContext());
      const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(url.searchParams.get('search_query')).toBe(query);
      expect(result.effective_query).toBe(query);
    });

    it('closes a window at the ceiling when submitted_to lies past it', async () => {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await getArxivService().search(
        'ti:attention AND cat:cs.CL',
        { submittedFrom: '2024-01-01', submittedTo: '9999-12-31' },
        createMockContext(),
      );
      expect(result.effective_query).toBe(
        '(ti:attention AND cat:cs.CL) AND submittedDate:[202401010000 TO 300001010000]',
      );
    });

    // Whatever window the bounds name, the echo has to pass the check above.
    it.each([
      { submittedTo: '1850-01-01' },
      { submittedTo: '1990-12-31' },
      { submittedTo: '9999-12-31' },
      { submittedFrom: '3500-01-01' },
      { submittedFrom: '3500-01-01', submittedTo: '9999-12-31' },
      { submittedFrom: '3000-01-02', submittedTo: '3000-01-02' },
    ])('replays the echo of a window at the edge of the sentinels: %j', async (options) => {
      mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
      const first = await getArxivService().search(undefined, options, createMockContext());
      const replay = await getArxivService().search(first.effective_query, {}, createMockContext());
      expect(first.effective_query).toMatch(/^submittedDate:\[\d{12} TO \d{12}\]$/);
      expect(replay.effective_query).toBe(first.effective_query);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  // Issue #144: arXiv's manual writes each query URL-encoded. Which forms are read
  // is tabled in url-encoding.test.ts; these prove the wiring.
  describe('a query copied URL-encoded from arXiv’s manual (#144)', () => {
    it.each([
      [
        'au:del_maestro+AND+submittedDate:[202301010600+TO+202401010600]',
        'au:del_maestro AND submittedDate:[202301010600 TO 202401010600]',
      ],
      [
        'au:del_maestro+ANDNOT+%28ti:checkerboard+OR+ti:Pyrochlore%29',
        'au:del_maestro ANDNOT (ti:checkerboard OR ti:Pyrochlore)',
      ],
      [
        'au:del_maestro+AND+ti:%22quantum+criticality%22',
        'au:del_maestro AND ti:"quantum criticality"',
      ],
      ['all:electron+AND+all:proton', 'all:electron AND all:proton'],
    ])('sends %s to arXiv as its plain form', async (query, plain) => {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await getArxivService().search(query, {}, createMockContext());
      const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(url.searchParams.get('search_query')).toBe(plain);
      expect(result.effective_query).toBe(plain);
    });

    it('reads the query before a category code is respelled and its subtree expanded', async () => {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await getArxivService().search(
        'cat:cs.na+AND+ti:attention',
        { submittedFrom: '2024-01-01', submittedTo: '2024-01-31' },
        createMockContext(),
      );
      expect(result.effective_query).toBe(
        '(cat:math.NA AND ti:attention) AND submittedDate:[202401010000 TO 202402010000]',
      );
    });

    it.each([
      ['submittedDate:[202302300000+TO+202303310000]', 'invalid_date_range'],
      ['cat:cs.CL+AND+lastUpdatedDate:[202312310000+TO+202301010000]', 'invalid_date_range'],
      ['cat:cs.CL+AND+*ransformer', 'invalid_request'],
    ])('refuses %s before any request', async (query, reason) => {
      mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
      await expect(getArxivService().search(query, {}, createMockContext())).rejects.toMatchObject({
        data: { reason },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each([
      'ti:C++ AND cat:cs.PL',
      'ti:graph+neural',
      'ti:path+TO+exascale',
      'ti:"quantum+AND+criticality"',
      'doi:10.1016/S0370-2693%2898%2900377-3',
    ])('still sends %s as written', async (query) => {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await getArxivService().search(query, {}, createMockContext());
      const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(url.searchParams.get('search_query')).toBe(query);
      expect(result.effective_query).toBe(query);
    });
  });

  // Issues #149, #155: typographic double quotes, inter-letter curly apostrophes,
  // f-ligatures, and decomposed accents normalize before arXiv sees them.
  describe('typographic quotes and Unicode normalization in search queries (#149, #155)', () => {
    it.each([
      ['ti:\u201Cattention is all you need\u201D', 'ti:"attention is all you need"'],
      ['au:\u201Cgeoffrey hinton\u201D AND cat:cs.LG', 'au:"geoffrey hinton" AND cat:cs.LG'],
      ['ti:\u00ABattention is all you need\u00BB', 'ti:"attention is all you need"'],
      ['ti:Hinton\u2019s', "ti:Hinton's"],
      ['ti:"Hawai\u2018i"', 'ti:"Hawai\'i"'],
      ['ti:"\uFB01nite elements"', 'ti:"finite elements"'],
      ['ti:"schro\u0308dinger"', 'ti:"schr\u00F6dinger"'],
    ])('sends %s to arXiv normalized as %s', async (query, plain) => {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await getArxivService().search(query, {}, createMockContext());
      const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(url.searchParams.get('search_query')).toBe(plain);
      expect(result.effective_query).toBe(plain);
    });

    it.each([
      'ti:"27\u201D monitor"',
      'ti:\u2018attention\u2019',
      'ti:27\u2019',
      'ti:27\u201D AND cat:cs.CL',
    ])('preserves %s as written', async (query) => {
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
      const result = await getArxivService().search(query, {}, createMockContext());
      const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(url.searchParams.get('search_query')).toBe(query);
      expect(result.effective_query).toBe(query);
    });
  });

  // Issue #140: arXiv answers HTTP 500 to a term that starts with a wildcard.
  // Which terms those are is tabled in query.test.ts; these prove the wiring.
  describe('a term that starts with a wildcard (#140)', () => {
    it.each([
      'ti:*ransformer',
      'ti:?ransformer',
      '*',
      '?',
      'cat:cs.CL AND ti:*ransformer',
      'ti:graph OR (au:hinton ANDNOT *ransformer)',
      'doi:*PhysRevD',
    ])('refuses %s before any request', async (query) => {
      mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
      await expect(getArxivService().search(query, {}, createMockContext())).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidRequest,
        data: { reason: 'invalid_request' },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each([
      [
        'cat:cs.CL AND ti:*ransformer',
        'ti:*ransformer',
        "arXiv cannot search 'ti:*ransformer': it starts with a * or ? wildcard. Put at least one letter or digit before the wildcard, as in ti:transform*.",
      ],
      [
        'what is attention ?',
        '?',
        "arXiv cannot search '?': it starts with a * or ? wildcard. Remove it, or put at least one letter or digit before the wildcard.",
      ],
      [
        'doi:*PhysRevD.50.4079',
        'doi:*PhysRevD.50.4079',
        "arXiv cannot search 'doi:*PhysRevD.50.4079': it starts with a * or ? wildcard. Give the DOI from its start, as in doi:10.1103/PhysRevD.50.4079.",
      ],
    ])('names the term in %s and what to change', async (query, term, message) => {
      const err = await getArxivService()
        .search(query, {}, createMockContext())
        .catch((caught: unknown) => caught as McpError);
      expect(err).toMatchObject({ message, data: { term, reason: 'invalid_request' } });
    });

    it('fails the tool call on both surfaces, with a recovery that names the wildcard', async () => {
      const result = await runToolContract(arxivSearchPapers, {
        query: 'ti:*ransformer AND cat:cs.CL',
      });
      const recovery = arxivSearchPapers.errors?.find(
        (entry) => entry.reason === 'invalid_request',
      )?.recovery;
      expect(recovery).toContain('before a * or ? wildcard');
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidRequest,
          message: expect.stringContaining("arXiv cannot search 'ti:*ransformer'"),
          data: { reason: 'invalid_request', recovery: { hint: recovery } },
        },
      });
      const text = readCommonMarkText(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      );
      expect(text).toContain("arXiv cannot search 'ti:*ransformer'");
      expect(text).toContain(`Recovery: ${recovery}`);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(['ti:*', 'jr: *', 'ti:superconduct*', 'what?', 'ti:"*ransformer"', 'cat:c?.CL'])(
      'still sends %s as written',
      async (query) => {
        mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
        await getArxivService().search(query, {}, createMockContext());
        const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
        expect(url.searchParams.get('search_query')).toBe(query);
      },
    );
  });

  it('wraps multi-word unprefixed queries so category scopes the whole expression', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();
    await service.search('mixture of experts', { category: 'cs.CL' }, ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('search_query')).toBe('(mixture of experts) AND cat:cs.CL');
  });

  it('rejects unknown categories with a near-match suggestion', async () => {
    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.search('llm', { category: 'cs.INVALID' }, ctx)).rejects.toThrow(
      /Unknown arXiv category 'cs\.INVALID'\. Did you mean: cs\./,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects unknown categories outside the taxonomy with edit-distance fallback', async () => {
    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.search('anything', { category: 'foo.BAR' }, ctx)).rejects.toThrow(
      /Unknown arXiv category 'foo\.BAR'/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // Issue #118: arXiv's cat: ignores case (cat:cs.cl, cat:CS.CL, and cat:cs.CL
  // total 127,055 each), so a code in another case is read as its taxonomy
  // spelling before the category check and the query build, and takes the
  // archive and alias expansion the canonical code gets.
  describe('category codes in another case (#118)', () => {
    const COUNTER = 'arxiv.category_code.folded';
    const LOG_LINE = 'Category code read as its taxonomy spelling';
    let metrics: RecordedMetrics;

    beforeEach(() => {
      metrics = recordMetrics();
      mockFetch.mockImplementation(async () => atomResponse(ATOM_EMPTY));
    });

    afterEach(() => {
      metrics.restore();
      categoryCase.normalize = true;
    });

    /** Search on the live path: the `search_query` sent, the echo, and the info lines logged. */
    async function searched(query: string | undefined, options: SearchOptions = {}) {
      const ctx = createMockContext();
      const result = await getArxivService().search(query, options, ctx);
      const sent = new URL(String(mockFetch.mock.calls.at(-1)?.[0])).searchParams.get(
        'search_query',
      );
      const logged = (ctx.log as MockContextLogger).calls.filter((c) => c.level === 'info');
      return { echo: result.effective_query, logged, sent };
    }

    it.each([
      ['cat:cs.cl', 'cat:cs.CL'],
      ['cat:CS.CL', 'cat:cs.CL'],
      ['cat:"cs.cl"', 'cat:cs.CL'],
      ['CAT:Cs.Cl', 'CAT:Cs.Cl'],
      ['cat:CS', '(cat:cs* OR cat:math.NA OR cat:eess.SY)'],
      ['cat:ASTRO-PH', 'cat:astro-ph*'],
      ['cat:cs.na', 'cat:math.NA'],
      ['cat:CS.*', '(cat:cs.* OR cat:math.NA OR cat:eess.SY)'],
      ['cat:cs.n*', '(cat:cs.N* OR cat:math.NA)'],
      [
        'ti:attention AND (cat:cs.lg OR cat:STAT.ml)',
        'ti:attention AND (cat:cs.LG OR cat:stat.ML)',
      ],
    ])('sends %s to arXiv as %s and echoes it', async (query, wire) => {
      const { echo, sent } = await searched(query);
      expect(sent).toBe(wire);
      expect(echo).toBe(wire);
    });

    it.each([
      ['cs.cl', '(transformer) AND cat:cs.CL'],
      [' cs.CL ', '(transformer) AND cat:cs.CL'],
      ['CS', '(transformer) AND (cat:cs* OR cat:math.NA OR cat:eess.SY)'],
      ['CS.NA', '(transformer) AND cat:math.NA'],
    ])('accepts category %j as its taxonomy spelling', async (category, wire) => {
      const { echo, sent } = await searched('transformer', { category });
      expect(sent).toBe(wire);
      expect(echo).toBe(wire);
    });

    // A search with no query (#121) folds its category option alone.
    it.each([
      ['CS.CL', 'cat:cs.CL', 'cs.CL'],
      ['CS', '(cat:cs* OR cat:math.NA OR cat:eess.SY)', 'cs'],
    ])(
      'serves category %j with no query as %s, logging and counting the fold once',
      async (category, wire, searchedCode) => {
        const { echo, logged, sent } = await searched(undefined, { category });
        expect(sent).toBe(wire);
        expect(echo).toBe(wire);
        expect(logged).toEqual([
          {
            level: 'info',
            msg: LOG_LINE,
            data: { input: 'category', written: category, searched: searchedCode },
          },
        ]);
        expect(metrics.adds(COUNTER)).toEqual([{ value: 1, attributes: { input: 'category' } }]);
      },
    );

    it('carries the folded category to both tool surfaces', async () => {
      const result = await runToolContract(arxivSearchPapers, {
        query: 'transformer',
        category: 'CS.cl',
      } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        effectiveQuery: '(transformer) AND cat:cs.CL',
      });
      const text = result.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('');
      expect(text).toContain('(transformer) AND cat:cs.CL');
      expect(text).not.toContain('CS.cl');
    });

    it('still rejects a category no searchable code matches in any case, naming it as written', async () => {
      for (const category of ['zz.unknown', 'cs.', 'CS.*', '__proto__', 'constructor']) {
        await expect(
          getArxivService().search('transformer', { category }, createMockContext()),
        ).rejects.toMatchObject({ data: { reason: 'unknown_category', category } });
      }
      expect(mockFetch).not.toHaveBeenCalled();
      expect(metrics.adds(COUNTER)).toEqual([]);
    });

    it('sends a cat: operand naming no searchable code as written', async () => {
      for (const [query, wire] of [
        ['cat:zz.unknown', 'cat:zz.unknown'],
        // A subsumed archive keeps its literal meaning (#99).
        ['cat:CHAO-DYN', 'cat:CHAO-DYN'],
        ['cat:zz*', 'cat:zz*'],
      ] as const) {
        expect((await searched(query)).sent).toBe(wire);
      }
      expect(metrics.adds(COUNTER)).toEqual([]);
    });

    it('keeps the echo of a query already in taxonomy spelling byte for byte', async () => {
      for (const [query, wire] of [
        ['cat:cs.CL', 'cat:cs.CL'],
        ['CAT:cs.CL', 'CAT:cs.CL'],
        ['cat:cs', '(cat:cs* OR cat:math.NA OR cat:eess.SY)'],
        ['cat:cs.N*', '(cat:cs.N* OR cat:math.NA)'],
        // A cat: inside a quoted phrase is a term, not an operand.
        ['ti:"cat:cs.cl is a term"', 'ti:"cat:cs.cl is a term"'],
      ] as const) {
        const { echo, logged, sent } = await searched(query);
        expect(sent).toBe(wire);
        expect(echo).toBe(wire);
        expect(logged).toEqual([]);
      }
      expect(mockFetch).toHaveBeenCalledTimes(5);
      expect(metrics.adds(COUNTER)).toEqual([]);
    });

    it.each([true, false])(
      'canonicalizes only complete date operands with category normalization %s (#129)',
      async (normalize) => {
        categoryCase.normalize = normalize;
        const range = 'submittedDate:[202307220000 TO 202307230000]';
        const mixed = 'SUBMITTEDDATE:[ 202307220000 to 202307230000 ]';
        const literal = `AU:"Hinton cat:cs.cl ${mixed} G"`;
        const before = `(${mixed} OR submittedDate:[202307220000 to 202307230000])  AND ${literal}`;
        const wire = `(${range} OR ${range})  AND ${literal}`;
        expect(await searched(before)).toEqual({ sent: wire, echo: wire, logged: [] });
        for (const query of [
          'Ti:sapphire',
          'Co:ZnO',
          'Au:Ag',
          'TI:graphene',
          'Cat:1',
          'CAT:Cs.Cl',
          'CAT:cs',
          'AU:"Hinton G"',
          'submittedDate:[2024 to 2025]',
          'SUBMITTEDDATE:[2024 TO 2025]',
          `ti:"${mixed}"`,
          `"${mixed}"`,
          `not${mixed}`,
        ]) {
          expect(await searched(query)).toEqual({ sent: query, echo: query, logged: [] });
        }
        expect(metrics.adds(COUNTER)).toEqual([]);
      },
    );

    it('logs and counts each respelled code once, and nothing for a code already canonical', async () => {
      const { logged } = await searched('cat:cs.cl OR cat:CS.* OR cat:math.AG', {
        category: 'Q-BIO',
      });
      expect(logged).toEqual([
        {
          level: 'info',
          msg: LOG_LINE,
          data: { input: 'category', written: 'Q-BIO', searched: 'q-bio' },
        },
        {
          level: 'info',
          msg: LOG_LINE,
          data: { input: 'query', written: 'cs.cl', searched: 'cs.CL' },
        },
        {
          level: 'info',
          msg: LOG_LINE,
          data: { input: 'query', written: 'CS.*', searched: 'cs.*' },
        },
      ]);
      expect(metrics.adds(COUNTER)).toEqual([
        { value: 1, attributes: { input: 'category' } },
        { value: 1, attributes: { input: 'query' } },
        { value: 1, attributes: { input: 'query' } },
      ]);
    });

    it('with ARXIV_NORMALIZE_CATEGORY_CASE=false, reads every code as written', async () => {
      categoryCase.normalize = false;
      for (const [query, wire] of [
        ['cat:cs.cl', 'cat:cs.cl'],
        ['cat:"cs.cl"', 'cat:cs.cl'],
        ['cat:CS', 'cat:CS'],
        ['cat:ASTRO-PH', 'cat:ASTRO-PH'],
        ['cat:cs.na', 'cat:cs.na'],
        ['cat:CS.*', 'cat:CS.*'],
        ['cat:cs.n*', 'cat:cs.n*'],
      ] as const) {
        const { echo, logged, sent } = await searched(query);
        expect(sent).toBe(wire);
        expect(echo).toBe(wire);
        expect(logged).toEqual([]);
      }
      for (const category of ['cs.cl', ' cs.CL ', 'CS']) {
        await expect(
          getArxivService().search('transformer', { category }, createMockContext()),
        ).rejects.toMatchObject({ data: { reason: 'unknown_category', category } });
      }
      expect(mockFetch).toHaveBeenCalledTimes(7);
      expect(metrics.adds(COUNTER)).toEqual([]);
    });
  });

  it('fails fast on "Rate exceeded" plain-text response without retrying', async () => {
    // arXiv returns 200 OK with `Rate exceeded.` body when throttling. Retrying
    // violates arXiv's 3s crawl etiquette and amplifies the throttle — surface
    // the rate-limit immediately. See issue #8.
    mockFetch.mockResolvedValueOnce(
      new Response('Rate exceeded.', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    );

    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.search('all:test', {}, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('fails fast on 4xx without retrying', async () => {
    // arXiv returns HTTP 400 for bad input (e.g., non-integer max_results) with
    // an atom+xml content-type. These are permanent client errors and must not
    // be retried — see https://github.com/cyanheads/arxiv-mcp-server/issues/1.
    mockFetch.mockResolvedValueOnce(
      new Response('<feed/>', {
        status: 400,
        headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
      }),
    );
    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.search('bad query', {}, ctx)).rejects.toThrow(/HTTP 400/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries on 5xx transient server error', async () => {
    mockFetch
      .mockResolvedValueOnce(
        new Response('<feed/>', {
          status: 503,
          headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
        }),
      )
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE));

    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.search('all:test', {}, ctx);

    expect(result.papers).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('fails fast on fetch timeout without retrying', async () => {
    // AbortSignal.timeout fires when arXiv hangs (typically connection-layer
    // throttling). The previous classification wrapped this as ServiceUnavailable
    // and retried, doubling caller-visible latency and upstream load. Surface as
    // Timeout and let the caller back off. See production logs 2026-05-08
    // (sessionId fae92e81…, requests with rootCause TimeoutError, durationMs 60-90s).
    const timeoutErr = Object.assign(new Error('The operation timed out.'), {
      name: 'TimeoutError',
    });
    mockFetch.mockRejectedValueOnce(timeoutErr);

    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.search('all:test', {}, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('fails fast on HTTP 429 and surfaces Retry-After header', async () => {
    // 429 means arXiv is throttling — retrying makes it worse. Surface the
    // Retry-After header so clients can honor the cooldown. See issue #8.
    mockFetch.mockResolvedValueOnce(
      new Response('<feed/>', {
        status: 429,
        headers: {
          'content-type': 'application/atom+xml; charset=UTF-8',
          'retry-after': '60',
        },
      }),
    );

    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.search('all:test', {}, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { status: 429, retryAfter: 60 },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // The clock reads 2026-10-18T00:00:00Z, so each date below is 12 seconds ahead.
  it.each([
    ['delta-seconds', '12', 12],
    ['an IMF-fixdate', 'Sun, 18 Oct 2026 00:00:12 GMT', 12],
    ['an rfc850-date', 'Sunday, 18-Oct-26 00:00:12 GMT', 12],
    ['an asctime-date, which is in GMT', 'Sun Oct 18 00:00:12 2026', 12],
    // Past the 30 s cap on the server's own cooldown, arXiv's wait is still the one named.
    ['more than the cooldown cap', '60', 60],
    ['a date past the cooldown cap', 'Sun, 18 Oct 2026 01:00:00 GMT', 3600],
    // Shorter than the 5 s base cooldown, which holds the next call that long anyway.
    ['less than the base cooldown', '1', 5],
    ['zero', '0', 5],
    ['a date already past', 'Sun, 18 Oct 2026 00:00:00 GMT', 5],
    // Neither RFC 9110 form: arXiv named no wait, so the base cooldown is the one to name.
    ['a fraction', '12.5', 5],
    ['an ISO 8601 date', '2026-10-18T00:00:12Z', 5],
    ['words', 'soon', 5],
    ['nothing', undefined, 5],
  ])(
    'names one wait for a 429 whose Retry-After is %s, in whole seconds (#161, #169)',
    async (_label, header, retryAfter) => {
      vi.useFakeTimers({ now: Date.UTC(2026, 9, 18), toFake: ['Date'] });
      try {
        mockFetch.mockResolvedValueOnce(
          new Response('Rate exceeded.', {
            status: 429,
            ...(header !== undefined && { headers: { 'retry-after': header } }),
          }),
        );
        const failure = await getArxivService()
          .search('all:test', {}, createMockContext())
          .catch((err: unknown) => err);

        expect(failure).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          message: `arXiv rate limit exceeded. Wait ${retryAfter} s before the next call.`,
          data: { reason: 'rate_limited', status: 429, retryAfter },
        });
        const { data } = failure as { data: Record<string, unknown> };
        expect(data).not.toHaveProperty('cooldownAppliedMs');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('honors Retry-After at the queue level — subsequent calls wait the cooldown', async () => {
    // When arXiv signals throttle, the cooldown applies to ALL queued calls,
    // not just the one that hit the rate-limit. Otherwise N concurrent callers
    // each hit the same rate-limit window in parallel. Retry-After larger than
    // the adaptive base (5s) wins; smaller values are floored by the adaptive
    // formula. See issues #8, #9.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // Call 1: 429 with Retry-After: 8 (seconds) — larger than adaptive 5s base
      mockFetch.mockResolvedValueOnce(
        new Response('<feed/>', {
          status: 429,
          headers: {
            'content-type': 'application/atom+xml; charset=UTF-8',
            'retry-after': '8',
          },
        }),
      );
      // Call 2: success (should fire only after the 8s cooldown)
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));

      const service = getArxivService();
      const p1 = service.search('first', {}, createMockContext());
      const p2 = service.search('second', {}, createMockContext());

      await expect(p1).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      // After p1 settled, only one fetch has happened.
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Advance just shy of the cooldown — second call still waiting.
      await vi.advanceTimersByTimeAsync(7500);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Advance past the cooldown — second call dispatches and resolves.
      await vi.advanceTimersByTimeAsync(700);
      const result = await p2;
      expect(result.papers).toHaveLength(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds queued calls 30 seconds at most, however long a wait arXiv names (#169)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockFetch.mockResolvedValueOnce(
        new Response('Rate exceeded.', { status: 429, headers: { 'retry-after': '600' } }),
      );
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));

      const service = getArxivService();
      const throttled = service.search('first', {}, createMockContext());
      const queued = service.search('second', {}, createMockContext());

      await expect(throttled).rejects.toMatchObject({ data: { retryAfter: 600 } });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await queued).papers).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('grows cooldown geometrically on consecutive rate-limit hits (issue #9)', async () => {
    // First hit: 5s, second: 10s, third: 20s, fourth: 30s (capped). The error
    // data surfaces the wait and consecutiveRateLimits so callers can
    // self-throttle.
    const rateLimited200 = (): Response =>
      new Response('Rate exceeded.', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    mockFetch
      .mockResolvedValueOnce(rateLimited200())
      .mockResolvedValueOnce(rateLimited200())
      .mockResolvedValueOnce(rateLimited200())
      .mockResolvedValueOnce(rateLimited200());

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const service = getArxivService();
      const expected = [
        { retryAfter: 5, consecutiveRateLimits: 1, advance: 5_100 },
        { retryAfter: 10, consecutiveRateLimits: 2, advance: 10_100 },
        { retryAfter: 20, consecutiveRateLimits: 3, advance: 20_100 },
        { retryAfter: 30, consecutiveRateLimits: 4, advance: 0 },
      ];
      for (const { retryAfter, consecutiveRateLimits, advance } of expected) {
        const p = service.search('t', {}, createMockContext());
        await expect(p).rejects.toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { retryAfter, consecutiveRateLimits },
        });
        if (advance > 0) await vi.advanceTimersByTimeAsync(advance);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets consecutive rate-limit counter on successful response (issue #9)', async () => {
    // Two rate-limit hits grow the cooldown, then a success resets the counter
    // so the next rate-limit goes back to the 5s base.
    const rateLimited200 = (): Response =>
      new Response('Rate exceeded.', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    mockFetch
      .mockResolvedValueOnce(rateLimited200()) // 5s
      .mockResolvedValueOnce(rateLimited200()) // 10s
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE)) // success → reset
      .mockResolvedValueOnce(rateLimited200()); // 5s again (not 20s)

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const service = getArxivService();

      const p1 = service.search('t', {}, createMockContext());
      await expect(p1).rejects.toMatchObject({
        data: { retryAfter: 5, consecutiveRateLimits: 1 },
      });
      await vi.advanceTimersByTimeAsync(5_100);

      const p2 = service.search('t', {}, createMockContext());
      await expect(p2).rejects.toMatchObject({
        data: { retryAfter: 10, consecutiveRateLimits: 2 },
      });
      await vi.advanceTimersByTimeAsync(10_100);

      // Success — counter resets
      await service.search('t', {}, createMockContext());

      // Next rate-limit starts fresh at the 5s base
      const p4 = service.search('t', {}, createMockContext());
      await expect(p4).rejects.toMatchObject({
        data: { retryAfter: 5, consecutiveRateLimits: 1 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('200 "Rate exceeded" and 429 rate-limit paths emit symmetric error data (issue #9)', async () => {
    // Both paths must carry the same diagnostic fields so callers can branch on
    // a single shape. Pre-fix, the 200 path emitted only {url}. The recovery
    // hint is filled at the tool/resource boundary from the declared errors[]
    // contract, not in the service, so this check covers service-level parity only.
    // Neither carries arXiv's response body: error data reaches the client.
    const expectedKeys = new Set([
      'url',
      'status',
      'retryAfter',
      'consecutiveRateLimits',
      'reason',
    ]);

    // 200 + Rate exceeded
    mockFetch.mockResolvedValueOnce(
      new Response('Rate exceeded.', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    );
    let service = getArxivService();
    let err: unknown;
    try {
      await service.search('t', {}, createMockContext());
    } catch (e) {
      err = e;
    }
    const data200 = (err as { data: Record<string, unknown> }).data;
    for (const key of expectedKeys) {
      expect(data200, `200 path missing ${key}`).toHaveProperty(key);
    }
    expect(data200).not.toHaveProperty('body');
    expect(data200.status).toBe(200);

    // Reset service so the counter starts fresh
    initArxivService();
    service = getArxivService();

    // 429
    mockFetch.mockResolvedValueOnce(
      new Response('Rate exceeded', {
        status: 429,
        headers: {
          'content-type': 'application/atom+xml; charset=UTF-8',
          'retry-after': '8',
        },
      }),
    );
    try {
      await service.search('t', {}, createMockContext());
    } catch (e) {
      err = e;
    }
    const data429 = (err as { data: Record<string, unknown> }).data;
    for (const key of expectedKeys) {
      expect(data429, `429 path missing ${key}`).toHaveProperty(key);
    }
    expect(data429).not.toHaveProperty('body');
    expect(data429.status).toBe(429);
    expect(data429.retryAfter).toBe(8);
  });

  it('rate-limit message names the wait when arXiv sends none (issue #9)', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('Rate exceeded.', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    );
    const service = getArxivService();
    await expect(service.search('t', {}, createMockContext())).rejects.toThrow(
      'arXiv rate limit exceeded. Wait 5 s before the next call.',
    );
  });

  it('skips queued requests whose ctx.signal aborted before their turn', async () => {
    // A cancelled request shouldn't consume a 3s queue slot — drop it at the
    // queue head so the next live caller dispatches immediately.
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));

    const liveCtx = createMockContext();
    const cancelledCtrl = new AbortController();
    const cancelledCtx = createMockContext({ signal: cancelledCtrl.signal });
    cancelledCtrl.abort(new Error('user cancelled'));

    const service = getArxivService();

    await expect(service.search('cancelled', {}, cancelledCtx)).rejects.toThrow(/cancelled/);
    expect(mockFetch).not.toHaveBeenCalled();

    // Live request after the cancelled one still works.
    const result = await service.search('live', {}, liveCtx);
    expect(result.papers).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Issue #56 — arXiv serves only the first 10,000 results of a query: a request
// whose start + max_results passes 10,000 answers HTTP 500, whatever the total.
// ---------------------------------------------------------------------------

describe('ArxivService.search — the 10,000-result limit (#56)', () => {
  /** Requests the fake API received, as [start, max_results]. */
  let requests: Array<[number, number]>;

  /**
   * A fake arXiv query endpoint holding `total` matches that, like the real one,
   * answers HTTP 500 to any request reaching past result 10,000.
   */
  function fakeArxiv(total: number) {
    requests = [];
    mockFetch.mockImplementation(async (input) => {
      const params = new URL(String(input)).searchParams;
      const start = Number(params.get('start'));
      const max = Number(params.get('max_results'));
      requests.push([start, max]);
      if (start + max > 10_000) return new Response('internal error', { status: 500 });
      const count = Math.max(0, Math.min(max, total - start));
      const entries = Array.from(
        { length: count },
        (_, i) => `<entry>
    <id>http://arxiv.org/abs/2401.${String(start + i).padStart(5, '0')}v1</id>
    <title>Result ${start + i + 1}</title><summary>x</summary>
    <author><name>X</name></author>
    <published>2020-01-01T00:00:00Z</published><updated>2020-01-01T00:00:00Z</updated>
  </entry>`,
      ).join('\n');
      return atomResponse(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <opensearch:totalResults>${total}</opensearch:totalResults>
  <opensearch:startIndex>${start}</opensearch:startIndex>
  ${entries}
</feed>`);
    });
  }

  const textOf = (result: { content: { type: string; text?: string }[] }) =>
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

  it('cuts a page that would cross result 10,000 to the results arXiv serves', async () => {
    fakeArxiv(13_549);
    const result = await getArxivService().search(
      'all:the',
      { start: 9_990, maxResults: 50 },
      createMockContext(),
    );

    expect(requests).toEqual([[9_990, 10]]);
    expect(result.papers).toHaveLength(10);
    expect(result.result_limit).toBe(10_000);
  });

  it('sends a page ending exactly at result 10,000 unchanged', async () => {
    fakeArxiv(13_549);
    await getArxivService().search(
      'all:the',
      { start: 9_950, maxResults: 50 },
      createMockContext(),
    );
    expect(requests).toEqual([[9_950, 50]]);
  });

  it('refuses a start with nothing reachable before any request, naming the range', async () => {
    fakeArxiv(13_549);
    await expect(
      getArxivService().search('all:the', { start: 10_000, maxResults: 1 }, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('first 10000 results'),
      data: { reason: 'start_beyond_result_limit', start: 10_000, resultLimit: 10_000 },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('discloses a cut page through structuredContent and content[]', async () => {
    fakeArxiv(13_549);
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:the',
      start: 9_990,
      max_results: 50,
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(requests).toEqual([[9_990, 10]]);
    const structured = result.structuredContent as {
      papers: unknown[];
      truncated: boolean;
      shown: number;
      cap: number;
      notice: string;
    };
    expect(structured).toMatchObject({ truncated: true, shown: 10, cap: 10 });
    expect(structured.papers).toHaveLength(10);
    expect(structured.notice).toContain('arXiv serves only the first 10000');
    expect(structured.notice).toContain('submitted_from');
    expect(structured.notice).not.toMatch(/start=/);
    const text = textOf(result);
    expect(text).toContain('arXiv serves only the first 10000');
    expect(text).toContain('\n**truncated:** true\n**shown:** 10\n**cap:** 10\n');
  });

  it('refuses start=10000 at the tool with start_beyond_result_limit and its recovery', async () => {
    fakeArxiv(13_549);
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:the',
      start: 10_000,
      max_results: 10,
    });

    expect(result.isError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    const error = (
      result.structuredContent as {
        error: { code: number; data: { reason: string; recovery: { hint: string } } };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data.reason).toBe('start_beyond_result_limit');
    expect(error.data.recovery.hint).toContain('below 10000');
    expect(error.data.recovery.hint).toContain('submitted_from');
    expect(textOf(result)).toContain('below 10000');
  });

  // Every recipe the truncation notice prints has to run: follow the printed
  // start= against the fake and confirm arXiv is never asked past 10,000.
  it.each([
    { total: 9_995, start: 9_900 },
    { total: 10_000, start: 9_940 },
    { total: 42, start: 0 },
  ])(
    'follows the printed start= without a 500 (total $total from $start)',
    async ({ total, start }) => {
      fakeArxiv(total);
      let next: number | undefined = start;
      let pages = 0;
      while (next !== undefined) {
        const page: number = next;
        const result = await runToolContract(arxivSearchPapers, {
          query: 'all:the',
          start: page,
          max_results: 50,
        });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        const notice: string | undefined = (result.structuredContent as { notice?: string }).notice;
        const printed: string | undefined = notice ? /start=(\d+)/.exec(notice)?.[1] : undefined;
        next = printed === undefined ? undefined : Number(printed);
        pages++;
        expect(pages).toBeLessThan(5);
      }
      expect(requests.every(([s, m]) => s + m <= 10_000)).toBe(true);
      // The walk reached the last match.
      const [lastStart, lastMax] = requests.at(-1) ?? [0, 0];
      expect(lastStart + lastMax).toBeGreaterThanOrEqual(total);
    },
  );
});

// ---------------------------------------------------------------------------
// getPapers()
// ---------------------------------------------------------------------------

describe('ArxivService.getPapers', () => {
  it('returns papers and builds id_list URL param', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.getPapers(['2401.12345'], ctx);

    expect(result.papers).toHaveLength(1);
    expect(result.papers[0]?.id).toBe('2401.12345v1');
    expect(result.not_found).toBeUndefined();

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('id_list')).toBe('2401.12345');
  });

  it('detects not-found paper IDs', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.getPapers(['2401.12345', '2312.99999'], ctx);

    expect(result.papers).toHaveLength(1);
    expect(result.not_found).toEqual([{ id: '2312.99999', reason: 'not_in_arxiv' }]);
  });

  it('preserves input order regardless of arXiv response order (issue #5)', async () => {
    // arXiv returns entries in submission-date desc, not the order we asked
    // for. The service must re-index by input so callers can stitch metadata
    // back to an ordered reference list.
    const ATOM_REORDERED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>3</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.00003v1</id>
    <title>C</title><summary>c</summary>
    <author><name>X</name></author>
    <published>2024-03-01T00:00:00Z</published><updated>2024-03-01T00:00:00Z</updated>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2401.00001v1</id>
    <title>A</title><summary>a</summary>
    <author><name>X</name></author>
    <published>2024-01-01T00:00:00Z</published><updated>2024-01-01T00:00:00Z</updated>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2401.00002v1</id>
    <title>B</title><summary>b</summary>
    <author><name>X</name></author>
    <published>2024-02-01T00:00:00Z</published><updated>2024-02-01T00:00:00Z</updated>
  </entry>
</feed>`;
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_REORDERED));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.getPapers(['2401.00001', '2401.00002', '2401.00003'], ctx);

    expect(result.papers.map((p) => p.id)).toEqual([
      '2401.00001v1',
      '2401.00002v1',
      '2401.00003v1',
    ]);
  });

  it('preserves input order across mixed versioned and unversioned IDs (issue #5)', async () => {
    // Input may carry version suffixes inconsistently; the reorder must compare
    // by base id so a versioned input lines up with arXiv's versioned response.
    const ATOM_MIXED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>2</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.00002v3</id>
    <title>B</title><summary>b</summary>
    <author><name>X</name></author>
    <published>2024-02-01T00:00:00Z</published><updated>2024-02-01T00:00:00Z</updated>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2401.00001v1</id>
    <title>A</title><summary>a</summary>
    <author><name>X</name></author>
    <published>2024-01-01T00:00:00Z</published><updated>2024-01-01T00:00:00Z</updated>
  </entry>
</feed>`;
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_MIXED));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.getPapers(['2401.00001v1', '2401.00002'], ctx);

    expect(result.papers.map((p) => p.id)).toEqual(['2401.00001v1', '2401.00002v3']);
  });

  it('keeps two explicit versions of one paper in distinct slots (issue #28)', async () => {
    // arXiv honors a `vN` suffix in id_list and returns one entry per requested
    // version, newest first. Matching on base ID alone collapses both slots onto
    // whichever entry landed last in the index.
    const ATOM_TWO_VERSIONS = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>2</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <title>Attention Is All You Need</title><summary>v7</summary>
    <author><name>Vaswani</name></author>
    <published>2017-06-12T00:00:00Z</published><updated>2023-08-02T00:00:00Z</updated>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v1</id>
    <title>Attention Is All You Need</title><summary>v1</summary>
    <author><name>Vaswani</name></author>
    <published>2017-06-12T00:00:00Z</published><updated>2017-06-12T00:00:00Z</updated>
  </entry>
</feed>`;
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_TWO_VERSIONS));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.getPapers(['1706.03762v1', '1706.03762v7'], ctx);

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('id_list')).toBe('1706.03762v1,1706.03762v7');
    expect(result.papers.map((p) => p.id)).toEqual(['1706.03762v1', '1706.03762v7']);
    expect(result.papers.map((p) => p.abstract)).toEqual(['v1', 'v7']);
    expect(result.not_found).toBeUndefined();
  });

  it('reports an explicitly requested version arXiv did not return as not found (issue #25)', async () => {
    // ATOM_SINGLE carries 2401.12345v1 only — a v2 request must not resolve to it.
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.getPapers(['2401.12345v2'], ctx);

    expect(result.papers).toHaveLength(0);
    expect(result.not_found).toEqual([{ id: '2401.12345v2', reason: 'not_in_arxiv' }]);
  });

  it('handles sparse upstream entries without fabricating optional fields', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SPARSE));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.getPapers(['2401.99999'], ctx);
    const [paper] = result.papers;

    expect(paper).toBeDefined();
    // Output validates against the published schema even with omitted upstream fields
    expect(() => PaperMetadataSchema.parse(paper)).not.toThrow();
    // Genuinely-optional fields stay unset, not coerced into empty strings
    expect(paper?.comment).toBeUndefined();
    expect(paper?.journal_ref).toBeUndefined();
    expect(paper?.doi).toBeUndefined();
    // Primary category falls back to first <category> element when arxiv:primary_category is omitted
    expect(paper?.primary_category).toBe('cs.AI');
    // URLs derive deterministically from the paper ID when <link> elements are omitted
    expect(paper?.pdf_url).toBe('https://arxiv.org/pdf/2401.99999v1');
    expect(paper?.abstract_url).toBe('https://arxiv.org/abs/2401.99999v1');
  });

  // Issue #45: element text that reads as a number keeps its exact upstream
  // spelling, and a comment of "0" is a comment, not an absent one.
  it('keeps numeric-looking text fields verbatim, and the feed counters as numbers', async () => {
    mockFetch.mockResolvedValueOnce(
      atomResponse(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>3</opensearch:totalResults>
  <opensearch:startIndex>2</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.00045v1</id>
    <title>1.10</title>
    <summary>007</summary>
    <author><name>1e5</name></author>
    <author><name>+5</name></author>
    <category term="1.10" />
    <published>2024-01-22T00:00:00Z</published>
    <updated>2024-01-22T00:00:00Z</updated>
    <arxiv:comment>0</arxiv:comment>
    <arxiv:journal_ref>0x1F</arxiv:journal_ref>
    <arxiv:doi>-0.50</arxiv:doi>
  </entry>
</feed>`),
    );
    const result = await getArxivService().search('all:numeric', {}, createMockContext());
    const [paper] = result.papers;

    expect(result.total_results).toBe(3);
    expect(result.start).toBe(2);
    expect(paper).toMatchObject({
      title: '1.10',
      abstract: '007',
      authors: ['1e5', '+5'],
      categories: ['1.10'],
      comment: '0',
      journal_ref: '0x1F',
      doi: '-0.50',
    });
  });

  // Issue #88: numeric references decode in the parse's one pass, as the mirror
  // harvester's do, so a quote reads as the character while a reference
  // arXiv's own text holds (sent with its `&` escaped) comes back as written.
  it('decodes numeric references once, keeping a reference the source text holds', async () => {
    mockFetch.mockResolvedValueOnce(
      atomResponse(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.00088v1</id>
    <title>Agents&#39; &#x22;interactions&#34;</title>
    <summary>x &amp;#8722; y &amp;amp; z &lt;Fe&gt; &amp;#39;</summary>
    <author><name>O&#x27;Brien</name></author>
    <published>2024-01-22T00:00:00Z</published>
    <updated>2024-01-22T00:00:00Z</updated>
  </entry>
</feed>`),
    );
    const [paper] = (await getArxivService().search('all:quotes', {}, createMockContext())).papers;

    expect(paper).toMatchObject({
      title: 'Agents\' "interactions"',
      abstract: 'x &#8722; y &amp; z <Fe> &#39;',
      authors: ["O'Brien"],
    });
  });

  // Issue #91: content[] carries the author line in a code span, which reads a
  // line break as a space, so each name's whitespace runs collapse as the
  // title's do. The comment keeps its line breaks: content[] fences it.
  it('collapses whitespace runs inside each author name and keeps the comment as written', async () => {
    mockFetch.mockResolvedValueOnce(
      atomResponse(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.00091v1</id>
    <title>A
      wrapped title</title>
    <summary>x</summary>
    <author><name>Jane
      Q.  Doe</name></author>
    <author><name>A.\tB.</name></author>
    <author><name>Solo</name></author>
    <arxiv:comment>12 pages
Code at https://x.example/~a</arxiv:comment>
    <published>2024-01-22T00:00:00Z</published>
    <updated>2024-01-22T00:00:00Z</updated>
  </entry>
</feed>`),
    );
    const [paper] = (await getArxivService().search('all:names', {}, createMockContext())).papers;

    expect(paper).toMatchObject({
      title: 'A wrapped title',
      authors: ['Jane Q. Doe', 'A. B.', 'Solo'],
      comment: '12 pages\nCode at https://x.example/~a',
    });
  });
});

// ---------------------------------------------------------------------------
// getPapers() — superseded old-style versions arXiv answers HTTP 500 for (#53)
// ---------------------------------------------------------------------------

/**
 * Versions arXiv's API answers HTTP 500 for: an `id_list` holding either fails
 * whole. Other superseded old-style versions answer normally
 * (`astro-ph/0703001v1`), and nothing public tells the two groups apart.
 */
const VERSIONS_ARXIV_FAILS = new Set(['hep-th/9901001v1', 'hep-th/9901001v2']);

/** A captured arXiv API response from `tests/fixtures/arxiv-api/`. */
function capturedFeed(name: string): string {
  return readFileSync(new URL(`../../fixtures/arxiv-api/${name}.xml`, import.meta.url), 'utf8');
}

/** arXiv's HTTP 500 response: an Atom feed whose one entry is its internal-error notice. */
function http500(): Response {
  return new Response(capturedFeed('http-500'), {
    status: 500,
    headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
  });
}

/**
 * Answer `id_list` lookups the way arXiv does: HTTP 500 for a list holding a
 * version in {@link VERSIONS_ARXIV_FAILS}, otherwise the response captured for
 * that list (`tests/fixtures/arxiv-api/`, named for it with `/` → `_` and
 * `,` → `+`). A list nothing was captured for, or any other host, is refused.
 */
function serveCapturedLookups(): void {
  mockFetch.mockImplementation(async (request) => {
    const url = new URL(String(request));
    if (url.hostname !== 'export.arxiv.org') throw new Error(`Unexpected request: ${url}`);
    const idList = url.searchParams.get('id_list') ?? '';
    if (idList.split(',').some((id) => VERSIONS_ARXIV_FAILS.has(id))) return http500();
    return atomResponse(capturedFeed(idList.replaceAll('/', '_').replaceAll(',', '+')));
  });
}

/** The `id_list` of every arXiv API request made so far, in order. */
function idLists(): string[] {
  return mockFetch.mock.calls.map(
    ([request]) => new URL(String(request)).searchParams.get('id_list') ?? '',
  );
}

describe('ArxivService.getPapers — superseded old-style versions arXiv answers HTTP 500 for (#53)', () => {
  it('serves the rest of the batch from one unversioned request in place of the identical retry', async () => {
    serveCapturedLookups();
    const result = await getArxivService().getPapers(
      ['1706.03762', 'hep-th/9901001v1'],
      createMockContext(),
    );

    expect(idLists()).toEqual(['1706.03762,hep-th/9901001v1', '1706.03762,hep-th/9901001']);
    expect(result.papers.map((p) => p.id)).toEqual(['1706.03762v7']);
    expect(result.not_found).toEqual([
      { id: 'hep-th/9901001v1', reason: 'version_not_served', detail: expect.any(String) },
    ]);
    const detail = result.not_found?.[0]?.detail ?? '';
    expect(detail).toContain('HTTP 500');
    expect(detail).toContain('the latest version is v3');
    expect(detail).toContain("'hep-th/9901001v3'");
    expect(detail).toContain('https://arxiv.org/pdf/hep-th/9901001v1');
    // One superseded version in the failed request: nothing to request alone.
    expect(detail).not.toContain('alone');
  });

  it('serves a pin at the latest version and reports a pin past it as not_in_arxiv', async () => {
    serveCapturedLookups();
    const result = await getArxivService().getPapers(
      ['hep-th/9901001v1', 'math/0309136v1', 'hep-th/9901001v4'],
      createMockContext(),
    );

    // The base each pin names, once.
    expect(idLists()).toEqual([
      'hep-th/9901001v1,math/0309136v1,hep-th/9901001v4',
      'hep-th/9901001,math/0309136',
    ]);
    expect(result.papers.map((p) => p.id)).toEqual(['math/0309136v1']);
    expect(result.not_found).toEqual([
      {
        id: 'hep-th/9901001v1',
        reason: 'version_not_served',
        detail: expect.stringContaining('the latest version is v3'),
      },
      { id: 'hep-th/9901001v4', reason: 'not_in_arxiv' },
    ]);
  });

  it('tells each of two superseded versions in the failed request to request it alone', async () => {
    // arXiv serves astro-ph/0703001v1 on its own; which of the two failed the
    // shared request is not knowable from the 500.
    serveCapturedLookups();
    const result = await getArxivService().getPapers(
      ['astro-ph/0703001v1', 'hep-th/9901001v1'],
      createMockContext(),
    );

    expect(idLists()).toEqual([
      'astro-ph/0703001v1,hep-th/9901001v1',
      'astro-ph/0703001,hep-th/9901001',
    ]);
    expect(result.papers).toEqual([]);
    expect(result.not_found?.map((miss) => [miss.id, miss.reason])).toEqual([
      ['astro-ph/0703001v1', 'version_not_served'],
      ['hep-th/9901001v1', 'version_not_served'],
    ]);
    const [astro, hep] = result.not_found ?? [];
    expect(astro?.detail).toContain('the latest version is v4');
    expect(astro?.detail).toContain("'astro-ph/0703001v4'");
    expect(hep?.detail).toContain('the latest version is v3');
    for (const miss of result.not_found ?? []) {
      expect(miss.detail).toContain(`Request '${miss.id}' alone`);
    }
  });

  it('reports a lone superseded version as version_not_served, never as the 500', async () => {
    serveCapturedLookups();
    const result = await getArxivService().getPapers(['hep-th/9901001v1'], createMockContext());

    expect(idLists()).toEqual(['hep-th/9901001v1', 'hep-th/9901001']);
    expect(result.papers).toEqual([]);
    expect(result.not_found).toEqual([
      {
        id: 'hep-th/9901001v1',
        reason: 'version_not_served',
        detail: expect.stringContaining('https://arxiv.org/pdf/hep-th/9901001v1'),
      },
    ]);
  });

  it('asks for a base once however many slots name it, and fills every slot', async () => {
    serveCapturedLookups();
    const result = await getArxivService().getPapers(
      ['hep-th/9901001', 'hep-th/9901001v1', 'hep-th/9901001v3', 'hep-th/9901001v1'],
      createMockContext(),
    );

    expect(idLists()).toEqual([
      'hep-th/9901001,hep-th/9901001v1,hep-th/9901001v3,hep-th/9901001v1',
      'hep-th/9901001',
    ]);
    expect(result.papers.map((p) => p.id)).toEqual(['hep-th/9901001v3', 'hep-th/9901001v3']);
    expect(result.not_found?.map((miss) => miss.reason)).toEqual([
      'version_not_served',
      'version_not_served',
    ]);
    // The same version twice is one version, so neither slot is told to go alone.
    expect(result.not_found?.[0]?.detail).not.toContain('alone');
  });

  it('keeps a new-style pin pinned in the unversioned request', async () => {
    serveCapturedLookups();
    const result = await getArxivService().getPapers(
      ['1706.03762v1', 'hep-th/9901001v1'],
      createMockContext(),
    );

    expect(idLists()).toEqual(['1706.03762v1,hep-th/9901001v1', '1706.03762v1,hep-th/9901001']);
    expect(result.papers.map((p) => p.id)).toEqual(['1706.03762v1']);
    expect(result.not_found?.map((miss) => miss.reason)).toEqual(['version_not_served']);
  });

  it('after a transient 500, reports a servable pin as not served this time and serves it on the next call', async () => {
    // arXiv serves astro-ph/0703001v1; this lookup's 500 is a one-off.
    serveCapturedLookups();
    mockFetch.mockImplementationOnce(async () => http500());
    const ids = ['1706.03762', 'astro-ph/0703001v1'];

    const first = await getArxivService().getPapers(ids, createMockContext());
    expect(first.papers.map((p) => p.id)).toEqual(['1706.03762v7']);
    expect(first.not_found).toEqual([
      {
        id: 'astro-ph/0703001v1',
        reason: 'version_not_served',
        detail: expect.stringContaining('the latest version is v4'),
      },
    ]);
    // The 500 says nothing about the next request, so the detail claims nothing past this one.
    expect(first.not_found?.[0]?.detail).not.toContain('cannot');

    const second = await getArxivService().getPapers(ids, createMockContext());
    expect(second.papers.map((p) => p.id)).toEqual(['1706.03762v7', 'astro-ph/0703001v1']);
    expect(second.not_found).toBeUndefined();
    expect(idLists()).toEqual([
      '1706.03762,astro-ph/0703001v1',
      '1706.03762,astro-ph/0703001',
      '1706.03762,astro-ph/0703001v1',
    ]);
  });

  const servedInOneRequest: [ids: string[], served: string[]][] = [
    [
      ['1706.03762', 'hep-th/9901001v3'],
      ['1706.03762v7', 'hep-th/9901001v3'],
    ],
    [
      ['1706.03762', 'astro-ph/0703001v1'],
      ['1706.03762v7', 'astro-ph/0703001v1'],
    ],
    [['1706.03762v1'], ['1706.03762v1']],
  ];
  for (const [ids, served] of servedInOneRequest) {
    it(`serves ${JSON.stringify(ids)} in one request`, async () => {
      serveCapturedLookups();
      const result = await getArxivService().getPapers(ids, createMockContext());

      expect(idLists()).toEqual([ids.join(',')]);
      expect(result.papers.map((p) => p.id)).toEqual(served);
      expect(result.not_found).toBeUndefined();
    });
  }
});

// ---------------------------------------------------------------------------
// readContent()
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// savePaper() — the PDF request it shares with readContent's last rung (#162)
// ---------------------------------------------------------------------------

describe('ArxivService.savePaper', () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'arxiv-service-save-test-'));
    // The wait before a replay and a cooldown pass on a fake clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(folder, { recursive: true, force: true });
  });

  /** Save 2401.12345, letting fake time pass until the save settles. */
  async function save(): Promise<unknown> {
    let settled = false;
    const outcome = getArxivService()
      .savePaper('2401.12345', { folder }, createMockContext())
      .catch((err: unknown) => err)
      .finally(() => {
        settled = true;
      });
    for (let turn = 0; !settled; turn++) {
      if (turn === 1_000_000) throw new Error('The save never settled');
      await vi.advanceTimersByTimeAsync(100);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return outcome;
  }

  const hosts = () => mockFetch.mock.calls.map(([url]) => new URL(String(url)).hostname);

  const droppedPdf = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('%PDF-1.4\n'));
          controller.error(new TypeError('terminated'));
        },
      }),
      { headers: { 'content-type': 'application/pdf' } },
    );

  it.each<[string, () => Response, JsonRpcErrorCode, string | undefined, number]>([
    [
      'a 404',
      () => new Response('No document for 2401.12345v1', { status: 404 }),
      JsonRpcErrorCode.NotFound,
      'content_unavailable',
      1,
    ],
    [
      'a 403',
      () => new Response('Forbidden', { status: 403 }),
      JsonRpcErrorCode.ServiceUnavailable,
      'access_denied',
      1,
    ],
    [
      'a 429',
      () => new Response('Rate exceeded.', { status: 429 }),
      JsonRpcErrorCode.RateLimited,
      'rate_limited',
      1,
    ],
    [
      'an HTML page under a 200',
      () => htmlResponse('<html><body>Checking your browser</body></html>'),
      JsonRpcErrorCode.ServiceUnavailable,
      'not_a_pdf',
      1,
    ],
    [
      'an empty body under a 200',
      () => new Response('', { headers: { 'content-type': 'application/pdf' } }),
      JsonRpcErrorCode.ServiceUnavailable,
      'not_a_pdf',
      1,
    ],
    [
      'a 500, twice',
      () => new Response('Server Error', { status: 500 }),
      JsonRpcErrorCode.ServiceUnavailable,
      undefined,
      2,
    ],
    [
      'a body that stops short, twice',
      droppedPdf,
      JsonRpcErrorCode.ServiceUnavailable,
      undefined,
      2,
    ],
  ])('fails on %s and leaves no file', async (_label, answer, code, reason, downloads) => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    for (let i = 0; i < downloads; i++) mockFetch.mockResolvedValueOnce(answer());

    const failure = await save();

    expect(failure).toBeInstanceOf(McpError);
    expect((failure as McpError).code).toBe(code);
    expect((failure as McpError).data?.reason).toBe(reason);
    expect(hosts()).toEqual(['export.arxiv.org', ...Array(downloads).fill('arxiv.org')]);
    expect(await readdir(folder)).toEqual([]);
  });

  it('saves the PDF a replay gets after a body that stopped short', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(droppedPdf())
      .mockResolvedValueOnce(pdfResponse('whole'));

    expect(await save()).toMatchObject({ filename: '2401.12345v1.pdf' });
    expect(new Uint8Array(await readFile(join(folder, '2401.12345v1.pdf')))).toEqual(
      makePdfBytes('whole'),
    );
  });

  it('saves a PDF whose header follows a few other bytes, as readers accept it', async () => {
    const bytes = new Uint8Array([10, 10, ...makePdfBytes('late header')]);
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response(bytes));

    expect(await save()).toMatchObject({ size_bytes: bytes.length });
    expect(new Uint8Array(await readFile(join(folder, '2401.12345v1.pdf')))).toEqual(bytes);
  });

  it('waits out the cooldown of a throttled download at the next save’s lookup', async () => {
    const requestedAt: number[] = [];
    const answers = [
      atomResponse(ATOM_SINGLE),
      new Response('Rate exceeded.', { status: 429, headers: { 'retry-after': '12' } }),
      atomResponse(ATOM_SINGLE),
      pdfResponse('later'),
    ];
    mockFetch.mockImplementation(async () => {
      requestedAt.push(Date.now());
      return answers[requestedAt.length - 1] as Response;
    });

    expect(await save()).toMatchObject({ data: { retryAfter: 12 } });
    expect(await save()).toMatchObject({ filename: '2401.12345v1.pdf' });

    expect(hosts()).toEqual(['export.arxiv.org', 'arxiv.org', 'export.arxiv.org', 'arxiv.org']);
    const [, throttledAt = 0, lookedUpAt = 0] = requestedAt;
    expect(lookedUpAt - throttledAt).toBeGreaterThanOrEqual(12_000);
  });
});

describe('ArxivService.readContent', () => {
  it('indexes ordinary slices in UTF-16 units after URL resolution', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('İ🚀<a href="/abs/abc">A.B</a>'));
    const result = await getArxivService().readContent(
      '2401.12345',
      { start: 12, maxCharacters: 17 },
      createMockContext(),
    );
    expect(result.content).toBe('https://arxiv.org');
    expect(result.truncated).toBe(true);
    expect(result).not.toHaveProperty('matches');
    expect(result).not.toHaveProperty('total_matches');
    expect(result).not.toHaveProperty('matches_truncated');
  });

  it('finds literal text in cleaned HTML before paging, with replayable offsets (#128)', async () => {
    const html = 'İ🚀<a href="/abs/abc">A.B</a>';
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(html));
    const result = await getArxivService().readContent(
      '2401.12345',
      { find: 'ARXIV.ORG', maxCharacters: 1 },
      createMockContext(),
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      source: 'arxiv_html',
      content: '',
      truncated: false,
      start: 0,
      total_characters: 29,
      body_characters: 46,
      matches: [{ start: 20, context: 'İ🚀<a href="https://arxiv.org/abs/abc">A.B</a>' }],
      total_matches: 1,
      matches_truncated: false,
    });
    expect(result).not.toHaveProperty('outline');
  });

  it('retains the revision warning on an ar5iv search (#128)', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(htmlResponse('aaaa'));
    const result = await getArxivService().readContent(
      '2401.12345v1',
      { find: 'aa' },
      createMockContext(),
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({
      source: 'ar5iv',
      revision_unconfirmed: true,
      total_matches: 3,
      pdf_url: 'http://arxiv.org/pdf/2401.12345v1',
    });
    expect(result.matches?.map((hit) => hit.start)).toEqual([0, 1, 2]);
  });

  it('searches extracted PDF text including overlapping matches from start (#128)', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(pdfResponse('aaaa'));
    const result = await getArxivService().readContent(
      '2401.12345',
      { find: 'AA', start: 1, maxCharacters: 1 },
      createMockContext(),
    );
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({
      source: 'pdf_text',
      total_matches: 2,
      matches: [
        { start: 1, context: 'aaaa' },
        { start: 2, context: 'aaaa' },
      ],
      total_characters: 4,
      body_characters: 4,
    });
    expect(result).not.toHaveProperty('outline');
  });

  it('fetches metadata then HTML from arxiv.org', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('<html><body>Paper content</body></html>'));

    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', {}, ctx);

    expect(result.paper_id).toBe('2401.12345v1');
    expect(result.title).toBe('Test Paper Title');
    expect(result.source).toBe('arxiv_html');
    expect(result.content).toBe('<html><body>Paper content</body></html>');
    expect(result.truncated).toBe(false);
    expect(result.total_characters).toBe(39);
    expect(result.body_characters).toBe(39);
  });

  it('truncates content when max_characters is set', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('x'.repeat(100)));

    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', { maxCharacters: 10 }, ctx);

    expect(result.truncated).toBe(true);
    expect(result.start).toBe(0);
    expect(result.content).toBe('x'.repeat(10));
    expect(result.total_characters).toBe(100);
  });

  it('slices from start offset when paginating', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('abcdefghij'.repeat(10)));

    const ctx = createMockContext();
    const service = getArxivService();
    // body_characters = 100; ask for chars 30..49
    const result = await service.readContent('2401.12345', { maxCharacters: 20, start: 30 }, ctx);

    expect(result.start).toBe(30);
    expect(result.body_characters).toBe(100);
    expect(result.content).toHaveLength(20);
    expect(result.content).toBe('abcdefghij'.repeat(10).slice(30, 50));
    expect(result.truncated).toBe(true);
  });

  it('returns empty content with truncated=false when start is past body_characters', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('a'.repeat(50)));

    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent(
      '2401.12345',
      { maxCharacters: 100, start: 9999 },
      ctx,
    );

    expect(result.start).toBe(9999);
    expect(result.content).toBe('');
    expect(result.truncated).toBe(false);
    expect(result.body_characters).toBe(50);
  });

  it('reports truncated=false when the slice ends exactly at body_characters', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('z'.repeat(100)));

    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', { maxCharacters: 50, start: 50 }, ctx);

    expect(result.start).toBe(50);
    expect(result.content).toHaveLength(50);
    expect(result.truncated).toBe(false);
  });

  it('falls back to ar5iv when arxiv.org returns 404', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(htmlResponse('<html>ar5iv content</html>'));

    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', {}, ctx);

    expect(result.source).toBe('ar5iv');
    expect(result.content).toBe('<html>ar5iv content</html>');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('forwards the versioned paper ID to arxiv.org HTML fetch (issue #10)', async () => {
    // Versioned input must reach the HTML host with the version intact —
    // arxiv.org/html honors a version suffix, so stripping it silently served
    // the latest version instead of the requested one.
    const ATOM_V1 = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <title>V1 Title</title><summary>v1 abstract</summary>
    <author><name>X</name></author>
    <published>2024-01-22T00:00:00Z</published><updated>2024-01-22T00:00:00Z</updated>
  </entry>
</feed>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_V1))
      .mockResolvedValueOnce(htmlResponse('<html>v1 body</html>'));

    const ctx = createMockContext();
    const service = getArxivService();
    await service.readContent('2401.12345v1', {}, ctx);

    // Second fetch (HTML) URL must include the version
    const htmlUrl = String(mockFetch.mock.calls[1]?.[0]);
    expect(htmlUrl).toBe('https://arxiv.org/html/2401.12345v1');
  });

  it('forwards the versioned ID through to the ar5iv fallback (issue #10)', async () => {
    // When arxiv.org/html returns 404 for a versioned paper, the ar5iv fallback
    // must also receive the version — not the stripped form.
    const ATOM_V1 = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v2</id>
    <title>V2</title><summary>v2</summary>
    <author><name>X</name></author>
    <published>2024-02-01T00:00:00Z</published><updated>2024-02-01T00:00:00Z</updated>
  </entry>
</feed>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_V1))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(htmlResponse('<html>v2 from ar5iv</html>'));

    const ctx = createMockContext();
    const service = getArxivService();
    await service.readContent('2401.12345v2', {}, ctx);

    expect(String(mockFetch.mock.calls[1]?.[0])).toBe('https://arxiv.org/html/2401.12345v2');
    expect(String(mockFetch.mock.calls[2]?.[0])).toBe(
      'https://ar5iv.labs.arxiv.org/html/2401.12345v2',
    );
  });

  it('points the PDF fallback hint at the same version that was requested (issue #10)', async () => {
    // When no artifact is available at all, the error message points the caller
    // at the PDF — and that hint must match the version they asked for, not the
    // stripped form.
    const ATOM_V1 = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <title>V1</title><summary>v1</summary>
    <author><name>X</name></author>
    <published>2024-01-22T00:00:00Z</published><updated>2024-01-22T00:00:00Z</updated>
  </entry>
</feed>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_V1))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.readContent('2401.12345v1', {}, ctx)).rejects.toThrow(
      /https:\/\/arxiv\.org\/pdf\/2401\.12345v1/,
    );
  });

  it('throws no_match naming the missing paper, with no hint of its own, when the paper does not exist (#93)', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();

    const error = await service.readContent('2312.99999', {}, ctx).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: "arXiv has no paper with ID '2312.99999'.",
      data: { paperId: '2312.99999', reason: 'no_match' },
    });
    // The contract's recovery fills the hint; one written here would override it.
    expect((error as McpError).data).not.toHaveProperty('recovery');
  });

  it('throws no_match naming "paper or version" when a pinned ID returns nothing (#93)', async () => {
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_EMPTY));
    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.readContent('1706.03762v99', {}, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: "arXiv has no paper or version with ID '1706.03762v99'.",
      data: { paperId: '1706.03762v99', reason: 'no_match' },
    });
  });

  it('throws content_unavailable when no HTML render and no PDF exist', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      // arxiv.org/html returns 404
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      // ar5iv returns 307 redirect (paper not converted)
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      // the PDF is gone too — nothing left to read
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.readContent('2401.12345', {}, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'content_unavailable' },
    });
  });

  // -------------------------------------------------------------------------
  // PDF text extraction fallback (issue #23)
  // -------------------------------------------------------------------------

  it('extracts PDF text when neither arxiv.org/html nor ar5iv has a render', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(pdfResponse('Chip-Scale Rydberg Atomic Electrometer'));

    const ctx = createMockContext();
    const result = await getArxivService().readContent('2401.12345', {}, ctx);

    expect(result.source).toBe('pdf_text');
    expect(result.content).toContain('Chip-Scale Rydberg Atomic Electrometer');
    expect(result.truncated).toBe(false);
    // Extracted text needs no cleaning, so both counts describe the same string.
    expect(result.total_characters).toBe(result.body_characters);
    expect(result.pdf_url).toBe('http://arxiv.org/pdf/2401.12345v1');
  });

  it('fetches the PDF from the metadata pdf_url', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(pdfResponse('body'));

    await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(String(mockFetch.mock.calls[3]?.[0])).toBe('http://arxiv.org/pdf/2401.12345v1');
  });

  it('leaves extracted text unstripped — no HTML cleaning is applied to PDF output', async () => {
    // The LaTeXML strippers key off markup that plain PDF text never contains;
    // running them would only risk mangling literal angle brackets in the prose.
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(pdfResponse('id=42 class=ltx_para retained'));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.content).toContain('id=42 class=ltx_para retained');
  });

  it('pages extracted PDF text with start and max_characters', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(pdfResponse('abcdefghijklmnopqrstuvwxyz'));

    const result = await getArxivService().readContent(
      '2401.12345',
      { maxCharacters: 5, start: 3 },
      createMockContext(),
    );

    expect(result.start).toBe(3);
    expect(result.content).toBe('defgh');
    expect(result.truncated).toBe(true);
    expect(result.body_characters).toBe(26);
  });

  it('treats an empty extraction as a failure, not an empty success', async () => {
    // An image-only (scanned) PDF parses fine but yields no text layer.
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(pdfResponse(''));

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'pdf_extraction_failed', pdfUrl: 'http://arxiv.org/pdf/2401.12345v1' },
    });
  });

  it('never reaches the PDF when arxiv.org/html serves a render', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('<article><p>native content</p></article>'));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('arxiv_html');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('retries a 5xx from the PDF host and surfaces ServiceUnavailable', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(new Response('Server Error', { status: 500 }))
      // withRetry replays the whole chain once (maxRetries=1)
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(new Response('Server Error', { status: 500 }));

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
  }, 30_000);

  it('reports a 429 from the PDF host as rate_limited, not as an absent PDF', async () => {
    // A throttled PDF request says nothing about whether the paper has a PDF.
    // Collapsing it into content_unavailable would tell the caller no full-text
    // artifact exists and to stop trying — permanent advice for a transient state.
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(
        new Response('Rate exceeded.', { status: 429, headers: { 'retry-after': '12' } }),
      );

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: {
        reason: 'rate_limited',
        retryAfter: 12,
        consecutiveRateLimits: 1,
        url: 'http://arxiv.org/pdf/2401.12345v1',
      },
    });
    // Fail fast: isArxivTransient excludes RateLimited, so the chain is not replayed.
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  // -------------------------------------------------------------------------
  // PDF text extraction runs off the request thread (issue #73)
  // -------------------------------------------------------------------------

  /** A parseable PDF of `pages` pages, each holding `lines` lines that name their page. */
  function makeBookPdfBytes(pages: number, lines = 1): Uint8Array {
    const objects = [
      '<</Type/Catalog/Pages 2 0 R>>',
      '',
      '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ];
    const kids: string[] = [];
    for (let page = 1; page <= pages; page++) {
      const stream = Array.from(
        { length: lines },
        (_, line) =>
          `BT /F1 10 Tf 40 ${760 - line * 18} Td (Page ${page} line ${line} of the book) Tj ET`,
      ).join('\n');
      objects.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
      objects.push(
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${objects.length} 0 R/Resources<</Font<</F1 3 0 R>>>>>>`,
      );
      kids.push(`${objects.length} 0 R`);
    }
    objects[1] = `<</Type/Pages/Kids[${kids.join(' ')}]/Count ${pages}>>`;
    let body = '%PDF-1.4\n';
    const offsets = objects.map((object, i) => {
      const offset = body.length;
      body += `${i + 1} 0 obj\n${object}\nendobj\n`;
      return offset;
    });
    const xrefStart = body.length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
    body += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
    return new TextEncoder().encode(body);
  }

  /** Queue metadata, an arxiv.org/html 404, an ar5iv 307, and `pdf` as arXiv's PDF. */
  function serveOnlyThePdf(pdf: Uint8Array): void {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(
        new Response(pdf, { status: 200, headers: { 'content-type': 'application/pdf' } }),
      );
  }

  it('serves the text pdf.js extracts from every page, in page order', async () => {
    const pdf = makeBookPdfBytes(3, 2);
    // pdf.js takes ownership of the bytes it parses, so the reference extraction gets a copy.
    const { text } = await pdfParser.extractText(pdf.slice(), { mergePages: true });
    serveOnlyThePdf(pdf);

    const result = await getArxivService().readContent(
      '2401.12345',
      { maxCharacters: null },
      createMockContext(),
    );

    expect(result.source).toBe('pdf_text');
    expect(result.content).toBe(text);
    const at = (needle: string) => result.content.indexOf(needle);
    expect(at('Page 1 line 0')).toBeGreaterThanOrEqual(0);
    expect(at('Page 1 line 1')).toBeGreaterThan(at('Page 1 line 0'));
    expect(at('Page 2 line 0')).toBeGreaterThan(at('Page 1 line 1'));
    expect(at('Page 3 line 1')).toBeGreaterThan(at('Page 3 line 0'));
    expect(result.body_characters).toBe(text.length);
  });

  it('keeps the request thread free while a long PDF extracts (#73)', async () => {
    // pdf.js loaded here first, so an extraction on this thread spends no turn loading it.
    await pdfParser.extractText(makeBookPdfBytes(1), { mergePages: true });
    serveOnlyThePdf(makeBookPdfBytes(300, 20));
    /**
     * Turns of this thread's event loop until the read settles. pdf.js runs on
     * promise jobs, so an extraction on this thread holds every turn until it
     * ends and none pass; in its worker, other work keeps getting turns.
     */
    let turns = 0;
    let reading = true;
    const turn = () => {
      if (!reading) return;
      turns += 1;
      setImmediate(turn);
    };
    setImmediate(turn);

    const result = await getArxivService()
      .readContent('2401.12345', {}, createMockContext())
      .finally(() => {
        reading = false;
      });

    expect(result.source).toBe('pdf_text');
    expect(result.content).toContain('Page 300 line 19 of the book');
    expect(turns).toBeGreaterThanOrEqual(1_000);
  });

  // -------------------------------------------------------------------------
  // ar5iv outages fall through to the PDF (issue #38)
  // -------------------------------------------------------------------------

  it('falls through an ar5iv 502 to the PDF rather than ending the chain', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(pdfResponse('Rydberg electrometer'));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.content).toContain('Rydberg electrometer');
    expect(String(mockFetch.mock.calls[3]?.[0])).toBe('http://arxiv.org/pdf/2401.12345v1');
  });

  it('falls through an ar5iv network error to the PDF', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockRejectedValueOnce(Object.assign(new Error('ECONNREFUSED'), { name: 'Error' }))
      .mockResolvedValueOnce(pdfResponse('served from the PDF'));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.content).toContain('served from the PDF');
  });

  // -------------------------------------------------------------------------
  // A body that drops after its headers fails its rung as a dropped connection
  // does (issue #70)
  // -------------------------------------------------------------------------

  /** A 200 whose body sends `head` and then drops, as a connection reset mid-body does. */
  function droppedBody(contentType: string, head: string): Response {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(head));
        controller.error(new TypeError('terminated'));
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': contentType } });
  }

  it('falls through an ar5iv body that drops mid-read to the PDF', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(droppedBody('text/html', '<html><body><article>'))
      .mockResolvedValueOnce(pdfResponse('served from the PDF'));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.content).toContain('served from the PDF');
    expect(mockFetch.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
      'export.arxiv.org',
      'arxiv.org',
      'ar5iv.labs.arxiv.org',
      'arxiv.org',
    ]);
  });

  it('reports a dropped arxiv.org/html body as a network error and replays the chain once', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(droppedBody('text/html', '<html><body>'))
      .mockResolvedValueOnce(droppedBody('text/html', '<html><body>'));

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'arxiv.org HTML network error (failed after 2 attempts)',
      data: { paperId: '2401.12345v1' },
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  }, 30_000);

  it('reports a dropped PDF body as a network error, not as an absent PDF', async () => {
    const attempt = (): Response[] => [
      new Response('Not Found', { status: 404 }),
      new Response('', { status: 307 }),
      droppedBody('application/pdf', '%PDF-1.4\n'),
    ];
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    for (const response of [...attempt(), ...attempt()]) mockFetch.mockResolvedValueOnce(response);

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'arXiv PDF network error (failed after 2 attempts)',
    });
    expect(mockFetch).toHaveBeenCalledTimes(7);
  }, 30_000);

  it('reports the ar5iv outage, not pdf_extraction_failed, when the PDF has no text layer', async () => {
    // ar5iv never answered whether a render exists, so the permanent "no text
    // layer — go OCR it" verdict would foreclose a retry that could still
    // return the HTML render.
    const attempt = (): Response[] => [
      new Response('Not Found', { status: 404 }),
      new Response('Bad Gateway', { status: 502 }),
      pdfResponse(''),
    ];
    mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
    for (const response of [...attempt(), ...attempt()]) mockFetch.mockResolvedValueOnce(response);

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
  }, 30_000);

  // -------------------------------------------------------------------------
  // A PDF the parser cannot read fails as one with no text layer does (issue #81)
  // -------------------------------------------------------------------------

  const NO_TEXT_LAYER_MESSAGE =
    "Paper '2401.12345v1' has no HTML render, and its PDF yielded no extractable text — the file is image-only (scanned) or carries no text layer. Download it at http://arxiv.org/pdf/2401.12345v1.";
  const UNPARSEABLE_MESSAGE =
    "Paper '2401.12345v1' has no HTML render, and its PDF could not be parsed — the file arXiv served is damaged, truncated, or not a PDF. Download it at http://arxiv.org/pdf/2401.12345v1.";
  const AR5IV_OUTAGE_MESSAGE = 'ar5iv returned HTTP 502. (failed after 2 attempts)';

  /** Bodies the PDF parser rejects, each one arXiv could serve where the PDF belongs. */
  const UNPARSEABLE_PDFS = [
    ['a file with no readable PDF structure', '%PDF-1.4\nnot a document\n%%EOF\n'],
    ['a 0-byte body', ''],
    [
      'an HTML page served as the PDF',
      '<!DOCTYPE html><html><head><title>arXiv</title></head><body><p>Service notice.</p></body></html>',
    ],
    ['a PDF header and nothing after it', '%PDF-1.7\n'],
    ['a PDF truncated inside its content stream', truncatedPdf()],
  ] as const;

  /** A well-formed one-page PDF cut off partway through its page text, before the xref and trailer. */
  function truncatedPdf(): string {
    const pdf = new TextDecoder().decode(makePdfBytes('The download stopped here'));
    return pdf.slice(0, pdf.indexOf('stopped'));
  }

  const unparseablePdf = () =>
    new Response(new TextEncoder().encode('%PDF-1.4\nnot a document\n%%EOF\n'), {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });

  /** What the framework's PDF parser throws for a file it cannot read. */
  const parseFailure = () =>
    new McpError(
      JsonRpcErrorCode.ValidationError,
      'Failed to extract text from PDF: Invalid PDF structure.',
      { reason: 'pdf_text_extract_failed' },
    );

  describe.each([
    ['in a worker', extractInWorker],
    ['on the request thread', extractInThread],
  ] as const)('a PDF the parser rejects, extracted %s', (_label, pdfTextExtractor) => {
    beforeEach(() => {
      initArxivService({ pdfTextExtractor });
    });

    it.each(UNPARSEABLE_PDFS)(
      'fails %s with pdf_extraction_failed, paperId, and pdfUrl, once',
      async (_shape, body) => {
        serveOnlyThePdf(new TextEncoder().encode(body));

        const error = await getArxivService()
          .readContent('2401.12345', {}, createMockContext())
          .catch((err: unknown) => err);

        expect(error).toBeInstanceOf(McpError);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          message: UNPARSEABLE_MESSAGE,
          data: {
            reason: 'pdf_extraction_failed',
            paperId: '2401.12345v1',
            pdfUrl: 'http://arxiv.org/pdf/2401.12345v1',
          },
        });
        // A file that does not parse would fail the same way again: no replay.
        expect(mockFetch).toHaveBeenCalledTimes(4);
      },
    );

    it('keeps its own message for a PDF that parses but has no text layer', async () => {
      serveOnlyThePdf(makePdfBytes(''));

      await expect(
        getArxivService().readContent('2401.12345', {}, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: NO_TEXT_LAYER_MESSAGE,
        data: {
          reason: 'pdf_extraction_failed',
          paperId: '2401.12345v1',
          pdfUrl: 'http://arxiv.org/pdf/2401.12345v1',
        },
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('reports a held ar5iv 502 ahead of an unparseable PDF, after one replay', async () => {
      const attempt = (): Response[] => [
        new Response('Not Found', { status: 404 }),
        new Response('Bad Gateway', { status: 502 }),
        unparseablePdf(),
      ];
      mockFetch.mockResolvedValueOnce(atomResponse(ATOM_SINGLE));
      for (const response of [...attempt(), ...attempt()]) {
        mockFetch.mockResolvedValueOnce(response);
      }

      await expect(
        getArxivService().readContent('2401.12345', {}, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: AR5IV_OUTAGE_MESSAGE,
      });
      expect(mockFetch).toHaveBeenCalledTimes(7);
    }, 30_000);
  });

  it('serves the ar5iv render the replay finds after an ar5iv 502 and an unparseable PDF', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(unparseablePdf())
      // The replay: ar5iv is back and has the render.
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(
        htmlResponse('<article><p>ar5iv render after the outage</p></article>'),
      );

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('ar5iv');
    expect(result.content).toContain('ar5iv render after the outage');
    expect(mockFetch).toHaveBeenCalledTimes(6);
  }, 30_000);

  it('fails pdf_extraction_failed when the replay finds ar5iv has no render and the PDF still does not parse', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(unparseablePdf())
      // The replay: ar5iv answers that it has no render, so no failure is held.
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(unparseablePdf());

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: UNPARSEABLE_MESSAGE,
      data: { reason: 'pdf_extraction_failed', pdfUrl: 'http://arxiv.org/pdf/2401.12345v1' },
    });
    expect(mockFetch).toHaveBeenCalledTimes(7);
  }, 30_000);

  it('stays cancelled when the extraction rejects as unparseable after the caller cancels', async () => {
    const controller = new AbortController();
    const cancelled = new DOMException('The client cancelled the call.', 'AbortError');
    initArxivService({
      pdfTextExtractor: async () => {
        controller.abort(cancelled);
        throw parseFailure();
      },
    });
    serveOnlyThePdf(makePdfBytes('never read'));

    await expect(
      getArxivService().readContent(
        '2401.12345',
        {},
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toBe(cancelled);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('matches an unparseable PDF on data.reason, never on the message', async () => {
    // The parser's message without its reason is some other InternalError, not a verdict on the PDF.
    const unreasoned = new McpError(
      JsonRpcErrorCode.InternalError,
      'Failed to extract text from PDF: Invalid PDF structure.',
    );
    initArxivService({
      pdfTextExtractor: async () => {
        throw unreasoned;
      },
    });
    serveOnlyThePdf(makePdfBytes('never read'));

    await expect(getArxivService().readContent('2401.12345', {}, createMockContext())).rejects.toBe(
      unreasoned,
    );
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('passes a missing PDF parser through as the configuration fault it is', async () => {
    const missingPeer = new McpError(
      JsonRpcErrorCode.ConfigurationError,
      'Install "unpdf" to use PDF text extraction: bun add unpdf',
    );
    initArxivService({
      pdfTextExtractor: async () => {
        throw missingPeer;
      },
    });
    serveOnlyThePdf(makePdfBytes('never read'));

    await expect(getArxivService().readContent('2401.12345', {}, createMockContext())).rejects.toBe(
      missingPeer,
    );
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  // -------------------------------------------------------------------------
  // ar5iv conversion-failure pages fall through to the PDF (issue #54)
  // -------------------------------------------------------------------------

  /** Queue metadata, an arxiv.org/html 404, and `ar5ivPage` as ar5iv's 200 answer. */
  function serveAr5ivPage(ar5ivPage: string): void {
    mockFetch
      .mockResolvedValueOnce(atomResponse(atomFor('hep-th/9711200v3')))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(
        servedPage(ar5ivPage, 'https://ar5iv.labs.arxiv.org/html/hep-th/9711200v3'),
      );
  }

  it('serves an ar5iv page whose prose mentions a fatal error', async () => {
    serveAr5ivPage(
      '<article class="ltx_document"><p class="ltx_p">LaTeXML prints "Conversion to HTML had a Fatal error and exited abruptly" when the solver hits a Fatal error.</p></article>',
    );

    const result = await getArxivService().readContent('hep-th/9711200v3', {}, createMockContext());

    expect(result.source).toBe('ar5iv');
    expect(result.content).toContain('when the solver hits a Fatal error');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('serves a partial ar5iv render that carries the fatal-error notice beside paper text', async () => {
    serveAr5ivPage(
      `<article class="ltx_document"><div class="ltx_para">${FATAL_NOTICE}</div><section class="ltx_section"><p class="ltx_p">Partial body text.</p></section></article>`,
    );

    const result = await getArxivService().readContent('hep-th/9711200v3', {}, createMockContext());

    expect(result.source).toBe('ar5iv');
    expect(result.content).toContain('Partial body text.');
  });

  it('falls through ar5iv’s conversion-failure page to the PDF', async () => {
    serveAr5ivPage(ar5ivFailurePage('hep-th/9711200'));
    mockFetch.mockResolvedValueOnce(pdfResponse('Text from the PDF'));

    const result = await getArxivService().readContent('hep-th/9711200v3', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.content).toBe('Text from the PDF');
    expect(String(mockFetch.mock.calls[3]?.[0])).toBe('https://arxiv.org/pdf/hep-th/9711200v3');
  });

  it('falls through a failure page whose notice sits inside an otherwise empty article', async () => {
    serveAr5ivPage(
      `<article class="ltx_document">\n<div class="ltx_para">${FATAL_NOTICE}</div>\n</article>`,
    );
    mockFetch.mockResolvedValueOnce(pdfResponse('pdf body'));

    const result = await getArxivService().readContent('hep-th/9711200v3', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
  });

  it('reports content_unavailable when ar5iv serves only a failure page and there is no PDF', async () => {
    serveAr5ivPage(ar5ivFailurePage('hep-th/9711200'));
    mockFetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    await expect(
      getArxivService().readContent('hep-th/9711200v3', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'content_unavailable' },
    });
  });

  it('reports pdf_extraction_failed when ar5iv serves only a failure page and the PDF has no text', async () => {
    serveAr5ivPage(ar5ivFailurePage('hep-th/9711200'));
    mockFetch.mockResolvedValueOnce(pdfResponse(''));

    await expect(
      getArxivService().readContent('hep-th/9711200v3', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'pdf_extraction_failed' },
    });
  });

  // -------------------------------------------------------------------------
  // Pages that hold none of the paper fall through to the next rung (issue #57)
  // -------------------------------------------------------------------------

  /** One rung's answer: a page, an HTTP status, or a PDF's text. */
  type RungAnswer = { html: string } | { status: number } | { pdfText: string };

  /**
   * Answer the arXiv API with `atomFor(versionedId)` and each content rung with
   * its answer, routed by host and path; any other request is refused. Returns
   * the content URLs requested, in order.
   */
  function serveRungs(
    versionedId: string,
    rungs: { native: RungAnswer; ar5iv?: RungAnswer; pdf?: RungAnswer },
  ): string[] {
    const requested: string[] = [];
    mockFetch.mockImplementation(async (request) => {
      const url = new URL(String(request));
      if (url.hostname === 'export.arxiv.org') return atomResponse(atomFor(versionedId));
      requested.push(url.href);
      const answer =
        url.hostname === 'ar5iv.labs.arxiv.org'
          ? rungs.ar5iv
          : url.hostname !== 'arxiv.org'
            ? undefined
            : url.pathname.startsWith('/html/')
              ? rungs.native
              : url.pathname.startsWith('/pdf/')
                ? rungs.pdf
                : undefined;
      if (!answer) throw new Error(`Unexpected request: ${url}`);
      if ('status' in answer) return new Response('', { status: answer.status });
      if ('pdfText' in answer) return pdfResponse(answer.pdfText);
      return servedPage(answer.html, url.href);
    });
    return requested;
  }

  /** The three content URLs a read that reaches the PDF requests for `id`. */
  const wholeChain = (id: string) => [
    `https://arxiv.org/html/${id}`,
    `https://ar5iv.labs.arxiv.org/html/${id}`,
    `https://arxiv.org/pdf/${id}`,
  ];

  /** LaTeXML's rendering of `\includepdf[pages=-]{supplement.pdf}`. */
  const PLACEHOLDER_PARAGRAPH =
    '<div class="ltx_para"><p class="ltx_p">See pages - of <a href="https://supplement.pdf" title="" class="ltx_ref">supplement.pdf</a></p></div>';

  // Which pages count as renders is tabled at `isConversionFailurePage` and
  // `isPlaceholderRender`; these prove the chain stops at the rung that served one.
  it.each([
    ['arxiv_html', { native: { html: SECTIONED_NATIVE_PAGE } }],
    ['ar5iv', { native: { status: 404 }, ar5iv: { html: SECTIONED_AR5IV_PAGE } }],
  ] as const)('serves a render from %s and requests no later rung', async (rung, rungs) => {
    const requested = serveRungs('2401.12345v1', rungs);

    const result = await getArxivService().readContent('2401.12345v1', {}, createMockContext());

    expect(result.source).toBe(rung);
    expect(requested).toEqual(wholeChain('2401.12345v1').slice(0, rung === 'arxiv_html' ? 1 : 2));
  });

  /** Both HTML rungs' page for a paper that is one `\includepdf`. */
  const placeholderRungs = {
    native: { html: nativePage('2401.12345v1', NATIVE_INCLUDEPDF_ARTICLES[0][1]) },
    ar5iv: { html: ar5ivPage('2401.12345', AR5IV_INCLUDEPDF_ARTICLES[0][1]) },
  };

  it('reads the PDF when both HTML rungs serve only the paper’s \\includepdf placeholder', async () => {
    const requested = serveRungs('2401.12345v1', {
      ...placeholderRungs,
      pdf: { pdfText: 'Text from the PDF' },
    });

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.content).toBe('Text from the PDF');
    expect(requested).toEqual(wholeChain('2401.12345v1'));
  });

  it('moves past an arxiv.org/html placeholder page when ar5iv has no conversion', async () => {
    const requested = serveRungs('2401.12345v1', {
      native: placeholderRungs.native,
      ar5iv: { status: 307 },
      pdf: { pdfText: 'included paper text' },
    });

    const result = await getArxivService().readContent('2401.12345v1', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.content).toBe('included paper text');
    expect(requested).toEqual(wholeChain('2401.12345v1'));
  });

  it('moves past an ar5iv placeholder page to the PDF when arxiv.org/html has none', async () => {
    const requested = serveRungs('2401.12345v1', {
      native: { status: 404 },
      ar5iv: placeholderRungs.ar5iv,
      pdf: { pdfText: 'included paper text' },
    });

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.content).toBe('included paper text');
    expect(requested).toEqual(wholeChain('2401.12345v1'));
  });

  it('moves past an arxiv.org/html article with no text to ar5iv (corpus empty/arxiv-2411.15218v2)', async () => {
    const requested = serveRungs('2411.15218v2', {
      native: { html: corpusPage('empty/arxiv-2411.15218v2') },
      ar5iv: { html: ar5ivPage('2411.15218', sectionedArticle('/html/2411.15218/assets/')) },
    });

    const result = await getArxivService().readContent('2411.15218v2', {}, createMockContext());

    expect(result.source).toBe('ar5iv');
    expect(result.outline?.map(({ level, title }) => ({ level, title }))).toEqual(
      SECTIONED_OUTLINE,
    );
    expect(requested).toEqual(wholeChain('2411.15218v2').slice(0, 2));
  });

  it('serves a thesis whose cover is an included PDF from arxiv.org/html', async () => {
    const [, thesis] = STYLED_THESIS_ARTICLES[0];
    const requested = serveRungs('2401.12345v1', {
      native: { html: nativePage('2401.12345v1', thesis) },
    });

    const result = await getArxivService().readContent('2401.12345v1', {}, createMockContext());

    expect(result.source).toBe('arxiv_html');
    expect(result.content).toContain('See pages - of <a href="https://cover.pdf"');
    expect(result.content).toContain('1.1  Scope</h4>');
    expect(requested).toEqual(['https://arxiv.org/html/2401.12345v1']);
  });

  it('serves a sectioned render with a placeholder paragraph added before </article>', async () => {
    const requested = serveRungs('2405.03599v3', {
      native: {
        html: beforeArticleEnd(corpusPage('render/arxiv-2405.03599v3'), PLACEHOLDER_PARAGRAPH),
      },
    });

    const result = await getArxivService().readContent(
      '2405.03599v3',
      { maxCharacters: null },
      createMockContext(),
    );

    expect(result.source).toBe('arxiv_html');
    expect(
      result.content.endsWith(
        '<div><p>See pages - of <a href="https://supplement.pdf">supplement.pdf</a></p></div></article>',
      ),
    ).toBe(true);
    expect(requested).toEqual(['https://arxiv.org/html/2405.03599v3']);
  });

  it('reports content_unavailable when both HTML rungs serve placeholders and there is no PDF', async () => {
    serveRungs('2401.12345v1', { ...placeholderRungs, pdf: { status: 404 } });

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'content_unavailable', pdfUrl: 'https://arxiv.org/pdf/2401.12345v1' },
    });
  });

  it('reports pdf_extraction_failed when both HTML rungs serve placeholders and the PDF has no text', async () => {
    serveRungs('2401.12345v1', { ...placeholderRungs, pdf: { pdfText: '' } });

    await expect(
      getArxivService().readContent('2401.12345', {}, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'pdf_extraction_failed' },
    });
  });

  // -------------------------------------------------------------------------
  // ar5iv keeps one render per paper, so its body names no revision (issue #63)
  // -------------------------------------------------------------------------

  const AR5IV_RENDER =
    '<article class="ltx_document"><section class="ltx_section"><h2 class="ltx_title ltx_title_section">1 Introduction</h2><p class="ltx_p">Body.</p></section></article>';

  /** Read `requested` with metadata naming `servedId`, native 404, and ar5iv serving its render. */
  async function readFromAr5iv(requested: string, servedId: string) {
    const urls = serveRungs(servedId, { native: { status: 404 }, ar5iv: { html: AR5IV_RENDER } });
    const result = await getArxivService().readContent(requested, {}, createMockContext());
    return { result, urls };
  }

  it('flags an ar5iv body read for a pinned later version', async () => {
    const { result } = await readFromAr5iv('2501.00100v2', '2501.00100v2');

    expect(result.source).toBe('ar5iv');
    expect(result.revision_unconfirmed).toBe(true);
  });

  it('flags an ar5iv body for an unversioned read of a revised paper', async () => {
    const { result } = await readFromAr5iv('2411.15218', '2411.15218v2');

    expect(result.paper_id).toBe('2411.15218v2');
    expect(result.revision_unconfirmed).toBe(true);
  });

  it('flags an ar5iv body read for a pinned v1', async () => {
    const { result } = await readFromAr5iv('1601.00002v1', '1601.00002v1');

    expect(result.revision_unconfirmed).toBe(true);
  });

  it('leaves the flag off an unversioned ar5iv read of a paper whose only version is v1', async () => {
    const { result } = await readFromAr5iv('1601.00002', '1601.00002v1');

    expect(result.source).toBe('ar5iv');
    expect(result).not.toHaveProperty('revision_unconfirmed');
  });

  it('leaves the flag off a pre-2007 paper read unversioned at its only version', async () => {
    const { result } = await readFromAr5iv('hep-th/9711200', 'hep-th/9711200v1');

    expect(result).not.toHaveProperty('revision_unconfirmed');
  });

  it('never flags an arxiv_html or pdf_text body', async () => {
    serveRungs('2501.00100v2', { native: { html: AR5IV_RENDER } });
    const native = await getArxivService().readContent('2501.00100v2', {}, createMockContext());
    serveRungs('2501.00100v2', {
      native: { status: 404 },
      ar5iv: { status: 307 },
      pdf: { pdfText: 'pdf body' },
    });
    const pdf = await getArxivService().readContent('2501.00100v2', {}, createMockContext());

    expect(native.source).toBe('arxiv_html');
    expect(native).not.toHaveProperty('revision_unconfirmed');
    expect(pdf.source).toBe('pdf_text');
    expect(pdf).not.toHaveProperty('revision_unconfirmed');
  });

  it('sends the same requests and serves the same body whether or not the flag is set', async () => {
    const unflagged = await readFromAr5iv('1601.00002', '1601.00002v1');
    const flagged = await readFromAr5iv('1601.00002v1', '1601.00002v1');

    expect(unflagged.urls).toEqual(wholeChain('1601.00002v1').slice(0, 2));
    expect(flagged.urls).toEqual(unflagged.urls);
    expect(flagged.result.content).toBe(unflagged.result.content);
    expect(flagged.result.content).toBe(
      '<article><section class="ltx_section"><h2 class="ltx_title ltx_title_section">1 Introduction</h2><p>Body.</p></section></article>',
    );
  });

  // -------------------------------------------------------------------------
  // comment on readContent (#147)
  // -------------------------------------------------------------------------

  const ATOM_WITHDRAWN_2403 = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2403.02902v2</id>
    <title>Demonstrating Mutual Reinforcement Effect through Information Flow</title>
    <updated>2024-06-05T15:47:38Z</updated>
    <link href="https://arxiv.org/abs/2403.02902v2" rel="alternate" type="text/html"/>
    <link href="https://arxiv.org/pdf/2403.02902v2" rel="related" type="application/pdf" title="pdf"/>
    <summary>Abstract.</summary>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <published>2024-03-05T12:11:32Z</published>
    <arxiv:comment>The co-authors have requested that the manuscript be withdrawn. And the paper has major flaws</arxiv:comment>
    <arxiv:primary_category term="cs.CL"/>
    <author><name>Chengguang Gan</name></author>
  </entry>
</feed>`;

  const ATOM_WITHDRAWN_2402 = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2402.18121v2</id>
    <title>Saving the legacy of Hero Ibash: Evaluating Four Language Models for Aminoacian</title>
    <updated>2026-07-21T17:26:53Z</updated>
    <link href="https://arxiv.org/abs/2402.18121v2" rel="alternate" type="text/html"/>
    <link href="https://arxiv.org/pdf/2402.18121v2" rel="related" type="application/pdf" title="pdf"/>
    <summary>Abstract.</summary>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <published>2024-02-28T07:22:13Z</published>
    <arxiv:comment>arXiv admin note: This submission has been withdrawn due to violation of arXiv policies for acceptable submissions</arxiv:comment>
    <arxiv:primary_category term="cs.CL"/>
    <author><name>Yunze Xiao</name></author>
  </entry>
</feed>`;

  const ATOM_2411_V2 = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
  <opensearch:totalResults>1</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2411.15218v2</id>
    <title>Academ-AI: documenting the undisclosed use of generative artificial intelligence in academic publishing</title>
    <updated>2025-11-15T15:24:36Z</updated>
    <link href="https://arxiv.org/abs/2411.15218v2" rel="alternate" type="text/html"/>
    <link href="https://arxiv.org/pdf/2411.15218v2" rel="related" type="application/pdf" title="pdf"/>
    <summary>Abstract.</summary>
    <category term="cs.DL" scheme="http://arxiv.org/schemas/atom"/>
    <published>2024-11-20T21:29:36Z</published>
    <arxiv:comment>24 pages, 8 figures</arxiv:comment>
    <arxiv:primary_category term="cs.DL"/>
    <author><name>Alex Glynn</name></author>
  </entry>
</feed>`;

  it.each([
    [
      '2403.02902',
      '2403.02902v2',
      ATOM_WITHDRAWN_2403,
      'The co-authors have requested that the manuscript be withdrawn. And the paper has major flaws',
    ],
    [
      '2402.18121',
      '2402.18121v2',
      ATOM_WITHDRAWN_2402,
      'arXiv admin note: This submission has been withdrawn due to violation of arXiv policies for acceptable submissions',
    ],
  ])(
    'surfaces withdrawal comment for %s in slice and find reads with 0 extra requests (#147)',
    async (paperId, resolvedId, atomXml, expectedComment) => {
      mockFetch
        .mockResolvedValueOnce(atomResponse(atomXml))
        .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
        .mockResolvedValueOnce(htmlResponse(AR5IV_RENDER));

      const slice = await getArxivService().readContent(
        paperId,
        { maxCharacters: 500 },
        createMockContext(),
      );
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(slice).toMatchObject({
        paper_id: resolvedId,
        source: 'ar5iv',
        revision_unconfirmed: true,
        comment: expectedComment,
      });

      mockFetch.mockReset();
      mockFetch
        .mockResolvedValueOnce(atomResponse(atomXml))
        .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
        .mockResolvedValueOnce(htmlResponse(AR5IV_RENDER));

      const found = await getArxivService().readContent(
        paperId,
        { find: 'Body' },
        createMockContext(),
      );
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(found).toMatchObject({
        paper_id: resolvedId,
        source: 'ar5iv',
        revision_unconfirmed: true,
        comment: expectedComment,
        total_matches: 1,
      });
    },
  );

  it('omits comment when absent or empty in slice and find reads (#147)', async () => {
    const emptyCommentAtom = ATOM_SPARSE.replace(
      '</entry>',
      '<arxiv:comment></arxiv:comment></entry>',
    );
    for (const atomXml of [ATOM_SPARSE, emptyCommentAtom]) {
      mockFetch.mockReset();
      mockFetch
        .mockResolvedValueOnce(atomResponse(atomXml))
        .mockResolvedValueOnce(htmlResponse(AR5IV_RENDER));
      const slice = await getArxivService().readContent('2401.99999', {}, createMockContext());
      expect(slice).not.toHaveProperty('comment');

      mockFetch.mockReset();
      mockFetch
        .mockResolvedValueOnce(atomResponse(atomXml))
        .mockResolvedValueOnce(htmlResponse(AR5IV_RENDER));
      const found = await getArxivService().readContent(
        '2401.99999',
        { find: 'Body' },
        createMockContext(),
      );
      expect(found).not.toHaveProperty('comment');
    }
  });

  // -------------------------------------------------------------------------
  // confirmed_version skips unconfirmed ar5iv renders (issue #151)
  // -------------------------------------------------------------------------

  describe('confirmedVersion (#151)', () => {
    it('(a) keeps ar5iv for an unversioned live v1-only read, with no revision_unconfirmed', async () => {
      const requested = serveRungs('1601.00002v1', {
        native: { status: 404 },
        ar5iv: { html: AR5IV_RENDER },
      });

      const result = await getArxivService().readContent(
        '1601.00002',
        { confirmedVersion: true },
        createMockContext(),
      );

      expect(result.source).toBe('ar5iv');
      expect(result).not.toHaveProperty('revision_unconfirmed');
      expect(requested).toEqual(wholeChain('1601.00002v1').slice(0, 2));
    });

    it('(c) skips ar5iv for pinned 2411.15218v2 with empty arxiv.org/html and reads v2 PDF text', async () => {
      const requested: string[] = [];
      mockFetch.mockImplementation(async (request) => {
        const url = new URL(String(request));
        if (url.hostname === 'export.arxiv.org') return atomResponse(ATOM_2411_V2);
        requested.push(url.href);
        if (url.hostname === 'arxiv.org' && url.pathname === '/html/2411.15218v2') {
          return servedPage(corpusPage('empty/arxiv-2411.15218v2'), url.href);
        }
        if (url.hostname === 'arxiv.org' && url.pathname === '/pdf/2411.15218v2') {
          return pdfResponse('Academ-AI: documenting the undisclosed use of generative AI');
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const result = await getArxivService().readContent(
        '2411.15218v2',
        { confirmedVersion: true },
        createMockContext(),
      );

      expect(result.paper_id).toBe('2411.15218v2');
      expect(result.source).toBe('pdf_text');
      expect(result.comment).toBe('24 pages, 8 figures');
      expect(result.content).toContain('Academ-AI: documenting the undisclosed use');
      expect(result).not.toHaveProperty('revision_unconfirmed');
      expect(requested).toEqual([
        'https://arxiv.org/html/2411.15218v2',
        'https://arxiv.org/pdf/2411.15218v2',
      ]);
    });

    it.each([
      ['pinned v1', '1601.00002v1', '1601.00002v1'],
      ['unversioned revised paper', '2411.15218', '2411.15218v2'],
    ])('(c) skips ar5iv (0 ar5iv requests) for %s', async (_label, inputId, resolvedId) => {
      const requested = serveRungs(resolvedId, {
        native: { status: 404 },
        pdf: { pdfText: `PDF text for ${resolvedId}` },
      });

      const result = await getArxivService().readContent(
        inputId,
        { confirmedVersion: true },
        createMockContext(),
      );

      expect(result.source).toBe('pdf_text');
      expect(result.content).toBe(`PDF text for ${resolvedId}`);
      expect(result).not.toHaveProperty('revision_unconfirmed');
      expect(requested).toEqual([
        `https://arxiv.org/html/${resolvedId}`,
        `https://arxiv.org/pdf/${resolvedId}`,
      ]);
    });

    it('(d) skips ar5iv on a withdrawn version (HTML 404 + PDF 404) and fails content_unavailable honestly', async () => {
      const requested: string[] = [];
      mockFetch.mockImplementation(async (request) => {
        const url = new URL(String(request));
        if (url.hostname === 'export.arxiv.org') return atomResponse(ATOM_WITHDRAWN_2403);
        requested.push(url.href);
        if (url.hostname === 'arxiv.org') return new Response('Not Found', { status: 404 });
        throw new Error(`Unexpected request: ${url}`);
      });

      const error = await getArxivService()
        .readContent('2403.02902v2', { confirmedVersion: true }, createMockContext())
        .catch((err: unknown) => err);

      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'content_unavailable', paperId: '2403.02902v2' },
      });
      expect((error as McpError).message).toContain('confirmed_version');
      expect((error as McpError).message).not.toContain('neither arxiv.org/html nor ar5iv');
      expect(requested).toEqual([
        'https://arxiv.org/html/2403.02902v2',
        'https://arxiv.org/pdf/2403.02902v2',
      ]);
    });

    it('(e) surfaces access_denied (403) from PDF with 0 ar5iv requests and no replay', async () => {
      const requested = serveRungs('2411.15218v2', {
        native: { status: 404 },
        pdf: { status: 403 },
      });

      await expect(
        getArxivService().readContent(
          '2411.15218v2',
          { confirmedVersion: true },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'access_denied' },
      });
      expect(requested).toEqual([
        'https://arxiv.org/html/2411.15218v2',
        'https://arxiv.org/pdf/2411.15218v2',
      ]);
    });

    it('(e) surfaces rate_limited (429) from PDF with 0 ar5iv requests and no replay', async () => {
      const requested: string[] = [];
      mockFetch.mockImplementation(async (request) => {
        const url = new URL(String(request));
        if (url.hostname === 'export.arxiv.org') return atomResponse(ATOM_2411_V2);
        requested.push(url.href);
        if (url.pathname.startsWith('/html/')) return new Response('Not Found', { status: 404 });
        if (url.pathname.startsWith('/pdf/')) {
          return new Response('Rate exceeded.', { status: 429, headers: { 'retry-after': '8' } });
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      await expect(
        getArxivService().readContent(
          '2411.15218v2',
          { confirmedVersion: true },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited', retryAfter: 8 },
      });
      expect(requested).toEqual([
        'https://arxiv.org/html/2411.15218v2',
        'https://arxiv.org/pdf/2411.15218v2',
      ]);
    });

    it.each([
      ['image-only PDF', () => pdfResponse(''), 'yielded no extractable text'],
      ['unparseable PDF', () => unparseablePdf(), 'could not be parsed'],
    ])(
      '(e) surfaces pdf_extraction_failed honestly for %s with 0 ar5iv requests',
      async (_label, makePdf, phrase) => {
        const requested: string[] = [];
        mockFetch.mockImplementation(async (request) => {
          const url = new URL(String(request));
          if (url.hostname === 'export.arxiv.org') return atomResponse(ATOM_2411_V2);
          requested.push(url.href);
          if (url.pathname.startsWith('/html/')) return new Response('Not Found', { status: 404 });
          if (url.pathname.startsWith('/pdf/')) return makePdf();
          throw new Error(`Unexpected request: ${url}`);
        });

        const error = await getArxivService()
          .readContent('2411.15218v2', { confirmedVersion: true }, createMockContext())
          .catch((err: unknown) => err);

        expect(error).toBeInstanceOf(McpError);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'pdf_extraction_failed', paperId: '2411.15218v2' },
        });
        expect((error as McpError).message).toContain(phrase);
        expect((error as McpError).message).toContain('confirmed_version');
        expect((error as McpError).message).not.toContain('has no HTML render');
        expect(requested).toEqual([
          'https://arxiv.org/html/2411.15218v2',
          'https://arxiv.org/pdf/2411.15218v2',
        ]);
      },
    );

    it('(e) skips ar5iv on both attempts when a PDF 5xx triggers withRetry replay', async () => {
      const requested = serveRungs('2411.15218v2', {
        native: { status: 404 },
        pdf: { status: 503 },
      });

      await expect(
        getArxivService().readContent(
          '2411.15218v2',
          { confirmedVersion: true },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });

      expect(requested).toEqual([
        'https://arxiv.org/html/2411.15218v2',
        'https://arxiv.org/pdf/2411.15218v2',
        'https://arxiv.org/html/2411.15218v2',
        'https://arxiv.org/pdf/2411.15218v2',
      ]);
    }, 30_000);

    it('(e) surfaces Timeout from PDF with 0 ar5iv requests', async () => {
      const requested: string[] = [];
      mockFetch.mockImplementation(async (request) => {
        const url = new URL(String(request));
        if (url.hostname === 'export.arxiv.org') return atomResponse(ATOM_2411_V2);
        requested.push(url.href);
        if (url.pathname.startsWith('/html/')) return new Response('Not Found', { status: 404 });
        if (url.pathname.startsWith('/pdf/')) {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      await expect(
        getArxivService().readContent(
          '2411.15218v2',
          { confirmedVersion: true },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.Timeout });

      expect(requested).toEqual([
        'https://arxiv.org/html/2411.15218v2',
        'https://arxiv.org/pdf/2411.15218v2',
      ]);
    });

    it('(f) applies find, start, and maxCharacters to extracted PDF text with 0 ar5iv requests', async () => {
      const pdfBody = 'Academ-AI first 768 examples and Academ-AI dataset.';
      const requested = serveRungs('2411.15218v2', {
        native: { status: 404 },
        pdf: { pdfText: pdfBody },
      });

      const found = await getArxivService().readContent(
        '2411.15218v2',
        { confirmedVersion: true, find: 'academ-ai', start: 0 },
        createMockContext(),
      );
      expect(found).toMatchObject({
        source: 'pdf_text',
        total_matches: 2,
        matches_truncated: false,
        content: '',
        truncated: false,
      });
      expect(found.matches?.map((m) => m.start)).toEqual([0, 33]);
      expect(found).not.toHaveProperty('revision_unconfirmed');
      expect(requested).toEqual([
        'https://arxiv.org/html/2411.15218v2',
        'https://arxiv.org/pdf/2411.15218v2',
      ]);

      const pastEnd = await getArxivService().readContent(
        '2411.15218v2',
        { confirmedVersion: true, start: 500, maxCharacters: 20 },
        createMockContext(),
      );
      expect(pastEnd).toMatchObject({
        source: 'pdf_text',
        content: '',
        truncated: false,
        start: 500,
      });
    });

    it('(g) preserves v1.9.2 ar5iv fallback when confirmedVersion is false or omitted', async () => {
      for (const options of [{}, { confirmedVersion: false }] as const) {
        const requested = serveRungs('2411.15218v2', {
          native: { html: corpusPage('empty/arxiv-2411.15218v2') },
          ar5iv: { html: AR5IV_RENDER },
        });
        const result = await getArxivService().readContent(
          '2411.15218v2',
          options,
          createMockContext(),
        );
        expect(result.source).toBe('ar5iv');
        expect(result.revision_unconfirmed).toBe(true);
        expect(requested).toEqual(wholeChain('2411.15218v2').slice(0, 2));
      }
    });
  });

  // -------------------------------------------------------------------------
  // Unbounded reads (issue #24)
  // -------------------------------------------------------------------------

  it('returns the entire body when maxCharacters is null', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(`<article>${'q'.repeat(250_000)}</article>`));

    const result = await getArxivService().readContent(
      '2401.12345',
      { maxCharacters: null },
      createMockContext(),
    );

    expect(result.content).toHaveLength(result.body_characters);
    expect(result.body_characters).toBeGreaterThan(250_000);
    expect(result.truncated).toBe(false);
  });

  it('honors start alongside a null maxCharacters — reads to the end of the body', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse('abcdefghij'.repeat(10)));

    const result = await getArxivService().readContent(
      '2401.12345',
      { maxCharacters: null, start: 40 },
      createMockContext(),
    );

    expect(result.start).toBe(40);
    expect(result.content).toHaveLength(result.body_characters - 40);
    expect(result.truncated).toBe(false);
  });

  it('collapses inline MathML to TeX annotation, reclaiming character budget (issue #4)', async () => {
    // arXiv renders inline `70%` as ~250 chars of presentation MathML. The same
    // content is present in the <annotation encoding="application/x-tex"> child
    // as 4 chars. Collapsing typically shrinks math-heavy papers by an order of
    // magnitude with zero content loss.
    const mathTag =
      '<math alttext="70\\%" display="inline">' +
      '<semantics><mrow><mn>70</mn><mo>%</mo></mrow>' +
      '<annotation encoding="application/x-tex">70\\%</annotation>' +
      '</semantics></math>';
    const raw = `<article><p>Fracture point at ${mathTag} utilization.</p></article>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', {}, ctx);

    expect(result.content).not.toContain('<math');
    expect(result.content).not.toContain('annotation');
    expect(result.content).not.toContain('semantics');
    expect(result.content).toContain('$70\\%$');
    expect(result.content).toContain('Fracture point at');
    expect(result.content).toContain('utilization');
  });

  it('marks display-block MathML with $$…$$ and inline with $…$ (issue #4)', async () => {
    // Block-level math (display="block") wraps in $$…$$; inline math wraps in
    // single $. The distinction is preserved so downstream consumers can render
    // each appropriately.
    const blockMath =
      '<math display="block"><semantics><mrow><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow>' +
      '<annotation encoding="application/x-tex">E=mc^2</annotation>' +
      '</semantics></math>';
    const inlineMath =
      '<math display="inline"><semantics><mi>x</mi>' +
      '<annotation encoding="application/x-tex">x</annotation>' +
      '</semantics></math>';
    const raw = `<article><p>${blockMath} and inline ${inlineMath}.</p></article>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());
    expect(result.content).toContain('$$E=mc^2$$');
    expect(result.content).toContain('$x$');
  });

  it('falls back to alttext when no annotation child is present (issue #4)', async () => {
    // Some arXiv pages render MathML without an x-tex annotation child but
    // still carry the LaTeX source in the alttext attribute. Drop math
    // elements that have neither.
    const withAlt = '<math alttext="\\alpha" display="inline"><mi>α</mi></math>';
    const noSource = '<math display="inline"><mi>β</mi></math>';
    const raw = `<article><p>${withAlt} vs ${noSource}.</p></article>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());
    expect(result.content).toContain('$\\alpha$');
    // The annotation-less element is dropped entirely
    expect(result.content).not.toContain('β');
    expect(result.content).not.toContain('<math');
  });

  it('decodes HTML entities in the LaTeX source (issue #4)', async () => {
    // The <annotation> child may carry HTML-encoded characters (&lt;, &gt;,
    // &amp;) from the upstream LaTeXML transform. Decode them so downstream
    // consumers see literal TeX, not HTML-escaped TeX.
    const mathTag =
      '<math display="inline"><semantics><mi>a</mi>' +
      '<annotation encoding="application/x-tex">a &lt; b &amp;&amp; c &gt; d</annotation>' +
      '</semantics></math>';
    const raw = `<article><p>${mathTag}</p></article>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());
    expect(result.content).toContain('$a < b && c > d$');
  });

  it('shrinks math-heavy bodies by an order of magnitude (issue #4)', async () => {
    // Regression check on the practical benefit: a page where MathML dominates
    // the byte budget should compress dramatically after collapse, leaving
    // proportionally more characters for prose.
    const mathExpr =
      '<math alttext="x" display="inline">' +
      '<semantics><mrow><mi>x</mi></mrow>' +
      '<annotation encoding="application/x-tex">x</annotation>' +
      '</semantics></math>';
    // 200 inline math expressions, each ~250 chars raw → ~3 chars collapsed.
    const raw = `<article><p>${mathExpr.repeat(200)}</p></article>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());
    // Body should shrink at least 5x — in practice closer to 30x.
    expect(result.body_characters).toBeLessThan(result.total_characters / 5);
  });

  it('strips LaTeXML class/id noise and reports body_characters distinct from total', async () => {
    const raw =
      '<article><span class="ltx_text" id="S1.p1">Hello</span>' +
      '<br class="ltx_break"/><br class="ltx_break"/>' +
      '<p class="ltx_para" id="p2">World</p></article>';
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', {}, ctx);

    // Content should no longer contain ltx_* class or id attributes
    expect(result.content).not.toMatch(/class="ltx_/);
    expect(result.content).not.toMatch(/\sid="/);
    // Runs of <br> should collapse to a single <br>
    expect(result.content).not.toMatch(/<br[^>]*>\s*<br/i);
    // Content should still contain the actual text and tag skeleton
    expect(result.content).toContain('Hello');
    expect(result.content).toContain('World');
    // The span the class and id strip leaves bare unwraps to its text (#94)
    expect(result.content).toBe('<article>Hello<br>\n<p>World</p></article>');
    // Both char counts are reported; body is strictly smaller after stripping
    expect(result.total_characters).toBe(raw.length);
    expect(result.body_characters).toBe(result.content.length);
    expect(result.body_characters).toBeLessThan(result.total_characters);
  });

  it('preserves structural ltx_* class attributes (section, title, bibliography) while stripping noise', async () => {
    // Section boundaries must survive cleaning so the outline and downstream
    // tooling can identify them. Decorative
    // classes like ltx_text and ltx_font_bold should still be stripped.
    const raw = [
      '<article>',
      '<section class="ltx_section">',
      '<h2 class="ltx_title ltx_title_section">1 Introduction</h2>',
      '<p class="ltx_para"><span class="ltx_text ltx_font_bold">Body</span></p>',
      '<section class="ltx_subsection"><h3 class="ltx_title ltx_title_subsection">1.1</h3></section>',
      '<section class="ltx_bibliography"><h2 class="ltx_title">References</h2></section>',
      '</section>',
      '</article>',
    ].join('');
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', {}, ctx);

    // Structural markers preserved
    expect(result.content).toContain('class="ltx_section"');
    expect(result.content).toContain('class="ltx_subsection"');
    expect(result.content).toContain('class="ltx_bibliography"');
    expect(result.content).toContain('ltx_title');
    // Decorative noise stripped
    expect(result.content).not.toContain('ltx_para');
    expect(result.content).not.toContain('ltx_text');
    expect(result.content).not.toContain('ltx_font_bold');
    // Text content survives
    expect(result.content).toContain('1 Introduction');
    expect(result.content).toContain('References');
  });

  it('truncates based on body_characters, not raw total', async () => {
    // Raw HTML with lots of ltx noise that strips down to a small body.
    const raw = `<article>${'<span class="ltx_text" id="x">a</span>'.repeat(20)}</article>`;
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));
    const ctx = createMockContext();
    const service = getArxivService();
    const result = await service.readContent('2401.12345', { maxCharacters: 50 }, ctx);

    expect(result.total_characters).toBe(raw.length);
    // Cleaned content is much smaller than raw; truncation applies to cleaned form
    expect(result.body_characters).toBeLessThan(raw.length);
    expect(result.content.length).toBeLessThanOrEqual(50);
    if (result.body_characters > 50) {
      expect(result.truncated).toBe(true);
    }
  });

  // -------------------------------------------------------------------------
  // Article boundary and served-URL resolution (issue #43)
  // -------------------------------------------------------------------------

  it('keeps the whole tail of a page with no <article> (ltx_page_main fallback)', async () => {
    const raw =
      '<html><head><title>t</title></head><body><nav>chrome</nav>' +
      '<div class="ltx_page_main"><p>Body</p></div><footer>site footer</footer></body></html>';
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(htmlResponse(raw));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.content).toBe('<div><p>Body</p></div><footer>site footer</footer></body></html>');
    expect(result.total_characters).toBe(raw.length - raw.indexOf('<div class="ltx_page_main"'));
  });

  it('ends the body at </article>, dropping the arxiv.org site footer', async () => {
    const page = corpusPage('render/arxiv-2409.09856v3');
    const result = await readPage('2409.09856v3', page, 'arxiv_html');

    expect(page).toContain('arxiv-html-footer');
    expect(page).toContain('ds-funder-logo');
    expect(result.content.endsWith('</article>')).toBe(true);
    expect(result.content).not.toContain('arxiv-html-footer');
    expect(result.content).not.toContain('ds-funder-logo');
    expect(result.total_characters).toBe(
      page.lastIndexOf('</article>') + 10 - page.indexOf('<article'),
    );
  });

  it('ends the body at </article> on the ar5iv rung too', async () => {
    const page = corpusPage('render/ar5iv-1906.00591');
    const result = await readPage('1906.00591v1', page, 'ar5iv');

    expect(page.slice(page.lastIndexOf('</article>'))).toMatch(/ar5iv-footer[\s\S]*<script/);
    expect(result.source).toBe('ar5iv');
    expect(result.content.endsWith('</article>')).toBe(true);
    expect(result.content).not.toContain('ar5iv-footer');
    expect(result.content).not.toContain('<script');
  });

  it('pages the last chunk of article content, not footer chrome', async () => {
    const page = corpusPage('render/arxiv-2409.09856v3');
    // The cleaned body's length, as the fixture's expected.json records it.
    const bodyCharacters = 356_652;
    const result = await readPage('2409.09856v3', page, 'arxiv_html', {
      maxCharacters: 100_000,
      start: bodyCharacters - 5_000,
    });

    expect(page.slice(page.lastIndexOf('</article>'))).toMatch(/<svg|<path/);
    expect(result.body_characters).toBe(bodyCharacters);
    expect(result.content).toHaveLength(5_000);
    expect(result.content.endsWith('</article>')).toBe(true);
    expect(result.content).not.toMatch(/<svg|<path/);
    expect(result.truncated).toBe(false);
  });

  it.each([
    ['relative', 'arxiv_html', SECTIONED_NATIVE_PAGE, 'https://arxiv.org/html/2401.12345v1/'],
    [
      'ar5iv root-relative',
      'ar5iv',
      SECTIONED_AR5IV_PAGE,
      'https://ar5iv.labs.arxiv.org/html/2401.12345/assets/',
    ],
  ] as const)(
    'resolves %s figure src and object data against the %s page URL',
    async (_paths, rung, page, base) => {
      const result = await readPage('2401.12345v1', page, rung);

      expect(attrValues(result.content, 'src')).toEqual([`${base}Figures/x1.png`]);
      expect(attrValues(result.content, 'data')).toEqual([`${base}x2.svg`]);
    },
  );

  it('leaves fragment, mailto, and absolute links as they are', async () => {
    const result = await readPage('2401.12345v1', SECTIONED_NATIVE_PAGE, 'arxiv_html');

    expect(attrValues(result.content, 'href')).toEqual([
      'mailto:',
      '#bib.bib1',
      'https://github.com/example/code',
    ]);
  });

  it('resolves a legacy-ID figure under its archive and keeps appendix and bibliography', async () => {
    const result = await readPage(
      'astro-ph/0601001v2',
      nativePage('astro-ph/0601001v2', LEGACY_FIGURE_ARTICLE),
      'arxiv_html',
    );

    expect(attrValues(result.content, 'src')).toEqual([
      'https://arxiv.org/html/astro-ph/0601001v2/f1.png',
    ]);
    expect(result.content).toContain('ltx_title_appendix');
    expect(result.content).toContain('ltx_title_bibliography');
    expect(result.content.endsWith('</article>')).toBe(true);
  });

  it('resolves against the URL that served the page, not the URL requested', async () => {
    // A redirect to a trailing-slash URL moves the base one segment deeper.
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(
        servedPage(
          '<article><img src="x1.png"><a href="../up.html">u</a></article>',
          'https://arxiv.org/html/2401.12345v1/',
        ),
      );

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.content).toBe(
      '<article><img src="https://arxiv.org/html/2401.12345v1/x1.png">' +
        '<a href="https://arxiv.org/html/up.html">u</a></article>',
    );
  });

  it('resolves against the requested URL when the response carries none', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(
        htmlResponse('<article>Figure 1. <img src="2401.12345v1/x1.png"></article>'),
      );

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.content).toBe(
      '<article>Figure 1. <img src="https://arxiv.org/html/2401.12345v1/x1.png"></article>',
    );
  });

  // -------------------------------------------------------------------------
  // Section outline (issue #44)
  // -------------------------------------------------------------------------

  // Real-document outlines, starts included, are pinned by each corpus fixture's expected.json.
  it.each([
    ['arxiv_html', SECTIONED_NATIVE_PAGE],
    ['ar5iv', SECTIONED_AR5IV_PAGE],
  ] as const)(
    'outlines sectioning headings by tag depth on %s, with offsets into the cleaned body',
    async (rung, page) => {
      const result = await readPage('2401.12345v1', page, rung);
      const outline = result.outline ?? [];

      expect(result.source).toBe(rung);
      expect(outline.map(({ level, title }) => ({ level, title }))).toEqual(SECTIONED_OUTLINE);
      for (const entry of outline) {
        expect(result.content.startsWith(`<h${entry.level + 1}`, entry.start), entry.title).toBe(
          true,
        );
      }
      expect(result.outline_omitted_levels).toBeUndefined();
    },
  );

  it('reads from a heading when an outline entry start is passed back', async () => {
    const page = corpusPage('render/arxiv-2405.03599v3');
    const first = await readPage('2405.03599v3', page, 'arxiv_html', { maxCharacters: 100_000 });
    const entry = first.outline?.find((e) => e.title === '0.2. The Betti setting');
    expect(entry).toBeDefined();

    const jump = await readPage('2405.03599v3', page, 'arxiv_html', {
      maxCharacters: 2_000,
      start: entry?.start ?? -1,
    });
    expect(jump.content).toMatch(/^<h3 class="ltx_title ltx_title_subsection">.{0,40}0\.2\. /);
    expect(jump.outline).toBeUndefined();
    expect(jump.outline_omitted_levels).toBeUndefined();
  });

  it('levels headings by tag, so subsections rendered as <h2> are level 1', async () => {
    const result = await readPage(
      '2401.12345v1',
      nativePage('2401.12345v1', SUBSECTIONS_ONLY_ARTICLE),
      'arxiv_html',
    );

    expect(result.outline).toEqual([
      { level: 1, title: '1', start: expect.any(Number) },
      { level: 1, title: '2', start: expect.any(Number) },
      { level: 1, title: 'References', start: expect.any(Number) },
    ]);
  });

  it('leaves theorem, proof, abstract, and contents titles out of the outline', async () => {
    const result = await readPage(
      '2405.03599v3',
      corpusPage('render/arxiv-2405.03599v3'),
      'arxiv_html',
    );
    const outline = result.outline ?? [];
    const classOf = (entry: (typeof outline)[number]) =>
      /^<h[1-6] class="([^"]*)">/.exec(result.content.slice(entry.start))?.[1] ?? '';

    expect(result.content).toContain('ltx_title_theorem');
    expect(result.content).toContain('ltx_title_proof');
    // Counted as structure, the run-in theorem titles would pass the cap and drop a level.
    expect(result.outline_omitted_levels).toBeUndefined();
    expect(outline).toHaveLength(183);
    for (const entry of outline) {
      expect(classOf(entry)).toMatch(/ltx_title_(section|subsection|subsubsection|bibliography)\b/);
    }
  });

  it.each(STYLED_THESIS_ARTICLES)(
    'outlines every structural heading of a thesis with %s, the styled ones included (#66)',
    async (_name, article, expected, styledTitle) => {
      const result = await readPage(
        '2401.12345v1',
        nativePage('2401.12345v1', article),
        'arxiv_html',
      );
      const outline = result.outline ?? [];
      const structuralOpeners = [
        ...result.content.matchAll(
          /<h[1-6]\s[^<>]*\bltx_title_(?:part|chapter|section|subsection|subsubsection|paragraph|appendix|bibliography)\b[^<>]*>/g,
        ),
      ].map((match) => match.index);

      expect(outline.map(({ level, title }) => ({ level, title }))).toEqual(expected);
      expect(outline.map((entry) => entry.start)).toEqual(structuralOpeners);
      for (const entry of outline) {
        expect(result.content.startsWith(`<h${entry.level + 1}`, entry.start), entry.title).toBe(
          true,
        );
      }
      // The served heading carries a style beside its class; cleaning keeps the class alone (#94).
      expect(article).toMatch(
        /<h\d class="[^"]*\bltx_title_section\b[^"]*" style="font-size:\d+%;">/,
      );
      const styled = outline.find((entry) => entry.title === styledTitle);
      expect(result.content.slice(styled?.start ?? 0)).toMatch(
        /^<h\d class="[^"]*\bltx_title_section\b[^"]*">/,
      );
    },
  );

  it('cuts a single-level outline over 200 entries and says where it continues', async () => {
    const sections = Array.from(
      { length: 201 },
      (_, i) =>
        `<section class="ltx_section"><h2 class="ltx_title ltx_title_section">${i + 1} Part</h2><p>x</p></section>`,
    ).join('');
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(
        htmlResponse(`<html><body><article>${sections}</article></body></html>`),
      );

    const result = await getArxivService().readContent(
      '2401.12345',
      { maxCharacters: null },
      createMockContext(),
    );

    expect(result.outline).toHaveLength(200);
    expect(result.outline?.at(-1)?.title).toBe('200 Part');
    expect(result).not.toHaveProperty('outline_omitted_levels');
    const next = result.outline_continues_at ?? -1;
    expect(result.content.slice(next)).toMatch(/^<h2 class="ltx_title ltx_title_section">201 Part/);
  });

  it('omits the outline on any page past the first', async () => {
    const page = corpusPage('render/ar5iv-1906.00591');
    const first = await readPage('1906.00591v1', page, 'ar5iv', { maxCharacters: 100 });
    const result = await readPage('1906.00591v1', page, 'ar5iv', { maxCharacters: 100, start: 1 });

    expect(first.outline).toHaveLength(15);
    expect(result).not.toHaveProperty('outline');
    expect(result).not.toHaveProperty('outline_omitted_levels');
    expect(result).not.toHaveProperty('outline_continues_at');
  });

  it('returns an empty outline for PDF text on the first page', async () => {
    mockFetch
      .mockResolvedValueOnce(atomResponse(ATOM_SINGLE))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 307 }))
      .mockResolvedValueOnce(pdfResponse('1 Introduction'));

    const result = await getArxivService().readContent('2401.12345', {}, createMockContext());

    expect(result.source).toBe('pdf_text');
    expect(result.outline).toEqual([]);
    expect(result).not.toHaveProperty('outline_omitted_levels');
  });

  it('throws on unexpected content-type from API', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('Internal error', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const ctx = createMockContext();
    const service = getArxivService();

    await expect(service.readContent('2401.12345', {}, ctx)).rejects.toThrow(/content-type/i);
  });
});

// ---------------------------------------------------------------------------
// Cleaning passes stay linear in page length (issue #52)
// ---------------------------------------------------------------------------

/**
 * Per-call thread CPU of `fn`, in ms: the fastest of three samples, each
 * repeating `fn` until it has used ~20 ms of CPU.
 */
function cpuMs(fn: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 3; sample++) {
    const start = process.threadCpuUsage();
    let calls = 0;
    let usedMs = 0;
    do {
      fn();
      calls++;
      const used = process.threadCpuUsage(start);
      usedMs = (used.user + used.system) / 1000;
    } while (usedMs < 20);
    best = Math.min(best, usedMs / calls);
  }
  return best;
}

/**
 * Assert `run` stays linear on `unit` repeated to a length that doubles from 5k
 * to 320k characters. Each size must meet an absolute CPU bound before the next
 * runs, so a superlinear cost fails at the first doubling it outgrows; the full
 * 64× span must cost under 256× (a quadratic costs ~4,096×).
 */
function expectLinear(unit: string, run: (input: string) => unknown): void {
  const times: number[] = [];
  for (let size = 5_000; size <= 320_000; size *= 2) {
    const input = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    const ms = cpuMs(() => run(input));
    expect(ms, `${size} characters took ${ms.toFixed(2)} ms`).toBeLessThan(2 + size / 2_000);
    times.push(ms);
  }
  expect((times.at(-1) ?? 0) / (times[0] ?? 1)).toBeLessThan(256);
}

// Cost bounds are thread CPU; the wall-clock timeout only has to outlast a loaded machine.
describe('HTML cleaning passes', { timeout: 30_000 }, () => {
  it('collapses LaTeXML inline and display math to its TeX, leaving the markup around it as written', () => {
    /** An inline `<math>` as LaTeXML writes it: presentation MathML, then the TeX annotation. */
    const inline = (id: string, tex: string, mathml: string) =>
      `<math id="${id}" class="ltx_Math" alttext="${tex}" display="inline" intent=":literal"><semantics>${mathml}<annotation encoding="application/x-tex">${tex}</annotation></semantics></math>`;
    const paragraph = `<p id="S1.p1.1" class="ltx_p">Let ${inline('S1.p1.m1', 'p&gt;0', '<mrow><mi>p</mi><mo>&gt;</mo><mn>0</mn></mrow>')} and ${inline('S1.p1.m2', 'a&amp;b&lt;c', '<mi>a</mi>')} hold.</p>`;
    const cell = (math: string) =>
      `<table id="S1.E1" class="ltx_equation ltx_eqn_table">\n\n<tbody><tr class="ltx_equation ltx_eqn_row ltx_align_baseline">\n<td class="ltx_eqn_cell ltx_eqn_center_padleft"></td>\n<td class="ltx_eqn_cell ltx_align_center">${math}</td>\n<td class="ltx_eqn_cell ltx_eqn_center_padright"></td></tr></tbody>\n</table>`;
    const display =
      '<math id="S1.E1.m1" class="ltx_Math" alttext="\\frac{1}{2}" display="block" intent=":literal"><semantics><mfrac><mn>1</mn><mn>2</mn></mfrac><annotation encoding="application/x-tex">\\frac{1}{2}</annotation></semantics></math>';
    // No annotation: the alttext stands in.
    const alttextOnly =
      '<math id="S1.p2.m1" class="ltx_Math" alttext="x_{1}" display="inline"><semantics><msub><mi>x</mi><mn>1</mn></msub></semantics></math>';

    expect(collapseMathML(`${paragraph}\n${cell(display)}\n<p>${alttextOnly}</p>`)).toBe(
      `<p id="S1.p1.1" class="ltx_p">Let $p>0$ and $a&b<c$ hold.</p>\n${cell('$$\\frac{1}{2}$$')}\n<p>$x_{1}$</p>`,
    );
  });

  it('leaves an unclosed <math> element in place and still collapses the closed ones before it', () => {
    const closed =
      '<math display="inline"><annotation encoding="application/x-tex">x</annotation></math>';
    expect(collapseMathML(`a ${closed} b <math>y c`)).toBe('a $x$ b <math>y c');
    expect(collapseMathML(`<mathvariant>${closed}`)).toBe('<mathvariant>$x$');
    expect(collapseMathML('<math alttext="z"')).toBe('<math alttext="z"');
  });

  it('takes the first x-tex annotation and skips other annotation encodings', () => {
    const tex = (body: string) => collapseMathML(`<math>${body}</math>`);
    expect(
      tex(
        '<annotation-xml encoding="MathML-Content"><ci>a</ci></annotation-xml>' +
          '<annotation encoding="application/x-tex">a</annotation>',
      ),
    ).toBe('$a$');
    expect(tex('<annotation encoding="application/x-tex">unclosed')).toBe('');
    expect(tex('<annotation encoding="text/plain">p</annotation>')).toBe('');
  });

  it('keeps the <math> element match linear in page length', () => {
    expectLinear('<math>x ', collapseMathML);
  });

  it('keeps the <math> tag read linear in page length', () => {
    expectLinear('<math x ', collapseMathML);
  });

  it('keeps the TeX annotation read linear in page length', () => {
    expectLinear('<annotation encoding="application/x-tex">x ', (s) =>
      collapseMathML(`<math>${s}</math>`),
    );
    expectLinear('<annotation x ', (s) => collapseMathML(`<math>${s}</math>`));
  });

  it('keeps the <article> boundary search linear in page length', () => {
    expectLinear('<article ', stripHtmlHead);
  });

  it('keeps the outline heading scan linear in page length', () => {
    const opener = '<h2 class="ltx_title ltx_title_section">';
    expectLinear(opener, buildOutline);
    expectLinear(`${opener}x `, (s) => buildOutline(`${s}</h2>`));
    expectLinear('<h2 class="ltx_title ltx_title_section ', buildOutline);
  });

  it('keeps the outline heading scan linear on openers with attributes beside the class (#66)', () => {
    expectLinear('<h2 style="', buildOutline);
    expectLinear('<h4 class="ltx_title ltx_title_section" style="font-size:90%; ', buildOutline);
    expectLinear(' style="x"', (s) =>
      buildOutline(`<h2 class="ltx_title ltx_title_section"${s}>x</h2>`),
    );
  });

  it('keeps the outline heading scan linear on one long line and on line breaks throughout (#66)', () => {
    expectLinear('§1 x', (s) =>
      buildOutline(`<h2 class="ltx_title ltx_title_section" style="${s}\ny">x</h2>`),
    );
    expectLinear('  \r\n', (s) =>
      buildOutline(`<h2 class="ltx_title ltx_title_section"${s}>x</h2>`),
    );
  });

  it('keeps relative-URL resolution linear in page length', () => {
    const base = 'https://arxiv.org/html/2401.12345v1';
    expectLinear('<a', (s) => resolveRelativeUrls(s, base));
    expectLinear('<img alt="x" ', (s) => resolveRelativeUrls(s, base));
    expectLinear(' src="x', (s) => resolveRelativeUrls(`<img${s}>`, base));
  });

  it('strips LaTeXML class and id noise from a section as LaTeXML writes it, keeping structural classes', () => {
    const section = `<section id="S1" class="ltx_section">
<h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Introduction</h2>
<div id="S1.p1" class="ltx_para">
<p id="S1.p1.1" class="ltx_p">See <cite class="ltx_cite ltx_citemacro_citep">[<a href="#bib.bib1" title="" class="ltx_ref">1</a>]</cite>, where <math id="S1.p1.m1" class="ltx_Math" alttext="n" display="inline" intent=":literal"><semantics><mi>n</mi><annotation encoding="application/x-tex">n</annotation></semantics></math> is <span id="S1.p1.1.1" class="ltx_text ltx_font_italic" style="font-size:90%;">fixed</span>.<br class="ltx_break"></p>
</div>
<figure id="S1.F1" class="ltx_figure"><img src="x1.png" id="S1.F1.g1" class="ltx_graphics ltx_centering ltx_img_portrait" width="912" height="1344" alt="Refer to caption"></figure>
</section>
<section id="bib" class="ltx_bibliography">
<h2 class="ltx_title ltx_title_bibliography">References</h2>
</section>`;

    expect(stripLatexmlNoise(section)).toBe(`<section class="ltx_section">
<h2 class="ltx_title ltx_title_section">1 Introduction</h2>
<div>
<p>See <cite>[<a href="#bib.bib1">1</a>]</cite>, where $n$ is fixed.<br></p>
</div>
<figure><img src="x1.png" width="912" height="1344" alt="Refer to caption"></figure>
</section>
<section class="ltx_bibliography">
<h2 class="ltx_title ltx_title_bibliography">References</h2>
</section>`);
  });

  it('keeps the id a fragment link points to on its element, and drops every other id (#133)', () => {
    const article = `<section id="S1" class="ltx_section">
<h2 class="ltx_title ltx_title_section">1 Introduction</h2>
<div id="S1.p1" class="ltx_para"><p id="S1.p1.1" class="ltx_p">By (<a href="#S1.E3" title="In 1 Introduction" class="ltx_ref">3</a>) and <cite class="ltx_cite">[<a href="#bib.bib1" title="" class="ltx_ref">1</a>]</cite>, again (<a href="#S1.E3" class="ltx_ref">3</a>).</p></div>
<table id="S1.E3" class="ltx_equation ltx_eqn_table"><tbody><tr id="S1.E3.r1" class="ltx_equation ltx_eqn_row"><td class="ltx_eqn_cell">x</td></tr></tbody></table>
</section>
<section id="bib" class="ltx_bibliography"><ul class="ltx_biblist"><li id="bib.bib1" class="ltx_bibitem">A. Author.</li><li id="bib.bib2" class="ltx_bibitem">B. Author.</li></ul></section>`;

    expect(stripLatexmlNoise(article)).toBe(`<section class="ltx_section">
<h2 class="ltx_title ltx_title_section">1 Introduction</h2>
<div><p>By (<a href="#S1.E3">3</a>) and <cite>[<a href="#bib.bib1">1</a>]</cite>, again (<a href="#S1.E3">3</a>).</p></div>
<table id="S1.E3"><tbody><tr><td>x</td></tr></tbody></table>
</section>
<section class="ltx_bibliography"><ul><li id="bib.bib1">A. Author.</li><li>B. Author.</li></ul></section>`);
  });

  it.each([
    ['dots and colons', '#eq:a.b:c', 'eq:a.b:c'],
    ['a percent-encoded fragment', '#caf%C3%A9%20%5B1%5D', 'café [1]'],
    ['a character reference in the link', '#a&amp;b', 'a&#38;b'],
    ['a character reference in the id', '#a&b', 'a&amp;b'],
    ['a percent sign that encodes nothing', '#100%-x%zz', '100%-x%zz'],
    ['percent-encoded bytes beside a stray percent sign', '#5%-%C3%A9', '5%-é'],
    ['an id that itself reads as percent-encoded', '#x%41', 'x%41'],
  ])('finds the target of a link spelled with %s (#133)', (_case, href, id) => {
    const link = `<a href="${href}">1</a>`;
    expect(stripLatexmlNoise(`${link}<li id="${id}">x</li><li id="other">y</li>`)).toBe(
      `${link}<li id="${id}">x</li><li>y</li>`,
    );
  });

  it('keeps no id for a link that names another page, nothing, or a target the article lacks (#133)', () => {
    const links =
      '<a href="https://example.org/a.html#S1">a</a><a href="b.html#S1">b</a><a href="#">c</a>' +
      '<a href="">d</a><a href="#S9">e</a><a href="#s1">f</a><p>href="#S1"</p>';
    expect(stripLatexmlNoise(`${links}<p id="S1">x</p><p id="">y</p>`)).toBe(
      `${links}<p>x</p><p>y</p>`,
    );
  });

  it('reads ids from tags only, so one quoted in the text stays and takes no link from its target (#133)', () => {
    const quoted = '<pre>&lt;div id="S1"&gt; &lt;b id="b2"&gt;</pre>';
    expect(stripLatexmlNoise(`<a href="#S1">1</a>${quoted}<p id="S1">x</p><p id="p2">y</p>`)).toBe(
      `<a href="#S1">1</a>${quoted}<p id="S1">x</p><p>y</p>`,
    );
  });

  it('strips classes from tags only, so one quoted in the text stays', () => {
    const quoted = '<pre>&lt;i class="ltx_text"&gt; class="ltx_p"</pre>';
    expect(
      stripLatexmlNoise(`${quoted}<p class="ltx_p">x</p><i lang="en"  class="ltx_i">y</i>`),
    ).toBe(`${quoted}<p>x</p><i lang="en">y</i>`);
  });

  it('keeps only the first of two elements with the linked id, the one a browser goes to (#133)', () => {
    expect(
      stripLatexmlNoise('<a href="#x">1</a><p id="x">first</p><p id="x">second</p><p id="y">z</p>'),
    ).toBe('<a href="#x">1</a><p id="x">first</p><p>second</p><p>z</p>');
    // The first copy sits in math, so the second is still no target.
    expect(
      stripLatexmlNoise(
        '<a href="#x">1</a><math id="x"><annotation encoding="application/x-tex">a</annotation></math><p id="x">b</p>',
      ),
    ).toBe('<a href="#x">1</a><span id="x"></span>$a$<p>b</p>');
  });

  it('keeps a wrapper span a link points to, and an attribute-less one still unwraps (#133)', () => {
    expect(
      stripLatexmlNoise(
        '<p><a href="#fn1" class="ltx_ref">1</a> <span id="fn1" class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">1</sup><span id="fn1.1" class="ltx_note_outer">Note.</span></span></p>',
      ),
    ).toBe('<p><a href="#fn1">1</a> <span id="fn1"><sup>1</sup>Note.</span></p>');
  });

  it('keeps a linked id on the table element its span tabular becomes (#133)', () => {
    expect(
      stripLatexmlNoise(
        '<a href="#T1">1</a><span id="T1" class="ltx_tabular"><span id="T1.1" class="ltx_tr"><span class="ltx_td" id="T1.1.1">x</span></span></span><a href="#T1.1.1">x</a>',
      ),
    ).toBe(
      '<a href="#T1">1</a><table id="T1"><tr><td id="T1.1.1">x</td></tr></table><a href="#T1.1.1">x</a>',
    );
  });

  it('leaves an empty anchor before the TeX for each linked id on or inside a <math> (#133)', () => {
    const tex = '<annotation encoding="application/x-tex">a&lt;b</annotation>';
    const links = '<a href="#E1.m1">1</a><a href="#E1.r2">2</a>';
    expect(
      stripLatexmlNoise(
        `${links}<p>Let <math id="E1.m1" class="ltx_Math"><semantics><mtable><mtr id="E1.r1"></mtr><mtr id="E1.r2"></mtr></mtable>${tex}</semantics></math> and <math id="E2.m1">${tex}</math>.</p>`,
      ),
    ).toBe(`${links}<p>Let <span id="E1.m1"></span><span id="E1.r2"></span>$a<b$ and $a<b$.</p>`);
    // Text set inside math can hold math of its own: the outer element is the one that goes.
    expect(
      stripLatexmlNoise(
        `<a href="#in">1</a>x<math><mtext>if <math id="in"><mi>y</mi></math></mtext>`,
      ),
    ).toBe('<a href="#in">1</a>x<span id="in"></span></mtext>');
  });

  it('leaves an empty anchor for each linked id a \\phantom span takes with it (#133)', () => {
    const links = '<a href="#h">1</a><a href="#h.1">2</a><a href="#h.m">3</a>';
    expect(
      stripLatexmlNoise(
        `${links}<td>a<span id="h" style="visibility:hidden">0<em id="h.1">1</em><em id="h.2">2</em><math id="h.m"><annotation encoding="application/x-tex">z</annotation></math></span>17.7</td>`,
      ),
    ).toBe(
      `${links}<td>a<span id="h"></span><span id="h.1"></span><span id="h.m"></span>17.7</td>`,
    );
  });

  it.each(RENDER_PAGES)(
    'changes neither the text nor the outline of %s on %s by keeping link targets (#133)',
    (_name, _rung, page) => {
      const article = stripHtmlHead(page);
      const body = stripLatexmlNoise(article);
      // The same article with nothing linking into it, so no id has a reason to stay.
      const unlinked = stripLatexmlNoise(article.replaceAll(' href="#', ' href="'));
      const text = (html: string) => html.replace(/<[a-zA-Z/][^<>]*>/g, '');
      const titles = (html: string) => {
        const { entries, omittedLevels } = buildOutline(html);
        return { omittedLevels, entries: entries.map(({ level, title }) => ({ level, title })) };
      };

      expect(unlinked).not.toMatch(/<[^<>]*\sid="/);
      expect(text(body)).toBe(text(unlinked));
      expect(titles(body)).toEqual(titles(unlinked));
    },
  );

  it('strips a noise attribute together with the whole whitespace run before it', () => {
    expect(stripLatexmlNoise('<p \n  class="ltx_p"  id="p1">x</p>')).toBe('<p>x</p>');
    expect(stripLatexmlNoise('<h2   class="ltx_title ltx_title_section"\tid="S1">')).toBe(
      '<h2   class="ltx_title ltx_title_section">',
    );
    expect(stripLatexmlNoise('<p class="other"  class="ltx_x">x</p>')).toBe(
      '<p class="other">x</p>',
    );
  });

  it('drops every style attribute and the title on links, keeping a title elsewhere and the structural class (#94)', () => {
    const html =
      '<h4 class="ltx_title ltx_title_section" style="font-size:90%;">1 Scope</h4>\n' +
      '<p>See <a href="#S3.F2" title="Figure 2 ‣ 3.2.2 Multi-Head Attention ‣ 3 Model" class="ltx_ref" style="color:#000;">2</a>, ' +
      '<a href="https://x.org/" title="">x.org</a>, <span class="ltx_text" title="tooltip">T</span>, <abbr title="Transformer">T</abbr>.</p>\n' +
      '<figure><img src="x1.png" class="ltx_graphics" style="aspect-ratio:912/1344;" width="912" alt="Refer to caption"></figure>';

    expect(stripLatexmlNoise(html)).toBe(
      '<h4 class="ltx_title ltx_title_section">1 Scope</h4>\n' +
        '<p>See <a href="#S3.F2">2</a>, <a href="https://x.org/">x.org</a>, <span title="tooltip">T</span>, <abbr title="Transformer">T</abbr>.</p>\n' +
        '<figure><img src="x1.png" width="912" alt="Refer to caption"></figure>',
    );
  });

  it('drops a \\phantom span with its content, nested markup included, and nothing else (#94)', () => {
    // 2307.09288v2 aligns table digits with \phantom{0}: without the style, 17.7 reads 017.7.
    const cell =
      '<td class="ltx_td ltx_align_center"><span class="ltx_text"><span class="ltx_text" style="visibility:hidden">0</span></span>17.7</td>';
    expect(stripLatexmlNoise(cell)).toBe('<td>17.7</td>');
    expect(
      stripLatexmlNoise(
        '<p>a<span style="visibility: hidden;">b<span lang="de">c<em>d</em></span><span>e</span>$x$</span>f</p>',
      ),
    ).toBe('<p>af</p>');
  });

  it('keeps an unclosed hidden span and its content, dropping only its style (#94)', () => {
    expect(stripLatexmlNoise('<p>a<span style="visibility:hidden">0</p></article>')).toBe(
      '<p>a0</p></article>',
    );
    // The inner span closes, so it drops; the outer never does, so its content stays.
    expect(
      stripLatexmlNoise(
        '<span style="visibility:hidden">0<span style="visibility:hidden">1</span>2',
      ),
    ).toBe('02');
  });

  it("unwraps a bare span's opener and matching closer, keeping a span with another attribute and its closer (#94)", () => {
    expect(
      stripLatexmlNoise(
        '<p><span class="ltx_text ltx_font_italic">it</span> <span lang="de">Wort <span id="x">x</span></span>' +
          '<span class="ltx_rule" style="width:100%;"> </span>|<span > y </span></p>',
      ),
    ).toBe('<p>it <span lang="de">Wort x</span> | y </p>');
    // A closer with no opener stays as written.
    expect(stripLatexmlNoise('a</span>b<span>c</span>')).toBe('a</span>bc');
  });

  it("renders a span-built tabular as table markup with each cell's text in its cell (#94)", () => {
    // 2303.08774v6 Table 1 shape: LaTeXML writes an inline tabular as nested spans.
    const tabular =
      '<span id="S4.T1.3.1.1" class="ltx_tabular ltx_align_middle">' +
      '<span id="S4.T1.3.1.1.1" class="ltx_tr">' +
      '<span class="ltx_td ltx_th ltx_th_column ltx_align_left">Exam</span>' +
      '<span class="ltx_td ltx_align_left ltx_border_r"><span class="ltx_text" style="font-size:90%;">GPT-4</span></span></span>' +
      '<span class="ltx_tr"><span class="ltx_td ltx_nopad_r">' +
      '<span class="ltx_tabular"><span class="ltx_tr"><span class="ltx_td">inner</span></span></span>' +
      '</span><span class="ltx_td"><span lang="fr">été</span></span></span></span>';

    expect(stripLatexmlNoise(`<p>${tabular}</p>`)).toBe(
      '<p><table><tr><th>Exam</th><td>GPT-4</td></tr>' +
        '<tr><td><table><tr><td>inner</td></tr></table></td><td><span lang="fr">été</span></td></tr></table></p>',
    );
  });

  it('leaves collapsed TeX that reads like a tag as written (#94)', () => {
    const tex = (source: string) =>
      `<math display="inline"><semantics><mi>x</mi><annotation encoding="application/x-tex">${source}</annotation></semantics></math>`;
    const html = `<p>${tex('0&lt;h&lt;1')}, ${tex('\\{a &lt;b&gt; d\\}')}, ${tex('&lt;a ,b&gt;')}</p>`;
    expect(stripLatexmlNoise(html)).toBe('<p>$0<h<1$, $\\{a <b> d\\}$, $<a ,b>$</p>');
  });

  it('keeps the class and id strip linear in page length', () => {
    expectLinear(' ', stripLatexmlNoise);
    expectLinear('\n', stripLatexmlNoise);
    expectLinear(' x', stripLatexmlNoise);
  });

  it('keeps the link-target pass linear in page length, every link and id distinct (#133)', () => {
    /** About `size` characters of `unit(n)` for n = 0, 1, 2, …, so no two ids or links repeat. */
    const distinct = (size: number, unit: (n: number) => string) => {
      const parts: string[] = [];
      for (let n = 0, length = 0; length < size; n++) {
        const part = unit(n);
        parts.push(part);
        length += part.length;
      }
      return parts.join('');
    };
    expectLinear('x', (s) =>
      stripLatexmlNoise(distinct(s.length, (n) => `<a href="#S${n}">1</a><p id="S${n}">x</p>`)),
    );
    expectLinear('x', (s) =>
      stripLatexmlNoise(
        distinct(s.length, (n) => `<a href="#m${n}">1</a><math id="m${n}"><mi>x</mi></math>`),
      ),
    );
    // One <math>, then one hidden span, holding every target.
    expectLinear('x', (s) =>
      stripLatexmlNoise(
        `<math>${distinct(s.length, (n) => `<a href="#m${n}">1</a><mi id="m${n}">x</mi>`)}</math>`,
      ),
    );
    expectLinear('x', (s) =>
      stripLatexmlNoise(
        `<span style="visibility:hidden">${distinct(s.length, (n) => `<a href="#h${n}">1</a><em id="h${n}">x</em>`)}</span>`,
      ),
    );
  }, 0);

  it('keeps the link-target pass linear on one id and link repeated, unclosed math, and one long tag (#133)', () => {
    expectLinear('<a href="#x"><p id="x">', stripLatexmlNoise);
    expectLinear('<math><mi id="x">', (s) => stripLatexmlNoise(`<a href="#x">${s}`));
    expectLinear('<a href="#', stripLatexmlNoise);
    expectLinear(' href="#x" id="x"', (s) => stripLatexmlNoise(`<p${s}>`));
    expectLinear(' id="x', (s) => stripLatexmlNoise(`<a href="#x"><p${s}>`));
    expectLinear(' ', (s) => stripLatexmlNoise(`<a href="#x"><p${s}id="x">`));
    expectLinear('§1 x', (s) => stripLatexmlNoise(`<a href="#${s}\ny"><p id="${s}\ny">`));
    expectLinear('  \r\n', (s) => stripLatexmlNoise(`<a${s}href="#x"><p${s}id="x">`));
  }, 0);

  it('keeps the fragment decode linear in fragment length (#133)', () => {
    const link = (s: string) => stripLatexmlNoise(`<a href="#${s}"><p id="x">`);
    expectLinear('%C3%A9', link);
    expectLinear('%4', link);
    expectLinear('%', link);
    expectLinear('&#', link);
    expectLinear('&a', link);
    expectLinear('a', (s) => link(`&${s}`));
  }, 0);

  it('keeps the heading title linear over the link targets inside it (#133)', () => {
    const headings = (run: string) =>
      `<h2 class="ltx_title ltx_title_section">${run.repeat(Math.floor(3_900 / run.length))}</h2>`;
    expectLinear(headings('<span id="x">'), buildOutline);
    expectLinear(headings('<span id="x">a</span>'), buildOutline);
    expectLinear(headings('<span id="'), buildOutline);
    expectLinear(headings('<span id="x"  \r\n'), buildOutline);
    expectLinear(headings(`<span${' '.repeat(3_800)}`), buildOutline);
  }, 0);

  it('keeps the noise-attribute value read linear in page length', () => {
    expectLinear(' class="ltx_x ', stripLatexmlNoise);
    expectLinear(' id="x ', stripLatexmlNoise);
  });

  it('keeps the <br> collapse linear in page length', () => {
    expectLinear('<br ', stripLatexmlNoise);
    expectLinear('<br>x', stripLatexmlNoise);
    expectLinear('<br>\n<br', stripLatexmlNoise);
  });

  it('keeps the span, link-title, and style scan linear in page length (#94)', () => {
    expectLinear('<span ', stripLatexmlNoise);
    expectLinear('<span style="', stripLatexmlNoise);
    expectLinear('<span>', stripLatexmlNoise);
    expectLinear('</span>', stripLatexmlNoise);
    expectLinear('<a title="', stripLatexmlNoise);
    expectLinear('<span><span>x</span>', stripLatexmlNoise);
  });

  it('keeps the hidden-span drop linear in page length, closed, unclosed, and nested (#94)', () => {
    expectLinear('<span style="visibility:hidden">x', stripLatexmlNoise);
    expectLinear('<span style="visibility:hidden">x</span>', stripLatexmlNoise);
    // Every opener closed at the end: one hidden span holding the whole nest drops.
    expectLinear('<span style="visibility:hidden"><span>x', (s) =>
      stripLatexmlNoise(`${s}${'</span>'.repeat(s.split('<span').length - 1)}`),
    );
    expectLinear(' style="visibility:', (s) => stripLatexmlNoise(`<span${s}>x</span>`));
  });

  it('keeps the span-tabular rename linear in page length (#94)', () => {
    expectLinear('<span class="ltx_tabular"><span class="ltx_tr">', stripLatexmlNoise);
    expectLinear('<span class="ltx_td">x</span>', stripLatexmlNoise);
    expectLinear(' class="ltx_t', (s) => stripLatexmlNoise(`<span${s}>`));
  });

  it('keeps the presentation pass linear on one long tag, one long line, and line breaks throughout (#94)', () => {
    expectLinear(' style="x', (s) => stripLatexmlNoise(`<span${s}>`));
    expectLinear(' title="x', (s) => stripLatexmlNoise(`<a${s}>`));
    expectLinear('§1 x', (s) => stripLatexmlNoise(`<span style="${s}\ny">x</span>`));
    expectLinear('  \r\n', (s) => stripLatexmlNoise(`<a${s}title="x"${s}style="y">x</a>`));
  });

  it('keeps the ltx_page_main fallback search linear in page length', () => {
    expectLinear(' ', (s) => stripHtmlHead(`<div${s}`));
    expectLinear('<div ', stripHtmlHead);
  });

  it('keeps the alttext read linear in page length', () => {
    expectLinear('alttext=x ', (s) => collapseMathML(`<math ${s}></math>`));
    expectLinear('alttext="x ', (s) => collapseMathML(`<math ${s}></math>`));
  });

  it('reads an alttext fallback inside the quote that opened it, every reference decoded (#119)', () => {
    const alt = (attribute: string) => collapseMathML(`<math ${attribute}><mrow></mrow></math>`);

    expect(alt(`alttext="f'(x) = 0"`)).toBe("$f'(x) = 0$");
    expect(alt('alttext="x = &quot;a&quot;"')).toBe('$x = "a"$');
    expect(alt(`alttext='say "hi"'`)).toBe('$say "hi"$');
    expect(alt('alttext="a&lt;b&amp;c"')).toBe('$a<b&c$');
    expect(alt('alttext="&#39;&#x3bb;" display="block"')).toBe("$$'λ$$");
    // One pass: a reference spelled out as text stays a reference.
    expect(alt('alttext="&amp;lt;"')).toBe('$&lt;$');
    expect(alt('alttext="a&constructor;b"')).toBe('$a&constructor;b$');
  });

  it('prefers an x-tex annotation, even an empty one, over the alttext (#119)', () => {
    const math = (inner: string) => collapseMathML(`<math alttext="alt">${inner}</math>`);

    expect(math('<annotation encoding="application/x-tex">ann</annotation>')).toBe('$ann$');
    expect(math('<annotation encoding="application/x-tex"></annotation>')).toBe('');
  });

  it('keeps the alttext read linear on a quote left open before a run of the other quote (#119)', () => {
    expectLinear("'", (s) => collapseMathML(`<math alttext="${s}><mrow></mrow></math>`));
    expectLinear('"', (s) => collapseMathML(`<math alttext='${s}><mrow></mrow></math>`));
    expectLinear(`<math alttext="'''>x</math>`, collapseMathML);
  }, 0);

  it('keeps the outline title tag scan linear over headings holding tag-like runs (#119)', () => {
    /** Headings back to back, each holding `run` repeated to just under the source cap. */
    const headings = (run: string) =>
      `<h2 class="ltx_title ltx_title_section">${run.repeat(Math.floor(3_900 / run.length))}</h2>`;
    expectLinear(headings('<a '), buildOutline);
    expectLinear(headings('<a b="'), buildOutline);
    expectLinear(headings('$p<q + 1$ when $r>0$ '), buildOutline);
    expectLinear(
      `<h2 class="ltx_title ltx_title_section"><a${' b="c"'.repeat(640)}</h2>`,
      buildOutline,
    );
    // One long line ending in a break, and breaks throughout.
    expectLinear(
      `<h2 class="ltx_title ltx_title_section"><a b="${'x'.repeat(3_850)}\ny</h2>`,
      buildOutline,
    );
    expectLinear(headings('<a  \r\n'), buildOutline);
  }, 0);
});

describe('isConversionFailurePage', { timeout: 30_000 }, () => {
  const NOTICE =
    'Conversion to HTML had a Fatal error and exited abruptly. This document may be truncated or damaged.';

  it('recognizes ar5iv’s conversion-failure page, its footer text after the last </article>', () => {
    expect(isConversionFailurePage(ar5ivFailurePage('hep-th/9711200'))).toBe(true);
  });

  it.each(RENDER_PAGES)('passes %s on %s', (_name, _rung, page) => {
    expect(isConversionFailurePage(page)).toBe(false);
  });

  it('recognizes the notice inside an article with no other text', () => {
    expect(
      isConversionFailurePage(
        `<article>\n<div class="ltx_para"><span class="ltx_ERROR">\n${NOTICE}\n</span></div>\n</article>`,
      ),
    ).toBe(true);
  });

  it('passes a page with paper text beside the notice, or the notice outside its error span', () => {
    expect(
      isConversionFailurePage(
        `<article><span class="ltx_ERROR">${NOTICE}</span><p>Partial body.</p></article>`,
      ),
    ).toBe(false);
    expect(isConversionFailurePage(`<article><p>${NOTICE}</p></article>`)).toBe(false);
    expect(isConversionFailurePage('<article></article>')).toBe(false);
  });

  it('keeps the failure-page check linear in page length', () => {
    const page = (s: string) => isConversionFailurePage(`<article>${NOTICE}${s}</article>`);
    expectLinear('<span class="ltx_ERROR ', page);
    expectLinear('<span class="ltx_ERROR">x ', page);
    expectLinear(`<span class="ltx_ERROR">${NOTICE} `, page);
    expectLinear('<a', page);
    expectLinear(`${NOTICE} `, page);
  });

  it('keeps the error-span read linear in page length', () => {
    expectLinear(`${NOTICE} `, (s) =>
      isConversionFailurePage(`<article><span class="ltx_ERROR">${s}</article>`),
    );
  });
});

describe('isPlaceholderRender', { timeout: 30_000 }, () => {
  /** LaTeXML's rendering of `\includepdf[pages=-]{supplement.pdf}`. */
  const PLACEHOLDER =
    '<div class="ltx_para"><p class="ltx_p">See pages - of <a href="supplement.pdf" title="" class="ltx_ref">supplement.pdf</a></p></div>';

  it.each(PLACEHOLDER_PAGES)(
    'recognizes the placeholder page of %s on %s',
    (_name, _rung, page) => {
      expect(isPlaceholderRender(page)).toBe(true);
    },
  );

  it('recognizes an article with no text, whatever text the page shell around it holds', () => {
    expect(isPlaceholderRender(corpusPage('empty/arxiv-2411.15218v2'))).toBe(true);
    expect(isPlaceholderRender(ar5ivEmptyPage('1503.00739'))).toBe(true);
    expect(
      isPlaceholderRender(
        '<article class="ltx_document">\n<div class="ltx_pagination ltx_role_newpage"></div>\n</article>',
      ),
    ).toBe(true);
    expect(isPlaceholderRender('<article></article>')).toBe(true);
  });

  it('recognizes the placeholder with a pages key and without one', () => {
    expect(isPlaceholderRender(`<article><p>Front matter.</p>${PLACEHOLDER}</article>`)).toBe(true);
    expect(
      isPlaceholderRender(
        '<article><p>Front matter.</p><p>See <a href="part1.pdf" title="" class="ltx_ref">part1.pdf</a></p></article>',
      ),
    ).toBe(true);
  });

  it.each(RENDER_PAGES)('passes %s on %s', (_name, _rung, page) => {
    expect(isPlaceholderRender(page)).toBe(false);
  });

  it('passes the conversion-failure page, which its own check covers', () => {
    expect(isPlaceholderRender(ar5ivFailurePage('hep-th/9711200'))).toBe(false);
  });

  it('passes a page with a structural heading whatever placeholders it holds', () => {
    expect(
      isPlaceholderRender(beforeArticleEnd(corpusPage('render/arxiv-2405.03599v3'), PLACEHOLDER)),
    ).toBe(false);
    expect(
      isPlaceholderRender(
        `<article>${PLACEHOLDER}<h4 class="ltx_title ltx_title_section" style="font-size:144%;">1 Intro</h4></article>`,
      ),
    ).toBe(false);
    // An attribute before the class: a heading buildOutline lists all the same.
    const leadingAttribute = '<h5 lang="en" class="ltx_title ltx_title_subsection">1.1 Scope</h5>';
    expect(buildOutline(leadingAttribute).entries).toHaveLength(1);
    expect(isPlaceholderRender(`<article>${PLACEHOLDER}${leadingAttribute}</article>`)).toBe(false);
  });

  it('counts only an <hN> heading the outline lists as structural', () => {
    for (const heading of [
      '<h1 class="ltx_title ltx_title_document">Title</h1>',
      '<h6 class="ltx_title ltx_title_contents">Contents</h6>',
      '<h6 class="ltx_title ltx_title_abstract">Abstract</h6>',
      '<span class="ltx_title_section">1 Intro</span>',
    ]) {
      expect(isPlaceholderRender(`<article>${heading}${PLACEHOLDER}</article>`), heading).toBe(
        true,
      );
    }
  });

  it('passes heading-free text whose links are not the placeholder', () => {
    for (const article of [
      '<article><p>A note with no sections.</p></article>',
      '<article><p>See <a href="https://x.org" class="ltx_url">https://x.org</a>.</p></article>',
      '<article><p>See <a href="https://github.com/x/y" title="" class="ltx_ref ltx_href">github.com/x/y</a>.</p></article>',
      '<article><p>See <a href="#S2" title="" class="ltx_ref"><span class="ltx_text ltx_ref_tag">2</span></a>.</p></article>',
    ]) {
      expect(isPlaceholderRender(article), article).toBe(false);
    }
  });

  it('keeps the check linear in page length', () => {
    const page = (s: string) => isPlaceholderRender(`<article>${s}</article>`);
    expectLinear('See pages ', page);
    expectLinear('See <a ', page);
    expectLinear('<a', page);
    expectLinear('See pages 1 of <a class="ltx_ref" ', page);
    expectLinear('See <a class="ltx_ref">x', page);
    expectLinear('class="ltx_ref" ', (s) => page(`See <a ${s}`));
    expectLinear('<h2 class="ltx_title ', page);
    expectLinear('ltx_title_ ', (s) => page(`<h2 ${s}`));
  });

  it('keeps the check linear on one long line and on line breaks throughout', () => {
    expectLinear('§1 x', (s) => isPlaceholderRender(`<article>${s}\ny</article>`));
    expectLinear('  \r\n', (s) => isPlaceholderRender(`<article>${s}</article>`));
  });

  it('keeps the check linear on an unclosed article, nested link openers, unclosed headings, and one late closer', () => {
    const page = (s: string) => isPlaceholderRender(`<article>${s}</article>`);
    expectLinear('<a', (s) => isPlaceholderRender(`<article>${s}`));
    expectLinear('<a<a<a', (s) => page(`See ${s}`));
    expectLinear('See <a<a ', page);
    expectLinear('<h2', page);
    expectLinear('<h3 style="', page);
    expectLinear('See pages ', (s) => page(`${s}</a>`));
    expectLinear('See pages \n', page);
    expectLinear('x', (s) => page(`${'See pages '.repeat(20)}of <a ${s}`));
    expectLinear(`${'See pages '.repeat(20)}of <a x`, page);
  });
});

describe('buildOutline', () => {
  const KIND_BY_TAG: Record<number, string> = {
    2: 'section',
    3: 'subsection',
    4: 'subsubsection',
    5: 'paragraph',
  };
  /** A cleaned LaTeXML heading as `stripLatexmlNoise` leaves it. */
  const heading = (tag: number, title: string) =>
    `<h${tag} class="ltx_title ltx_title_${KIND_BY_TAG[tag]}">${title}</h${tag}>`;

  it('returns no entries for a body without sectioning headings', () => {
    expect(buildOutline('')).toEqual({ entries: [], omittedLevels: [] });
    expect(
      buildOutline('<p>text</p><h6 class="ltx_title ltx_title_theorem">Theorem 1</h6>'),
    ).toEqual({ entries: [], omittedLevels: [] });
  });

  it('keeps every entry at exactly the 200-entry cap', () => {
    const body = Array.from({ length: 200 }, (_, i) => heading(i % 2 ? 3 : 2, `H${i}`)).join('');

    const { entries, omittedLevels } = buildOutline(body);
    expect(entries).toHaveLength(200);
    expect(omittedLevels).toEqual([]);
  });

  it('drops the deepest level whole when the outline passes 200 entries', () => {
    const sections = Array.from({ length: 10 }, (_, s) =>
      [
        heading(2, `${s + 1} Section`),
        ...Array.from({ length: 25 }, (_, ss) => heading(3, `${s + 1}.${ss + 1} Sub`)),
      ].join('<p>body</p>'),
    );
    const body = sections.join('');

    const { entries, omittedLevels } = buildOutline(body);
    expect(entries).toHaveLength(10);
    expect(entries.every((e) => e.level === 1)).toBe(true);
    expect(entries.map((e) => e.title)).toEqual(
      Array.from({ length: 10 }, (_, s) => `${s + 1} Section`),
    );
    expect(omittedLevels).toEqual([2]);
    for (const entry of entries) expect(body.startsWith('<h2', entry.start)).toBe(true);
  });

  it('keeps dropping levels, deepest first, until the rest fit', () => {
    // 5 sections, each with 20 subsections of 1 subsubsection and 1 paragraph:
    // 5 + 100 + 100 + 100 = 305 → drop level 4 (205) → drop level 3 (105).
    const body = Array.from({ length: 5 }, (_, s) =>
      [
        heading(2, `S${s}`),
        ...Array.from({ length: 20 }, (_, ss) =>
          [heading(3, `S${s}.${ss}`), heading(4, `S${s}.${ss}.a`), heading(5, `P${s}.${ss}`)].join(
            '',
          ),
        ),
      ].join(''),
    ).join('');

    const { entries, omittedLevels } = buildOutline(body);
    expect(omittedLevels).toEqual([4, 3]);
    expect(entries).toHaveLength(105);
    expect(entries.slice(0, 3).map((e) => e.title)).toEqual(['S0', 'S0.0', 'S0.1']);
    expect(new Set(entries.map((e) => e.level))).toEqual(new Set([1, 2]));
  });

  // A level alone over the cap has nothing deeper to drop: dropping it too
  // emptied the outline. The shallowest level is cut at 200 instead, and
  // continuesAt names the heading the caller reads on from.
  it('keeps the first 200 entries when one level alone passes the cap', () => {
    const body = Array.from({ length: 201 }, (_, i) => heading(2, `${i + 1} S`)).join('<p>x</p>');

    const { entries, omittedLevels, continuesAt } = buildOutline(body);
    expect(entries).toHaveLength(200);
    expect(entries.at(-1)?.title).toBe('200 S');
    expect(omittedLevels).toEqual([]);
    const cut = body.lastIndexOf('<h2');
    expect(continuesAt).toBe(cut);
    expect(body.slice(cut)).toContain('201 S');
  });

  it('drops deeper levels whole, then cuts the shallowest at 200', () => {
    const body = Array.from({ length: 250 }, (_, i) =>
      [heading(2, `${i + 1} S`), heading(3, `${i + 1}.1 Sub`)].join(''),
    ).join('');

    const { entries, omittedLevels, continuesAt } = buildOutline(body);
    expect(omittedLevels).toEqual([2]);
    expect(entries).toHaveLength(200);
    expect(entries.every((e) => e.level === 1)).toBe(true);
    expect(continuesAt).toBe(body.indexOf(heading(2, '201 S')));
  });

  it('names no continuation when the outline fits', () => {
    const body = Array.from({ length: 200 }, (_, i) => heading(2, `${i + 1} S`)).join('');
    expect(buildOutline(body)).not.toHaveProperty('continuesAt');
  });

  it('builds titles from markup: tags stripped, references decoded, whitespace collapsed', () => {
    const body =
      '<h2 class="ltx_title ltx_title_section"><span>4 </span>Results &amp; \n  Discussion</h2>' +
      '<h3 class="ltx_title ltx_title_subsection">Bounds on &#955; and &#x3bb; for $a&lt;b$&nbsp;&hellip;</h3>';

    expect(buildOutline(body).entries.map((e) => e.title)).toEqual([
      '4 Results & Discussion',
      'Bounds on λ and λ for $a<b$ &hellip;',
    ]);
  });

  it('cuts long titles at 120 characters', () => {
    const { entries } = buildOutline(heading(2, 'word '.repeat(60)));

    expect(entries[0]?.title).toHaveLength(120);
    expect(entries[0]?.title.endsWith('…')).toBe(true);
  });

  it('skips headings that never close or close with another tag', () => {
    const body =
      `<h2 class="ltx_title ltx_title_section">Unclosed<p>${'x'.repeat(5000)}</p>` +
      heading(2, 'Closed') +
      '<h3 class="ltx_title ltx_title_subsection">Mismatched</h4>' +
      '<h3 class="ltx_title ltx_title_subsection">Runs into the next<p>x</p>' +
      heading(3, 'Last');

    expect(buildOutline(body).entries.map((e) => e.title)).toEqual(['Closed', 'Last']);
  });

  it('outlines a heading whatever attributes sit beside its class (#66)', () => {
    const body =
      '<h4 class="ltx_title ltx_title_section" style="font-size:90%;"><span>1 </span>Motivation</h4>' +
      '<p>x</p><h5 lang="en" class="ltx_title ltx_title_subsection">1.1 Scope</h5>' +
      '<h6 class="ltx_title ltx_title_theorem" style="font-size:90%;">Theorem 1</h6>';

    expect(buildOutline(body).entries).toEqual([
      { level: 3, title: '1 Motivation', start: 0 },
      { level: 4, title: '1.1 Scope', start: body.indexOf('<h5') },
    ]);
  });

  it('keeps headings whose collapsed TeX holds < and >', () => {
    // collapseMathML decodes &lt; and &gt;, so a heading's TeX carries them raw.
    const body =
      heading(2, '<span>2 </span>The regime $0<h<1$') +
      heading(2, '<span>3 </span>Bounds with $a<b$ and $c>d$');

    expect(buildOutline(body).entries.map((e) => e.title)).toEqual([
      '2 The regime $0<h<1$',
      '3 Bounds with $a<b$ and $c>d$',
    ]);
  });

  it('keeps TeX between a < and a later > whose span is no tag LaTeXML writes (#119)', () => {
    const body =
      heading(2, 'Bounds for $p<q + 1$ when $r>0$') + heading(2, 'Order $a<b c>d$ and $x<y=z>w$');

    expect(buildOutline(body).entries.map((e) => e.title)).toEqual([
      'Bounds for $p<q + 1$ when $r>0$',
      'Order $a<b c>d$ and $x<y=z>w$',
    ]);
  });

  it('still drops the tags LaTeXML writes in a heading, every attribute name="value" (#119)', () => {
    const body = heading(
      2,
      '<span class="ltx_tag ltx_tag_section">2 </span>Results <a href="#bib.bib1">[1]</a><br class="ltx_break"/>',
    );

    expect(buildOutline(body).entries.map((e) => e.title)).toEqual(['2 Results [1]']);
  });

  it('reads a title through the link targets inside it, adding no space (#133)', () => {
    const titles = (body: string) => buildOutline(body).entries.map((e) => e.title);
    expect(
      titles(
        heading(2, 'non<span id="S1.m1"></span>$p$-adic <span id="x">sub</span>groups') +
          heading(2, 'A<span id="y">B<span lang="de">C</span>D</span>E <a href="#x">1</a>'),
      ),
    ).toEqual(['non$p$-adic subgroups', 'AB C DE 1']);
    // Only a span kept for its id unwraps: any other tag still separates words.
    expect(titles(heading(2, 'A<span>B</span>C<em id="z">D</em>E'))).toEqual(['A B C D E']);
  });

  it('decodes only the six named references it knows, never an object property (#119)', () => {
    const body =
      heading(2, 'A &constructor; B &toString; C') +
      heading(2, 'D &hasOwnProperty; &__proto__; &amp;');

    expect(buildOutline(body).entries.map((e) => e.title)).toEqual([
      'A &constructor; B &toString; C',
      'D &hasOwnProperty; &__proto__; &',
    ]);
  });
});
