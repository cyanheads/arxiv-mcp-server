/**
 * @fileoverview OpenAlex's record of an arXiv paper, and the arXiv papers that cite it or that it
 * cites. See issue #164.
 * @module services/openalex/citations
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { CallDeadline } from '@/services/arxiv/call-deadline.js';
import type { OpenAlexFailureReason } from '@/services/arxiv/types.js';
import {
  ARXIV_SOURCE_ID,
  arxivIdsOf,
  fetchWorks,
  foldTitle,
  linkedPaperId,
  type OpenAlexWork,
  oneLine,
} from './openalex-client.js';
import { fetchWorksWindow, type WorksWindow } from './works-window.js';

/** Which way a citation list runs from its paper. */
export type CitationDirection = 'cited_by' | 'references';

/** The OpenAlex filter each direction is, given the paper's own work IDs. */
const DIRECTION_FILTER = {
  cited_by: 'cites',
  references: 'cited_by',
} as const satisfies Record<CitationDirection, string>;

/** A paper's own record, or its two when OpenAlex keeps it twice. */
export interface CitationRecord {
  /** Works in each direction, on arXiv or not, as the record counts them; empty where only a list can tell. */
  counts: Record<CitationDirection, number | null | undefined>;
  /** Titles of the records OpenAlex also gives the paper's ID, left out by {@link recordsOf}. */
  leftOut: string[];
  /**
   * Its title in OpenAlex. OpenAlex can hold a paper's ID on another work alone
   * (1403.8001), and the lists are then that work's, so a caller has to see it.
   */
  title?: string;
  /** Its work IDs, joined as a filter takes them (`W1|W2`). */
  workIds: string;
}

/**
 * The works in `works`, OpenAlex's answer for one arXiv ID, that are that paper.
 *
 * Its own is the one holding the paper's arXiv DOI. OpenAlex can attach the ID
 * to a second work, which is a duplicate of the paper or somebody else's: 2604.05936
 * is also on the *Science* article it criticizes. So a second one counts only
 * under the same title.
 */
export function recordsOf(paperId: string, works: readonly OpenAlexWork[]): OpenAlexWork[] {
  const own =
    works.find((work) => work.locations?.some(({ doi }) => linkedPaperId(doi) === paperId)) ??
    works.find((work) => arxivIdsOf(work)[0] === paperId) ??
    works[0];
  if (!own) return [];
  const title = foldTitle(own.title);
  return [
    own,
    ...works.filter((work) => work !== own && title !== '' && foldTitle(work.title) === title),
  ];
}

/**
 * OpenAlex's record of an arXiv paper, given by its ID without a version, or
 * `undefined` when it has none. OpenAlex answers a paper it lacks and an ID
 * nobody was given alike.
 *
 * @throws what `fetchWorks` throws, and `openalex_unavailable` for a record that
 *   carries no work ID and for a lookup OpenAlex ran out of time on.
 */
export async function findCitationRecord(
  paperId: string,
  ctx: Context,
  deadline: CallDeadline,
): Promise<CitationRecord | undefined> {
  const { meta, results } = await fetchWorks(
    {
      filter: `arxiv:${paperId}`,
      select: 'id,title,ids,cited_by_count,referenced_works_count,locations',
    },
    ctx,
    deadline,
  );
  if (results.length === 0) {
    if (!meta.timed_out) return;
    throw serviceUnavailable(
      `OpenAlex ran out of time before it found a record of arXiv paper '${paperId}', so it may have one.`,
      { paperId, reason: 'openalex_unavailable' satisfies OpenAlexFailureReason },
    );
  }
  const own = recordsOf(paperId, results);
  const records = own.flatMap((work) => {
    const [workId] = /W\d+$/.exec(work.id ?? '') ?? [];
    return workId ? [{ work, workId }] : [];
  });
  const [record] = records;
  if (!record) {
    throw serviceUnavailable(`OpenAlex's record of arXiv paper '${paperId}' could not be read`, {
      paperId,
      reason: 'openalex_unavailable' satisfies OpenAlexFailureReason,
    });
  }
  // Two records of a paper share most of its references, so the sum of their counts is no count.
  const { cited_by_count, referenced_works_count } = records.length === 1 ? record.work : {};
  const title = oneLine(record.work.title);
  return {
    ...(title && { title }),
    workIds: records.map(({ workId }) => workId).join('|'),
    counts: { cited_by: cited_by_count, references: referenced_works_count },
    leftOut: results
      .filter((work) => !own.includes(work))
      .map((work) => oneLine(work.title) ?? 'untitled'),
  };
}

/** A stretch of a citation list. */
export interface CitationWindow extends WorksWindow {
  /** Works in that direction, on arXiv or not. */
  totalWorks: number;
}

/**
 * Read up to `count` arXiv papers in `direction` from `record`, most cited
 * first, from offset `start`. Pulled and retracted papers are among them, as they
 * are among the record's own counts (#167).
 *
 * @throws what `fetchWorks` throws.
 */
export async function fetchCitations(
  record: CitationRecord,
  direction: CitationDirection,
  stretch: { count: number; start: number },
  ctx: Context,
  deadline: CallDeadline,
): Promise<CitationWindow> {
  const filter = `${DIRECTION_FILTER[direction]}:${record.workIds}`;
  const [window, totalWorks] = await Promise.all([
    fetchWorksWindow(
      {
        filter: `${filter},locations.source.id:${ARXIV_SOURCE_ID}`,
        include_pulled: true,
        sort: 'cited_by_count:desc',
        select: 'id,title,cited_by_count,ids,is_pulled,is_retracted,locations',
      },
      stretch,
      ctx,
      deadline,
    ),
    record.counts[direction] ??
      fetchWorks({ filter, include_pulled: true, select: 'id', per_page: 1 }, ctx, deadline).then(
        ({ meta }) => meta.count,
      ),
  ]);
  return { ...window, totalWorks };
}
