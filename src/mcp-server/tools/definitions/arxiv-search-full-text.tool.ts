/**
 * @fileoverview arxiv_search_full_text tool — search the body text of arXiv papers through OpenAlex.
 * @module mcp-server/tools/definitions/arxiv-search-full-text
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
import { FoundPaperMissSchema, FoundPaperSchema } from '@/services/arxiv/types.js';
import { lookUpFoundPapers } from '@/services/openalex/arxiv-hits.js';
import { type FullTextQuery, readFullTextQuery } from '@/services/openalex/full-text-query.js';
import { ARXIV_SOURCE_ID } from '@/services/openalex/openalex-client.js';
import { fetchWorksWindow, MAX_WINDOW } from '@/services/openalex/works-window.js';

/** Calls whose `max_results` asked for more than {@link MAX_WINDOW} and was served at it (#163). */
const maxResultsClamped = createCounter(
  'arxiv.full_text.max_results_clamped',
  'arxiv_search_full_text calls whose max_results was served at the per-call page cap',
  '{calls}',
);

const code = (text: string): string => markdown().inlineCode(text).build();

/** What OpenAlex made of the caller's words that the caller would not expect. */
function readingNotices({ plainWords, symbolTerms, wildcardWord }: FullTextQuery): string[] {
  const notices: string[] = [];
  if (symbolTerms.length > 0) {
    const pairs = symbolTerms.map(({ searched, term }) => `${code(term)} as ${code(searched)}`);
    notices.push(
      `OpenAlex ignores symbols, so it searched ${pairs.join(', ')}. Add a word that sets the topic apart.`,
    );
  }
  if (plainWords.length > 0) {
    const words = plainWords.length === 1 ? 'as a word' : 'as words';
    notices.push(
      `OpenAlex searched ${plainWords.map(code).join(', ')} ${words} a paper must hold. Its only operators are AND, OR, and NOT, in upper case.`,
    );
  }
  if (wildcardWord) {
    notices.push(
      `A ? at the end of a one-word query stands for one more character, so ${code(wildcardWord)} did not match the word itself. Drop the ? unless you meant a wildcard.`,
    );
  }
  return notices;
}

export const arxivSearchFullText = tool('arxiv_search_full_text', {
  description:
    'Search the full text of arXiv papers through OpenAlex, best match first. Use it for what a title or abstract leaves out: papers that use a given dataset, package, or instrument, or the source of a quoted sentence. To search by title, author, category, or date use arxiv_search_papers; to find a passage in a paper you already have, use find on arxiv_read_paper. Returns the same metadata as arxiv_search_papers.',
  annotations: { readOnlyHint: true },

  errors: [
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'query has an unclosed quote, nothing to search for, or an arXiv field prefix outside quotes, is too long for a request, or was refused by OpenAlex (a wildcard with fewer than 3 characters before it).',
      recovery:
        'Correct what the message names and call again. For a search by field, category, or date, use arxiv_search_papers.',
      thrownBy: 'service',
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
        'When the message says the query is too broad, narrow it with another word or a longer phrase. Otherwise try the same call again in a minute, or after error.data.retryAfter seconds when that is set. The arXiv tools that do not use OpenAlex still work.',
      thrownBy: 'service',
    },
  ],

  input: z.object({
    query: z
      .string()
      .trim()
      .min(1, 'Query cannot be empty. Provide a word or a quoted phrase to find in the text.')
      .max(1000, 'Query is too long (max 1000 chars). Search for the most distinctive words.')
      // Reject C0 control characters except tab, LF, and CR, which separate words.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — this regex filters them out.
      .regex(/^[^\x00-\x08\x0B\x0C\x0E-\x1F]*$/, 'Query contains control characters.')
      .describe(
        'Words and "quoted phrases" to find in the title, abstract, or body. Side-by-side words must all appear, anywhere in the paper (arxiv_search_papers matches any of them), so quote words that belong together. Operators, uppercase only: AND, OR, NOT, with parentheses to group. Words match as spelled, not by stem: healp* finds every ending, and OR joins spellings. A name joined by punctuation, such as ModelNet40-C, is searched as a phrase. No field prefixes (ti:, au:, cat:). A topic phrase such as "transformer models" also matches papers OpenAlex tagged with that topic, whether or not they use the words. Examples: healpy, "ModelNet40-C", ("neural radiance" OR NeRF) AND SLAM.',
      ),
    ...pagingInput,
  }),

  output: z.object({
    papers: z
      .array(FoundPaperSchema)
      .describe(
        "Matching papers in OpenAlex's order, best match first, with arXiv's metadata. The match can be in the body, so the title and abstract may not show it.",
      ),
    not_found: z
      .array(FoundPaperMissSchema)
      .optional()
      .describe(
        'Matching papers whose arXiv metadata could not be returned, with the reason. Absent when there are none.',
      ),
    ...mirrorOutput,
  }),

  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        'The query as OpenAlex got it: a joined name quoted, ANDNOT as NOT, | and a leading ! taken out.',
      ),
    totalFound: z
      .number()
      .describe(
        "Matching papers in OpenAlex's index of arXiv, before pagination. The index leaves out withdrawn and retracted papers and can lack the newest ones.",
      ),
    ...pageEnrichment,
  },

  enrichmentTrailer: {
    effectiveQuery: { label: 'Query' },
    totalFound: { label: 'Total Found' },
    ...pageEnrichmentTrailer,
  },

  async handler(input, ctx) {
    const read = readFullTextQuery(input.query);
    const { query } = read;
    if (input.max_results > MAX_WINDOW) maxResultsClamped.add(1);
    const { start } = input;
    const deadline = startDeadline(
      'Searching the full text of arXiv papers',
      { query, start },
      getServerConfig().readTimeoutMs,
    );
    const window = await fetchWorksWindow(
      {
        filter: `locations.source.id:${ARXIV_SOURCE_ID}`,
        'search.exact': query,
        select: 'id,title,ids,locations',
      },
      { start, count: Math.min(input.max_results, MAX_WINDOW) },
      ctx,
      deadline,
    );
    const found = await lookUpFoundPapers(window.works, ctx, deadline);
    ctx.log.info('Full-text search completed', {
      query: input.query,
      effectiveQuery: query,
      total: window.total,
      read: window.works.length,
      papers: found.papers.length,
    });

    ctx.enrich({ effectiveQuery: query, totalFound: window.total });
    disclosePage(ctx, {
      window,
      found,
      start,
      noun: { one: 'matching paper', other: 'matching papers' },
      beyondLimit: 'To reach the rest, narrow the query with another word or a longer phrase.',
      notices: [
        ...readingNotices(read),
        ...(window.total === 0 && !window.totalIsLowerBound
          ? [
              'No paper matches. Every side-by-side word has to appear and is matched as spelled: use fewer words, a shorter phrase, OR between alternatives, or * for other endings. arxiv_search_papers searches titles and abstracts by stem.',
            ]
          : []),
      ],
    });
    return foundPapersOutput(found);
  },

  format: (result) => [{ type: 'text' as const, text: formatFoundPapers(result) }],
});
