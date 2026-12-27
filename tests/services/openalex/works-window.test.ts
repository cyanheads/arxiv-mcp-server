/**
 * @fileoverview Paging an OpenAlex list from any offset (#163, #164): which upstream pages a stretch
 * needs, checked over every offset, and the works read from them.
 * @module services/openalex/works-window.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startDeadline } from '@/services/arxiv/call-deadline.js';
import { fetchWorksWindow, pagesCovering } from '@/services/openalex/works-window.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ apiTimeoutMs: 5000, openalexBaseUrl: 'https://api.openalex.org' }),
}));

const mockFetch = vi.fn<(url: string) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

/** Works 0 … 9,999, the ones OpenAlex pages through, each its own index. */
const LIST = Array.from({ length: 10_000 }, (_, i) => i);

/** What OpenAlex serves for a page: refused outside its limits, as captured. */
function upstreamPage(page: number, perPage: number): number[] {
  if (perPage < 1 || perPage > 100 || page < 1 || page * perPage > 10_000) {
    throw new Error(`OpenAlex refuses page ${page} of ${perPage}`);
  }
  return LIST.slice((page - 1) * perPage, page * perPage);
}

describe('pagesCovering', () => {
  it.each([1, 2, 3, 7, 10, 25, 33, 49, 50, 51, 64, 73, 97, 99, 100])(
    'reads %i works from every offset as a slice of the list would',
    (count) => {
      const wrong: number[] = [];
      const twoPages: number[] = [];
      for (let start = 0; start < 10_000; start++) {
        const size = Math.min(count, 10_000 - start);
        const { pages, perPage } = pagesCovering(start, size);
        const [first = 1] = pages;
        const works = pages.flatMap((page) => upstreamPage(page, perPage));
        const from = start - (first - 1) * perPage;
        const read = works.slice(from, from + size);
        if (read.length !== size || read[0] !== start || read.at(-1) !== start + size - 1) {
          wrong.push(start);
        }
        if (pages.length > 1) twoPages.push(start);
        if (pages.length > 2) wrong.push(start);
      }
      expect(wrong).toEqual([]);
      if (count <= 50) expect(twoPages).toEqual([]);
      // An aligned walk never needs a second request, whatever the page size.
      expect(twoPages.filter((start) => start % count === 0)).toEqual([]);
    },
  );
});

describe('fetchWorksWindow', () => {
  let total: number;
  let timedOut: number[];

  beforeEach(() => {
    total = 10_000;
    timedOut = [];
    mockFetch.mockReset();
    mockFetch.mockImplementation(async (request) => {
      const { searchParams } = new URL(request);
      const page = Number(searchParams.get('page'));
      const works = upstreamPage(page, Number(searchParams.get('per_page')));
      return Response.json({
        meta: { count: total, timed_out: timedOut.includes(page) },
        results: works.filter((i) => i < total).map((i) => ({ title: `Work ${i}` })),
      });
    });
  });

  const read = async (start: number, count: number) => {
    const window = await fetchWorksWindow(
      { filter: 'cites:W1', select: 'title' },
      { start, count },
      createMockContext(),
      startDeadline('Test', {}, 5000),
    );
    return { ...window, works: window.works.map(({ title }) => title) };
  };
  const titles = (from: number, to: number) => LIST.slice(from, to).map((i) => `Work ${i}`);

  it('asks for one page of exactly the stretch on an aligned walk', async () => {
    expect(await read(50, 25)).toEqual({
      size: 25,
      total: 10_000,
      totalIsLowerBound: false,
      works: titles(50, 75),
    });
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.openalex.org/works?filter=cites%3AW1&select=title&per_page=25&page=3&corpus=all',
    ]);
  });

  it('joins two pages for a long stretch from an odd offset', async () => {
    expect((await read(37, 100)).works).toEqual(titles(37, 137));
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('returns what is left at the end of the list, and nothing past it', async () => {
    total = 60;
    expect((await read(45, 25)).works).toEqual(titles(45, 60));
    expect(await read(60, 25)).toMatchObject({ total: 60, works: [] });
    expect(await read(9999, 100)).toMatchObject({ size: 1, total: 60, works: [] });
  });

  it('stops at the last work OpenAlex serves', async () => {
    total = 30_000;
    // Its own list holds 10,000, so any request past them would throw.
    expect(await read(9950, 100)).toMatchObject({ size: 50, works: titles(9950, 10_000) });
  });

  it('marks the total a floor when either page ran out of time', async () => {
    timedOut = [2];
    expect((await read(37, 100)).totalIsLowerBound).toBe(true);
    expect((await read(0, 100)).totalIsLowerBound).toBe(false);
  });
});
