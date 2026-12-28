/**
 * @fileoverview Domain types and shared Zod schemas for the arXiv service.
 * @module services/arxiv/types
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline, markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';

/** Shared schema for paper metadata — used by search, get_metadata, and resource outputs. */
export const PaperMetadataSchema = z
  .object({
    id: z.string().describe('arXiv paper ID (e.g., "2401.12345v1").'),
    title: z.string().describe('Paper title.'),
    authors: z.array(z.string()).describe('Author names.'),
    abstract: z.string().describe('Full abstract text.'),
    primary_category: z.string().describe('Primary arXiv category (e.g., "cs.CL").'),
    categories: z.array(z.string()).describe('All arXiv categories assigned to this paper.'),
    published: z
      .string()
      .describe('Original submission instant, ISO 8601 UTC (e.g., "2018-10-11T00:50:01Z").'),
    updated: z
      .string()
      .describe('Last update instant, ISO 8601 UTC (e.g., "2018-10-11T00:50:01Z").'),
    comment: z.string().optional().describe('Author comment (e.g., page count, conference).'),
    journal_ref: z.string().optional().describe('Journal reference if published.'),
    doi: z.string().optional().describe('DOI if available.'),
    pdf_url: z.string().describe('Direct PDF download URL.'),
    abstract_url: z.string().describe('arXiv abstract page URL.'),
  })
  .describe('arXiv paper metadata — identifier, title, authors, abstract, categories, and links.');

export type PaperMetadata = z.infer<typeof PaperMetadataSchema>;

/**
 * Which backend answered with paper metadata. The tool layer advertises these
 * verbatim, so a value added here widens its output schemas.
 *
 * - `arxiv_api` — arXiv's live API.
 * - `mirror` — the local OAI-PMH mirror, which can trail arXiv.
 */
export const MetadataSourceSchema = z.enum(['arxiv_api', 'mirror']);

/** Metadata the local mirror served. */
export interface MirrorProvenance {
  metadata_source: 'mirror';
  /**
   * Set when the mirror stood in for a live request that failed, or that had not
   * answered by its time limit. Absent when the mirror was the first choice.
   */
  mirror_fallback?: true;
  /**
   * `harvest_state.completed_at` as stored, read before the rows it describes: a
   * refresh finishing between the two reads can only make it too old.
   */
  mirror_harvested_at: string;
}

/**
 * Where an answer's paper metadata came from, set by the path that produced the
 * answer. Only the mirror has a harvest time and only the mirror is ever a
 * fallback, so neither can be reported beside `arxiv_api`. See issue #138.
 */
export type MetadataProvenance = { metadata_source: 'arxiv_api' } | MirrorProvenance;

/**
 * What every harvest-time field tells a caller. The stored instant is when the
 * last completed harvest ended. A harvest can miss a paper changed while it ran,
 * and a refresh in progress may already have stored newer rows, so the text says
 * only what may be missing or older, never how current the mirror is.
 */
export const MIRROR_HARVEST_TIME =
  "When the local mirror last finished harvesting arXiv's metadata, ISO 8601 UTC. Papers changed on arXiv since then, or while that harvest ran, may be missing or older here.";

export interface SearchOptions {
  category?: string;
  maxResults?: number;
  sortBy?: 'relevance' | 'submitted' | 'updated';
  sortOrder?: 'ascending' | 'descending';
  start?: number;
  /** Earliest submission date to include, inclusive, `YYYY-MM-DD` UTC. */
  submittedFrom?: string;
  /** Latest submission date to include, inclusive, `YYYY-MM-DD` UTC. */
  submittedTo?: string;
}

/**
 * arXiv API `sortBy` value for each sort criterion. The search tool's `sort_by`
 * also reads each value as its criterion.
 */
export const SORT_BY_MAP = {
  relevance: 'relevance',
  submitted: 'submittedDate',
  updated: 'lastUpdatedDate',
} as const satisfies Record<NonNullable<SearchOptions['sortBy']>, string>;

/** One page of search results, whichever backend answered. */
export interface SearchPage {
  /**
   * The query carrying every filter the search actually applied — the category
   * subtree and the submitted-date window folded into arXiv syntax alongside the
   * caller's terms. It is what the live API received verbatim, and replaying it
   * as `query` with no other options reproduces this result set on either path.
   * Both paths populate it, so the tool's echo never has to reconstruct it.
   */
  effective_query: string;
  papers: PaperMetadata[];
  /**
   * How many leading matches the backend that answered can serve: set on the
   * live path to {@link ARXIV_API_RESULT_LIMIT}, where a page crossing it is cut
   * short. Absent on the mirror, which serves any offset.
   */
  result_limit?: number;
  start: number;
  /**
   * Set when `total_results` is a floor rather than an exact count: the mirror
   * stops counting a search without a free-text term at
   * `MIRROR_SEARCH_MATCH_CAP`, unless it filters on one category code alone
   * (issue #78). Absent on every exact count, the live path's included.
   */
  total_is_lower_bound?: true;
  total_results: number;
}

export type SearchResult = SearchPage & MetadataProvenance;

/**
 * arXiv's API serves only the first 10,000 results of a query: a request whose
 * `start + max_results` passes it answers HTTP 500, whatever the total. Verified
 * live — `start=9990&max_results=10` answers 200, `max_results=11` answers 500,
 * as does `start=10000&max_results=1`. See issue #56.
 */
export const ARXIV_API_RESULT_LIMIT = 10_000;

/**
 * Why a requested ID returned no metadata. The tool layer advertises these
 * verbatim as its `not_found[].reason` enum, so a value added here widens that
 * tool's output schema.
 *
 * - `not_in_arxiv` — arXiv itself returned nothing for the ID.
 * - `version_not_in_mirror` — the paper exists and the local mirror holds it,
 *   but at a different version, and live fallback is disabled. The ID is
 *   unreachable in this configuration, not absent from arXiv. See issue #35.
 * - `not_in_mirror` — the local mirror does not hold the paper at any version,
 *   and live fallback is disabled, so arXiv was not asked for it and may have
 *   it. See issue #143.
 * - `version_not_served` — the ID pins a superseded version of an old-style
 *   paper that arXiv's API answered HTTP 500 for; the version exists, and
 *   `detail` names the latest one. See issue #53.
 * - `live_lookup_failed` — the live lookup failed (arXiv unavailable, timed out,
 *   or throttled) for an ID the local mirror could not serve, or failed in any way
 *   for a paper OpenAlex found; `detail` names the failure, and a later call may serve it.
 *   See issues #67, #163.
 * - `invalid_id` — the input is not an arXiv identifier in any accepted
 *   spelling, so it was never looked up. See issue #41.
 */
export const PaperNotFoundReasonSchema = z
  .enum([
    'not_in_arxiv',
    'version_not_in_mirror',
    'not_in_mirror',
    'version_not_served',
    'live_lookup_failed',
    'invalid_id',
  ])
  .describe('Why the paper ID could not be returned.');

export type PaperNotFoundReason = z.infer<typeof PaperNotFoundReasonSchema>;

/** One requested ID that returned no metadata, with the reason it could not be served. */
export interface PaperLookupMiss {
  /** Human-readable supplement — names the version that can be served, when known. */
  detail?: string;
  id: string;
  reason: PaperNotFoundReason;
}

/** What OpenAlex adds to a paper it found, on the paper's row and on its `not_found` entry alike. */
const SharedWithSchema = z
  .array(z.string())
  .optional()
  .describe(
    'Other arXiv papers OpenAlex keeps in the same record, as IDs without a version. What OpenAlex found may be about one of them rather than this paper. Absent when there are none.',
  );
const CitedByCountSchema = z
  .number()
  .optional()
  .describe(
    "How many works cite this paper, on arXiv or not, by OpenAlex's count. Absent when OpenAlex gives none.",
  );
const PulledSchema = z
  .literal(true)
  .optional()
  .describe(
    "Present and true when OpenAlex marks the work as pulled: withdrawn, retracted, or removed by its authors, its host, or its publisher. The mark is OpenAlex's, and the arXiv paper can still stand. Absence does not establish that it was not pulled.",
  );
const RetractedSchema = z
  .literal(true)
  .optional()
  .describe(
    'Present and true when OpenAlex marks the work as retracted. A retracted paper replaced by a corrected one is not marked pulled. Absence does not establish that it was not retracted.',
  );

/** A paper found through OpenAlex, its metadata arXiv's. See issue #163. */
export const FoundPaperSchema = PaperMetadataSchema.extend({
  openalex_title: z
    .string()
    .optional()
    .describe(
      "Title of the OpenAlex record this row came from, present when it differs from arXiv's in more than case, punctuation, accents, or HTML tags. The paper may only have been retitled or have a formula written another way, or OpenAlex may have put its ID on another work, and then what OpenAlex says of it (its place in this list, its citations) is about that work.",
    ),
  shared_with: SharedWithSchema,
}).describe('A matching paper with its arXiv metadata.');

/** A paper OpenAlex found that no metadata came back for, with what OpenAlex knows of it. */
export const FoundPaperMissSchema = z
  .object({
    id: z.string().describe('arXiv paper ID without a version (e.g., "2401.12345").'),
    title: z
      .string()
      .optional()
      .describe("Title in OpenAlex, which can differ from arXiv's; absent when OpenAlex has none."),
    reason: PaperNotFoundReasonSchema,
    detail: z
      .string()
      .optional()
      .describe(
        'What went wrong, any wait arXiv asked for, and which tool can look the paper up later.',
      ),
    shared_with: SharedWithSchema,
  })
  .describe('A paper OpenAlex found whose arXiv metadata could not be returned.');

/** {@link FoundPaperSchema} for a citation list, which OpenAlex counts citations for. See issue #164. */
export const CitationSchema = FoundPaperSchema.extend({
  cited_by_count: CitedByCountSchema,
  pulled: PulledSchema,
  retracted: RetractedSchema,
}).describe('A citing or cited paper with its arXiv metadata.');

/** {@link FoundPaperMissSchema} for a citation list. */
export const CitationMissSchema = FoundPaperMissSchema.extend({
  cited_by_count: CitedByCountSchema,
  pulled: PulledSchema,
  retracted: RetractedSchema,
}).describe('A citing or cited paper whose arXiv metadata could not be returned.');

/** A row of either list: only a request that asks OpenAlex for citation counts and marks gets them. */
export type FoundPaper = z.infer<typeof CitationSchema>;

/** A `not_found` entry of either list. */
export type FoundPaperMiss = z.infer<typeof CitationMissSchema>;

/**
 * One paper's dated versions, license URI, and report number, or the reason
 * there are none to give. The tool layer advertises it verbatim as its
 * `version_history` entry. See issues #139, #148, #158.
 */
export const VersionHistorySchema = z
  .union([
    z
      .object({
        id: z.string().describe('arXiv paper ID without a version (e.g., "hep-th/9711200").'),
        license: z
          .string()
          .optional()
          .describe(
            'License URI declared on arXiv for this paper (e.g., "http://creativecommons.org/licenses/by/4.0/"); absent when arXiv lists none.',
          ),
        report_no: z
          .string()
          .optional()
          .describe(
            'Institutional report number(s) declared on arXiv (e.g., "CERN-PH-EP-2012-218"); absent when arXiv lists none.',
          ),
        versions: z
          .array(
            z
              .object({
                id: z.string().describe('ID pinning this version (e.g., "hep-th/9711200v1").'),
                submitted: z
                  .string()
                  .describe(
                    'Instant this version was submitted to arXiv, ISO 8601 UTC (e.g., "1997-11-27T23:53:13Z"). arXiv announces a version after it is submitted.',
                  ),
                withdrawn: z
                  .literal(true)
                  .optional()
                  .describe(
                    'Present and true when arXiv marks this version as withdrawn or administrator-removed; absent for active versions.',
                  ),
              })
              .describe('One version, when it was submitted, and whether it was withdrawn.'),
          )
          .describe(
            "Every version in arXiv's record of the paper, oldest first. arXiv serves the record from a cache that can be hours old, so a version submitted very recently may be missing.",
          ),
      })
      .describe('A paper whose versions were read.'),
    z
      .object({
        id: z.string().describe('arXiv paper ID without a version (e.g., "hep-th/9711200").'),
        reason: z
          .literal('history_unavailable')
          .describe(
            "arXiv's record of the paper's versions could not be read in this call. It says nothing about the paper or its versions, and a later call may read it.",
          ),
      })
      .describe('A paper whose versions could not be read.'),
  ])
  .describe(
    "One paper's dated versions, license, and report number, or history_unavailable in their place.",
  );

export type VersionHistory = z.infer<typeof VersionHistorySchema>;

/**
 * Why OpenAlex could not answer, whatever was asked of it. Every tool that asks
 * OpenAlex reports a failure under one of these.
 */
export const OpenAlexFailureReasonSchema = z
  .enum([
    'openalex_budget_spent',
    'openalex_rate_limited',
    'openalex_key_rejected',
    'openalex_unavailable',
  ])
  .describe(
    "Why OpenAlex could not answer: openalex_budget_spent (this server's daily request budget is used up), openalex_rate_limited (too many requests at once), openalex_key_rejected (the API key this server is set up with), or openalex_unavailable (an outage, or no answer in time).",
  );

export type OpenAlexFailureReason = z.infer<typeof OpenAlexFailureReasonSchema>;

/**
 * The journal or conference version OpenAlex links to one arXiv paper, or the
 * reason there is none to give. The tool layer advertises it verbatim as its
 * `published_versions` entry. The entry with a reason comes first in the union:
 * every field but `id` of the other can be absent, so it would match both. See
 * issue #165.
 */
export const PublishedVersionSchema = z
  .union([
    z
      .object({
        id: z.string().describe('arXiv paper ID without a version (e.g., "1409.4190").'),
        reason: z
          .enum(['no_published_version', 'not_in_openalex', 'record_unreadable'])
          .describe(
            "no_published_version: OpenAlex has the paper but names no journal, conference, or book it appeared in, or only a repository that holds a copy. The paper can still be published, since OpenAlex misses some. not_in_openalex: OpenAlex has no record under the paper's arXiv DOI. record_unreadable: OpenAlex answered, but what it says about this paper could not be read, so it may have a published version.",
          ),
      })
      .describe('A paper with no published version to return.'),
    z
      .object({
        id: z.string().describe('arXiv paper ID without a version (e.g., "2410.02908").'),
        title: z
          .string()
          .optional()
          .describe(
            "Title in OpenAlex, which can differ from arXiv's; absent when OpenAlex has none.",
          ),
        venue: z
          .string()
          .optional()
          .describe(
            'Journal, proceedings, or book it appeared in, as its publisher names it (e.g., "Nature"); absent when OpenAlex has none.',
          ),
        year: z
          .number()
          .int()
          .optional()
          .describe(
            "Year it was first published online, so it can be a year before the printed issue's; absent when OpenAlex has none, or has only the preprint's.",
          ),
        doi: z
          .string()
          .optional()
          .describe(
            'DOI of the published version (e.g., "10.1038/s41586-025-09318-y"); absent when OpenAlex has none, as for many conference papers.',
          ),
        url: z
          .string()
          .optional()
          .describe(
            'Link to the published version: its DOI link, or its page at the publisher when it has no DOI. Absent when OpenAlex has neither.',
          ),
        retracted: z
          .literal(true)
          .optional()
          .describe(
            'Present and true when OpenAlex marks the work as retracted. Its absence does not establish that it was not.',
          ),
        shared_with: z
          .array(z.string())
          .optional()
          .describe(
            'Other arXiv papers OpenAlex keeps in the same record, as IDs without a version. The published version may belong to one of them rather than to this paper. Absent when there are none.',
          ),
      })
      .describe('A paper OpenAlex links to a published version.'),
  ])
  .describe(
    "One paper's journal or conference version, or the reason there is none to give in its place.",
  );

export type PublishedVersion = z.infer<typeof PublishedVersionSchema>;

export interface PaperLookupResult {
  /**
   * The papers the mirror served: each `papers[].id` once, and the harvest time
   * as {@link MirrorProvenance} reports it. Absent when it served none; every
   * paper not named came from arXiv. One batch can draw on both.
   */
  from_mirror?: { harvested_at: string; ids: string[] };
  /** Requested IDs that returned no data, each with a stable reason the tool layer forwards verbatim. */
  not_found?: PaperLookupMiss[];
  papers: PaperMetadata[];
  /** Dated versions per paper, set only by a lookup that asked for them. */
  version_history?: VersionHistory[];
}

/**
 * Which upstream artifact the paper body was read from. The tool layer advertises
 * these verbatim as its `source` enum, so a value added here widens that tool's
 * output schema.
 *
 * - `arxiv_html` — arXiv's own LaTeXML render at `arxiv.org/html/{id}`.
 * - `ar5iv` — the ar5iv LaTeXML conversion at `ar5iv.labs.arxiv.org/html/{id}`.
 *   ar5iv keeps one render per paper, whatever version is requested. See issue #63.
 * - `pdf_text` — text extracted from the PDF, used when neither render exists
 *   or when `confirmed_version` skips an unconfirmed ar5iv render.
 *   Both HTML pipelines run LaTeXML, so a submission that breaks one usually
 *   breaks the other and the PDF is the only artifact left. See issue #23, #151.
 */
export const PaperContentSourceSchema = z
  .enum(['arxiv_html', 'ar5iv', 'pdf_text'])
  .describe(
    'Which upstream artifact the body was read from. arxiv_html and ar5iv are HTML renders; pdf_text is text extracted from the PDF, where prose is reliable but math, tables, and heading structure are flattened. ar5iv keeps one render per paper, so an ar5iv body can be another revision than paper_id (see revision_unconfirmed and confirmed_version).',
  );

export type PaperContentSource = z.infer<typeof PaperContentSourceSchema>;

export interface ReadContentOptions {
  /**
   * Skip ar5iv whenever it cannot confirm the requested revision and read the
   * versioned PDF text instead. Defaults to `false`.
   */
  confirmedVersion?: boolean;
  /** Trimmed literal to locate in the full body instead of taking a slice. */
  find?: string;
  /**
   * Maximum characters of cleaned body to return. `null` returns the entire
   * body; omitted leaves the bound to the caller (the tool layer defaults it).
   */
  maxCharacters?: number | null;
  /** UTF-16 offset into the cleaned body to begin the slice or search. Defaults to 0. */
  start?: number;
}

/** One sectioning heading of a paper body, located by its offset in the cleaned body. */
export const OutlineEntrySchema = z
  .object({
    level: z
      .number()
      .int()
      .describe(
        'Heading depth from its tag number minus one: h2 = 1, h3 = 2, and so on to h6 = 5.',
      ),
    title: z
      .string()
      .describe(
        'Heading text with markup removed, e.g. "3.1 Encoder and Decoder Stacks"; cut at 120 characters.',
      ),
    start: z
      .number()
      .int()
      .describe('Offset of the heading in the cleaned body. Pass as start to read from it.'),
  })
  .describe(
    'A part, chapter, section, subsection, subsubsection, paragraph, appendix, or bibliography heading.',
  );

export type OutlineEntry = z.infer<typeof OutlineEntrySchema>;

/** A page of literal hits and the count from the requested start, including overlaps. */
export interface PassagePage {
  matches: { context: string; start: number }[];
  matches_truncated: boolean;
  total_matches: number;
}

/** One read of a paper's body, with the metadata it is served under. */
export interface PaperRead extends Partial<PassagePage> {
  abstract_url: string;
  body_characters: number;
  /** Author or arXiv admin comment from metadata (e.g., page count, withdrawal notice). */
  comment?: string;
  content: string;
  /**
   * Sectioning headings of the cleaned body, in document order. Present only
   * on a body slice from `start` 0; empty for `pdf_text`, whose text carries no
   * reliable headings.
   */
  outline?: OutlineEntry[];
  /**
   * Offset of the first heading left out of `outline` when its shallowest level
   * alone passes the entry cap and is cut there. Present only on such a cut.
   */
  outline_continues_at?: number;
  /**
   * Heading levels left out of `outline` to keep it within its entry cap,
   * deepest first. Present only when levels were dropped.
   */
  outline_omitted_levels?: number[];
  paper_id: string;
  pdf_url: string;
  /**
   * Set on an ar5iv body, which may be another revision than `paper_id`: ar5iv
   * keeps one render per paper. Absent on every other body, and on an
   * unversioned read whose live lookup found v1 the paper's only version; a
   * mirror row's v1 can trail a later revision. See issues #63, #79.
   */
  revision_unconfirmed?: true;
  source: PaperContentSource;
  /** Requested UTF-16 offset in the cleaned body. */
  start: number;
  title: string;
  total_characters: number;
  truncated: boolean;
}

/** `source` names where the body came from; the provenance covers the metadata alone. */
export type PaperContent = PaperRead & MetadataProvenance;

/**
 * Format a PaperMetadata into a Markdown block. Shared by search and get_metadata tools.
 * Every upstream string reads back through a CommonMark parse as
 * `structuredContent` carries it (issue #87). The author-written fields are
 * mostly TeX, which an inline escape alters (`\ ` doubles its backslash, `_{`
 * and `~` gain one), so they go out byte-for-byte in code literals (issue #91):
 * the title and author line in code spans, the abstract and the comment, which
 * can hold line breaks, in `text` fences. A span reads a line break as a space,
 * so both paths hand over titles and author names with whitespace collapsed. An
 * empty author list emits no line, since an empty span reads as two backticks.
 * The ID, categories, dates, journal reference, and DOI stay escaped inline;
 * the abstract and PDF URLs render as links whose text is the URL itself.
 */
export function formatPaper(p: PaperMetadata): string {
  const esc = escapeMarkdownInline;
  const cats = [p.primary_category, ...p.categories.filter((c) => c !== p.primary_category)]
    .filter(Boolean)
    .join(', ');
  const published = esc(p.published?.split('T')[0] ?? '');
  const updated = esc(p.updated?.split('T')[0] ?? '');
  const dateStr =
    published && updated && updated !== published
      ? `${published} (updated ${updated})`
      : published || updated;
  const meta = [`arXiv:${esc(p.id)}`, esc(cats), dateStr].filter(Boolean).join(' | ');

  const lines = [`**${markdown().inlineCode(p.title).build()}**`, meta];
  if (p.authors.length > 0) lines.push(markdown().inlineCode(p.authors.join(', ')).build());
  lines.push('', markdown().codeBlock(p.abstract, 'text').build(), '');
  if (p.comment) lines.push('Comment:', markdown().codeBlock(p.comment, 'text').build());
  if (p.journal_ref) lines.push(`Journal: ${esc(p.journal_ref)}`);
  if (p.doi) lines.push(`DOI: ${esc(p.doi)}`);
  lines.push(`Published: ${esc(p.published)} | Updated: ${esc(p.updated)}`);
  lines.push(`Abstract: ${markdownLink(p.abstract_url, p.abstract_url)}`);
  lines.push(`PDF: ${markdownLink(p.pdf_url, p.pdf_url)}`);
  return lines.join('\n');
}

/** What OpenAlex adds to a paper it found, one statement each. */
function foundPaperNotes({
  cited_by_count,
  openalex_title,
  pulled,
  retracted,
  shared_with,
}: Pick<
  FoundPaper,
  'cited_by_count' | 'openalex_title' | 'pulled' | 'retracted' | 'shared_with'
>): string[] {
  const notes: string[] = [];
  if (openalex_title) {
    notes.push(`Title in OpenAlex: ${markdown().inlineCode(openalex_title).build()}`);
  }
  if (pulled) notes.push('Pulled, according to OpenAlex (withdrawn, retracted, or removed)');
  if (retracted) notes.push('Retracted, according to OpenAlex');
  if (cited_by_count !== undefined) notes.push(`Cited by (OpenAlex): ${cited_by_count}`);
  if (shared_with) {
    const ids = shared_with.map((id) => `arXiv:${escapeMarkdownInline(id)}`).join(', ');
    notes.push(`Same OpenAlex record as: ${ids}`);
  }
  return notes;
}

/** {@link formatPaper}, then what OpenAlex adds to the paper. */
export function formatFoundPaper(paper: FoundPaper): string {
  return [formatPaper(paper), ...foundPaperNotes(paper)].join('\n');
}

/**
 * One list item for a paper with no metadata. Its title is upstream text and
 * mostly TeX, so it sits in a code span as {@link formatPaper} puts one there.
 */
export function formatFoundPaperMiss(miss: FoundPaperMiss): string {
  const facts = [
    miss.title && markdown().inlineCode(miss.title).build(),
    ...foundPaperNotes(miss),
    miss.detail && escapeMarkdownInline(miss.detail),
  ].filter(Boolean);
  const head = `- arXiv:${escapeMarkdownInline(miss.id)} (${miss.reason})`;
  return facts.length > 0 ? `${head}: ${facts.join(' | ')}` : head;
}
