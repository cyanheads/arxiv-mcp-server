/**
 * @fileoverview OpenAlex works turned into arXiv papers (#163, #164): one hit per paper, and no hit
 * lost whatever arXiv and the mirror answer. The real `ArxivService` runs over a stubbed `fetch` and
 * a real mirror file, on a fake clock at the shipped timeouts.
 * @module services/openalex/arxiv-hits.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import { startDeadline } from '@/services/arxiv/call-deadline.js';
import { MirrorStore, resetStore } from '@/services/arxiv/mirror/store.js';
import { lookUpFoundPapers } from '@/services/openalex/arxiv-hits.js';
import type { OpenAlexWork } from '@/services/openalex/openalex-client.js';
import { fakeTimeoutSignals } from '../../helpers/fake-timeout-signals.js';
import { arxivIdList, openAlexWork as work } from '../../helpers/found-papers-upstream.js';

const config = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'arxiv-hits-test-'));
  Object.assign(config, {
    apiBaseUrl: 'https://export.arxiv.org/api',
    requestDelayMs: 3000,
    apiTimeoutMs: 15_000,
    readTimeoutMs: 50_000,
    mirrorEnabled: false,
    mirrorPath: join(dir, 'mirror.db'),
    mirrorFallbackLive: true,
    mirrorRecentDaysLive: 0,
  });
  mockFetch.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  fakeTimeoutSignals();
  initArxivService();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetStore();
  await rm(dir, { recursive: true, force: true });
});

/** Move the fake clock until `work` settles; `elapsedMs` is how long that took. */
async function settle<T>(work: Promise<T>): Promise<{ elapsedMs: number; value: T }> {
  const startedAt = Date.now();
  let settled = false;
  const outcome = work.finally(() => {
    settled = true;
  });
  outcome.catch(() => undefined);
  while (!settled && Date.now() - startedAt < 120_000) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(settled).toBe(true);
  return { elapsedMs: Date.now() - startedAt, value: await outcome };
}

/** Fill the mirror with `ids` as one completed harvest. */
async function seedMirror(ids: string[]): Promise<void> {
  config.mirrorEnabled = true;
  const store = await MirrorStore.open(String(config.mirrorPath));
  store.applyBatch(
    ids.map((id) => ({
      paper_id: id,
      identifier: `oai:arXiv.org:${id}`,
      datestamp: '2024-02-01',
      title: `Mirror title of ${id}`,
      authors: 'A',
      abstract: 's',
      categories: 'cs.LG',
      versions: [{ version: 'v1', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }],
    })),
    [],
  );
  store.writeHarvestState({ status: 'complete', completed_at: '2024-02-02T00:00:00.000Z' });
  store.close();
}

const lookUp = (works: OpenAlexWork[], { signal }: { signal?: AbortSignal } = {}) =>
  settle(
    lookUpFoundPapers(
      works,
      createMockContext(signal ? { signal } : {}),
      startDeadline('Test call', {}, 50_000),
    ),
  );

describe('lookUpFoundPapers — which papers', () => {
  beforeEach(() => {
    mockFetch.mockImplementation(async (request) => arxivIdList(new URL(request)));
  });

  it('keeps OpenAlex’s order, one request for the page, whatever order arXiv answers in', async () => {
    const { value } = await lookUp([
      work('2401.00002', { cited_by_count: 7 }),
      work('hep-th/9711200', { cited_by_count: 0 }),
      work('2401.00001'),
    ]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(value.papers).toMatchObject([
      { id: '2401.00002v2', title: 'arXiv title of 2401.00002', cited_by_count: 7 },
      { id: 'hep-th/9711200v2', cited_by_count: 0 },
      { id: '2401.00001v2' },
    ]);
    expect(value.papers[2]).not.toHaveProperty('cited_by_count');
    expect(value).toMatchObject({ not_found: [], repeated: 0, unidentified: 0 });
    expect(value).not.toHaveProperty('from_mirror');
  });

  it('gives one row to a work that holds two papers, and to two works that hold one', async () => {
    const { value } = await lookUp([
      work('2401.00001', { also: ['2401.00005'], cited_by_count: 9 }),
      work('2401.00002'),
      work('2401.00001', { also: ['2401.00006'], cited_by_count: 3 }),
      work('2401.00005'),
    ]);
    expect(value.papers).toMatchObject([
      { id: '2401.00001v2', shared_with: ['2401.00005', '2401.00006'], cited_by_count: 9 },
      { id: '2401.00002v2' },
      { id: '2401.00005v2' },
    ]);
    expect(value.papers[1]).not.toHaveProperty('shared_with');
    expect(value.repeated).toBe(1);
  });

  it('counts a work with no readable arXiv ID and asks arXiv only for the rest', async () => {
    const { value } = await lookUp([{}, work('2401.00001'), { title: 'No ID', ids: null }]);
    expect(value.unidentified).toBe(2);
    expect(value.papers.map((paper) => paper.id)).toEqual(['2401.00001v2']);
  });

  it('asks arXiv nothing for a page with no paper on it', async () => {
    expect((await lookUp([])).value).toEqual({
      papers: [],
      not_found: [],
      repeated: 0,
      self: 0,
      unidentified: 0,
    });
    expect((await lookUp([{}])).value.unidentified).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reports a paper arXiv does not have with what OpenAlex knows of it', async () => {
    mockFetch.mockImplementation(async (request) => arxivIdList(new URL(request), ['2401.00002']));
    const { value } = await lookUp([
      work('2401.00001'),
      work('2401.00002', { title: ' Two\n lines ', cited_by_count: 4, also: ['2401.00009'] }),
    ]);
    expect(value.papers).toHaveLength(1);
    expect(value.not_found).toEqual([
      {
        id: '2401.00002',
        reason: 'not_in_arxiv',
        title: 'Two lines',
        cited_by_count: 4,
        shared_with: ['2401.00009'],
      },
    ]);
  });
});

const http = (status: number) =>
  new Response('<feed/>', { status, headers: { 'content-type': 'application/atom+xml' } });

const hang = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });

/** How arXiv fails a lookup, what the entry says of it, and how long the call may take. */
const OUTAGES: [name: string, answer: (init?: RequestInit) => Promise<Response>, detail: string][] =
  [
    ['HTTP 503', async () => http(503), 'arXiv API returned HTTP 503'],
    ['HTTP 429', async () => http(429), 'arXiv rate limit exceeded'],
    ['HTTP 403', async () => http(403), 'HTTP 403 Forbidden'],
    [
      'a network error',
      async () => {
        throw new TypeError('fetch failed');
      },
      'arXiv API network error',
    ],
    ['a request that hangs', hang, 'arXiv API timed out after 15000ms'],
    [
      'an HTML page in place of the feed',
      async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
      'arXiv API returned unexpected content-type: text/html',
    ],
    ['HTTP 400', async () => http(400), 'arXiv API returned HTTP 400'],
    ['HTTP 404', async () => http(404), 'arXiv API returned HTTP 404'],
  ];

const HITS = ['2401.00001', '2401.00002', '2401.00003'];

describe('lookUpFoundPapers — arXiv fails', () => {
  describe.each<[mirror: string, held: string[] | undefined]>([
    ['no mirror', undefined],
    ['a mirror that holds none of them', ['2401.00009']],
    ['a mirror that holds some of them', ['2401.00002']],
    ['a mirror that holds all of them', HITS],
  ])('with %s', (_mirror, held) => {
    it.each(OUTAGES)('keeps every hit on %s', async (_name, answer, detail) => {
      if (held) await seedMirror(held);
      mockFetch.mockImplementation((_request, init) => answer(init));
      const { elapsedMs, value } = await lookUp(HITS.map((id) => work(id)));

      const served = HITS.filter((id) => held?.includes(id));
      expect(value.papers.map((paper) => paper.id)).toEqual(served.map((id) => `${id}v1`));
      expect(value.from_mirror?.ids ?? []).toEqual(served.map((id) => `${id}v1`));
      expect(value.not_found).toEqual(
        HITS.filter((id) => !served.includes(id)).map((id) => ({
          id,
          reason: 'live_lookup_failed',
          title: `OpenAlex title of ${id}`,
          detail: expect.stringContaining(detail),
        })),
      );
      for (const miss of value.not_found) {
        expect(miss.detail).toContain('same call made again may serve it');
        expect(miss.detail?.includes('local mirror')).toBe(held !== undefined);
      }
      expect(elapsedMs).toBeLessThan(20_000);
    });
  });

  it('keeps every hit when the deadline passes while the lookup waits its turn', async () => {
    mockFetch.mockImplementation((_request, init) => hang(init));
    // Four lookups ahead of this one hold the queue for 72 s.
    const others = Array.from({ length: 4 }, () => lookUp([work('2401.00009')]));
    const { elapsedMs, value } = await lookUp(HITS.map((id) => work(id)));
    expect(value.papers).toEqual([]);
    expect(value.not_found.map(({ id, reason }) => [id, reason])).toEqual(
      HITS.map((id) => [id, 'live_lookup_failed']),
    );
    expect(value.not_found[0]?.detail).toBe(
      'The arXiv lookup for this ID failed: Test call timed out after 50000ms; its arXiv API lookup had not finished. The same call made again may serve it.',
    );
    expect(elapsedMs).toBeLessThan(55_000);
    await Promise.all(others);
  });

  it('still reads the mirror when no time is left for arXiv', async () => {
    await seedMirror(['2401.00002']);
    const deadline = startDeadline('Test call', {}, 1);
    await vi.advanceTimersByTimeAsync(10);
    const { value } = await settle(
      lookUpFoundPapers(
        HITS.map((id) => work(id)),
        createMockContext(),
        deadline,
      ),
    );
    expect(value.papers.map((paper) => paper.id)).toEqual(['2401.00002v1']);
    expect(value.not_found.map(({ id, reason }) => [id, reason])).toEqual([
      ['2401.00001', 'live_lookup_failed'],
      ['2401.00003', 'live_lookup_failed'],
    ]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('names a hit the mirror lacks when live lookups are turned off', async () => {
    await seedMirror(['2401.00002']);
    config.mirrorFallbackLive = false;
    const { value } = await lookUp(HITS.map((id) => work(id)));
    expect(value.papers.map((paper) => paper.id)).toEqual(['2401.00002v1']);
    expect(value.not_found.map(({ id, reason, title }) => [id, reason, title])).toEqual([
      ['2401.00001', 'not_in_mirror', 'OpenAlex title of 2401.00001'],
      ['2401.00003', 'not_in_mirror', 'OpenAlex title of 2401.00003'],
    ]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([undefined, ['2401.00002']])(
    'fails a call its caller cancelled, with the mirror holding %j',
    async (held) => {
      if (held) await seedMirror(held);
      const controller = new AbortController();
      const reason = new DOMException('The client cancelled the call.', 'AbortError');
      mockFetch.mockImplementation(async () => {
        controller.abort(reason);
        return http(503);
      });
      await expect(
        lookUp(
          HITS.map((id) => work(id)),
          { signal: controller.signal },
        ),
      ).rejects.toBe(reason);
    },
  );
});
