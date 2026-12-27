/**
 * @fileoverview Turns works OpenAlex found into arXiv papers: OpenAlex says which papers and in what
 * order, arXiv supplies their metadata, and a paper arXiv could not supply stays in the answer with
 * what OpenAlex knows of it. See issues #163, #164.
 * @module services/openalex/arxiv-hits
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { getArxivService } from '@/services/arxiv/arxiv-service.js';
import type { CallDeadline } from '@/services/arxiv/call-deadline.js';
import type { FoundPaper, FoundPaperMiss, PaperLookupResult } from '@/services/arxiv/types.js';
import { stripVersion } from '@/services/arxiv/version-history.js';
import { arxivIdsOf, type OpenAlexWork, oneLine } from './openalex-client.js';

/** The papers a list of works names, in the order OpenAlex gave them, each once. */
export interface FoundPapers extends Pick<PaperLookupResult, 'from_mirror'> {
  not_found: FoundPaperMiss[];
  papers: FoundPaper[];
  /** Works whose paper an earlier work on the page already gave. */
  repeated: number;
  /** Works left out because OpenAlex gives them the ID of the paper the list is about. */
  self: number;
  /** Works left out because OpenAlex gives no readable arXiv ID for them. */
  unidentified: number;
}

/** What OpenAlex knows of a paper it found. */
type OpenAlexFacts = Pick<FoundPaperMiss, 'cited_by_count' | 'shared_with' | 'title'>;

/**
 * The arXiv papers `works` name, looked up in one request on the call's
 * `deadline`, which the OpenAlex requests before it have drawn on. OpenAlex may
 * take all of it: titles and IDs that arrive late are still an answer, so
 * whatever arXiv then has no time for is in `not_found` as `live_lookup_failed`.
 *
 * A work holding two arXiv papers is one hit, under its own ID, and names the
 * other in `shared_with`.
 *
 * `listOf` is the paper a citation list is about, by its ID without a version.
 * OpenAlex can put that ID on somebody else's work, which the list may hold:
 * 2604.05936 is also on an article that cites it. No paper cites itself, so such
 * a work is left out.
 */
export async function lookUpFoundPapers(
  works: readonly OpenAlexWork[],
  ctx: Context,
  deadline: CallDeadline,
  listOf?: string,
): Promise<FoundPapers> {
  const found = new Map<string, OpenAlexFacts>();
  let unidentified = 0;
  let repeated = 0;
  let self = 0;
  for (const work of works) {
    const [id, ...others] = arxivIdsOf(work);
    if (id === undefined) {
      unidentified += 1;
      continue;
    }
    if (id === listOf) {
      self += 1;
      continue;
    }
    const earlier = found.get(id);
    if (earlier) repeated += 1;
    const title = oneLine(work.title);
    const sharedWith = [...new Set([...(earlier?.shared_with ?? []), ...others])];
    found.set(id, {
      ...(title && { title }),
      ...(typeof work.cited_by_count === 'number' && { cited_by_count: work.cited_by_count }),
      ...earlier,
      ...(sharedWith.length > 0 && { shared_with: sharedWith }),
    });
  }
  if (unidentified > 0) ctx.log.info('OpenAlex works with no readable arXiv ID', { unidentified });

  const lookup: PaperLookupResult =
    found.size > 0
      ? await getArxivService().getFoundPapers([...found.keys()], ctx, deadline)
      : { papers: [] };
  return {
    papers: lookup.papers.map((paper) => {
      const { cited_by_count, shared_with } = found.get(stripVersion(paper.id)) ?? {};
      return {
        ...paper,
        ...(cited_by_count !== undefined && { cited_by_count }),
        ...(shared_with && { shared_with }),
      };
    }),
    not_found: (lookup.not_found ?? []).map((miss) => ({ ...miss, ...found.get(miss.id) })),
    ...(lookup.from_mirror && { from_mirror: lookup.from_mirror }),
    repeated,
    self,
    unidentified,
  };
}
