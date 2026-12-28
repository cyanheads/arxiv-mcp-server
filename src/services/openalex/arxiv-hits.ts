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
import { recordsOf } from './citations.js';
import { arxivIdsOf, foldTitle, type OpenAlexWork, oneLine } from './openalex-client.js';

/** The papers a list of works names, in the order OpenAlex gave them, each once. */
export interface FoundPapers extends Pick<PaperLookupResult, 'from_mirror'> {
  not_found: FoundPaperMiss[];
  /** Works left out for another title than the record their paper came from, under the same ID. */
  otherTitled: number;
  papers: FoundPaper[];
  /** Second records of a paper, under the title of the one it came from. */
  repeated: number;
  /** Works left out because OpenAlex gives them the ID of the paper the list is about. */
  self: number;
  /** Works left out because OpenAlex gives no readable arXiv ID for them. */
  unidentified: number;
}

/** What OpenAlex knows of a paper it found, as far as the request asked for it. */
type OpenAlexFacts = Pick<
  FoundPaperMiss,
  'cited_by_count' | 'pulled' | 'retracted' | 'shared_with' | 'title'
>;

/** The facts of the paper `work` is a record of. */
function factsOf(work: OpenAlexWork): OpenAlexFacts {
  const title = oneLine(work.title);
  return {
    ...(title && { title }),
    ...(typeof work.cited_by_count === 'number' && { cited_by_count: work.cited_by_count }),
    ...(work.is_pulled && { pulled: true as const }),
    ...(work.is_retracted && { retracted: true as const }),
  };
}

/**
 * The arXiv papers `works` name, looked up in one request on the call's
 * `deadline`, which the OpenAlex requests before it have drawn on. OpenAlex may
 * take all of it: titles and IDs that arrive late are still an answer, so
 * whatever arXiv then has no time for is in `not_found` as `live_lookup_failed`.
 *
 * A work holding two arXiv papers is one hit, under its own ID, and names the
 * other in `shared_with`. OpenAlex can put a paper's ID on another work, and give
 * both the paper's references, so one list can hold both: 1812.11560 is also on the
 * proceedings it appeared in. Of the works under one ID, those {@link recordsOf}
 * takes for the paper are one hit, in the place and with the facts of the first,
 * and the rest are left out. A row whose record carries another title than arXiv's
 * says which, in `openalex_title` (#168).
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
  const worksOf = new Map<string, OpenAlexWork[]>();
  let unidentified = 0;
  let self = 0;
  for (const work of works) {
    const [id] = arxivIdsOf(work);
    if (id === undefined) unidentified += 1;
    else if (id === listOf) self += 1;
    else worksOf.set(id, [...(worksOf.get(id) ?? []), work]);
  }

  const found = new Map<string, OpenAlexFacts>();
  let repeated = 0;
  let otherTitled = 0;
  for (const work of works) {
    const [id = ''] = arxivIdsOf(work);
    const sameId = worksOf.get(id) ?? [];
    const own = recordsOf(id, sameId);
    if (work !== sameId.find((candidate) => own.includes(candidate))) continue;
    repeated += own.length - 1;
    otherTitled += sameId.length - own.length;
    const sharedWith = [...new Set(own.flatMap(arxivIdsOf))].filter((held) => held !== id);
    found.set(id, {
      ...factsOf(work),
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
      const { title, ...facts } = found.get(stripVersion(paper.id)) ?? {};
      const isRetitled = title !== undefined && foldTitle(title) !== foldTitle(paper.title);
      return { ...paper, ...facts, ...(isRetitled && { openalex_title: title }) };
    }),
    not_found: (lookup.not_found ?? []).map((miss) => ({ ...miss, ...found.get(miss.id) })),
    ...(lookup.from_mirror && { from_mirror: lookup.from_mirror }),
    otherTitled,
    repeated,
    self,
    unidentified,
  };
}
