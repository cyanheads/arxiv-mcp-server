/**
 * @fileoverview Which OpenAlex records are an arXiv paper, and what is asked of them (#164). The
 * records are captured: the twelve of 993 papers that OpenAlex answers with two works.
 * @module services/openalex/citations.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startDeadline } from '@/services/arxiv/call-deadline.js';
import {
  type CitationDirection,
  fetchCitations,
  findCitationRecord,
  recordsOf,
} from '@/services/openalex/citations.js';
import type { OpenAlexWork } from '@/services/openalex/openalex-client.js';
import { openAlexPage, openAlexWork } from '../../helpers/found-papers-upstream.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ apiTimeoutMs: 5000, openalexBaseUrl: 'https://api.openalex.org' }),
}));

const mockFetch = vi.fn<(url: string) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

/** OpenAlex's answers to `arxiv:<id>`, by paper. */
const DUPLICATES = JSON.parse(
  readFileSync(new URL('../../fixtures/openalex/duplicate-records.json', import.meta.url), 'utf8'),
) as Record<string, OpenAlexWork[]>;

const workId = (work: OpenAlexWork) => work.id?.replace('https://openalex.org/', '');

describe('recordsOf', () => {
  it.each([
    // The same paper twice.
    ['1805.06188', ['W2953037471', 'W2900092951']],
    ['2002.11895', ['W6910477994', 'W3007612005']],
    ['astro-ph/0011020', ['W4394661775', 'W3037621911']],
    // Another title: the paper's earlier version, or a translation. Its own record alone.
    ['0806.1920', ['W4394640148']],
    ['0901.2813', ['W2094459813']],
    ['1509.09058', ['W2907846966']],
    ['1608.06299', ['W2604250284']],
    ['1708.05567', ['W6966643659']],
    ['2001.04511', ['W4368366336']],
    ['quant-ph/0609049', ['W2044738342']],
    // Somebody else's work: a journal issue, and the article the paper criticizes.
    ['2304.03064', ['W4367056016']],
    ['2604.05936', ['W7152036194']],
  ])('%s is %j, whichever OpenAlex lists first', (paperId, records) => {
    const works = DUPLICATES[paperId] ?? [];
    expect(works).toHaveLength(2);
    expect(recordsOf(paperId, works).map(workId)).toEqual(records);
    expect(recordsOf(paperId, works.toReversed()).map(workId)).toEqual(records);
  });

  it.each([
    [
      'case, punctuation, and accents',
      'Schr\u{F6}dinger\u{2013}Poisson: a study',
      'SCHRODINGER-POISSON, A STUDY',
      2,
    ],
    ['markup', '<i>Ab initio</i> H<sub>2</sub>O', 'Ab initio H2O', 2],
    ['a word', 'A study of graphs', 'A study of trees', 1],
    ['titles with nothing to compare', '***', '???', 1],
  ])('compares titles past %s', (_what, title, other, records) => {
    const own = openAlexWork('2401.00001', { title });
    const twin = openAlexWork('2401.00001', {
      id: 'https://openalex.org/W9',
      title: other,
      locations: [],
    });
    expect(recordsOf('2401.00001', [twin, own])).toHaveLength(records);
    expect(recordsOf('2401.00001', [twin, own])[0]).toBe(own);
  });

  it('takes the record OpenAlex answered with when none holds the arXiv DOI', () => {
    const undated = openAlexWork('2401.00001', { locations: [] });
    expect(recordsOf('2401.00001', [undated])).toEqual([undated]);
    expect(recordsOf('2401.00001', [])).toEqual([]);
  });
});

const CTX = createMockContext();
const deadline = () => startDeadline('Test', {}, 5000);

/** The query of every request sent, decoded, without the parameters every request carries. */
const sent = () =>
  mockFetch.mock.calls.map(([request]) => {
    const { searchParams } = new URL(request);
    expect(searchParams.get('corpus')).toBe('all');
    return searchParams.get('filter');
  });

describe('findCitationRecord', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  const find = (paperId: string, works: OpenAlexWork[]) => {
    mockFetch.mockImplementation(async (request) => openAlexPage(new URL(request), works));
    return findCitationRecord(paperId, CTX, deadline());
  };

  it('takes both counts from a paper’s one record', async () => {
    expect(
      await find('2401.00001', [
        openAlexWork('2401.00001', { cited_by_count: 7, referenced_works_count: 0 }),
      ]),
    ).toEqual({
      workIds: 'W240100001',
      counts: { cited_by: 7, references: 0 },
      leftOut: [],
      title: 'OpenAlex title of 2401.00001',
    });
    expect(sent()).toEqual(['arxiv:2401.00001']);
  });

  it('joins the IDs of two records and leaves their counts to a list', async () => {
    expect(await find('1805.06188', DUPLICATES['1805.06188'] ?? [])).toEqual({
      workIds: 'W2953037471|W2900092951',
      counts: {},
      leftOut: [],
      title: 'Non-Altering Time Scales for Aggregation of Dynamic Networks into Series of Graphs',
    });
  });

  it('gives a record’s title on one line, and none for a record without one', async () => {
    const titled = await find('2401.00001', [
      openAlexWork('2401.00001', { title: ' Two\n lines ' }),
    ]);
    expect(titled?.title).toBe('Two lines');
    const untitled = await find('2401.00001', [openAlexWork('2401.00001', { title: null })]);
    expect(untitled).not.toHaveProperty('title');
  });

  it('names the record it leaves out for its title', async () => {
    expect(await find('2001.04511', DUPLICATES['2001.04511'] ?? [])).toMatchObject({
      workIds: 'W4368366336',
      leftOut: ['More stable stems'],
    });
  });

  it('has no record for an empty answer, and fails on one it cannot read', async () => {
    expect(await find('2401.00001', [])).toBeUndefined();
    await expect(find('2401.00001', [{}])).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'openalex_unavailable' },
    });
  });
});

describe('fetchCitations', () => {
  const ON_ARXIV = ['2401.00001', '2401.00002', '2401.00003'].map((id) => openAlexWork(id));

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(async (request) => {
      const url = new URL(request);
      const listed = url.searchParams.get('filter')?.includes('locations.source.id');
      return listed ? openAlexPage(url, ON_ARXIV) : openAlexPage(url, [], { count: 47 });
    });
  });

  const fetchThem = (
    direction: CitationDirection,
    workIds: string,
    counts: { cited_by?: number | null; references?: number | null },
  ) =>
    fetchCitations(
      {
        workIds,
        counts: { cited_by: counts.cited_by, references: counts.references },
        leftOut: [],
      },
      direction,
      { start: 0, count: 2 },
      CTX,
      deadline(),
    );

  it.each([
    ['cited_by', 'cites:W1,locations.source.id:S4306400194', 5],
    ['references', 'cited_by:W1,locations.source.id:S4306400194', 9],
  ] as const)('lists %s in one request', async (direction, filter, totalWorks) => {
    const window = await fetchThem(direction, 'W1', { cited_by: 5, references: 9 });
    expect(window).toMatchObject({ total: 3, totalWorks, works: ON_ARXIV.slice(0, 2) });
    expect(sent()).toEqual([filter]);
    expect(new URL(mockFetch.mock.calls[0]?.[0] ?? '').searchParams.get('sort')).toBe(
      'cited_by_count:desc',
    );
  });

  // OpenAlex leaves pulled works out of a list, and out of its count, unless asked for them.
  it('asks for pulled works in the list and in its count, and for both marks (#167)', async () => {
    await fetchThem('cited_by', 'W1|W2', {});
    const requests = mockFetch.mock.calls.map(([request]) => new URL(request).searchParams);
    expect(requests.map((query) => query.get('include_pulled'))).toEqual(['true', 'true']);
    expect(requests[0]?.get('select')?.split(',')).toEqual(
      expect.arrayContaining(['is_pulled', 'is_retracted']),
    );
  });

  // The two records of 1805.06188 count 43 and 47 references, and together hold 47.
  it.each([
    ['two records', 'W1|W2', {}],
    ['a record with no count', 'W1', { references: null }],
  ])('counts the works of %s from their list', async (_name, workIds, counts) => {
    expect((await fetchThem('references', workIds, counts)).totalWorks).toBe(47);
    expect(sent()).toEqual([
      `cited_by:${workIds},locations.source.id:S4306400194`,
      `cited_by:${workIds}`,
    ]);
  });

  it('takes a count of zero as one', async () => {
    expect((await fetchThem('cited_by', 'W1', { cited_by: 0 })).totalWorks).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
