/**
 * @fileoverview Tests for arxiv_search_full_text (#163), over the real query rules, OpenAlex client,
 * and `ArxivService` with only `fetch` stubbed. The query rules, the paging arithmetic, the client's
 * failures, and the lookup of the papers found are tabled in `tests/services/openalex/`; here is
 * what a caller of the tool sees on both output surfaces.
 * @module mcp-server/tools/definitions/arxiv-search-full-text.test
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arxivSearchFullText } from '@/mcp-server/tools/definitions/arxiv-search-full-text.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import { MirrorStore, resetStore } from '@/services/arxiv/mirror/store.js';
import type { OpenAlexWork } from '@/services/openalex/openalex-client.js';
import { COMMONMARK_PRESETS, readCommonMarkText } from '../../../helpers/commonmark-text.js';
import { fakeTimeoutSignals } from '../../../helpers/fake-timeout-signals.js';
import { arxivIdList, openAlexPage, openAlexWork } from '../../../helpers/found-papers-upstream.js';
import { recordMetrics } from '../../../helpers/recorded-metrics.js';

const config = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

type Answer = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** Answer OpenAlex and arXiv; arXiv has every paper unless told otherwise. */
function serve(openAlex: Answer, arxiv: Answer = (url) => arxivIdList(url)): void {
  mockFetch.mockImplementation(async (request, init) => {
    const url = new URL(request);
    if (url.hostname === 'api.openalex.org') return openAlex(url, init);
    if (url.hostname === 'export.arxiv.org') return arxiv(url, init);
    throw new Error(`Unmocked request: ${request}`);
  });
}

/** A list of `total` works, papers 2401.00001 on; the works are made for the page asked for. */
const listOf =
  (total: number, change: (works: OpenAlexWork[]) => OpenAlexWork[] = (works) => works): Answer =>
  (url) => {
    const works = Array.from({ length: Math.min(total, 10_000) }, (_, i) =>
      openAlexWork(`2401.${String(i + 1).padStart(5, '0')}`),
    );
    return openAlexPage(url, change(works), { count: total });
  };

beforeEach(() => {
  Object.assign(config, {
    apiBaseUrl: 'https://export.arxiv.org/api',
    openalexBaseUrl: 'https://api.openalex.org',
    openalexApiKey: undefined,
    requestDelayMs: 0,
    apiTimeoutMs: 15_000,
    readTimeoutMs: 50_000,
    mirrorEnabled: false,
    clampLimits: true,
  });
  mockFetch.mockReset();
  initArxivService();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Output {
  cap?: number;
  effectiveQuery: string;
  not_found?: { detail?: string; id: string; reason: string; title?: string }[];
  notice?: string;
  pageStart: number;
  papers: { id: string; shared_with?: string[]; title: string }[];
  shown?: number;
  totalFound: number;
  totalFoundIsLowerBound?: true;
  truncated?: boolean;
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((block) => block.text ?? '').join('\n');

/** The output of a call that must have succeeded, and the text a `content[]` client reads. */
async function search(input: { max_results?: number; query: string; start?: number }) {
  const result = await runToolContract(arxivSearchFullText, input);
  const text = textOf(result);
  expect(result.isError, text).not.toBe(true);
  return { output: result.structuredContent as unknown as Output, text };
}

/** The error of a call that must have failed, and its text. */
async function failure(input: Record<string, unknown>) {
  const result = await runToolContract(arxivSearchFullText, input as never);
  const text = textOf(result);
  expect(result.isError, text).toBe(true);
  const { error } = result.structuredContent as {
    error: { code: number; data: Record<string, unknown>; message: string };
  };
  return { error, text: readCommonMarkText(text) };
}

/** The OpenAlex requests sent, decoded. */
const searches = () =>
  mockFetch.mock.calls
    .map(([request]) => new URL(request))
    .filter((url) => url.hostname === 'api.openalex.org')
    .map((url) => Object.fromEntries(url.searchParams));

const PAGES = JSON.parse(
  readFileSync(new URL('../../../fixtures/openalex/works-pages.json', import.meta.url), 'utf8'),
) as Record<string, { meta: { count: number; notice: string }; results: OpenAlexWork[] }>;

describe('arxiv_search_full_text — a search', () => {
  it('returns arXiv’s metadata in OpenAlex’s order, with OpenAlex’s total', async () => {
    const page = PAGES['"ModelNet40-C"'];
    serve(() => Response.json(page));
    const { output, text } = await search({ query: '"ModelNet40-C"', max_results: 3 });

    expect(searches()).toEqual([
      {
        filter: 'locations.source.id:S4306400194',
        'search.exact': '"ModelNet40-C"',
        select: 'id,title,ids,locations',
        per_page: '3',
        page: '1',
        corpus: 'all',
      },
    ]);
    const ids = page?.results.map((work) => work.ids?.arxiv?.replace('https://arxiv.org/abs/', ''));
    expect(ids?.[0]).toBe('2201.12296');
    expect(output.papers.map((paper) => paper.id)).toEqual(ids?.map((id) => `${id}v2`));
    expect(output.papers[0]?.title).toBe('arXiv title of 2201.12296');
    expect(output).toMatchObject({
      effectiveQuery: '"ModelNet40-C"',
      totalFound: 74,
      pageStart: 0,
      truncated: true,
      shown: 3,
      cap: 3,
      notice: '74 matching papers. Continue with start=3.',
    });
    expect(output).not.toHaveProperty('not_found');

    for (const id of ids ?? []) expect(text).toContain(`arXiv:${id}v2`);
    expect(text).toContain('**Query:** `"ModelNet40-C"`');
    expect(text).toContain('**Total Found:** 74');
    expect(text).toContain('Continue with start=3.');
    // OpenAlex's answer tells whoever reads it to sign up for a key.
    expect(page?.meta.notice).toContain('api-keys');
    expect(text + JSON.stringify(output)).not.toContain('api-keys');
  });

  it('sends the query as rewritten and shows it', async () => {
    serve(listOf(1));
    const { output, text } = await search({ query: 'healpy,type:book ANDNOT ModelNet40-C' });
    expect(searches()[0]).toMatchObject({
      filter: 'locations.source.id:S4306400194',
      'search.exact': '"healpy,type:book" NOT "ModelNet40-C"',
    });
    expect(output.effectiveQuery).toBe('"healpy,type:book" NOT "ModelNet40-C"');
    expect(text).toContain('**Query:** `"healpy,type:book" NOT "ModelNet40-C"`');
    expect(output).not.toHaveProperty('notice');
  });

  it.each([
    [
      'C++ .NET compilers?',
      'OpenAlex ignores symbols, so it searched `C++` as `C`, `.NET` as `NET`. Add a word that sets the topic apart.',
    ],
    [
      'compilers?',
      'A ? at the end of a one-word query stands for one more character, so `compilers?` did not match the word itself. Drop the ? unless you meant a wildcard.',
    ],
    [
      'healpy -astropy or numpy',
      'OpenAlex searched `-astropy`, `or` as words a paper must hold. Its only operators are AND, OR, and NOT, in upper case.',
    ],
  ])('says what in %s was not searched as it looks', async (query, notice) => {
    serve(listOf(1));
    const { output, text } = await search({ query });
    expect(output.effectiveQuery).toBe(query);
    expect(output.notice).toBe(notice);
    expect(text).toContain(notice);
  });

  it('gives one row to a paper on two works, and counts what it left out', async () => {
    serve(
      listOf(5, ([first, second, third, fourth]) => [
        { ...openAlexWork('2401.00001', { also: ['2401.77777'] }) },
        { ...first },
        { ...second },
        { ...third, ids: null, locations: [] },
        { ...fourth, ids: { arxiv: null }, locations: null },
      ]),
    );
    const { output, text } = await search({ query: 'healpy' });
    expect(output.papers).toMatchObject([
      { id: '2401.00001v2', shared_with: ['2401.77777'] },
      { id: '2401.00002v2' },
    ]);
    expect(output.notice).toBe(
      'Left out 2 papers that OpenAlex gives no readable arXiv ID for. Left out 1 repeat of a paper already on this page.',
    );
    expect(text).toContain('Same OpenAlex record as: arXiv:2401.77777');
  });
});

describe('arxiv_search_full_text — paging', () => {
  it('advances by papers read, those arXiv lacks included', async () => {
    serve(listOf(74), (url) => arxivIdList(url, ['2401.00012', '2401.00013']));
    const { output, text } = await search({ query: 'healpy', start: 10, max_results: 5 });
    expect(output.papers.map((paper) => paper.id)).toEqual([
      '2401.00011v2',
      '2401.00014v2',
      '2401.00015v2',
    ]);
    expect(output.not_found).toEqual([
      { id: '2401.00012', reason: 'not_in_arxiv', title: 'OpenAlex title of 2401.00012' },
      { id: '2401.00013', reason: 'not_in_arxiv', title: 'OpenAlex title of 2401.00013' },
    ]);
    expect(output).toMatchObject({ pageStart: 10, shown: 5, cap: 5 });
    expect(output.notice).toBe('74 matching papers. Continue with start=15.');
    expect(text).toContain('- arXiv:2401.00012 (not_in_arxiv): `OpenAlex title of 2401.00012`');
  });

  it('sends one OpenAlex request from an unaligned start', async () => {
    serve(listOf(500));
    const { output } = await search({ query: 'healpy', start: 37, max_results: 50 });
    expect(searches()).toHaveLength(1);
    expect(output.papers[0]?.id).toBe('2401.00038v2');
    expect(output.papers).toHaveLength(50);
  });

  it('says nothing of a next page on the last one', async () => {
    serve(listOf(12));
    const { output } = await search({ query: 'healpy', start: 10 });
    expect(output.papers).toHaveLength(2);
    expect(output).toMatchObject({ totalFound: 12, pageStart: 10 });
    for (const key of ['truncated', 'shown', 'cap', 'notice'])
      expect(output).not.toHaveProperty(key);
  });

  it('names the last offset for a start past the end', async () => {
    serve(listOf(1));
    const { output, text } = await search({ query: 'healpy', start: 1 });
    expect(output).toMatchObject({ papers: [], totalFound: 1 });
    expect(output.notice).toBe(
      'start 1 is past the last of 1 matching paper; the last is at start=0.',
    );
    expect(text).toContain(output.notice);
    // Nothing was found, so arXiv is not asked.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('says how to reach the matches past the 10,000 OpenAlex serves', async () => {
    serve(listOf(30_407));
    const early = await search({ query: 'healpy', max_results: 1 });
    expect(early.output.notice).toBe(
      '30407 matching papers, of which OpenAlex serves the first 10000. Continue with start=1. To reach the rest, narrow the query with another word or a longer phrase.',
    );
    const last = await search({ query: 'healpy', start: 9990, max_results: 25 });
    expect(last.output).toMatchObject({ truncated: true, shown: 10, cap: 10 });
    expect(last.output.notice).not.toContain('start=');
    expect(last.output.notice).toContain('narrow the query');
  });

  it('serves a max_results over 100 at 100 and counts the call', async () => {
    const metrics = recordMetrics();
    try {
      serve(listOf(500));
      const { output } = await search({ query: 'healpy', max_results: 250 });
      expect(output.papers).toHaveLength(100);
      expect(output).toMatchObject({ shown: 100, cap: 100 });
      expect(output.notice).toContain('start=100');
      expect(metrics.adds('arxiv.full_text.max_results_clamped')).toHaveLength(1);
    } finally {
      metrics.restore();
    }
  });

  it('refuses a max_results over 100 with ARXIV_CLAMP_LIMITS off, and advertises the limit', async () => {
    const advertised = () =>
      (
        arxivSearchFullText.input['~standard'].jsonSchema.input({
          target: 'draft-2020-12',
        }) as { properties: { max_results: Record<string, unknown> } }
      ).properties.max_results;
    expect(advertised()).toMatchObject({ type: 'integer', minimum: 1, default: 10 });
    expect(advertised()).not.toHaveProperty('maximum');
    config.clampLimits = false;
    expect(advertised()).toMatchObject({ type: 'integer', maximum: 100 });
    const { error } = await failure({ query: 'healpy', max_results: 101 });
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('arxiv_search_full_text — nothing, or not everything', () => {
  it('says how to widen a search that matched nothing', async () => {
    serve(listOf(0));
    const { output, text } = await search({ query: 'zzqx healpy' });
    expect(output).toMatchObject({ papers: [], totalFound: 0 });
    expect(output.notice).toMatch(/^No paper matches\. .*fewer words.*arxiv_search_papers/);
    expect(text).toContain('No paper matches.');
  });

  it('says so when OpenAlex counts matches and sends none', async () => {
    serve((url) => openAlexPage(url, [], { count: 57 }));
    const { output, text } = await search({ query: 'healpy', start: 10 });
    expect(output).toMatchObject({ papers: [], totalFound: 57 });
    expect(output.notice).toBe(
      'OpenAlex counts 57 matching papers and sent none of them for this page. The same call made again may return them.',
    );
    expect(text).toContain(output.notice);
  });

  it('marks the total a floor when OpenAlex ran out of time', async () => {
    serve((url) => openAlexPage(url, [openAlexWork('2401.00001')], { count: 1, timed_out: true }));
    const { output, text } = await search({ query: 'healpy' });
    expect(output).toMatchObject({ totalFound: 1, totalFoundIsLowerBound: true });
    expect(output.notice).toContain('OpenAlex ran out of time');
    expect(text).toContain('**Total Found Is Lower Bound:** true');

    serve((url) => openAlexPage(url, [], { count: 0, timed_out: true }));
    const empty = await search({ query: 'healpy' });
    expect(empty.output.notice).toContain('OpenAlex ran out of time');
    expect(empty.output.notice).not.toContain('No paper matches');
  });

  it('calls no start past the end of a list OpenAlex did not finish counting (#172)', async () => {
    serve((url) => openAlexPage(url, [], { count: 10, timed_out: true }));
    const { output, text } = await search({ query: 'healpy', start: 50 });
    expect(output).toMatchObject({ papers: [], totalFound: 10, totalFoundIsLowerBound: true });
    expect(output.notice).toBe(
      'OpenAlex ran out of time on this list, so papers may be missing from this page and from the total. The same call made again may finish.',
    );
    expect(text).toContain(output.notice);
  });

  it('shows the title of a record that is another work, on both surfaces (#168)', async () => {
    const title = 'Deep Learning in *Medical* Image Analysis';
    serve((url) => openAlexPage(url, [openAlexWork('1812.11560', { title })]));
    const { output, text } = await search({ query: 'healpy' });
    expect(output.papers[0]).toMatchObject({
      title: 'arXiv title of 1812.11560',
      openalex_title: title,
    });
    expect(readCommonMarkText(text)).toContain(`Title in OpenAlex: ⟨code_inline:${title}⟩`);
  });

  it('asks OpenAlex for nothing about pulled papers, which its search leaves out (#167)', async () => {
    serve(listOf(1));
    await search({ query: 'healpy' });
    const { searchParams } = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(Object.fromEntries(searchParams)).toEqual({
      filter: 'locations.source.id:S4306400194',
      'search.exact': 'healpy',
      select: 'id,title,ids,locations',
      per_page: '10',
      page: '1',
      corpus: 'all',
    });
  });

  it('keeps every match on both surfaces when arXiv throttles', async () => {
    const title = 'Bounds on $f_{NL}$ *and* <b>`more`</b> \\alpha';
    serve(
      (url) =>
        openAlexPage(url, [openAlexWork('2401.00001', { title }), openAlexWork('2401.00002')]),
      () => new Response('Rate exceeded.', { headers: { 'content-type': 'text/plain' } }),
    );
    const { output, text } = await search({ query: 'healpy' });
    expect(output.papers).toEqual([]);
    expect(output.not_found).toMatchObject([
      { id: '2401.00001', reason: 'live_lookup_failed', title },
      { id: '2401.00002', reason: 'live_lookup_failed' },
    ]);
    expect(output.notice).toBe(
      'No metadata came back for the 2 papers on this page; not_found lists each with its title and the reason. For the ones marked live_lookup_failed, pass their ids to arxiv_get_metadata in a minute, or after the wait detail names: this call made again would spend OpenAlex budget.',
    );
    for (const preset of COMMONMARK_PRESETS) {
      const read = readCommonMarkText(text, preset);
      expect(read).toContain(title);
      for (const miss of output.not_found ?? []) {
        expect(read).toContain(`arXiv:${miss.id} (live_lookup_failed)`);
        expect(read).toContain(miss.detail);
      }
    }
  });
});

describe('arxiv_search_full_text — papers the mirror served', () => {
  it('names them and the harvest on both surfaces', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arxiv-full-text-test-'));
    try {
      Object.assign(config, {
        mirrorEnabled: true,
        mirrorFallbackLive: true,
        mirrorPath: join(dir, 'mirror.db'),
      });
      const store = await MirrorStore.open(join(dir, 'mirror.db'));
      store.applyBatch(
        [
          {
            paper_id: '2401.00002',
            identifier: 'oai:arXiv.org:2401.00002',
            datestamp: '2024-02-01',
            title: 'Mirror title',
            authors: 'A',
            abstract: 's',
            categories: 'cs.LG',
            versions: [{ version: 'v1', date: 'Mon, 01 Jan 2024 00:00:00 GMT' }],
          },
        ],
        [],
      );
      store.writeHarvestState({ status: 'complete', completed_at: '2024-02-02T00:00:00.000Z' });
      store.close();
      serve(listOf(2));
      const { output, text } = await search({ query: 'healpy' });
      expect(output.papers.map((paper) => paper.id)).toEqual(['2401.00001v2', '2401.00002v1']);
      expect(output).toMatchObject({
        mirror_ids: ['2401.00002v1'],
        mirror_harvested_at: '2024-02-02T00:00:00.000Z',
      });
      expect(readCommonMarkText(text)).toContain(
        'From the local mirror, whose last harvest completed 2024-02-02T00:00:00.000Z: 2401.00002v1. Any other paper came from arXiv.',
      );
    } finally {
      resetStore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('arxiv_search_full_text — failures', () => {
  it('refuses a query it cannot send, without a request', async () => {
    const { error, text } = await failure({ query: 'healpy AND cat:astro-ph.CO' });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_query' },
    });
    expect(text).toContain("'cat:' is an arXiv field prefix");
    expect(text).toContain('arxiv_search_papers');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('passes on what OpenAlex says of a query it refused', async () => {
    const message =
      'A * wildcard needs at least 3 leading characters: "he*". Add characters before the *, e.g. abc*.';
    serve(() =>
      Response.json({ error: 'Invalid query parameters error.', message }, { status: 400 }),
    );
    const { error, text } = await failure({ query: 'he*' });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_query' },
    });
    expect(text).toContain(message);
  });

  it.each([
    [
      429,
      'daily_budget',
      'openalex_budget_spent',
      JsonRpcErrorCode.RateLimited,
      'OPENALEX_API_KEY',
    ],
    [401, undefined, 'openalex_key_rejected', JsonRpcErrorCode.ServiceUnavailable, 'operator'],
  ])('fails typed on HTTP %i %s', async (status, reason, expected, code, says) => {
    const signUp = 'Get a free key: POST https://api.openalex.org/api-keys with your email';
    serve(() =>
      Response.json({ message: signUp, reason }, { status, headers: { 'retry-after': '3600' } }),
    );
    const { error, text } = await failure({ query: 'healpy' });
    expect(error).toMatchObject({ code, data: { reason: expected, retryAfter: 3600 } });
    expect(text).toContain(says);
    expect(text + JSON.stringify(error)).not.toContain('api-keys');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('says nothing of a key to set when the budget spent is a key’s own', async () => {
    config.openalexApiKey = 'k';
    serve(() => Response.json({ reason: 'daily_budget' }, { status: 429 }));
    const { text } = await failure({ query: 'healpy' });
    expect(text).toContain("The daily OpenAlex budget of this server's API key is spent");
    expect(text).not.toContain('OPENALEX_API_KEY');
  });

  it('says to narrow a query OpenAlex had no time for', async () => {
    serve(() => Response.json({ reason: 'query_timeout' }, { status: 504 }));
    const { error, text } = await failure({ query: 'healpy' });
    expect(error.message).toBe('OpenAlex ran out of time on a query too broad for it');
    expect(text).toContain('When the message says the query is too broad, narrow it');
  });

  it('keeps the matches when arXiv rejects the lookup', async () => {
    serve(listOf(2), () => new Response('Bad Request', { status: 400 }));
    const { output } = await search({ query: 'healpy' });
    expect(output.not_found).toMatchObject([
      { id: '2401.00001', reason: 'live_lookup_failed', title: 'OpenAlex title of 2401.00001' },
      { id: '2401.00002', reason: 'live_lookup_failed' },
    ]);
    expect(arxivSearchFullText.errors?.map(({ reason }) => reason)).not.toContain(
      'invalid_request',
    );
  });

  it.each([
    ['an empty query', { query: '  ' }],
    ['no query', {}],
    ['1,001 characters', { query: 'a'.repeat(1001) }],
    ['a control character', { query: 'heal\u0001py' }],
    ['a start OpenAlex does not serve', { query: 'healpy', start: 10_000 }],
    ['a negative start', { query: 'healpy', start: -1 }],
    ['a max_results of 0', { query: 'healpy', max_results: 0 }],
    ['a fractional max_results', { query: 'healpy', max_results: 2.5 }],
  ])('rejects %s before any request', async (_name, input) => {
    expect((await failure(input)).error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('arxiv_search_full_text — one deadline for OpenAlex and arXiv', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    fakeTimeoutSignals();
  });

  const hang: Answer = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });

  /** Move the fake clock until `work` settles; returns how long that took and what it gave. */
  async function timed<T>(work: Promise<T>): Promise<[elapsedMs: number, value: T]> {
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
    return [Date.now() - startedAt, await outcome];
  }

  it('returns the matches at the deadline when OpenAlex left arXiv too little time', async () => {
    // Two OpenAlex answers of 14 s and arXiv's queue leave the lookup unanswered at 20 s.
    config.readTimeoutMs = 20_000;
    let attempts = 0;
    serve(async (url) => {
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, attempts === 1 ? 14_000 : 1000));
      return attempts === 1 ? new Response('', { status: 503 }) : listOf(2)(url);
    }, hang);
    const [elapsedMs, { output }] = await timed(search({ query: 'healpy' }));
    expect(output.not_found?.map(({ id, reason }) => [id, reason])).toEqual([
      ['2401.00001', 'live_lookup_failed'],
      ['2401.00002', 'live_lookup_failed'],
    ]);
    expect(output.not_found?.[0]?.detail).toContain('timed out after 20000ms');
    expect(elapsedMs).toBeGreaterThanOrEqual(20_000);
    expect(elapsedMs).toBeLessThan(21_000);
  });

  it('fails when the time runs out before OpenAlex answers', async () => {
    config.readTimeoutMs = 10_000;
    serve(hang);
    const [elapsedMs, { error }] = await timed(failure({ query: 'healpy' }));
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message:
        'Searching the full text of arXiv papers timed out after 10000ms; the request to OpenAlex was still open.',
    });
    expect(elapsedMs).toBeLessThan(11_000);
  });
});
