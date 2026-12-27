/**
 * @fileoverview arxiv_read_paper tool — read or search a paper's HTML or extracted PDF text.
 * @module mcp-server/tools/definitions/arxiv-read-paper
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';
import { foldFindTerm } from '@/services/arxiv/find-passages.js';
import { PAPER_SEARCH_HINT, paperIdForms, paperIdFromInput } from '@/services/arxiv/paper-id.js';
import {
  MetadataSourceSchema,
  MIRROR_HARVEST_TIME,
  type OutlineEntry,
  OutlineEntrySchema,
  PaperContentSourceSchema,
} from '@/services/arxiv/types.js';

/**
 * Outline as text: one list item per heading, nested under the nearest
 * shallower heading before it, with its title in a code span (TeX reads back
 * byte-for-byte, #91), then its level and start. A heading with no text gets no
 * span, since an empty one reads as two backticks. Nesting follows the open
 * headings rather than the level number: a list item indented 4 columns past
 * its parent's content is not a sub-item but a continuation of the parent's
 * text, so a jump such as level 1 to level 4 would merge two entries. Each cap
 * notice takes a blank line before it, for the same reason: a line right after
 * the last item continues that item's text.
 */
function formatOutline(
  outline: OutlineEntry[],
  omittedLevels: number[] | undefined,
  continuesAt: number | undefined,
): string {
  const topLevel = Math.min(...outline.map((entry) => entry.level));
  const open: number[] = [];
  const items = outline.map((entry) => {
    while (open.length > 0 && (open.at(-1) ?? 0) >= entry.level) open.pop();
    const indent = '  '.repeat(open.length);
    open.push(entry.level);
    const title = entry.title === '' ? '' : `${markdown().inlineCode(entry.title).build()} `;
    return `${indent}- ${title}(level ${entry.level}, start=${entry.start})`;
  });
  const lines =
    outline.length === 0
      ? ['Outline: none']
      : ["Outline (pass an entry's start to read from that heading):", ...items];
  if (omittedLevels?.length) {
    lines.push(
      '',
      `[Outline capped at 200 entries: ${omittedLevels
        .toSorted((a, b) => a - b)
        .map((level) => `level ${level}`)
        .join(' and ')} headings omitted. Page through the body to reach them.]`,
    );
  }
  if (continuesAt !== undefined) {
    lines.push(
      '',
      `[Outline cut at 200 entries: more level ${topLevel} headings follow. Read on with start=${continuesAt} to reach them.]`,
    );
  }
  return lines.join('\n');
}

export const arxivReadPaper = tool('arxiv_read_paper', {
  description:
    "Fetch the full text of an arXiv paper or use find to locate passages. Tries arxiv.org/html first, falls back to ar5iv.labs.arxiv.org, and falls back again to text extracted from the PDF — pass confirmed_version: true to skip ar5iv whenever it cannot confirm the requested revision and read the versioned PDF text instead. Check the source field to know which one answered. Page through long papers with start and max_characters, or pass max_characters null to get the entire body in one call. To read one section, take the outline from the first page (start 0) and pass an entry's start.",
  annotations: { readOnlyHint: true },

  errors: [
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'paper_id is not an arXiv identifier in an accepted form.',
      recovery: `Send an ID like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); a citation like "arXiv:2401.12345v2 [cs.CL] 1 Jan 2024" or an arxiv.org abs, pdf, or html URL also works. ${PAPER_SEARCH_HINT}`,
    },
    {
      reason: 'invalid_find',
      code: JsonRpcErrorCode.ValidationError,
      when: 'find has fewer than 2 searchable characters after folding whitespace, quotes, dashes, and combining accents.',
      recovery:
        'Send a find phrase with at least 2 searchable characters (combining accent marks alone do not count).',
      severity: 'notice',
    },
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'arXiv has no paper with this ID, or no such version when the ID pins one.',
      recovery:
        'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'content_unavailable',
      code: JsonRpcErrorCode.NotFound,
      when: 'This version of the paper exists, but no HTML render was available (or ar5iv was skipped under confirmed_version) and arXiv served no PDF for it.',
      recovery:
        'This version has no readable full text; another version may. Call arxiv_get_metadata with include_versions for the abstract and the version list, then read another by its pinned ID. If there is no other, only the abstract is available.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'pdf_extraction_failed',
      code: JsonRpcErrorCode.NotFound,
      when: 'No HTML render was available (or ar5iv was skipped under confirmed_version) and the PDF yields no text: the PDF carries no text layer (an image-only or scanned submission), or the PDF parser cannot read the file (damaged, truncated, or not a PDF).',
      recovery:
        'Read the abstract via arxiv_get_metadata, or download error.data.pdfUrl and process it outside this server: optical character recognition for an image-only PDF, a PDF repair tool for one that does not parse.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'version_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'A version-pinned paper_id was requested, arXiv is unreachable, and the local mirror holds only a different version — a version the mirror does not hold needs the live API.',
      retryable: true,
      recovery:
        'Retry once arXiv is reachable, or request the version reported in error.data.mirrorVersion.',
      thrownBy: 'service',
    },
    {
      reason: 'version_not_served',
      code: JsonRpcErrorCode.NotFound,
      when: "paper_id pins a superseded version of a pre-2007 paper that arXiv's API answers HTTP 500 for. The version exists, but its metadata cannot be returned.",
      recovery:
        'Read the latest version the error message names, or download this version from error.data.pdfUrl.',
      thrownBy: 'service',
      severity: 'notice',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'arXiv has throttled requests (HTTP 429 or "Rate exceeded." body).',
      retryable: true,
      recovery:
        'Wait error.data.cooldownAppliedMs milliseconds before retrying, and lower concurrent arXiv calls.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'arXiv rejected the metadata lookup (HTTP 4xx other than 403 and 429).',
      recovery: 'Verify the paper ID format (e.g., "2401.12345" or "2401.12345v2") and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'access_denied',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "arXiv refused this server's metadata lookup or PDF download (HTTP 403 Forbidden), whatever the paper ID.",
      recovery:
        "arXiv is refusing this server's requests, so changing the paper ID will not help; retry later.",
      thrownBy: 'service',
    },
  ],

  input: z.object({
    paper_id: z
      .string()
      .trim()
      .min(1, 'Paper ID cannot be empty. Provide an arXiv ID (e.g., "2401.12345").')
      // A getter, so the DOI and ar5iv forms are advertised only while accepted (#122).
      .meta({
        get description() {
          return `arXiv paper ID: ${paperIdForms()}.`;
        },
      }),
    find: z
      .string()
      .trim()
      .min(2, 'Use at least 2 characters after trimming whitespace.')
      .optional()
      .describe(
        'Text to locate, at least 2 searchable characters after trimming. Searches the full cleaned HTML (including markup and URLs) or extracted PDF text from start, ignoring case, whitespace runs, curly or typographic quotes, Unicode dashes, accents, and max_characters. A negated relation is kept: = does not find ≠. HTML writes formulas as TeX, where ≠ is \\neq or \\ne. Returns up to 20 matches including overlaps. To continue, pass the same find with start one more than the last match offset.',
      ),
    max_characters: z
      .number()
      .int()
      .min(1)
      .nullable()
      .default(100_000)
      .describe(
        'Maximum characters of paper body to return, counted after boilerplate stripping. Ignored with find. Defaults to 100,000. Pass null to return the entire body in one call. Whole-paper reads can exceed a client tool-result size cap — math-heavy bodies run 300KB-1MB+ — so prefer the default plus start-based paging unless the full text is needed. When truncated, a notice and the total character count are included.',
      ),
    start: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "UTF-16 offset into the cleaned body to begin reading or searching. Defaults to 0. Use with max_characters to page through long papers — e.g., start=100000 with max_characters=100000 returns chars 100,000–199,999 — or pass a match or outline entry's start without find to read from there. The total length is reported as body_characters in the response.",
      ),
    confirmed_version: z
      .boolean()
      .default(false)
      .describe(
        'When true, skip ar5iv whenever it cannot confirm the requested revision and read the versioned PDF text instead.',
      ),
  }),

  // arxiv_get_metadata reads the same two keys as paper_ids. A list key has no one-paper reading.
  inputAliases: { arxiv_id: 'paper_id', id: 'paper_id' },

  output: z.object({
    paper_id: z.string().describe('arXiv paper ID.'),
    title: z.string().describe('Paper title (from metadata, not parsed from HTML).'),
    comment: z
      .string()
      .optional()
      .describe(
        'Author or arXiv admin comment from metadata (e.g., page count, conference, withdrawal notice). Omitted when absent.',
      ),
    content: z
      .string()
      .describe(
        'Paper body for the requested slice — the article as cleaned HTML, with relative image, object, and link URLs made absolute, when source is arxiv_html or ar5iv, plain text when source is pdf_text. In-page #fragment links stay as written and the element each one points to keeps its id, so find with id="S1.E3" locates the target of href="#S1.E3". Empty with find or when start reaches or passes body_characters.',
      ),
    matches: z
      .array(
        z
          .object({
            start: z.number().int().describe('UTF-16 offset of this match in the cleaned body.'),
            context: z
              .string()
              .describe('Original matched span with up to 100 UTF-16 units on each side.'),
          })
          .describe('One match with surrounding text verbatim as it appears in the cleaned body.'),
      )
      .optional()
      .describe('First 20 matches in body order, including overlaps. Only present with find.'),
    total_matches: z
      .number()
      .int()
      .optional()
      .describe(
        'Number of matches at or after start, including any beyond this page. Only present with find.',
      ),
    matches_truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more matches remain. Continue with the same find and the last match start plus one. Only present with find.',
      ),
    source: PaperContentSourceSchema,
    truncated: z
      .boolean()
      .describe(
        'True when more body content exists past this slice (start + content.length < body_characters). Always false with find.',
      ),
    start: z.number().describe('Requested UTF-16 offset in the cleaned body.'),
    total_characters: z
      .number()
      .describe(
        'Character count of the body before cleaning — the article HTML, without the site header and footer, for arxiv_html and ar5iv; equal to body_characters for pdf_text, which needs no cleaning.',
      ),
    body_characters: z
      .number()
      .describe(
        'Character count of the full cleaned body. Use with start and max_characters to page. Typically 2-8× smaller than total_characters for HTML papers, most for math-heavy ones.',
      ),
    pdf_url: z.string().describe('Direct PDF download URL.'),
    abstract_url: z.string().describe('arXiv abstract page URL for attribution.'),
    metadata_source: MetadataSourceSchema.describe(
      "Where the paper's metadata (paper_id, title, comment, pdf_url, abstract_url) came from: arxiv_api is arXiv's live API, mirror is this server's local copy of arXiv's metadata. It says nothing about the body, whose origin is source.",
    ),
    mirror_harvested_at: z
      .string()
      .optional()
      .describe(
        `${MIRROR_HARVEST_TIME} Applies to the metadata, not the body. Present only when metadata_source is mirror.`,
      ),
    mirror_fallback: z
      .literal(true)
      .optional()
      .describe(
        "Present, true, when the mirror supplied the metadata because the live arXiv lookup failed or had not answered in time, so paper_id may be older than arXiv's latest version. Absent otherwise.",
      ),
    revision_unconfirmed: z
      .literal(true)
      .optional()
      .describe(
        'Present, true, when source is ar5iv: ar5iv keeps one render per paper whatever version is asked for, so the body may be another revision than paper_id. pdf_url names the paper_id revision, though arXiv may not serve it (for example, a withdrawn version). Pass confirmed_version: true to skip ar5iv and read the versioned PDF text instead. Absent for every other source, and for an unversioned read where the arXiv API reported v1 as the only version of the paper.',
      ),
    outline: z
      .array(OutlineEntrySchema)
      .optional()
      .describe(
        'Section headings of the whole cleaned body in document order, each with the start that reads from it. Returned only when start is 0 without find. Empty for pdf_text, whose text carries no reliable headings. At most 200 entries — see outline_omitted_levels and outline_continues_at.',
      ),
    outline_continues_at: z
      .number()
      .int()
      .optional()
      .describe(
        'Present when the shallowest heading level alone has more than 200 headings, so outline stops at its first 200: the start of the first heading left out. Pass it as start to read on from there.',
      ),
    outline_omitted_levels: z
      .array(z.number().int())
      .optional()
      .describe(
        'Heading levels left out of outline because the paper has more than 200 headings, deepest first. Present only when levels were left out.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Hint emitted only when find returns 0 matches: what can still hide a phrase in this source (HTML markup, TeX formulas, a line-end hyphen), and to try a shorter fragment.',
      ),
  },

  async handler(input, ctx) {
    const paperId = paperIdFromInput(input.paper_id, ctx);
    if (!paperId) {
      throw ctx.fail(
        'invalid_id',
        `'${input.paper_id}' is not an arXiv ID. Use ${paperIdForms()}.`,
        { paperId: input.paper_id },
      );
    }
    if (input.find !== undefined) {
      const folded = foldFindTerm(input.find);
      if (folded.length === 0) {
        throw ctx.fail(
          'invalid_find',
          'find contains no searchable characters after folding accents and whitespace; send at least 2 searchable characters.',
        );
      }
      // PDF text spells `∉` as `/∈`: one relation, but two characters to search for.
      if (folded.length < 2 && !input.find.includes('/\u2208')) {
        throw ctx.fail(
          'invalid_find',
          'Use at least 2 searchable characters after folding accents and whitespace.',
        );
      }
    }
    const service = getArxivService();
    const result = await service.readContent(
      paperId,
      {
        maxCharacters: input.max_characters,
        start: input.start,
        ...(input.find !== undefined ? { find: input.find } : {}),
        ...(input.confirmed_version ? { confirmedVersion: true } : {}),
      },
      ctx,
    );
    if (input.find !== undefined && result.total_matches === 0) {
      ctx.enrich.notice(
        result.source === 'pdf_text'
          ? 'No matches found; a line-end hyphen can still split a phrase across lines. Try a shorter fragment.'
          : 'No matches found; HTML markup or a line-end hyphen can still split a phrase across tags or lines, and formulas are written in TeX (\\neq or \\ne, not ≠). Try a shorter fragment.',
      );
    }
    ctx.log.info('Paper content fetched', {
      paperId: result.paper_id,
      source: result.source,
      truncated: result.truncated,
      start: result.start,
      characters: result.total_characters,
    });
    return result;
  },

  format: (result) => {
    const paperId = escapeMarkdownInline(result.paper_id);
    const pdfUrl = markdownLink(result.pdf_url, result.pdf_url);
    const lines = [
      // A code span keeps the title's TeX byte-for-byte, and ends on a backtick,
      // so no trailing # run reads as the heading's closing sequence (#91).
      `# ${markdown().inlineCode(result.title).build()}`,
      // Raw integer values in the header so both character counts are discoverable
      // by text-only clients (format-parity) without locale formatting interfering.
      `arXiv:${paperId} | Source: ${result.source} | Raw: ${result.total_characters} chars | Body: ${result.body_characters} chars${result.truncated ? ' (truncated)' : ''}`,
      `Abstract: ${markdownLink(result.abstract_url, result.abstract_url)}`,
      `PDF: ${pdfUrl}`,
      [
        `Metadata source (not the body): ${result.metadata_source}`,
        result.mirror_harvested_at &&
          `, whose last harvest completed ${escapeMarkdownInline(result.mirror_harvested_at)}`,
        result.mirror_fallback &&
          '; used as a fallback because the live arXiv lookup failed or was too slow',
      ]
        .filter(Boolean)
        .join(''),
    ];
    if (result.comment) {
      lines.push('', 'Comment:', markdown().codeBlock(result.comment, 'text').build());
    }
    if (result.source === 'pdf_text') {
      lines.push(
        '\n[Extracted from the PDF — no HTML render was available for this revision, or ar5iv was skipped under confirmed_version. Prose is reliable; math, tables, and heading structure are flattened into plain text.]',
      );
    }
    if (result.revision_unconfirmed) {
      lines.push(
        `\n[Revision unconfirmed: ar5iv keeps one render per paper, so this body may be another revision than arXiv:${paperId}. ${pdfUrl} names arXiv:${paperId}, though arXiv may not serve it (for example, a withdrawn version). Pass confirmed_version: true to skip ar5iv and read the versioned PDF text instead.]`,
      );
    }
    const language = result.source === 'pdf_text' ? 'text' : 'html';
    const sliceEnd = result.start + result.content.length;
    if (result.matches) {
      lines.push(
        '',
        `${result.matches.length} of ${result.total_matches} matches from start=${result.start}`,
      );
      for (const match of result.matches) {
        lines.push(
          '',
          `Match at start=${match.start}`,
          markdown().codeBlock(match.context, language).build(),
        );
      }
      const last = result.matches.at(-1);
      if (result.matches_truncated && last) {
        lines.push('', `Keep the same find and continue with start=${last.start + 1}.`);
      }
    } else if (result.start >= result.body_characters && result.body_characters > 0) {
      lines.push(
        `\n[Offset ${result.start.toLocaleString()} is past end of body (${result.body_characters.toLocaleString()} characters). Use start=0 to read from the beginning.]`,
      );
    } else if (result.truncated) {
      lines.push(
        `\n[Truncated: showing chars ${result.start.toLocaleString()}–${(sliceEnd - 1).toLocaleString()} of ${result.body_characters.toLocaleString()} body characters. Call again with start=${sliceEnd} to continue.]`,
      );
    } else if (result.start > 0) {
      lines.push(
        `\n[Showing chars ${result.start.toLocaleString()}–${(sliceEnd - 1).toLocaleString()} of ${result.body_characters.toLocaleString()} body characters (final chunk).]`,
      );
    }
    if (result.outline) {
      lines.push(
        '',
        formatOutline(result.outline, result.outline_omitted_levels, result.outline_continues_at),
      );
    }
    // The body goes out byte-for-byte in a fence, so start, body_characters, and
    // outline offsets keep indexing what a parse reads back (#87). An empty
    // slice has nothing to fence.
    if (result.content !== '') {
      lines.push('', markdown().codeBlock(result.content, language).build());
    }
    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
