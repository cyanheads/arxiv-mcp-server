/**
 * @fileoverview What `arxiv_search_full_text` and `arxiv_get_citations` share: both page through an
 * OpenAlex list and answer with arXiv papers, so their paging input, their paging disclosure, and
 * the way a page renders are one. See issues #163, #164.
 * @module mcp-server/tools/found-papers
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  type FoundPaper,
  type FoundPaperMiss,
  formatFoundPaper,
  formatFoundPaperMiss,
  MIRROR_HARVEST_TIME,
} from '@/services/arxiv/types.js';
import type { FoundPapers } from '@/services/openalex/arxiv-hits.js';
import {
  MAX_WINDOW,
  OPENALEX_RESULT_LIMIT,
  type WorksWindow,
} from '@/services/openalex/works-window.js';
import { maxResultsSchema } from './max-results.js';

/** The paging inputs, whose offsets count papers OpenAlex found, not the rows that came back. */
export const pagingInput = {
  max_results: maxResultsSchema(MAX_WINDOW, (clamp) => {
    const limit = clamp
      ? `At most ${MAX_WINDOW} per call: a larger value reads ${MAX_WINDOW}`
      : `At most ${MAX_WINDOW} per call`;
    return `Papers to read. Default 10. ${limit}, and notice gives the start of the next page. Each comes with its abstract, so keep it low to limit response size.`;
  }),
  start: z
    .number()
    .int()
    .min(0)
    .max(
      OPENALEX_RESULT_LIMIT - 1,
      `Offset too deep (max ${OPENALEX_RESULT_LIMIT - 1}): OpenAlex serves only the first ${OPENALEX_RESULT_LIMIT} papers of a list.`,
    )
    .default(0)
    .describe(
      `Offset of the first paper to read (0-${OPENALEX_RESULT_LIMIT - 1}). To page on, pass the start that notice gives, and drop repeats by id: papers that rank nearly alike can trade places between calls. OpenAlex serves only the first ${OPENALEX_RESULT_LIMIT} papers of a list.`,
    ),
};

/** The output fields that say which papers the local mirror supplied. */
export const mirrorOutput = {
  mirror_ids: z
    .array(z.string())
    .optional()
    .describe(
      "The id of each entry in papers whose metadata came from this server's local copy of arXiv's metadata (the mirror). Every other paper's came from arXiv. Absent when the mirror served no paper.",
    ),
  mirror_harvested_at: z
    .string()
    .optional()
    .describe(`${MIRROR_HARVEST_TIME} Applies to the papers in mirror_ids; absent without them.`),
};

/** The enrichment fields {@link disclosePage} sets. */
export const pageEnrichment = {
  totalFoundIsLowerBound: z
    .literal(true)
    .optional()
    .describe(
      'Present when OpenAlex ran out of time and stopped counting: totalFound is a floor, and papers may be missing. Absent when totalFound is exact.',
    ),
  pageStart: z.number().describe('Offset of the first paper read for this page.'),
  truncated: z.boolean().optional().describe('True when more papers follow this page.'),
  shown: z
    .number()
    .optional()
    .describe(
      'Papers read for this page: every entry of papers and not_found, and any notice says was left out. The next page starts at pageStart plus this.',
    ),
  cap: z
    .number()
    .optional()
    .describe(
      `The page size applied: max_results, at most ${MAX_WINDOW}, and less where the list stops being served.`,
    ),
  notice: z
    .string()
    .optional()
    .describe(
      'How to read on when more papers follow, why a page is empty, or what was left out of it. Absent when there is nothing to say.',
    ),
};

/** Labels for the {@link pageEnrichment} fields that render as a labelled line. */
export const pageEnrichmentTrailer = {
  totalFoundIsLowerBound: { label: 'Total Found Is Lower Bound' },
  pageStart: { label: 'Page Start' },
};

/** A page as its tool describes it. */
interface PageDisclosure {
  /** What to do about the papers past the last one OpenAlex serves. */
  beyondLimit: string;
  found: FoundPapers;
  /** What the tool says on its own account, ahead of the paging. */
  notices?: readonly string[];
  /** What the list counts: `matching paper`, `matching papers`. */
  noun: { one: string; other: string };
  start: number;
  window: WorksWindow;
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/**
 * Tell the caller what a page holds and how to read on. Offsets and counts are
 * in papers OpenAlex found, so a page arXiv answered only in part still says
 * where the next one starts.
 */
export function disclosePage(ctx: Context, page: PageDisclosure): void {
  const { beyondLimit, found, notices = [], noun, start, window } = page;
  const { size, total, totalIsLowerBound, works } = window;
  const next = start + works.length;
  const isTruncated = works.length > 0 && total > next;
  const counted = totalIsLowerBound
    ? `${total} or more ${noun.other}`
    : `${total} ${total === 1 ? noun.one : noun.other}`;
  const says = [...notices];

  if (totalIsLowerBound) {
    says.push(
      'OpenAlex ran out of time on this list, so papers may be missing from this page and from the total. The same call made again may finish.',
    );
  }
  if (found.unidentified > 0) {
    says.push(
      `Left out ${count(found.unidentified, 'paper')} that OpenAlex gives no readable arXiv ID for.`,
    );
  }
  if (found.repeated > 0) {
    says.push(`Left out ${count(found.repeated, 'repeat')} of a paper already on this page.`);
  }
  if (found.otherTitled > 0) {
    says.push(
      `Left out ${count(found.otherTitled, 'record')} with another title that OpenAlex keeps under the ID of a paper on this page: that paper retitled, or somebody else's work.`,
    );
  }
  if (found.self > 0) {
    says.push(
      `Left out ${count(found.self, 'other work')} that OpenAlex lists under the ID of this paper.`,
    );
  }
  if (found.papers.length === 0 && found.not_found.length > 0) {
    says.push(
      `No metadata came back for the ${count(found.not_found.length, 'paper')} on this page; not_found lists each with its title and the reason.`,
    );
  }
  if (found.not_found.some(({ reason }) => reason === 'live_lookup_failed')) {
    says.push(
      'For the ones marked live_lookup_failed, pass their ids to arxiv_get_metadata in a minute, or after the wait detail names: this call made again would spend OpenAlex budget.',
    );
  }
  // A total that is a floor settles neither: OpenAlex may hold more papers past it (#172).
  if (works.length === 0 && total > 0 && !totalIsLowerBound) {
    says.push(
      start >= total
        ? `start ${start} is past the last of ${counted}; the last is at start=${total - 1}.`
        : `OpenAlex counts ${counted} and sent none of them for this page. The same call made again may return them.`,
    );
  }
  if (isTruncated) {
    const readOn = next < OPENALEX_RESULT_LIMIT ? ` Continue with start=${next}.` : '';
    says.push(
      total > OPENALEX_RESULT_LIMIT
        ? `${counted}, of which OpenAlex serves the first ${OPENALEX_RESULT_LIMIT}.${readOn} ${beyondLimit}`
        : `${counted}.${readOn}`,
    );
  }

  const notice = says.join(' ');
  ctx.enrich({ pageStart: start, ...(totalIsLowerBound && { totalFoundIsLowerBound: true }) });
  if (isTruncated) ctx.enrich.truncated({ shown: works.length, cap: size, guidance: notice });
  else if (notice) ctx.enrich.notice(notice);
}

/** The domain output of a page. */
export function foundPapersOutput({ from_mirror, not_found, papers }: FoundPapers) {
  return {
    papers,
    ...(not_found.length > 0 && { not_found }),
    ...(from_mirror && {
      mirror_ids: from_mirror.ids,
      mirror_harvested_at: from_mirror.harvested_at,
    }),
  };
}

/** A page as Markdown, every field and row of its output in it. */
export function formatFoundPapers(output: {
  mirror_harvested_at?: string | undefined;
  mirror_ids?: string[] | undefined;
  not_found?: FoundPaperMiss[] | undefined;
  papers: FoundPaper[];
}): string {
  const parts: string[] = [];
  if (output.papers.length > 0) {
    parts.push(output.papers.map(formatFoundPaper).join('\n\n---\n\n'));
  }
  if (output.not_found?.length) {
    parts.push(
      `**No arXiv metadata came back for:**\n\n${output.not_found.map(formatFoundPaperMiss).join('\n')}`,
    );
  }
  if (output.mirror_ids && output.mirror_harvested_at) {
    parts.push(
      `From the local mirror, whose last harvest completed ${escapeMarkdownInline(output.mirror_harvested_at)}: ${escapeMarkdownInline(output.mirror_ids.join(', '))}. Any other paper came from arXiv.`,
    );
  }
  return parts.join('\n\n');
}
