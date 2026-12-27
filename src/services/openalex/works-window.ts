/**
 * @fileoverview Reads any `start` … `start + count` stretch of an OpenAlex list, which OpenAlex
 * itself serves only in whole pages. See issues #163, #164.
 * @module services/openalex/works-window
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { CallDeadline } from '@/services/arxiv/call-deadline.js';
import { fetchWorks, type OpenAlexWork, type WorksRequest } from './openalex-client.js';

/** OpenAlex pages through the first 10,000 works of a list and refuses a page past them. */
export const OPENALEX_RESULT_LIMIT = 10_000;

/** The largest page OpenAlex says to build on, and so the most works one window holds. */
export const MAX_WINDOW = 100;

/** The pages to ask OpenAlex for, numbered from 1, all of one size. */
export interface UpstreamPages {
  pages: number[];
  perPage: number;
}

/**
 * The fewest pages that hold works `start` … `start + count - 1`: one, of the
 * smallest size that keeps the stretch on a page, or two of 100. One is enough
 * for every `start` while `count` is at most 50. The stretch has to lie within
 * {@link OPENALEX_RESULT_LIMIT} and be no longer than {@link MAX_WINDOW}.
 */
export function pagesCovering(start: number, count: number): UpstreamPages {
  const last = start + count - 1;
  for (let perPage = count; perPage <= MAX_WINDOW; perPage++) {
    const page = Math.floor(start / perPage) + 1;
    if (last < page * perPage && page * perPage <= OPENALEX_RESULT_LIMIT) {
      return { pages: [page], perPage };
    }
  }
  const page = Math.floor(start / MAX_WINDOW) + 1;
  return { pages: [page, page + 1], perPage: MAX_WINDOW };
}

/** A stretch of an OpenAlex list. */
export interface WorksWindow {
  /** The most works this window could hold: `count`, less where the list stops being served. */
  size: number;
  /** Works in the whole list. */
  total: number;
  /** Set when OpenAlex ran into its own time limit: works may be missing, and `total` is a floor. */
  totalIsLowerBound: boolean;
  works: OpenAlexWork[];
}

/**
 * Read up to `count` works of the list `request` names, from offset `start`.
 *
 * @throws what `fetchWorks` throws.
 */
export async function fetchWorksWindow(
  request: Omit<WorksRequest, 'page' | 'per_page'>,
  { start, count }: { count: number; start: number },
  ctx: Context,
  deadline: CallDeadline,
): Promise<WorksWindow> {
  const size = Math.min(count, OPENALEX_RESULT_LIMIT - start);
  const { pages, perPage } = pagesCovering(start, size);
  const answers = await Promise.all(
    pages.map((page) => fetchWorks({ ...request, per_page: perPage, page }, ctx, deadline)),
  );
  return {
    size,
    // Two pages of one list can disagree only by what changed between the requests.
    total: Math.max(...answers.map(({ meta }) => meta.count)),
    totalIsLowerBound: answers.some(({ meta }) => meta.timed_out === true),
    works: answers.flatMap(({ results }, i) => {
      const from = start - ((pages[i] ?? 1) - 1) * perPage;
      return results.slice(Math.max(0, from), Math.max(0, from + size));
    }),
  };
}
