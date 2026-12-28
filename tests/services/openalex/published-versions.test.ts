/**
 * @fileoverview Tests for published versions (#165): which papers get an entry,
 * what an entry says, and `arxiv_get_metadata` with `include_published_version`
 * end to end. The tool, the real `ArxivService`, and the real OpenAlex client run
 * over a stubbed `fetch`, so the request, its failures, the time a finished arXiv
 * answer waits, and both output surfaces are the shipped ones. OpenAlex's works
 * are captured (`tests/fixtures/openalex/published-versions.json`).
 * @module services/openalex/published-versions.test
 */

import { readFileSync } from 'node:fs';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arxivGetMetadata } from '@/mcp-server/tools/definitions/arxiv-get-metadata.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import type { PaperLookupResult, PublishedVersion } from '@/services/arxiv/types.js';
import { type OpenAlexWork, WorksPageSchema } from '@/services/openalex/openalex-client.js';
import { publishedVersionsOf } from '@/services/openalex/published-versions.js';
import { COMMONMARK_PRESETS, readCommonMarkText } from '../../helpers/commonmark-text.js';
import { fakeTimeoutSignals } from '../../helpers/fake-timeout-signals.js';

const config = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  Object.assign(config, {
    apiBaseUrl: 'https://export.arxiv.org/api',
    requestDelayMs: 0,
    contentTimeoutMs: 30_000,
    apiTimeoutMs: 15_000,
    readTimeoutMs: 50_000,
    openalexBaseUrl: 'https://api.openalex.org',
    mirrorEnabled: false,
    mirrorPath: '',
    mirrorFallbackLive: true,
    mirrorRecentDaysLive: 0,
    mirrorOaiBaseUrl: 'https://oaipmh.arxiv.org/oai',
    acceptDoiAndAr5ivIds: true,
    clampLimits: true,
  });
  mockFetch.mockReset();
  initArxivService();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Both hosts
// ---------------------------------------------------------------------------

const CAPTURED = WorksPageSchema.parse(
  JSON.parse(
    readFileSync(
      new URL('../../fixtures/openalex/published-versions.json', import.meta.url),
      'utf8',
    ),
  ),
).results;

type Answer = (signal: AbortSignal | null | undefined) => Promise<Response> | Response;

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  });

const worksPage = (works: unknown[]) => json({ meta: { count: works.length }, results: works });

/** Never answers, and fails with its signal's reason. */
const hang: Answer = (signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });

/** Papers arXiv does not have; it has every other ID at version 2 or below. */
const NOT_ON_ARXIV = new Set(['2401.99999']);

/** arXiv's `id_list` answer. It fails whole on `hep-th/9711200v1`, as the live API does (#53). */
function answerIdList(ids: string[]): Response {
  const atom = { headers: { 'content-type': 'application/atom+xml' } };
  if (ids.includes('hep-th/9711200v1')) return new Response('<feed/>', { ...atom, status: 500 });
  const entries = ids.flatMap((id) => {
    const [, paper = '', version = '2'] = /^(.*?)(?:v(\d+))?$/.exec(id) ?? [];
    if (NOT_ON_ARXIV.has(paper) || Number(version) > 2) return [];
    // arXiv's own DOI for 1911.03881, which is not the one OpenAlex has.
    const doi = paper === '1911.03881' ? '<arxiv:doi>10.2140/paa.2020.2.57</arxiv:doi>' : '';
    return `<entry><id>http://arxiv.org/abs/${paper}v${version}</id><title>arXiv title of ${paper}</title>
      <summary>s</summary><author><name>A</name></author>${doi}
      <published>2020-01-01T00:00:00Z</published><updated>2020-01-01T00:00:00Z</updated></entry>`;
  });
  return new Response(`<feed><title>arXiv Query</title>${entries.join('')}</feed>`, atom);
}

/** An `arXivRaw` record with one version, or arXiv's answer for a paper it does not have. */
function answerRecord(paper: string): Response {
  const content = NOT_ON_ARXIV.has(paper)
    ? "<error code='idDoesNotExist'>Nothing found for this ID</error>"
    : `<GetRecord><record><metadata><arXivRaw><id>${paper}</id>
        <version version="v1"><date>Wed, 01 Jan 2020 00:00:00 GMT</date></version>
      </arXivRaw></metadata></record></GetRecord>`;
  return new Response(`<OAI-PMH>${content}</OAI-PMH>`, { headers: { 'content-type': 'text/xml' } });
}

/** Serve arXiv and OpenAlex; `arxiv` and `openalex` replace a host's own answer. */
function serve({ arxiv, openalex }: { arxiv?: Answer; openalex?: Answer } = {}) {
  mockFetch.mockImplementation(async (request, init) => {
    const url = new URL(request);
    if (url.hostname === 'api.openalex.org') {
      if (openalex) return openalex(init?.signal);
      const asked = url.searchParams.get('filter')?.replace('doi:', '').split('|') ?? [];
      return worksPage(
        CAPTURED.filter((work) =>
          work.locations?.some(({ doi }) =>
            asked.includes(doi?.replace('https://doi.org/', '') ?? ''),
          ),
        ),
      );
    }
    if (arxiv) return arxiv(init?.signal);
    return url.hostname === 'oaipmh.arxiv.org'
      ? answerRecord(url.searchParams.get('identifier')?.replace('oai:arXiv.org:', '') ?? '')
      : answerIdList(url.searchParams.get('id_list')?.split(',') ?? []);
  });
}

/** The OpenAlex requests sent so far. */
const openAlexRequests = () =>
  mockFetch.mock.calls.flatMap(([request, init]) =>
    request.startsWith('https://api.openalex.org/') ? [{ url: request, signal: init?.signal }] : [],
  );

type ToolInput = {
  include_published_version?: boolean;
  include_versions?: boolean;
  paper_ids: string[];
};
type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

const textOf = (result: ToolResult) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

/** The output and text of a call that succeeded. */
function success(result: ToolResult) {
  expect(result.isError, textOf(result)).not.toBe(true);
  return { output: arxivGetMetadata.output.parse(result.structuredContent), text: textOf(result) };
}

const lookUp = async (input: ToolInput) => success(await runToolContract(arxivGetMetadata, input));

const published = async (...paper_ids: string[]) =>
  lookUp({ paper_ids, include_published_version: true });

/** A clock the test moves. */
function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fakeTimeoutSignals();
}

const NATURE: PublishedVersion = {
  id: '2410.02908',
  title: 'Magnon spectroscopy in the electron microscope',
  venue: 'Nature',
  year: 2025,
  doi: '10.1038/s41586-025-09318-y',
  url: 'https://doi.org/10.1038/s41586-025-09318-y',
};

const NEURIPS: PublishedVersion = {
  id: '1706.03762',
  title: 'Attention Is All You Need',
  venue: 'Advances in Neural Information Processing Systems 30',
  year: 2017,
  url: 'https://proceedings.neurips.cc/paper_files/paper/2017/hash/3f5ee243547dee91fbd053c1c4a845aa-Abstract.html',
};

/** The entry of one paper with a published version, as a CommonMark parse of the text reads it. */
const readAs = (entry: PublishedVersion) => {
  if ('reason' in entry) return [`${entry.id} (${entry.reason})`];
  const { doi, id, retracted, shared_with, title, url, venue, year } = entry;
  const lines = [
    title && `Title: ⟨code_inline:${title}⟩`,
    venue && `Venue: ⟨code_inline:${venue}⟩`,
    year && `Year: ${year}`,
    doi && `DOI: ${doi}`,
    url && `Link: ⟨a href=${url}⟩${url}⟨/a⟩`,
    retracted && 'Retracted, according to OpenAlex',
    shared_with && `Same OpenAlex record as: ${shared_with.join(', ')}`,
  ].filter((line) => line !== undefined);
  return [id, ...lines];
};

/** The text runs of the published-versions list, as each CommonMark parser reads them. */
function publishedSection(text: string) {
  return COMMONMARK_PRESETS.map((preset) => {
    const [, section = ''] = readCommonMarkText(text, preset).split(
      'Published versions (from OpenAlex):\n\n',
    );
    return section.split('\n\n').filter((part) => !/^⟨(?:bullet_list|list_item)/.test(part));
  });
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

describe('arxiv_get_metadata with include_published_version', () => {
  it('returns an entry for every paper arXiv has, on both surfaces', async () => {
    serve();
    const { output, text } = await published(
      '2410.02908',
      '1706.03762',
      '1409.4190',
      '2205.08597',
      '1710.10701',
      '1911.03881',
      'cs/0312013',
      '1708.05567',
      '2401.99999',
      '2401.00001',
    );
    const expected: PublishedVersion[] = [
      NATURE,
      NEURIPS,
      { id: '1409.4190', reason: 'no_published_version' },
      {
        id: '2205.08597',
        title: 'Asymmetric accidental composite dark matter',
        venue: 'Journal of High Energy Physics',
        year: 2021,
        doi: '10.1007/jhep11(2021)055',
        url: 'https://doi.org/10.1007/jhep11(2021)055',
        shared_with: ['2104.14244'],
      },
      {
        id: '1710.10701',
        title: 'RETRACTED ARTICLE: Quantized Majorana conductance',
        venue: 'Nature',
        year: 2018,
        doi: '10.1038/nature26142',
        url: 'https://doi.org/10.1038/nature26142',
        retracted: true,
      },
      {
        id: '1911.03881',
        title: 'Resonant spaces for volume-preserving Anosov flows',
        venue: 'Pure and Applied Analysis',
        year: 2020,
        doi: '10.2140/paa.2020.2.795',
        url: 'https://doi.org/10.2140/paa.2020.2.795',
      },
      // Its one published location is a library's copy of the arXiv paper.
      { id: 'cs/0312013', reason: 'no_published_version' },
      { id: '1708.05567', reason: 'no_published_version' },
      // arXiv does not have 2401.99999, so it has no entry; it has 2401.00001.
      { id: '2401.00001', reason: 'not_in_openalex' },
    ];
    expect(output.published_versions).toEqual(expected);
    expect(output).not.toHaveProperty('published_versions_failed');
    expect(output.not_found).toEqual([{ id: '2401.99999', reason: 'not_in_arxiv' }]);
    // arXiv's own DOI stays beside OpenAlex's different one.
    expect(output.papers.find((paper) => paper.id === '1911.03881v2')?.doi).toBe(
      '10.2140/paa.2020.2.57',
    );
    for (const lines of publishedSection(text)) expect(lines).toEqual(expected.flatMap(readAs));
  });

  it('finds a publication OpenAlex holds beside a repository copy or an unpublished mark', async () => {
    serve();
    const { output } = await published('1609.05807', '2308.02721', '2106.12570', '2511.21848');
    expect(output.published_versions).toEqual([
      // Its primary location is Dagstuhl's repository; the LIPIcs DOI is not marked published.
      // OpenAlex dates the work 2016, the preprint's year; the paper appeared in 2017.
      {
        id: '1609.05807',
        title: 'Inherent Trade-Offs in the Fair Determination of Risk Scores',
        venue: 'Leibniz international proceedings in informatics',
        doi: '10.4230/lipics.itcs.2017.43',
        url: 'https://doi.org/10.4230/lipics.itcs.2017.43',
      },
      // OpenAlex knows the journal article by its accepted manuscript, so marks it unpublished.
      {
        id: '2308.02721',
        title:
          'Soliton Motion Induced Along Ferromagnetic Skyrmion Chains in Chiral Thin Nanotracks',
        venue: 'Journal of Magnetism and Magnetic Materials',
        doi: '10.1016/j.jmmm.2023.171280',
        url: 'https://doi.org/10.1016/j.jmmm.2023.171280',
      },
      // Its primary location is a university repository; ICLR comes second.
      {
        id: '2106.12570',
        title: 'Learning Multimodal VAEs through Mutual Supervision',
        venue: 'International Conference on Learning Representations 2022',
        year: 2022,
        url: 'https://openreview.net/forum?id=1xXvPrAshao',
      },
      // PubMed Central's copy of the arXiv paper, marked published.
      { id: '2511.21848', reason: 'no_published_version' },
    ]);
  });

  it('sends one request, on every corpus, for the distinct papers', async () => {
    serve();
    const { output } = await published('1706.03762v1', '2410.02908', '1706.03762v2', '1706.03762');
    expect(openAlexRequests().map(({ url }) => url)).toEqual([
      'https://api.openalex.org/works?filter=doi%3A10.48550%2Farxiv.1706.03762%7C10.48550%2Farxiv.2410.02908&select=title%2Cids%2Cpublication_year%2Cis_retracted%2Cprimary_location%2Clocations&per_page=100&corpus=all',
    ]);
    expect(output.papers).toHaveLength(4);
    expect(output.published_versions).toEqual([NEURIPS, NATURE]);
  });

  it('asks OpenAlex nothing without the flag, and returns what it did before', async () => {
    serve();
    const plain = await lookUp({ paper_ids: ['1706.03762', '2401.99999'] });
    expect(openAlexRequests()).toEqual([]);
    expect(Object.keys(plain.output).sort()).toEqual(['not_found', 'papers', 'totalSucceeded']);
    expect(plain.text).not.toContain('OpenAlex');

    // The flag only adds its section: the rest of the call is the same.
    const flagged = await published('1706.03762', '2401.99999');
    const { published_versions, ...rest } = flagged.output;
    expect(rest).toEqual(plain.output);
    expect(flagged.text.split('\n\nPublished versions (from OpenAlex):')[0]).toBe(plain.text);
    expect(published_versions).toEqual([NEURIPS]);
  });

  it('gives no entry to an ID left for the next call', async () => {
    serve();
    const ids = Array.from({ length: 101 }, (_, i) => `2402.${String(i + 1).padStart(5, '0')}`);
    const { output } = await published(...ids);
    expect(output.remaining_ids).toEqual(['2402.00101']);
    expect(output.published_versions).toHaveLength(100);
    const [request] = openAlexRequests();
    expect(request?.url).toContain('2402.00100');
    expect(request?.url).not.toContain('2402.00101');
  });

  it('covers the same first five papers as include_versions', async () => {
    serve();
    const paper_ids = [
      '1706.03762v1',
      '2401.99999v1',
      '2410.02908',
      '1409.4190',
      '1706.03762v2',
      '2401.00001v7',
      '2401.00002',
    ];
    const { output } = await lookUp({
      paper_ids,
      include_versions: true,
      include_published_version: true,
    });
    // arXiv has no record of 2401.99999, at any version. It has 2401.00001, whose v7 it does not.
    expect(output.version_history?.map(({ id }) => id)).toEqual([
      '1706.03762',
      '2410.02908',
      '1409.4190',
      '2401.00001',
    ]);
    expect(output.published_versions).toEqual([
      NEURIPS,
      NATURE,
      { id: '1409.4190', reason: 'no_published_version' },
      { id: '2401.00001', reason: 'not_in_openalex' },
    ]);
    expect(output.remaining_ids).toEqual(['2401.00002']);
    expect(openAlexRequests()).toHaveLength(1);
    expect(openAlexRequests()[0]?.url).not.toContain('2401.00002');
  });

  it('returns the published version of a paper whose requested version arXiv will not serve', async () => {
    const work = {
      primary_location: {
        is_published: true,
        doi: 'https://doi.org/10.1023/a:1026654312961',
        raw_source_name: 'International Journal of Theoretical Physics',
        source: { type: 'journal' },
      },
      locations: [{ doi: 'https://doi.org/10.48550/arxiv.hep-th/9711200' }],
    };
    serve({ openalex: () => worksPage([work]) });
    const { output } = await published('hep-th/9711200v1');
    expect(output.papers).toEqual([]);
    expect(output.not_found?.[0]?.reason).toBe('version_not_served');
    expect(output.published_versions).toEqual([
      {
        id: 'hep-th/9711200',
        venue: 'International Journal of Theoretical Physics',
        doi: '10.1023/a:1026654312961',
        url: 'https://doi.org/10.1023/a:1026654312961',
      },
    ]);

    // With nothing found on either side, the call fails as it does without the flag.
    serve({ openalex: () => worksPage([{ ...work, primary_location: null }]) });
    const failed = await runToolContract(arxivGetMetadata, {
      paper_ids: ['hep-th/9711200v1'],
      include_published_version: true,
    });
    expect(failed.structuredContent).toMatchObject({
      error: { data: { reason: 'version_not_served' } },
    });
  });

  it('advertises which misses still get an entry (#172)', () => {
    const { description } = arxivGetMetadata.output.shape.published_versions;
    expect(description).not.toContain('nor does one in not_found that OpenAlex has no record of');
    for (const said of ['version_not_served', 'version_not_in_mirror', 'version_history']) {
      expect(description).toContain(said);
    }
  });

  it('advertises that no published version does not mean unpublished', () => {
    const entry = arxivGetMetadata.output.shape.published_versions;
    expect(arxivGetMetadata.input.shape.include_published_version.description).toContain(
      'no_published_version means it knows of no published version, not that the paper is unpublished',
    );
    expect(entry.description).toContain('not that the paper is unpublished');
  });
});

describe('when OpenAlex or arXiv fails', () => {
  beforeEach(useFakeClock);

  /**
   * The result of `input` once every wait has run out, how long the call took, and
   * whether its OpenAlex request was cancelled by the time it returned.
   */
  async function settle(input: ToolInput, signal?: AbortSignal) {
    const startedAt = Date.now();
    const call = runToolContract(arxivGetMetadata, input, {
      ...(signal && { context: { signal } }),
    }).then((result) => ({
      result,
      tookMs: Date.now() - startedAt,
      openAlexCancelled: openAlexRequests().at(-1)?.signal?.aborted,
    }));
    await vi.runAllTimersAsync();
    return call;
  }

  const FLAGGED = { paper_ids: ['1706.03762', '2401.99999'], include_published_version: true };

  it.each<[name: string, answer: Answer, reason: string, detail: string, requests: number]>([
    [
      'a spent budget, saying when it resets',
      () => json({ reason: 'daily_budget' }, { status: 429, headers: { 'retry-after': '81969' } }),
      'openalex_budget_spent',
      'resets in 22 h 47 min. The operator of this server can set OPENALEX_API_KEY',
      1,
    ],
    [
      'a wait it asks for that is longer than the call gives it',
      () =>
        json({ reason: 'requests_per_second' }, { status: 429, headers: { 'retry-after': '6' } }),
      'openalex_rate_limited',
      'asks for a wait of 6 s',
      1,
    ],
    [
      'a rejected key',
      () => json({ message: 'Get a free key at openalex.org' }, { status: 401 }),
      'openalex_key_rejected',
      'OPENALEX_API_KEY',
      1,
    ],
    ['an outage', () => json({}, { status: 503 }), 'openalex_unavailable', 'HTTP 503', 2],
    [
      'an outage OpenAlex says the end of',
      () => json({}, { status: 503, headers: { 'retry-after': '900' } }),
      'openalex_unavailable',
      'HTTP 503) and asks for a wait of 15 min',
      1,
    ],
    ['no answer', hang, 'openalex_unavailable', 'had not answered', 1],
  ])('returns the papers as they are on %s', async (_name, openalex, reason, detail, requests) => {
    serve({ openalex });
    const plain = success((await settle({ paper_ids: FLAGGED.paper_ids })).result);
    const { output, text } = success((await settle(FLAGGED)).result);
    const { published_versions_failed: failed, ...rest } = output;
    expect(rest).toEqual(plain.output);
    expect(failed?.reason).toBe(reason);
    expect(failed?.detail).toContain(detail);
    expect(openAlexRequests()).toHaveLength(requests);
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(text, preset)).toContain(
        `Published versions not available (${reason}): ${failed?.detail}`,
      );
    }
    expect(text.startsWith(plain.text)).toBe(true);
  });

  it('holds a finished arXiv answer for 5 s at most', async () => {
    serve({ openalex: hang });
    expect((await settle(FLAGGED)).tookMs).toBe(5000);
    // The wait starts when arXiv is done, not when OpenAlex was asked.
    serve({
      openalex: hang,
      arxiv: async () => {
        await new Promise((resolve) => setTimeout(resolve, 4000));
        return answerIdList(['1706.03762']);
      },
    });
    expect((await settle(FLAGGED)).tookMs).toBe(9000);
  });

  it('never runs past the time the whole call has', async () => {
    config.readTimeoutMs = 6000;
    serve({
      openalex: hang,
      arxiv: async () => {
        await new Promise((resolve) => setTimeout(resolve, 4000));
        return answerIdList(['1706.03762']);
      },
    });
    const { result, tookMs } = await settle(FLAGGED);
    expect(success(result).output.published_versions_failed?.reason).toBe('openalex_unavailable');
    expect(tookMs).toBe(6000);
  });

  it('fails as it does without the flag when arXiv fails, and cancels the OpenAlex request', async () => {
    serve({ openalex: hang, arxiv: () => new Response('down', { status: 503 }) });
    const plain = await settle({ paper_ids: FLAGGED.paper_ids });
    const flagged = await settle(FLAGGED);
    const errorOf = ({ result }: { result: ToolResult }) => {
      const { error } = result.structuredContent as {
        error: { code: number; data: Record<string, unknown>; message: string };
      };
      const { requestId: _requestId, ...data } = error.data;
      return { ...error, data };
    };
    expect(plain.result.isError).toBe(true);
    expect(errorOf(flagged)).toEqual(errorOf(plain));
    expect(flagged.tookMs).toBeLessThan(5000);
    expect(openAlexRequests()).toHaveLength(1);
    expect(flagged.openAlexCancelled).toBe(true);
  });

  it('ends both requests when the caller cancels, whichever is still open', async () => {
    for (const arxiv of [{ arxiv: hang }, {}]) {
      mockFetch.mockReset();
      serve({ openalex: hang, ...arxiv });
      const caller = new AbortController();
      setTimeout(() => caller.abort(new Error('caller went away')), 1000);
      const { result, tookMs, openAlexCancelled } = await settle(FLAGGED, caller.signal);
      expect(result.isError).toBe(true);
      expect(tookMs).toBe(1000);
      expect(openAlexCancelled).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// The entries
// ---------------------------------------------------------------------------

describe('publishedVersionsOf', () => {
  const paper = (id: string) => ({ id }) as PaperLookupResult['papers'][number];
  const preprint = (id: string) => ({
    doi: `https://doi.org/10.48550/arxiv.${id}`,
    is_published: false,
    source: { id: 'https://openalex.org/S4306400194', type: 'repository' },
  });
  /** The record of `id` with no other location than arXiv. */
  const holding = (id: string, rest: OpenAlexWork = {}): OpenAlexWork => ({
    primary_location: preprint(id),
    locations: [preprint(id)],
    ...rest,
  });
  const none = (id: string) => ({ id, reason: 'no_published_version' });
  const absent = (id: string) => ({ id, reason: 'not_in_openalex' });

  it.each<
    [
      name: string,
      id: string,
      result: Partial<PaperLookupResult>,
      inOpenAlex: PublishedVersion['id'][],
      otherwise: object[],
    ]
  >([
    [
      'a paper arXiv returned',
      '2401.00001',
      { papers: [paper('2401.00001v2')] },
      ['2401.00001'],
      [absent('2401.00001')],
    ],
    [
      'a version arXiv will not serve',
      'hep-th/9711200v1',
      { not_found: [{ id: 'hep-th/9711200v1', reason: 'version_not_served' }] },
      ['hep-th/9711200'],
      [absent('hep-th/9711200')],
    ],
    [
      'a version the mirror lacks of a paper it holds',
      '2401.00001v1',
      { not_found: [{ id: '2401.00001v1', reason: 'version_not_in_mirror' }] },
      ['2401.00001'],
      [absent('2401.00001')],
    ],
    [
      'an ID arXiv has no paper for',
      '2401.00001',
      { not_found: [{ id: '2401.00001', reason: 'not_in_arxiv' }] },
      [],
      [],
    ],
    [
      'a version arXiv has nothing for, of a paper it may have',
      '2401.00001v9',
      { not_found: [{ id: '2401.00001v9', reason: 'not_in_arxiv' }] },
      ['2401.00001'],
      [],
    ],
    [
      'a paper the mirror lacks, with arXiv not asked',
      '2401.00001',
      { not_found: [{ id: '2401.00001', reason: 'not_in_mirror' }] },
      ['2401.00001'],
      [],
    ],
    [
      'a paper whose live lookup failed',
      '2401.00001',
      { not_found: [{ id: '2401.00001', reason: 'live_lookup_failed' }] },
      ['2401.00001'],
      [],
    ],
  ])('settles %s', (_name, id, result, inOpenAlex, otherwise) => {
    const lookup = { papers: [], ...result };
    const work = holding(id.replace(/v\d$/, ''));
    expect(publishedVersionsOf([id], false, lookup, [work])).toEqual(inOpenAlex.map(none));
    expect(publishedVersionsOf([id], false, lookup, [])).toEqual(otherwise);
  });

  it('follows the version histories on a paper the lookup left open', () => {
    const missed = (reason: 'not_in_arxiv' | 'not_in_mirror'): PaperLookupResult => ({
      papers: [],
      not_found: [{ id: '2401.00001v9', reason }],
    });
    const of = (result: PaperLookupResult, works: OpenAlexWork[] = []) =>
      publishedVersionsOf(['2401.00001v9'], true, result, works);
    const versions = [{ id: '2401.00001v1', submitted: '2024-01-01T00:00:00Z' }];

    // arXiv has a record of the paper: OpenAlex lacking it is an answer.
    const recorded = {
      ...missed('not_in_arxiv'),
      version_history: [{ id: '2401.00001', versions }],
    };
    expect(of(recorded)).toEqual([absent('2401.00001')]);
    // It could not be read: only OpenAlex having the paper says something.
    const unread: PaperLookupResult = {
      ...missed('not_in_mirror'),
      version_history: [{ id: '2401.00001', reason: 'history_unavailable' }],
    };
    expect(of(unread)).toEqual([]);
    expect(of(unread, [holding('2401.00001')])).toEqual([none('2401.00001')]);
    // arXiv has no record of it, which leaves it out of the histories.
    expect(of(missed('not_in_arxiv'), [holding('2401.00001')])).toEqual([]);
  });

  const ID = '2401.00001';
  const FOUND: PaperLookupResult = { papers: [paper('2401.00001v1')] };
  const entry = (...works: OpenAlexWork[]) => publishedVersionsOf([ID], false, FOUND, works)[0];
  const JOURNAL = { is_published: true, source: { type: 'journal', display_name: 'J' } };

  it.each<[name: string, work: OpenAlexWork, expected: object]>([
    [
      'the venue with its HTML references decoded once, on one line',
      {
        title: ' A  title\non two lines ',
        primary_location: {
          ...JOURNAL,
          raw_source_name:
            'Astronomy &amp;  Astrophysics&nbsp;&#x27E8;A&eacute;&#x27E9; &amp;lt; R&D &constructor;',
        },
      },
      {
        title: 'A title on two lines',
        venue: 'Astronomy & Astrophysics ⟨Aé⟩ &lt; R&D &constructor;',
      },
    ],
    [
      'the source name when the location names no venue',
      { primary_location: { ...JOURNAL, raw_source_name: null } },
      { venue: 'J' },
    ],
    [
      'the source name when the venue is blank',
      { primary_location: { ...JOURNAL, raw_source_name: ' &nbsp; ' } },
      { venue: 'J' },
    ],
    [
      'nothing it was not given',
      {
        title: null,
        publication_year: null,
        is_retracted: null,
        primary_location: { is_published: true, source: null },
      },
      {},
    ],
    [
      'the landing page when there is no DOI',
      {
        primary_location: {
          ...JOURNAL,
          doi: null,
          landing_page_url: 'http://proceedings.mlr.press/v1',
        },
      },
      { venue: 'J', url: 'http://proceedings.mlr.press/v1' },
    ],
    [
      'the DOI link ahead of the landing page',
      {
        primary_location: {
          ...JOURNAL,
          doi: 'https://doi.org/10.1/a<b>',
          landing_page_url: 'http://dx.doi.org/10.1/a',
        },
      },
      { venue: 'J', doi: '10.1/a<b>', url: 'https://doi.org/10.1/a<b>' },
    ],
  ])('gives %s', (_name, work, expected) => {
    expect(entry(holding(ID, work))).toEqual({ id: ID, ...expected });
  });

  it.each<[name: string, primary: OpenAlexWork['primary_location'], others: object[], doi: string]>(
    [
      [
        "OpenAlex's own pick ahead of a place with a DOI",
        JOURNAL,
        [{ ...JOURNAL, doi: 'https://doi.org/10.1/other' }],
        '',
      ],
      [
        'a published place with a DOI ahead of an earlier one without',
        { is_published: true, source: { type: 'repository' } },
        [JOURNAL, { ...JOURNAL, doi: 'https://doi.org/10.1/later' }],
        '10.1/later',
      ],
      [
        'a book series with a DOI, not marked published',
        null,
        [
          {
            doi: 'https://doi.org/10.1/lncs',
            is_published: false,
            source: { type: 'book series' },
          },
        ],
        '10.1/lncs',
      ],
    ],
  )('takes %s', (_name, primary_location, others, doi) => {
    const found = entry(holding(ID, { primary_location, locations: [preprint(ID), ...others] }));
    expect(found).not.toHaveProperty('reason');
    expect(found && 'doi' in found ? found.doi : '').toBe(doi);
  });

  it.each<[name: string, other: object]>([
    ['the preprint', {}],
    ['a repository copy', { is_published: true }],
    // OpenAlex files ResearchGate's DOIs under no source.
    ['a DOI at no source', { source: null }],
    ['a DOI at a library catalog', { source: { type: 'ebook platform' } }],
    // A meeting abstract in the Bulletin of the APS shares the paper's title, not its text.
    ['a conference that gives neither mark nor DOI', { doi: null, source: { type: 'conference' } }],
  ])('counts %s as no publication', (_name, other) => {
    const at = {
      doi: 'https://doi.org/10.13140/rg.2.2.30204.51849',
      is_published: false,
      source: { type: 'repository' },
      ...other,
    };
    expect(entry(holding(ID, { locations: [preprint(ID), at] }))).toEqual(none(ID));
    expect(entry(holding(ID, { primary_location: at }))).toEqual(none(ID));
    expect(entry(holding(ID, { primary_location: null }))).toEqual(none(ID));
  });

  it.each<[name: string, work: OpenAlexWork]>([
    ['its primary location', { primary_location: undefined }],
    ['its locations', { ids: { arxiv: `https://arxiv.org/abs/${ID}` }, locations: undefined }],
    ['whether a location is published', { locations: [preprint(ID), { source: null }] }],
    ['the source of a location', { locations: [preprint(ID), { is_published: true }] }],
  ])('says nothing about publication when it cannot read %s', (_name, work) => {
    expect(entry(holding(ID, work))).toEqual({ id: ID, reason: 'record_unreadable' });
  });

  it('pairs a work by its arXiv DOI first, and by its other arXiv links without one', () => {
    const arxiv = { id: 'https://openalex.org/S4306400194' };
    // A second work that links to the paper's page does not take its place.
    const twin: OpenAlexWork = {
      title: 'twin',
      primary_location: JOURNAL,
      locations: [
        { doi: 'https://doi.org/10.48550/arxiv.2401.00002', source: arxiv },
        { landing_page_url: 'http://arxiv.org/abs/2401.00001v1', source: arxiv },
      ],
    };
    expect(entry(twin, holding(ID))).toEqual(none(ID));
    expect(entry(twin)).toMatchObject({ title: 'twin', shared_with: ['2401.00002'] });
    // A work whose first 100 locations leave out the arXiv one still names its paper.
    expect(
      entry({
        ids: { arxiv: 'https://arxiv.org/abs/2401.00001' },
        locations: [{ is_published: false, source: { type: 'repository' } }],
        primary_location: null,
      }),
    ).toEqual(none(ID));
  });

  it('calls no paper absent beside a work it cannot place', () => {
    const result: PaperLookupResult = { papers: [paper('2401.00001v1'), paper('2401.00002v1')] };
    expect(
      publishedVersionsOf(['2401.00001', '2401.00002'], false, result, [holding('2401.00002'), {}]),
    ).toEqual([{ id: '2401.00001', reason: 'record_unreadable' }, none('2401.00002')]);
  });

  it('reads back from content[] what structuredContent carries, whatever upstream sent', () => {
    const output = arxivGetMetadata.output.parse({
      papers: [],
      totalSucceeded: 0,
      published_versions: [
        {
          id: '2401.00001',
          title: '`Code` in <b>$\\alpha_{1}$</b> *stars* [x](y) &amp; \\ ``',
          venue: '# 1. Proc. | IEEE_CVF_ ~~X~~ `',
          year: 1998,
          doi: '10.1002/(sici)1097-0258(19980815)17:15<1661::aid_sim_968>3.0.co;2-*[a](b)*',
          url: 'https://doi.org/10.1002/(sici)1097-0258(19980815)17:15<1661::aid_sim_968>3.0.co;2-*[a](b)*',
          retracted: true,
          shared_with: ['hep-th/9711200', '2104.14244'],
        },
        { id: '2401.00002', url: 'javascript:alert(1)' },
        { id: '2401.00003', reason: 'record_unreadable' },
      ],
    });
    const [first, , third] = output.published_versions ?? [];
    const text = arxivGetMetadata
      .format?.(output)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    for (const lines of publishedSection(text ?? '')) {
      expect(lines).toEqual([
        ...readAs(first as PublishedVersion),
        '2401.00002',
        'Link: javascript:alert(1) (javascript:alert(1))',
        ...readAs(third as PublishedVersion),
      ]);
    }
  });
});
