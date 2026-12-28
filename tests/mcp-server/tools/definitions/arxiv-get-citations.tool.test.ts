/**
 * @fileoverview Tests for arxiv_get_citations (#164), over the real OpenAlex client and
 * `ArxivService` with only `fetch` stubbed. Which records are a paper is tabled in
 * `tests/services/openalex/citations.test.ts`, and paging, failures, and the lookup of the papers
 * found beside it and in the full-text tool's suite, which share them; here is what this tool adds.
 * @module mcp-server/tools/definitions/arxiv-get-citations.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arxivGetCitations } from '@/mcp-server/tools/definitions/arxiv-get-citations.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import type { OpenAlexWork } from '@/services/openalex/openalex-client.js';
import { readCommonMarkText } from '../../../helpers/commonmark-text.js';
import { arxivIdList, openAlexPage, openAlexWork } from '../../../helpers/found-papers-upstream.js';
import { recordMetrics } from '../../../helpers/recorded-metrics.js';

const config = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../fixtures/openalex/${name}`, import.meta.url), 'utf8'));
const DUPLICATES = fixture('duplicate-records.json') as Record<string, OpenAlexWork[]>;
const PAGES = fixture('works-pages.json') as Record<
  string,
  { meta: { count: number }; results: OpenAlexWork[] }
>;

const ON_ARXIV = ',locations.source.id:S4306400194';

/** What OpenAlex answers each filter with; a filter not named here is an empty list. */
type Lists = Record<string, OpenAlexWork[] | { meta: { count: number }; results: OpenAlexWork[] }>;

function serve(lists: Lists, arxiv: (url: URL) => Response = (url) => arxivIdList(url)): void {
  mockFetch.mockImplementation(async (request) => {
    const url = new URL(request);
    if (url.hostname === 'export.arxiv.org') return arxiv(url);
    if (url.hostname !== 'api.openalex.org') throw new Error(`Unmocked request: ${request}`);
    const list = lists[url.searchParams.get('filter') ?? ''] ?? [];
    return Array.isArray(list) ? openAlexPage(url, list) : Response.json(list);
  });
}

/** OpenAlex with one record for 2401.00001 and `cited` papers in each list it is asked for. */
const paperWith = (counts: OpenAlexWork, cited: OpenAlexWork[] = []): Lists => ({
  'arxiv:2401.00001': [openAlexWork('2401.00001', counts)],
  [`cites:W240100001${ON_ARXIV}`]: cited,
  [`cited_by:W240100001${ON_ARXIV}`]: cited,
});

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
    acceptDoiAndAr5ivIds: true,
  });
  mockFetch.mockReset();
  initArxivService();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Output {
  not_found?: Record<string, unknown>[];
  notice?: string;
  openalexTitle?: string;
  papers: {
    cited_by_count?: number;
    id: string;
    openalex_title?: string;
    pulled?: true;
    retracted?: true;
    shared_with?: string[];
  }[];
  totalFound: number;
  totalWorks: number;
}

interface Input {
  direction?: 'cited_by' | 'references';
  max_results?: number;
  paper_id: string;
  start?: number;
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((block) => block.text ?? '').join('\n');

async function list(input: Input) {
  const result = await runToolContract(arxivGetCitations, input);
  const text = textOf(result);
  expect(result.isError, text).not.toBe(true);
  return { output: result.structuredContent as unknown as Output, text };
}

async function failure(input: Record<string, unknown>) {
  const result = await runToolContract(arxivGetCitations, input as never);
  const text = textOf(result);
  expect(result.isError, text).toBe(true);
  const { error } = result.structuredContent as {
    error: { code: number; data: Record<string, unknown>; message: string };
  };
  return { error, text: readCommonMarkText(text) };
}

/** The filters OpenAlex was asked for, in order. */
const filters = () =>
  mockFetch.mock.calls
    .map(([request]) => new URL(request))
    .filter((url) => url.hostname === 'api.openalex.org')
    .map((url) => {
      expect(url.searchParams.get('corpus')).toBe('all');
      return url.searchParams.get('filter');
    });

describe('arxiv_get_citations — a list', () => {
  it('lists the arXiv papers citing 2112.00167, most cited first', async () => {
    serve({
      'arxiv:2112.00167': PAGES['arxiv:2112.00167'] ?? [],
      [`cites:W4312280868${ON_ARXIV}`]: PAGES['cites:W4312280868'] ?? [],
    });
    const { output, text } = await list({ paper_id: '2112.00167', max_results: 3 });

    expect(filters()).toEqual(['arxiv:2112.00167', `cites:W4312280868${ON_ARXIV}`]);
    const page = new URL(mockFetch.mock.calls[1]?.[0] ?? '');
    expect(Object.fromEntries(page.searchParams)).toMatchObject({
      sort: 'cited_by_count:desc',
      per_page: '3',
      page: '1',
    });
    expect(output.papers.map((paper) => [paper.id, paper.cited_by_count])).toEqual([
      ['2201.12288v2', 627],
      ['2206.02146v2', 449],
      ['2209.13929v2', 426],
    ]);
    expect(output).toMatchObject({
      totalFound: 135,
      totalWorks: 316,
      pageStart: 0,
      truncated: true,
      shown: 3,
      cap: 3,
      notice: '135 citing papers on arXiv. Continue with start=3.',
    });
    for (const paper of output.papers) {
      expect(text).toContain(`arXiv:${paper.id}`);
      expect(text).toContain(`Cited by (OpenAlex): ${paper.cited_by_count}`);
    }
    expect(text).toContain('**Total Found:** 135');
    expect(text).toContain('**Total Works:** 316');
  });

  it('lists the papers a paper cites', async () => {
    serve(
      paperWith({ cited_by_count: 4, referenced_works_count: 57 }, [
        openAlexWork('2301.00001', { cited_by_count: 9, also: ['2301.00002'] }),
        openAlexWork('2301.00003', { cited_by_count: 0 }),
      ]),
    );
    const { output, text } = await list({ paper_id: '2401.00001', direction: 'references' });
    expect(filters()).toEqual(['arxiv:2401.00001', `cited_by:W240100001${ON_ARXIV}`]);
    expect(output.papers).toMatchObject([
      { id: '2301.00001v2', cited_by_count: 9, shared_with: ['2301.00002'] },
      { id: '2301.00003v2', cited_by_count: 0 },
    ]);
    expect(output).toMatchObject({ totalFound: 2, totalWorks: 57 });
    expect(output).not.toHaveProperty('notice');
    expect(text).toContain('Cited by (OpenAlex): 0');
    expect(text).toContain('Same OpenAlex record as: arXiv:2301.00002');
  });

  it('counts the citations of both records of 1805.06188', async () => {
    serve({
      'arxiv:1805.06188': DUPLICATES['1805.06188'] ?? [],
      [`cites:W2953037471|W2900092951${ON_ARXIV}`]: [openAlexWork('2301.00001')],
      'cites:W2953037471|W2900092951': { meta: { count: 19 }, results: [] },
    });
    expect((await list({ paper_id: '1805.06188' })).output).toMatchObject({
      totalFound: 1,
      totalWorks: 19,
    });
  });

  it('counts only its own citations for 2604.05936, which shares its ID with another article', async () => {
    serve({
      'arxiv:2604.05936': DUPLICATES['2604.05936'] ?? [],
      [`cites:W7152036194${ON_ARXIV}`]: [openAlexWork('2605.00001')],
    });
    const { output } = await list({ paper_id: '2604.05936' });
    expect(output).toMatchObject({ totalFound: 1, totalWorks: 1 });
    expect(filters()).toEqual(['arxiv:2604.05936', `cites:W7152036194${ON_ARXIV}`]);
  });

  it('names a second record left out for its title', async () => {
    serve({
      'arxiv:2001.04511': DUPLICATES['2001.04511'] ?? [],
      [`cites:W4368366336${ON_ARXIV}`]: [openAlexWork('2301.00001')],
    });
    const { output, text } = await list({ paper_id: '2001.04511' });
    expect(output.notice).toBe(
      "OpenAlex has another record under this ID, `More stable stems`, left out here because its title differs. It can be this paper under another title, or somebody else's work.",
    );
    expect(text).toContain(output.notice);
    expect(arxivGetCitations.errors?.map(({ reason }) => reason)).not.toContain('invalid_request');
  });

  it('leaves the paper itself out of its list, where OpenAlex put its ID on a citing work', async () => {
    serve({
      'arxiv:2604.05936': DUPLICATES['2604.05936'] ?? [],
      [`cites:W7152036194${ON_ARXIV}`]: [
        openAlexWork('2604.05936', { cited_by_count: 204 }),
        openAlexWork('2605.00001', { cited_by_count: 3 }),
      ],
    });
    const { output, text } = await list({ paper_id: '2604.05936v1' });
    expect(output.papers.map((paper) => paper.id)).toEqual(['2605.00001v2']);
    expect(output).toMatchObject({ totalFound: 2 });
    expect(output.notice).toContain(
      'Left out 1 other work that OpenAlex lists under the ID of this paper.',
    );
    expect(text).toContain(output.notice);
  });

  it('says it left out another work under a listed paper’s ID, not a repeat of the paper', async () => {
    serve(
      paperWith({ cited_by_count: 2 }, [
        openAlexWork('1812.11560', { cited_by_count: 252, title: 'Proceedings', locations: [] }),
        openAlexWork('1812.11560', { cited_by_count: 1, title: 'arXiv title of 1812.11560' }),
      ]),
    );
    const { output, text } = await list({ paper_id: '2401.00001' });
    expect(output.papers).toMatchObject([{ id: '1812.11560v2', cited_by_count: 1 }]);
    expect(output.papers[0]).not.toHaveProperty('openalex_title');
    expect(output.notice).toBe(
      "Left out 1 record with another title that OpenAlex keeps under the ID of a paper on this page: that paper retitled, or somebody else's work.",
    );
    expect(text).toContain(output.notice);
  });

  it('keeps every listed paper, its citation count included, when arXiv fails', async () => {
    serve(
      paperWith({ cited_by_count: 2 }, [
        openAlexWork('2301.00001', { cited_by_count: 12 }),
        openAlexWork('2301.00002', { cited_by_count: 3, title: null }),
      ]),
      () => new Response('<html/>', { status: 403 }),
    );
    const { output, text } = await list({ paper_id: '2401.00001' });
    expect(output.papers).toEqual([]);
    expect(output.not_found).toMatchObject([
      {
        id: '2301.00001',
        title: 'OpenAlex title of 2301.00001',
        cited_by_count: 12,
        reason: 'live_lookup_failed',
      },
      { id: '2301.00002', cited_by_count: 3, reason: 'live_lookup_failed' },
    ]);
    expect(text).toContain(
      '- arXiv:2301.00001 (live_lookup_failed): `OpenAlex title of 2301.00001` | Cited by (OpenAlex): 12 | ',
    );
    expect(text).toContain('- arXiv:2301.00002 (live_lookup_failed): Cited by (OpenAlex): 3 | ');
  });

  it('lists the pulled paper citing 2404.04665, and says what OpenAlex marks it as (#167)', async () => {
    serve({
      'arxiv:2404.04665': [openAlexWork('2404.04665', { cited_by_count: 1 })],
      [`cites:W240404665${ON_ARXIV}`]: [
        openAlexWork('2602.18047', { cited_by_count: 0, is_pulled: true, is_retracted: false }),
      ],
    });
    const { output, text } = await list({ paper_id: '2404.04665' });
    expect(output).toMatchObject({ totalFound: 1, totalWorks: 1 });
    expect(output.papers).toMatchObject([{ id: '2602.18047v2', pulled: true }]);
    expect(output.papers[0]).not.toHaveProperty('retracted');
    expect(output).not.toHaveProperty('notice');
    expect(text).toContain('Pulled, according to OpenAlex (withdrawn, retracted, or removed)');
    expect(text).not.toContain('Retracted, according to OpenAlex');
  });

  it('marks a retracted paper with no arXiv metadata, and nothing on an ordinary one (#167)', async () => {
    serve(
      paperWith({ cited_by_count: 2 }, [
        openAlexWork('2301.00001', { is_pulled: true, is_retracted: true }),
        openAlexWork('2301.00002', { is_pulled: false, is_retracted: false }),
      ]),
      (url) => arxivIdList(url, ['2301.00001']),
    );
    const { output, text } = await list({ paper_id: '2401.00001' });
    expect(output.not_found).toMatchObject([
      { id: '2301.00001', reason: 'not_in_arxiv', pulled: true, retracted: true },
    ]);
    expect(output.papers[0]).toMatchObject({ id: '2301.00002v2' });
    for (const key of ['pulled', 'retracted']) expect(output.papers[0]).not.toHaveProperty(key);
    expect(readCommonMarkText(text)).toContain(
      '| Pulled, according to OpenAlex (withdrawn, retracted, or removed) | Retracted, according to OpenAlex',
    );
    expect(text.match(/according to OpenAlex/g)).toHaveLength(2);
  });

  it('says in no text that arXiv withdrew what OpenAlex calls pulled (#167)', () => {
    const { description, enrichment, output } = arxivGetCitations;
    const advertised = JSON.stringify([
      description,
      z.toJSONSchema(output),
      z.toJSONSchema(z.object(enrichment)),
    ]);
    expect(advertised).toContain('pulled');
    expect(advertised).not.toMatch(/arXiv (withdrew|retracted|removed)|withdrawn (by|from) arXiv/i);
  });

  it('names the record its list is about, which for 1403.8001 is another paper (#168)', async () => {
    const title =
      'Volume dependence of excitonic *fine* structure splitting in geometrically similar quantum dots';
    serve({
      'arxiv:1403.8001': [openAlexWork('1403.8001', { cited_by_count: 1, title })],
      [`cites:W14038001${ON_ARXIV}`]: [
        openAlexWork('1812.11560', { cited_by_count: 251, title: 'Deep Learning in Medicine' }),
        openAlexWork('2301.00001', { title: 'arXiv title of 2301.00001' }),
      ],
    });
    const { output, text } = await list({ paper_id: '1403.8001' });
    expect(output.openalexTitle).toBe(title);
    expect(output.papers).toMatchObject([
      {
        id: '1812.11560v2',
        title: 'arXiv title of 1812.11560',
        openalex_title: 'Deep Learning in Medicine',
        cited_by_count: 251,
      },
      { id: '2301.00001v2' },
    ]);
    expect(output.papers[1]).not.toHaveProperty('openalex_title');
    const read = readCommonMarkText(text);
    expect(read).toContain(`⟨strong⟩OpenAlex Record:⟨/strong⟩ ⟨code_inline:${title}⟩`);
    expect(read).toContain('Title in OpenAlex: ⟨code_inline:Deep Learning in Medicine⟩');
    expect(read.match(/Title in OpenAlex/g)).toHaveLength(1);
  });

  it('serves a max_results over 100 at 100 and counts the call', async () => {
    const metrics = recordMetrics();
    try {
      const works = Array.from({ length: 120 }, (_, i) =>
        openAlexWork(`2301.${String(i + 1).padStart(5, '0')}`),
      );
      serve(paperWith({ cited_by_count: 120 }, works));
      const { output } = await list({ paper_id: '2401.00001', max_results: 1000 });
      expect(output.papers).toHaveLength(100);
      expect(output.notice).toBe('120 citing papers on arXiv. Continue with start=100.');
      expect(metrics.adds('arxiv.citations.max_results_clamped')).toHaveLength(1);
    } finally {
      metrics.restore();
    }
  });
});

describe('arxiv_get_citations — an empty list', () => {
  it.each([
    [
      'no recorded citation',
      { direction: 'cited_by' },
      { cited_by_count: 0, referenced_works_count: 5 },
      'OpenAlex records no citations of this paper. It misses some, so the paper may still have been cited.',
    ],
    [
      'no linked reference',
      { direction: 'references' },
      { cited_by_count: 5, referenced_works_count: 0 },
      'OpenAlex has linked none of the references of this paper. Its bibliography can still list some: read it with arxiv_read_paper.',
    ],
    [
      'citing works that are not on arXiv',
      { direction: 'cited_by' },
      { cited_by_count: 1 },
      'OpenAlex records 1 citing work and does not list it as on arXiv.',
    ],
    [
      'references that are not on arXiv',
      { direction: 'references' },
      { referenced_works_count: 31 },
      'OpenAlex records 31 cited works and lists none of them as on arXiv.',
    ],
  ] as const)('says so of %s', async (_name, input, counts, notice) => {
    serve(paperWith(counts));
    const { output, text } = await list({ paper_id: '2401.00001', ...input });
    expect(output.papers).toEqual([]);
    expect(output.notice).toBe(notice);
    expect(text).toContain(notice);
  });

  it('names the last offset for a start past the end', async () => {
    serve(
      paperWith({ cited_by_count: 9 }, [openAlexWork('2301.00001'), openAlexWork('2301.00002')]),
    );
    const { output } = await list({ paper_id: '2401.00001', start: 40 });
    expect(output).toMatchObject({ papers: [], totalFound: 2, totalWorks: 9 });
    expect(output.notice).toBe(
      'start 40 is past the last of 2 citing papers on arXiv; the last is at start=1.',
    );
  });
});

describe('arxiv_get_citations — paper_id', () => {
  it.each([
    '2401.00001',
    '2401.00001v2',
    'arXiv:2401.00001v3 [cs.CL] 1 Jan 2024',
    'https://arxiv.org/abs/2401.00001',
    'https://arxiv.org/pdf/2401.00001v2.pdf',
    '10.48550/arXiv.2401.00001',
    'https://doi.org/10.48550/arXiv.2401.00001',
    'https://ar5iv.org/abs/2401.00001',
  ])('reads %s as the paper', async (paper_id) => {
    serve(paperWith({ cited_by_count: 1 }, [openAlexWork('2301.00001')]));
    expect((await list({ paper_id })).output.papers.map((paper) => paper.id)).toEqual([
      '2301.00001v2',
    ]);
    expect(filters()[0]).toBe('arxiv:2401.00001');
  });

  it('asks for a pre-2007 paper by its ID, slash included', async () => {
    serve({ 'arxiv:hep-th/9711200': [openAlexWork('hep-th/9711200', { cited_by_count: 0 })] });
    await list({ paper_id: 'HEP-TH/9711200v2' });
    expect(filters()).toEqual(['arxiv:hep-th/9711200', `cites:W9711200${ON_ARXIV}`]);
  });

  it.each(['arxiv_id', 'id'])('reads %s as paper_id', async (key) => {
    serve(paperWith({ cited_by_count: 0 }));
    const result = await runToolContract(arxivGetCitations, { [key]: '2401.00001' } as never);
    expect(result.isError, textOf(result)).not.toBe(true);
  });

  it.each(['Attention Is All You Need', '2400.00001', '10.1038/nature12373'])(
    'fails invalid_id for %s, before any request',
    async (paper_id) => {
      const { error, text } = await failure({ paper_id });
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_id' },
      });
      expect(text).toContain('arxiv_search_papers');
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('fails not_in_openalex without saying the paper does not exist', async () => {
    serve({});
    const { error, text } = await failure({ paper_id: '2401.99999v1' });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message:
        "OpenAlex has no record of arXiv paper '2401.99999', so its citations are unknown. The paper may still exist.",
      data: { reason: 'not_in_openalex', paperId: '2401.99999' },
    });
    expect(text).toContain('arxiv_get_metadata');
    expect(filters()).toEqual(['arxiv:2401.99999']);
  });

  it('does not take a lookup OpenAlex cut short for a paper it lacks', async () => {
    serve({
      'arxiv:2401.00001': { meta: { count: 0, timed_out: true }, results: [] } as never,
    });
    const { error } = await failure({ paper_id: '2401.00001' });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message:
        "OpenAlex ran out of time before it found a record of arXiv paper '2401.00001', so it may have one.",
      data: { reason: 'openalex_unavailable', paperId: '2401.00001' },
    });
  });

  it('fails typed when OpenAlex is down, never as an empty list', async () => {
    mockFetch.mockImplementation(async () => new Response('', { status: 504 }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const outcome = failure({ paper_id: '2401.00001' });
      await vi.runAllTimersAsync();
      expect((await outcome).error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'openalex_unavailable' },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
