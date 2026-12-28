/**
 * @fileoverview arxiv_get_citations tool — the arXiv papers that cite a paper, or that it cites, through OpenAlex.
 * @module mcp-server/tools/definitions/arxiv-get-citations
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createCounter, markdown } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  disclosePage,
  formatFoundPapers,
  foundPapersOutput,
  mirrorOutput,
  pageEnrichment,
  pageEnrichmentTrailer,
  pagingInput,
} from '@/mcp-server/tools/found-papers.js';
import { startDeadline } from '@/services/arxiv/call-deadline.js';
import { PAPER_SEARCH_HINT, paperIdForms, paperIdFromInput } from '@/services/arxiv/paper-id.js';
import { CitationMissSchema, CitationSchema } from '@/services/arxiv/types.js';
import { stripVersion } from '@/services/arxiv/version-history.js';
import { lookUpFoundPapers } from '@/services/openalex/arxiv-hits.js';
import {
  type CitationDirection,
  type CitationWindow,
  fetchCitations,
  findCitationRecord,
} from '@/services/openalex/citations.js';
import { MAX_WINDOW } from '@/services/openalex/works-window.js';

/** Calls whose `max_results` asked for more than {@link MAX_WINDOW} and was served at it (#164). */
const maxResultsClamped = createCounter(
  'arxiv.citations.max_results_clamped',
  'arxiv_get_citations calls whose max_results was served at the per-call page cap',
  '{calls}',
);

/** What each direction's list counts, as its notices name it. */
const LISTED = {
  cited_by: { one: 'citing paper on arXiv', other: 'citing papers on arXiv' },
  references: { one: 'cited paper on arXiv', other: 'cited papers on arXiv' },
} as const satisfies Record<CitationDirection, { one: string; other: string }>;

/** Why a list is empty from its start; `undefined` when it is not. */
function emptyListNotice(
  direction: CitationDirection,
  { total, totalIsLowerBound, totalWorks }: CitationWindow,
): string | undefined {
  if (total > 0 || totalIsLowerBound) return;
  if (totalWorks > 0) {
    const kind = direction === 'cited_by' ? 'citing' : 'cited';
    return totalWorks === 1
      ? `OpenAlex records 1 ${kind} work and does not list it as on arXiv.`
      : `OpenAlex records ${totalWorks} ${kind} works and lists none of them as on arXiv.`;
  }
  return direction === 'cited_by'
    ? 'OpenAlex records no citations of this paper. It misses some, so the paper may still have been cited.'
    : 'OpenAlex has linked none of the references of this paper. Its bibliography can still list some: read it with arxiv_read_paper.';
}

export const arxivGetCitations = tool('arxiv_get_citations', {
  description:
    'List the arXiv papers that cite an arXiv paper, or that it cites, most cited first, from OpenAlex. Use it to see what built on a paper or to follow its references. Works with no arXiv version are counted in totalWorks and not listed. Returns the same metadata as arxiv_search_papers, plus how often each paper is cited and whether OpenAlex marks it as pulled (withdrawn, retracted, or removed) or retracted.',
  annotations: { readOnlyHint: true },

  errors: [
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'paper_id is not an arXiv identifier in an accepted form.',
      recovery: `Send an ID like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); a citation like "arXiv:2401.12345v2 [cs.CL] 1 Jan 2024" or an arxiv.org abs, pdf, or html URL also works. ${PAPER_SEARCH_HINT}`,
    },
    {
      reason: 'not_in_openalex',
      code: JsonRpcErrorCode.NotFound,
      when: 'OpenAlex has no record of the paper. The paper may still exist: OpenAlex answers a paper it lacks and an ID nobody was given alike.',
      recovery:
        'Check the ID with arxiv_get_metadata, which asks arXiv. If the paper is there, OpenAlex cannot list its citations yet.',
      severity: 'notice',
    },
    {
      reason: 'openalex_budget_spent',
      code: JsonRpcErrorCode.RateLimited,
      when: "This server's daily OpenAlex request budget is used up.",
      retryable: true,
      recovery:
        'Stop calling until the daily budget resets, in error.data.retryAfter seconds when that is set. The arXiv tools that do not use OpenAlex still work.',
      thrownBy: 'service',
    },
    {
      reason: 'openalex_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'OpenAlex limited the rate of requests, and did so again on one retry or asked for a longer wait than the call had left.',
      retryable: true,
      recovery:
        'Wait error.data.retryAfter seconds, or a few seconds when it is absent, then call again; send these calls one at a time.',
      thrownBy: 'service',
    },
    {
      reason: 'openalex_key_rejected',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'OpenAlex rejected the API key this server is set up with, or wants one and the server has none.',
      recovery:
        'No change to the input helps: the operator of this server has to correct OPENALEX_API_KEY. The other arXiv tools work without it.',
      thrownBy: 'service',
    },
    {
      reason: 'openalex_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'OpenAlex failed, could not be reached, or did not answer in time.',
      retryable: true,
      recovery:
        'Try the same call again in a minute, or after error.data.retryAfter seconds when that is set. The arXiv tools that do not use OpenAlex still work.',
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
          return `arXiv paper ID: ${paperIdForms()}. The version makes no difference: OpenAlex tracks citations of the paper, not of one version.`;
        },
      }),
    direction: z
      .enum(['cited_by', 'references'])
      .default('cited_by')
      .describe(
        'cited_by lists the papers that cite this one; references lists the papers it cites. OpenAlex links most of the references a paper prints, not all, so one missing from the list proves nothing.',
      ),
    ...pagingInput,
  }),

  // The same two keys arxiv_read_paper reads as paper_id.
  inputAliases: { arxiv_id: 'paper_id', id: 'paper_id' },

  output: z.object({
    papers: z
      .array(CitationSchema)
      .describe("Citing or cited papers, most cited first, with arXiv's metadata."),
    not_found: z
      .array(CitationMissSchema)
      .optional()
      .describe(
        'Listed papers whose arXiv metadata could not be returned, with the reason. Absent when there are none.',
      ),
    ...mirrorOutput,
  }),

  enrichment: {
    totalFound: z
      .number()
      .describe('Papers in this list, all of them on arXiv: the total that start pages through.'),
    totalWorks: z
      .number()
      .describe(
        'Every citing or cited work OpenAlex records, on arXiv or not, so usually more than totalFound.',
      ),
    openalexTitle: z
      .string()
      .optional()
      .describe(
        "Title of the OpenAlex record this list is about. Compare it with the paper's: OpenAlex can hold an arXiv ID on another work, and the list is then that work's. A retitled paper can differ too. Absent when OpenAlex has no title for it.",
      ),
    ...pageEnrichment,
  },

  enrichmentTrailer: {
    totalFound: { label: 'Total Found' },
    totalWorks: { label: 'Total Works' },
    openalexTitle: { label: 'OpenAlex Record' },
    ...pageEnrichmentTrailer,
  },

  async handler(input, ctx) {
    const { direction, start } = input;
    const requested = paperIdFromInput(input.paper_id, ctx);
    if (!requested) {
      throw ctx.fail(
        'invalid_id',
        `'${input.paper_id}' is not an arXiv ID. Use ${paperIdForms()}.`,
        { paperId: input.paper_id },
      );
    }
    const paperId = stripVersion(requested);
    if (input.max_results > MAX_WINDOW) maxResultsClamped.add(1);
    const deadline = startDeadline(
      `Listing the ${direction === 'cited_by' ? 'citations' : 'references'} of arXiv paper '${paperId}'`,
      { paperId, direction, start },
      getServerConfig().readTimeoutMs,
    );
    const record = await findCitationRecord(paperId, ctx, deadline);
    if (!record) {
      throw ctx.fail(
        'not_in_openalex',
        `OpenAlex has no record of arXiv paper '${paperId}', so its citations are unknown. The paper may still exist.`,
        { paperId },
      );
    }
    const window = await fetchCitations(
      record,
      direction,
      { start, count: Math.min(input.max_results, MAX_WINDOW) },
      ctx,
      deadline,
    );
    const found = await lookUpFoundPapers(window.works, ctx, deadline, paperId);
    ctx.log.info('Citation list completed', {
      paperId,
      direction,
      total: window.total,
      totalWorks: window.totalWorks,
      read: window.works.length,
      papers: found.papers.length,
    });

    ctx.enrich({
      totalFound: window.total,
      totalWorks: window.totalWorks,
      openalexTitle: record.title,
    });
    const emptyNotice = emptyListNotice(direction, window);
    disclosePage(ctx, {
      window,
      found,
      start,
      noun: LISTED[direction],
      beyondLimit: 'The rest are the least cited.',
      notices: [
        ...record.leftOut.map(
          (title) =>
            `OpenAlex has another record under this ID, ${markdown().inlineCode(title).build()}, left out here because its title differs. It can be this paper under another title, or somebody else's work.`,
        ),
        ...(emptyNotice ? [emptyNotice] : []),
      ],
    });
    return foundPapersOutput(found);
  },

  format: (result) => [{ type: 'text' as const, text: formatFoundPapers(result) }],
});
