/**
 * @fileoverview Tests for dated version histories (#139): which papers get one,
 * how a `GetRecord` response reads, and `arxiv_get_metadata` with
 * `include_versions` end to end. The tool and the real `ArxivService` run over a
 * stubbed `fetch` that answers as arXiv's API and OAI-PMH hosts do, so the
 * queue, the status mapping, the deadline, and both output surfaces are the
 * shipped ones. The timing suites run on a fake clock at the shipped timeouts.
 * @module services/arxiv/version-history.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paperResource } from '@/mcp-server/resources/definitions/paper.resource.js';
import { arxivGetMetadata } from '@/mcp-server/tools/definitions/arxiv-get-metadata.tool.js';
import { getArxivService, initArxivService } from '@/services/arxiv/arxiv-service.js';
import { MirrorStore, resetStore } from '@/services/arxiv/mirror/store.js';
import type { PaperLookupMiss } from '@/services/arxiv/types.js';
import {
  historyTargets,
  readVersionRecord,
  versionRecordUrl,
} from '@/services/arxiv/version-history.js';
import { COMMONMARK_PRESETS, readCommonMarkText } from '../../helpers/commonmark-text.js';

/** The config every test reads; a suite that needs other values assigns them. */
const DEFAULT_CONFIG = {
  apiBaseUrl: 'https://export.arxiv.org/api',
  requestDelayMs: 0,
  contentTimeoutMs: 5000,
  apiTimeoutMs: 5000,
  readTimeoutMs: 50_000,
  mirrorEnabled: false,
  mirrorPath: '',
  mirrorFallbackLive: true,
  mirrorRecentDaysLive: 0,
  mirrorOaiBaseUrl: 'https://oaipmh.arxiv.org/oai',
  apiAuthorization: undefined,
  mirrorOaiAuthorization: undefined,
  acceptDoiAndAr5ivIds: true,
  clampLimits: true,
};
const config = vi.hoisted(() => ({}) as Record<string, unknown>);

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  Object.assign(config, DEFAULT_CONFIG);
  mockFetch.mockReset();
  initArxivService();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// arXiv, as both hosts answer
// ---------------------------------------------------------------------------

/** Submission dates of three real papers' versions, as their arXivRaw records write them. */
const VERSION_DATES: Record<string, string[]> = {
  'hep-th/9711200': [
    'Thu, 27 Nov 1997 23:53:13 GMT',
    'Mon, 08 Dec 1997 18:59:11 GMT',
    'Thu, 22 Jan 1998 15:42:41 GMT',
  ],
  '1706.03762': [
    'Mon, 12 Jun 2017 17:57:34 GMT',
    'Mon, 19 Jun 2017 16:49:45 GMT',
    'Tue, 20 Jun 2017 05:20:02 GMT',
    'Fri, 30 Jun 2017 17:29:30 GMT',
    'Wed, 06 Dec 2017 03:30:32 GMT',
    'Mon, 24 Jul 2023 00:48:54 GMT',
    'Wed, 02 Aug 2023 00:41:18 GMT',
  ],
  '2401.00001': ['Sat, 18 Nov 2023 05:01:37 GMT'],
};

/** Versions the API answers HTTP 500 for; an `id_list` holding one fails whole (#53). */
const VERSIONS_THE_API_FAILS = new Set(['hep-th/9711200v1', 'hep-th/9711200v2']);

/** The expected history of `hep-th/9711200`. */
const HEP_HISTORY = {
  id: 'hep-th/9711200',
  versions: [
    { id: 'hep-th/9711200v1', submitted: '1997-11-27T23:53:13Z' },
    { id: 'hep-th/9711200v2', submitted: '1997-12-08T18:59:11Z' },
    { id: 'hep-th/9711200v3', submitted: '1998-01-22T15:42:41Z' },
  ],
};

const unavailable = (id: string) => ({ id, reason: 'history_unavailable' });

/** Distinct single-version papers `2402.00001`, `2402.00002`, … */
function papers(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `2402.${String(i + 1).padStart(5, '0')}`);
}

/** The versions arXiv has for `paper`; every `2402.` paper has one. */
function datesOf(paper: string): string[] | undefined {
  return (
    VERSION_DATES[paper] ??
    (paper.startsWith('2402.') ? ['Thu, 01 Feb 2024 10:00:00 GMT'] : undefined)
  );
}

const xmlResponse = (body: string, init: ResponseInit = {}) =>
  new Response(body, { headers: { 'content-type': 'text/xml' }, ...init });

/** An OAI-PMH document around `content`, laid out as arXiv's. */
const oaiDocument = (content: string) => `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/">
    <responseDate>2026-12-15T13:19:34Z</responseDate>
    <request verb="GetRecord" metadataPrefix="arXivRaw">http://oaipmh.arxiv.org/oai</request>


    ${content}
</OAI-PMH>`;

/** A `GetRecord` response whose arXivRaw record holds `versions` verbatim. */
const recordOf = (paper: string, versions: string, extra = '') =>
  oaiDocument(`<GetRecord><record>
      <header><identifier>oai:arXiv.org:${paper}</identifier><datestamp>2014-11-17</datestamp></header>
      <metadata><arXivRaw xmlns="http://arxiv.org/OAI/arXivRaw/">
        <id>${paper}</id><submitter>S</submitter>
            ${versions}
        <title>The latest title</title><authors>A</authors><categories>hep-th</categories>
        ${extra}
        <abstract>  The latest abstract.</abstract>
      </arXivRaw></metadata>
    </record></GetRecord>`);

const versionElement = (label: string, date: string) => `<version version="${label}">
                <date>${date}</date>
                <size>21kb</size>
            </version>`;

const listedRecord = (paper: string) =>
  recordOf(
    paper,
    (datesOf(paper) ?? []).map((date, i) => versionElement(`v${i + 1}`, date)).join('\n'),
  );

const NO_SUCH_RECORD = oaiDocument(
  "<error code='idDoesNotExist'>The value of the identifier argument is unknown or illegal in this repository. Reason: Nothing found for this ID</error>",
);

type Answer = (signal: AbortSignal | null | undefined) => Promise<Response> | Response;

/** Answer an `id_list` request as arXiv's API does. */
function answerIdList(ids: string[]): Response {
  if (ids.some((id) => VERSIONS_THE_API_FAILS.has(id))) {
    return new Response('<feed><entry><title>Error</title></entry></feed>', {
      status: 500,
      headers: { 'content-type': 'application/atom+xml' },
    });
  }
  const entries = ids.flatMap((id) => {
    const paper = id.replace(/v\d+$/, '');
    const latest = datesOf(paper)?.length ?? 0;
    const version = Number(/v(\d+)$/.exec(id)?.[1] ?? latest);
    return version >= 1 && version <= latest
      ? [
          `<entry><id>http://arxiv.org/abs/${paper}v${version}</id><title>Paper ${paper}</title>
            <summary>s</summary><author><name>A</name></author>
            <published>2020-01-01T00:00:00Z</published><updated>2020-01-01T00:00:00Z</updated></entry>`,
        ]
      : [];
  });
  return new Response(`<feed><title>arXiv Query</title>${entries.join('')}</feed>`, {
    headers: { 'content-type': 'application/atom+xml' },
  });
}

/**
 * Serve both hosts. `records` overrides a paper's OAI answer, and `api` the
 * API's; any other record answers as arXiv's does, `idDoesNotExist` included.
 */
function serveArxiv({
  api,
  records = {},
}: {
  api?: Answer;
  records?: Record<string, Answer>;
} = {}) {
  mockFetch.mockImplementation(async (request, init) => {
    const url = new URL(String(request));
    if (url.hostname === 'export.arxiv.org') {
      return api
        ? api(init?.signal)
        : answerIdList((url.searchParams.get('id_list') ?? '').split(','));
    }
    if (url.hostname !== 'oaipmh.arxiv.org') throw new Error(`Unmocked request: ${url}`);
    const paper = (url.searchParams.get('identifier') ?? '').replace('oai:arXiv.org:', '');
    const override = records[paper];
    if (override) return override(init?.signal);
    return xmlResponse(datesOf(paper) ? listedRecord(paper) : NO_SUCH_RECORD);
  });
}

/** Every request so far, in order: `api <id_list>` or `oai <paper>`. */
const sent = () =>
  mockFetch.mock.calls.map(([request]) => {
    const { hostname, searchParams } = new URL(String(request));
    return hostname === 'export.arxiv.org'
      ? `api ${searchParams.get('id_list')}`
      : `oai ${searchParams.get('identifier')?.replace('oai:arXiv.org:', '')}`;
  });

type ToolInput = { include_versions?: boolean; paper_ids: string[] };
type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

const textOf = (result: ToolResult) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');

/** The tool's result, with the output it must have succeeded with. */
async function lookUp(input: ToolInput) {
  const result = await runToolContract(arxivGetMetadata, input);
  expect(result.isError, textOf(result)).not.toBe(true);
  return { output: arxivGetMetadata.output.parse(result.structuredContent), text: textOf(result) };
}

/** The `error` object of a call that must have failed, with its text. */
async function failure(input: ToolInput, signal?: AbortSignal) {
  const result = await runToolContract(arxivGetMetadata, input, {
    ...(signal && { context: { signal } }),
  });
  expect(result.isError, textOf(result)).toBe(true);
  const { error } = result.structuredContent as {
    error: { code: number; data: Record<string, unknown>; message: string };
  };
  return { error, text: textOf(result) };
}

// ---------------------------------------------------------------------------
// Which papers, and how a record reads
// ---------------------------------------------------------------------------

describe('historyTargets', () => {
  const miss = (id: string, reason: PaperLookupMiss['reason']): PaperLookupMiss => ({ id, reason });
  const cases: [
    name: string,
    ids: string[],
    misses: PaperLookupMiss[],
    targets: [id: string, known: boolean][],
  ][] = [
    ['a paper found by an unversioned ID', ['2401.00001'], [], [['2401.00001', true]]],
    [
      'one entry for the versions of one paper, at its first place',
      ['1706.03762v5', 'hep-th/9711200', '1706.03762v1'],
      [],
      [
        ['1706.03762', true],
        ['hep-th/9711200', true],
      ],
    ],
    [
      'a version arXiv will not serve, whose paper it has',
      ['hep-th/9711200v1'],
      [miss('hep-th/9711200v1', 'version_not_served')],
      [['hep-th/9711200', true]],
    ],
    [
      'a version the mirror lacks, whose paper it has',
      ['1706.03762v1'],
      [miss('1706.03762v1', 'version_not_in_mirror')],
      [['1706.03762', true]],
    ],
    [
      'a pin arXiv returned nothing for: the paper may exist',
      ['1706.03762v99'],
      [miss('1706.03762v99', 'not_in_arxiv')],
      [['1706.03762', false]],
    ],
    [
      'a paper the mirror lacks, when arXiv was not asked (#143)',
      ['2401.00001', '2401.00002v3'],
      [miss('2401.00001', 'not_in_mirror'), miss('2401.00002v3', 'not_in_mirror')],
      [
        ['2401.00001', false],
        ['2401.00002', false],
      ],
    ],
    [
      'an ID whose live lookup failed: nothing was established',
      ['2401.00001'],
      [miss('2401.00001', 'live_lookup_failed')],
      [['2401.00001', false]],
    ],
    [
      'no request for an unversioned ID arXiv has no paper for',
      ['2312.99999'],
      [miss('2312.99999', 'not_in_arxiv')],
      [],
    ],
    [
      'nor for a pin of that paper beside it, in either order',
      ['2312.99999v2', '2312.99999', '2312.99998', '2312.99998v1'],
      [
        miss('2312.99999v2', 'not_in_arxiv'),
        miss('2312.99999', 'not_in_arxiv'),
        miss('2312.99998', 'not_in_arxiv'),
        miss('2312.99998v1', 'not_in_arxiv'),
      ],
      [],
    ],
    [
      'a found paper whose other pin is past its latest version',
      ['1706.03762v99', '1706.03762v7'],
      [miss('1706.03762v99', 'not_in_arxiv')],
      [['1706.03762', true]],
    ],
  ];
  for (const [name, ids, not_found, targets] of cases) {
    it(name, () => {
      expect(historyTargets(ids, { papers: [], not_found })).toEqual(
        targets.map(([id, known]) => ({ id, known })),
      );
    });
  }
});

describe('a GetRecord request and its record', () => {
  it('asks for the arXivRaw record of one paper at the configured base URL', () => {
    const url = new URL(versionRecordUrl('https://oai.example/base', 'hep-th/9711200'));
    expect(url.origin + url.pathname).toBe('https://oai.example/base');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      verb: 'GetRecord',
      identifier: 'oai:arXiv.org:hep-th/9711200',
      metadataPrefix: 'arXivRaw',
    });
  });

  it('reads every version in order, its date in UTC to the second', () => {
    expect(readVersionRecord('hep-th/9711200', listedRecord('hep-th/9711200'))).toEqual(
      HEP_HISTORY,
    );
  });

  it('reads a record with one version as a list of one', () => {
    expect(readVersionRecord('2401.00001', listedRecord('2401.00001'))).toEqual({
      id: '2401.00001',
      versions: [{ id: '2401.00001v1', submitted: '2023-11-18T05:01:37Z' }],
    });
  });

  it('calls a record that lists no versions unavailable, inventing no v1', () => {
    expect(readVersionRecord('2401.00001', recordOf('2401.00001', ''))).toEqual(
      unavailable('2401.00001'),
    );
    const deleted = oaiDocument(
      '<GetRecord><record><header status="deleted"><identifier>oai:arXiv.org:2401.00001</identifier><datestamp>2024-01-02</datestamp></header></record></GetRecord>',
    );
    expect(readVersionRecord('2401.00001', deleted)).toEqual(unavailable('2401.00001'));
  });

  it('forwards withdrawn: true for source_type containing I and omits it on active versions (#148)', () => {
    const xml = recordOf(
      '2307.09059',
      [
        '<version version="v1"><date>Tue, 18 Jul 2023 08:23:46 GMT</date><size>7105kb</size><source_type>D</source_type></version>',
        '<version version="v2"><date>Mon, 25 Nov 2024 18:01:56 GMT</date><size>0kb</size><source_type>D</source_type></version>',
        '<version version="v3"><date>Tue, 14 Jan 2025 16:11:11 GMT</date><size>0kb</size><source_type>I</source_type></version>',
        '<version version="v4"><date>Fri, 17 Jan 2025 08:32:40 GMT</date><size>455kb</size><source_type>ASI</source_type></version>',
        '<version version="v5"><date>Sat, 18 Jan 2025 08:32:40 GMT</date><size>1258kb</size></version>',
      ].join('\n'),
    );
    const history = readVersionRecord('2307.09059', xml);
    expect(history).toEqual({
      id: '2307.09059',
      versions: [
        { id: '2307.09059v1', submitted: '2023-07-18T08:23:46Z' },
        { id: '2307.09059v2', submitted: '2024-11-25T18:01:56Z' },
        { id: '2307.09059v3', submitted: '2025-01-14T16:11:11Z', withdrawn: true },
        { id: '2307.09059v4', submitted: '2025-01-17T08:32:40Z', withdrawn: true },
        { id: '2307.09059v5', submitted: '2025-01-18T08:32:40Z' },
      ],
    });
    if ('versions' in history) {
      expect(Object.hasOwn(history.versions[0]!, 'withdrawn')).toBe(false);
      expect(Object.hasOwn(history.versions[1]!, 'withdrawn')).toBe(false);
      expect(Object.hasOwn(history.versions[4]!, 'withdrawn')).toBe(false);
    }
  });

  it('extracts license and report_no when present, omits when absent/blank, and omits on history_unavailable (#158)', () => {
    const both = readVersionRecord(
      '1207.7214',
      recordOf(
        '1207.7214',
        [
          versionElement('v1', 'Tue, 31 Jul 2012 11:59:59 GMT'),
          versionElement('v2', 'Fri, 31 Aug 2012 19:29:54 GMT'),
        ].join('\n'),
        '<report-no>CERN-PH-EP-2012-218</report-no><license>http://arxiv.org/licenses/nonexclusive-distrib/1.0/</license>',
      ),
    );
    expect(both).toEqual({
      id: '1207.7214',
      license: 'http://arxiv.org/licenses/nonexclusive-distrib/1.0/',
      report_no: 'CERN-PH-EP-2012-218',
      versions: [
        { id: '1207.7214v1', submitted: '2012-07-31T11:59:59Z' },
        { id: '1207.7214v2', submitted: '2012-08-31T19:29:54Z' },
      ],
    });

    const reportOnly = readVersionRecord(
      'hep-th/9711200',
      recordOf(
        'hep-th/9711200',
        (VERSION_DATES['hep-th/9711200'] ?? [])
          .map((d, i) => versionElement(`v${i + 1}`, d))
          .join('\n'),
        '<report-no>  HUTP-98/A097;\n   DESY\t98-001  </report-no>',
      ),
    );
    expect(reportOnly).toEqual({
      ...HEP_HISTORY,
      report_no: 'HUTP-98/A097; DESY 98-001',
    });
    expect(Object.hasOwn(reportOnly, 'license')).toBe(false);

    const licenseOnly = readVersionRecord(
      '2311.03558',
      recordOf(
        '2311.03558',
        versionElement('v1', 'Mon, 06 Nov 2023 21:59:46 GMT'),
        '<license>http://creativecommons.org/licenses/by/4.0/</license><report-no>   </report-no>',
      ),
    );
    expect(licenseOnly).toEqual({
      id: '2311.03558',
      license: 'http://creativecommons.org/licenses/by/4.0/',
      versions: [{ id: '2311.03558v1', submitted: '2023-11-06T21:59:46Z' }],
    });
    expect(Object.hasOwn(licenseOnly, 'report_no')).toBe(false);

    const blankAndSelfClosing = readVersionRecord(
      '2401.00001',
      recordOf(
        '2401.00001',
        versionElement('v1', 'Sat, 18 Nov 2023 05:01:37 GMT'),
        '<license/><report-no/>',
      ),
    );
    expect(Object.hasOwn(blankAndSelfClosing, 'license')).toBe(false);
    expect(Object.hasOwn(blankAndSelfClosing, 'report_no')).toBe(false);

    const noVersions = readVersionRecord(
      '1207.7214',
      recordOf(
        '1207.7214',
        '',
        '<report-no>CERN-PH-EP-2012-218</report-no><license>http://arxiv.org/licenses/nonexclusive-distrib/1.0/</license>',
      ),
    );
    expect(noVersions).toEqual(unavailable('1207.7214'));
    expect(Object.hasOwn(noVersions, 'license')).toBe(false);
    expect(Object.hasOwn(noVersions, 'report_no')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// arxiv_get_metadata with include_versions
// ---------------------------------------------------------------------------

describe('arxiv_get_metadata include_versions', () => {
  it('sends each host the authorization its own base URL carried, and none without one', async () => {
    serveArxiv();
    const authorizations = async () => {
      mockFetch.mockClear();
      await lookUp({ paper_ids: ['2401.00001'], include_versions: true });
      return mockFetch.mock.calls.map(([url, init]) => [
        new URL(url).hostname,
        new Headers(init?.headers).get('authorization'),
      ]);
    };
    expect(await authorizations()).toEqual([
      ['export.arxiv.org', null],
      ['oaipmh.arxiv.org', null],
    ]);
    config.apiAuthorization = 'Basic YXBpOnA=';
    config.mirrorOaiAuthorization = 'Basic b2FpOnA=';
    expect(await authorizations()).toEqual([
      ['export.arxiv.org', 'Basic YXBpOnA='],
      ['oaipmh.arxiv.org', 'Basic b2FpOnA='],
    ]);
  });

  it('returns the dated versions of hep-th/9711200 with one GetRecord request, on both surfaces', async () => {
    serveArxiv();
    const { output, text } = await lookUp({
      paper_ids: ['hep-th/9711200'],
      include_versions: true,
    });

    expect(sent()).toEqual(['api hep-th/9711200', 'oai hep-th/9711200']);
    expect(output.papers.map((paper) => paper.id)).toEqual(['hep-th/9711200v3']);
    expect(output.version_history).toEqual([HEP_HISTORY]);
    for (const preset of COMMONMARK_PRESETS) {
      const read = readCommonMarkText(text, preset);
      expect(read, preset).toContain('Version history (when each version was submitted):');
      for (const { id, submitted } of HEP_HISTORY.versions) {
        expect(read, preset).toContain(`${id}: ${submitted}`);
      }
    }
  });

  it('surfaces withdrawn versions end to end on both surfaces with one GetRecord per paper (#148)', async () => {
    serveArxiv({
      api: () =>
        new Response(
          `<feed><title>arXiv Query</title>
            <entry><id>http://arxiv.org/abs/2403.02902v2</id><title>MRE</title><summary>s</summary><author><name>A</name></author><published>2024-03-05T12:11:32Z</published><updated>2024-06-05T15:47:38Z</updated></entry>
            <entry><id>http://arxiv.org/abs/2307.09059v4</id><title>TIPR</title><summary>s</summary><author><name>A</name></author><published>2023-07-18T08:23:46Z</published><updated>2025-01-17T08:32:40Z</updated></entry>
            <entry><id>http://arxiv.org/abs/2610.19388v2</id><title>Title Redacted</title><summary>s</summary><author><name>A</name></author><published>2026-10-14T01:32:49Z</published><updated>2026-10-19T23:45:24Z</updated></entry>
          </feed>`,
          { headers: { 'content-type': 'application/atom+xml' } },
        ),
      records: {
        '2403.02902': () =>
          xmlResponse(
            recordOf(
              '2403.02902',
              [
                '<version version="v1"><date>Tue, 05 Mar 2024 12:11:32 GMT</date><size>9255kb</size><source_type>D</source_type></version>',
                '<version version="v2"><date>Wed, 05 Jun 2024 15:47:38 GMT</date><size>0kb</size><source_type>I</source_type></version>',
              ].join('\n'),
            ),
          ),
        '2307.09059': () =>
          xmlResponse(
            recordOf(
              '2307.09059',
              [
                '<version version="v1"><date>Tue, 18 Jul 2023 08:23:46 GMT</date><size>7105kb</size><source_type>D</source_type></version>',
                '<version version="v2"><date>Mon, 25 Nov 2024 18:01:56 GMT</date><size>1258kb</size><source_type>D</source_type></version>',
                '<version version="v3"><date>Tue, 14 Jan 2025 16:11:11 GMT</date><size>0kb</size><source_type>I</source_type></version>',
                '<version version="v4"><date>Fri, 17 Jan 2025 08:32:40 GMT</date><size>1258kb</size><source_type>D</source_type></version>',
              ].join('\n'),
            ),
          ),
        '2610.19388': () =>
          xmlResponse(
            recordOf(
              '2610.19388',
              [
                '<version version="v1"><date>Wed, 14 Oct 2026 01:32:49 GMT</date><size>455kb</size><source_type>I</source_type></version>',
                '<version version="v2"><date>Mon, 19 Oct 2026 23:45:24 GMT</date><size>0kb</size><source_type>I</source_type></version>',
              ].join('\n'),
            ),
          ),
      },
    });

    const { output, text } = await lookUp({
      paper_ids: ['2403.02902', '2307.09059', '2610.19388'],
      include_versions: true,
    });

    expect(sent()).toEqual([
      'api 2403.02902,2307.09059,2610.19388',
      'oai 2403.02902',
      'oai 2307.09059',
      'oai 2610.19388',
    ]);
    expect(output.version_history).toEqual([
      {
        id: '2403.02902',
        versions: [
          { id: '2403.02902v1', submitted: '2024-03-05T12:11:32Z' },
          { id: '2403.02902v2', submitted: '2024-06-05T15:47:38Z', withdrawn: true },
        ],
      },
      {
        id: '2307.09059',
        versions: [
          { id: '2307.09059v1', submitted: '2023-07-18T08:23:46Z' },
          { id: '2307.09059v2', submitted: '2024-11-25T18:01:56Z' },
          { id: '2307.09059v3', submitted: '2025-01-14T16:11:11Z', withdrawn: true },
          { id: '2307.09059v4', submitted: '2025-01-17T08:32:40Z' },
        ],
      },
      {
        id: '2610.19388',
        versions: [
          { id: '2610.19388v1', submitted: '2026-10-14T01:32:49Z', withdrawn: true },
          { id: '2610.19388v2', submitted: '2026-10-19T23:45:24Z', withdrawn: true },
        ],
      },
    ]);

    for (const preset of COMMONMARK_PRESETS) {
      const read = readCommonMarkText(text, preset);
      expect(read, preset).toContain('2403.02902v1: 2024-03-05T12:11:32Z\n');
      expect(read, preset).not.toContain('2403.02902v1: 2024-03-05T12:11:32Z (withdrawn)');
      expect(read, preset).toContain('2403.02902v2: 2024-06-05T15:47:38Z (withdrawn)');
      expect(read, preset).toContain('2307.09059v3: 2025-01-14T16:11:11Z (withdrawn)');
      expect(read, preset).not.toContain('2307.09059v4: 2025-01-17T08:32:40Z (withdrawn)');
      expect(read, preset).toContain('2610.19388v1: 2026-10-14T01:32:49Z (withdrawn)');
      expect(read, preset).toContain('2610.19388v2: 2026-10-19T23:45:24Z (withdrawn)');
    }
  });

  it('surfaces license and report_no end to end on both surfaces with zero extra requests (#158)', async () => {
    serveArxiv({
      api: () =>
        new Response(
          `<feed><title>arXiv Query</title>
            <entry><id>http://arxiv.org/abs/1207.7214v2</id><title>ATLAS Higgs</title><summary>s</summary><author><name>A</name></author><published>2012-07-31T11:59:59Z</published><updated>2012-08-31T19:29:54Z</updated></entry>
            <entry><id>http://arxiv.org/abs/hep-th/9711200v3</id><title>AdS/CFT</title><summary>s</summary><author><name>A</name></author><published>1997-11-27T23:53:13Z</published><updated>1998-01-22T15:42:41Z</updated></entry>
            <entry><id>http://arxiv.org/abs/2311.03558v1</id><title>LK-99</title><summary>s</summary><author><name>A</name></author><published>2023-11-06T21:59:46Z</published><updated>2023-11-06T21:59:46Z</updated></entry>
            <entry><id>http://arxiv.org/abs/2402.00001v1</id><title>Unavailable</title><summary>s</summary><author><name>A</name></author><published>2024-02-01T10:00:00Z</published><updated>2024-02-01T10:00:00Z</updated></entry>
          </feed>`,
          { headers: { 'content-type': 'application/atom+xml' } },
        ),
      records: {
        '1207.7214': () =>
          xmlResponse(
            recordOf(
              '1207.7214',
              [
                versionElement('v1', 'Tue, 31 Jul 2012 11:59:59 GMT'),
                versionElement('v2', 'Fri, 31 Aug 2012 19:29:54 GMT'),
              ].join('\n'),
              '<report-no>CERN-PH-EP-2012-218</report-no><license>http://arxiv.org/licenses/nonexclusive-distrib/1.0/</license>',
            ),
          ),
        'hep-th/9711200': () =>
          xmlResponse(
            recordOf(
              'hep-th/9711200',
              (VERSION_DATES['hep-th/9711200'] ?? [])
                .map((d, i) => versionElement(`v${i + 1}`, d))
                .join('\n'),
              '<report-no>HUTP-98/A097</report-no>',
            ),
          ),
        '2311.03558': () =>
          xmlResponse(
            recordOf(
              '2311.03558',
              versionElement('v1', 'Mon, 06 Nov 2023 21:59:46 GMT'),
              '<license>http://creativecommons.org/licenses/by/4.0/</license>',
            ),
          ),
        '2402.00001': () => xmlResponse('<html/>', { status: 503 }),
      },
    });

    const { output, text } = await lookUp({
      paper_ids: ['1207.7214', 'hep-th/9711200', '2311.03558', '2402.00001'],
      include_versions: true,
    });

    // Exactly 1 API id_list call + 1 OAI GetRecord per paper (0 extra upstream requests).
    expect(sent()).toEqual([
      'api 1207.7214,hep-th/9711200,2311.03558,2402.00001',
      'oai 1207.7214',
      'oai hep-th/9711200',
      'oai 2311.03558',
      'oai 2402.00001',
    ]);
    expect(output.version_history).toEqual([
      {
        id: '1207.7214',
        license: 'http://arxiv.org/licenses/nonexclusive-distrib/1.0/',
        report_no: 'CERN-PH-EP-2012-218',
        versions: [
          { id: '1207.7214v1', submitted: '2012-07-31T11:59:59Z' },
          { id: '1207.7214v2', submitted: '2012-08-31T19:29:54Z' },
        ],
      },
      {
        ...HEP_HISTORY,
        report_no: 'HUTP-98/A097',
      },
      {
        id: '2311.03558',
        license: 'http://creativecommons.org/licenses/by/4.0/',
        versions: [{ id: '2311.03558v1', submitted: '2023-11-06T21:59:46Z' }],
      },
      unavailable('2402.00001'),
    ]);
    expect(Object.hasOwn(output.version_history![1]!, 'license')).toBe(false);
    expect(Object.hasOwn(output.version_history![2]!, 'report_no')).toBe(false);
    expect(Object.hasOwn(output.version_history![3]!, 'license')).toBe(false);
    expect(Object.hasOwn(output.version_history![3]!, 'report_no')).toBe(false);

    for (const preset of COMMONMARK_PRESETS) {
      const read = readCommonMarkText(text, preset);
      expect(read, preset).toContain(
        'License: ⟨a href=http://arxiv.org/licenses/nonexclusive-distrib/1.0/⟩http://arxiv.org/licenses/nonexclusive-distrib/1.0/⟨/a⟩',
      );
      expect(read, preset).toContain('Report number: CERN-PH-EP-2012-218');
      expect(read, preset).toContain('Report number: HUTP-98/A097');
      expect(read, preset).toContain(
        'License: ⟨a href=http://creativecommons.org/licenses/by/4.0/⟩http://creativecommons.org/licenses/by/4.0/⟨/a⟩',
      );
      expect(read, preset).toContain('2402.00001 (history_unavailable)');
    }
  });

  it('gives two versions of one paper their own records, one history, and one GetRecord request', async () => {
    serveArxiv();
    const { output, text } = await lookUp({
      paper_ids: ['1706.03762v1', '1706.03762v5'],
      include_versions: true,
    });

    expect(sent()).toEqual(['api 1706.03762v1,1706.03762v5', 'oai 1706.03762']);
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1', '1706.03762v5']);
    expect(output.version_history).toHaveLength(1);
    expect(output.version_history?.[0]).toMatchObject({
      id: '1706.03762',
      versions: [{ id: '1706.03762v1' }, {}, {}, {}, {}, {}, { submitted: '2023-08-02T00:41:18Z' }],
    });
    expect(text).toContain('Found 2 of 2 papers.');
  });

  it('reads the histories of the first five papers of six, and leaves the sixth ID', async () => {
    serveArxiv();
    const ids = papers(6);
    const { output, text } = await lookUp({ paper_ids: ids, include_versions: true });

    expect(sent()).toEqual([
      `api ${ids.slice(0, 5).join(',')}`,
      ...ids.slice(0, 5).map((id) => `oai ${id}`),
    ]);
    expect(output.version_history?.map((history) => history.id)).toEqual(ids.slice(0, 5));
    expect(output.remaining_ids).toEqual([ids[5]]);
    expect(text.split('\n')[0]).toBe(
      'Found 5 of 5 papers. Looked up 5 distinct well-formed IDs; 1 more ID is listed under Remaining IDs below.',
    );
  });

  it('keeps every requested version of a paper in the call that reads its history', async () => {
    serveArxiv();
    const [a, b, c, d, e, f] = papers(6);
    const { output, text } = await lookUp({
      paper_ids: [a!, b!, c!, 'bad one', d!, e!, f!, `${f}v1`, `${a}v1`, `arXiv:${b}`],
      include_versions: true,
    });

    expect(sent()[0]).toBe(`api ${[a, b, c, d, e, `${a}v1`].join(',')}`);
    expect(output.papers).toHaveLength(6);
    expect(output.version_history?.map((history) => history.id)).toEqual([a, b, c, d, e]);
    expect(output.remaining_ids).toEqual([f, `${f}v1`]);
    expect(output.not_found?.map((miss) => miss.id)).toEqual(['bad one']);
    // Six IDs looked up for five papers; the malformed one was not.
    expect(text.split('\n')[0]).toBe(
      'Found 6 of 7 papers. Looked up 6 distinct well-formed IDs; 2 more IDs are listed under Remaining IDs below.',
    );
  });

  it('keeps the five-paper cap with ARXIV_CLAMP_LIMITS=false, and one id_list of 100 IDs at most', async () => {
    serveArxiv();
    config.clampLimits = false;
    const six = await lookUp({ paper_ids: papers(6), include_versions: true });
    expect(six.output.remaining_ids).toEqual(['2402.00006']);

    config.clampLimits = true;
    mockFetch.mockClear();
    const pins = Array.from({ length: 120 }, (_, i) => `1706.03762v${i + 1}`);
    const { output } = await lookUp({ paper_ids: pins, include_versions: true });
    expect(sent()).toEqual([`api ${pins.slice(0, 100).join(',')}`, 'oai 1706.03762']);
    expect(output.remaining_ids).toEqual(pins.slice(100));
  });

  it('sends no GetRecord request and returns no version_history without the flag', async () => {
    serveArxiv();
    for (const flag of [{}, { include_versions: false }]) {
      mockFetch.mockClear();
      const { output, text } = await lookUp({ paper_ids: papers(6), ...flag });
      expect(sent()).toEqual([`api ${papers(6).join(',')}`]);
      expect(output).not.toHaveProperty('version_history');
      expect(output.remaining_ids).toBeUndefined();
      expect(text).not.toContain('Version history');
    }
  });

  describe('a paper whose requested version missed', () => {
    it('answers hep-th/9711200v1 alone with its dates: the version in not_found, no papers, no error', async () => {
      serveArxiv();
      const { output, text } = await lookUp({
        paper_ids: ['hep-th/9711200v1'],
        include_versions: true,
      });

      expect(sent()).toEqual(['api hep-th/9711200v1', 'api hep-th/9711200', 'oai hep-th/9711200']);
      expect(output.papers).toEqual([]);
      expect(output.totalSucceeded).toBe(0);
      expect(output.not_found).toEqual([
        expect.objectContaining({ id: 'hep-th/9711200v1', reason: 'version_not_served' }),
      ]);
      expect(output.version_history).toEqual([HEP_HISTORY]);
      expect(text.split('\n')[0]).toBe('Found 0 of 1 papers.');
      expect(text).toContain('- hep-th/9711200v1 (version_not_served):');
      expect(text).toContain('  - hep-th/9711200v1: 1997-11-27T23:53:13Z');
      expect(text).not.toContain('\n\n\n');
    });

    it('dates the versions of a paper asked for at a version it does not have', async () => {
      serveArxiv();
      const { output } = await lookUp({ paper_ids: ['1706.03762v99'], include_versions: true });

      expect(sent()).toEqual(['api 1706.03762v99', 'oai 1706.03762']);
      expect(output.not_found).toEqual([{ id: '1706.03762v99', reason: 'not_in_arxiv' }]);
      expect(output.version_history).toEqual([
        expect.objectContaining({
          id: '1706.03762',
          versions: expect.arrayContaining([
            { id: '1706.03762v7', submitted: '2023-08-02T00:41:18Z' },
          ]),
        }),
      ]);
    });

    it('gives a paper arXiv has no record of no entry, and fails no_match as without the flag', async () => {
      serveArxiv();
      const { error, text } = await failure({
        paper_ids: ['2312.99999v1'],
        include_versions: true,
      });

      expect(sent()).toEqual(['api 2312.99999v1', 'oai 2312.99999']);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: 'No papers found for the given IDs.',
        data: { reason: 'no_match', ids: ['2312.99999v1'] },
      });
      expect(error.data).not.toHaveProperty('version_history');
      expect(text).not.toContain('history');
    });

    it('sends no history request for an unversioned ID arXiv has no paper for', async () => {
      serveArxiv();
      const { output } = await lookUp({
        paper_ids: ['2312.99999', '2401.00001'],
        include_versions: true,
      });
      expect(sent()).toEqual(['api 2312.99999,2401.00001', 'oai 2401.00001']);
      expect(output.version_history?.map((history) => history.id)).toEqual(['2401.00001']);

      mockFetch.mockClear();
      const { error } = await failure({ paper_ids: ['2312.99999'], include_versions: true });
      expect(error.data.reason).toBe('no_match');
      expect(sent()).toEqual(['api 2312.99999']);
    });

    it('fails version_not_served when the history was not read either, and says a later call may read it', async () => {
      serveArxiv({
        records: { 'hep-th/9711200': () => xmlResponse('<html/>', { status: 503 }) },
      });
      const { error, text } = await failure({
        paper_ids: ['hep-th/9711200v1'],
        include_versions: true,
      });

      const said =
        "No version history could be read for 'hep-th/9711200'; the same call made again may read it.";
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: expect.stringContaining(said),
        data: {
          reason: 'version_not_served',
          version_history: [unavailable('hep-th/9711200')],
        },
      });
      expect(readCommonMarkText(text)).toContain(said);
    });

    it('names include_versions in the recovery of a version_not_served failure', async () => {
      serveArxiv();
      const { error, text } = await failure({ paper_ids: ['hep-th/9711200v1'] });
      expect(error.data).toMatchObject({
        reason: 'version_not_served',
        recovery: { hint: expect.stringContaining('call with include_versions: true') },
      });
      expect(readCommonMarkText(text)).toContain('call with include_versions: true');
    });
  });

  describe('a history that cannot be read', () => {
    const noVersions = () => xmlResponse(recordOf('2402.00002', ''));
    const failures: [name: string, answer: Answer][] = [
      ['HTTP 500', () => xmlResponse('<html/>', { status: 500 })],
      ['HTTP 503 with no Retry-After', () => xmlResponse('<html/>', { status: 503 })],
      ['HTTP 400', () => xmlResponse('<html/>', { status: 400 })],
      [
        'a network error',
        () => {
          throw new TypeError('fetch failed');
        },
      ],
      ['an empty body', () => xmlResponse('')],
      ['an HTML page', () => new Response('<html/>', { headers: { 'content-type': 'text/html' } })],
      ['XML that is no OAI-PMH response', () => xmlResponse('<rss/>')],
      ['XML cut short', () => xmlResponse('<OAI-PMH><GetRecord><![CDATA[')],
      [
        'a record cut short after the second of its three versions',
        () => {
          const whole = recordOf(
            '2402.00002',
            ['v1', 'v2', 'v3']
              .map((label) => versionElement(label, 'Thu, 01 Feb 2024 10:00:00 GMT'))
              .join(''),
          );
          return xmlResponse(whole.slice(0, whole.indexOf('<version version="v3">')));
        },
      ],
      ['the record of another paper', () => xmlResponse(listedRecord('2401.00001'))],
      [
        'another OAI error',
        () => xmlResponse(oaiDocument("<error code='cannotDisseminateFormat'>No.</error>")),
      ],
      ['a record that lists no versions', noVersions],
      [
        'a version with no date',
        () =>
          xmlResponse(recordOf('2402.00002', '<version version="v1"><size>1kb</size></version>')),
      ],
      [
        'a version with a date that does not exist',
        () =>
          xmlResponse(
            recordOf('2402.00002', versionElement('v1', 'Fri, 30 Feb 2024 10:00:00 GMT')),
          ),
      ],
      [
        'a date with no time zone',
        () =>
          xmlResponse(recordOf('2402.00002', versionElement('v1', 'Thu, 01 Feb 2024 10:00:00'))),
      ],
      [
        'a version with no label',
        () =>
          xmlResponse(
            recordOf('2402.00002', '<version><date>Thu, 01 Feb 2024 10:00:00 GMT</date></version>'),
          ),
      ],
      ['no record for a paper the lookup found', () => xmlResponse(NO_SUCH_RECORD)],
    ];
    for (const [name, answer] of failures) {
      it(`marks that one entry on ${name}, with the papers and the other histories complete`, async () => {
        serveArxiv({ records: { '2402.00002': answer } });
        const ids = papers(3);
        const { output, text } = await lookUp({ paper_ids: ids, include_versions: true });

        // One request per history: a failed one is not sent again.
        expect(sent()).toEqual([`api ${ids.join(',')}`, ...ids.map((id) => `oai ${id}`)]);
        expect(output.papers.map((paper) => paper.id)).toEqual(ids.map((id) => `${id}v1`));
        expect(output.not_found).toBeUndefined();
        expect(output.version_history).toEqual([
          expect.objectContaining({ id: '2402.00001', versions: expect.any(Array) }),
          unavailable('2402.00002'),
          expect.objectContaining({ id: '2402.00003', versions: expect.any(Array) }),
        ]);
        expect(text).toContain('- 2402.00002 (history_unavailable)');
      });
    }

    const refusals: [name: string, answer: Answer][] = [
      ['HTTP 429', () => new Response('Rate exceeded.', { status: 429 })],
      [
        'a 200 "Rate exceeded." body',
        () => new Response('Rate exceeded.', { headers: { 'content-type': 'text/plain' } }),
      ],
      [
        "OAI-PMH's 503 with a Retry-After",
        () => new Response('busy', { status: 503, headers: { 'retry-after': '10' } }),
      ],
      ['an HTTP 403 refusing this server', () => new Response('<html/>', { status: 403 })],
      [
        'a request that hangs to its timeout',
        () => {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        },
      ],
    ];
    for (const [name, answer] of refusals) {
      it(`stops sending after ${name}, keeping the histories already read`, async () => {
        serveArxiv({ records: { '2402.00002': answer } });
        const ids = papers(4);
        const { output } = await lookUp({ paper_ids: ids, include_versions: true });

        expect(sent()).toEqual([`api ${ids.join(',')}`, 'oai 2402.00001', 'oai 2402.00002']);
        expect(output.papers).toHaveLength(4);
        expect(output.version_history).toEqual([
          expect.objectContaining({ id: '2402.00001', versions: expect.any(Array) }),
          ...ids.slice(1).map(unavailable),
        ]);
      });
    }

    it('fails with the lookup error, reading no history, when the papers themselves are throttled', async () => {
      serveArxiv({ api: () => new Response('Rate exceeded.', { status: 429 }) });
      const { error } = await failure({ paper_ids: ['2401.00001'], include_versions: true });
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited' },
      });
      expect(sent()).toEqual(['api 2401.00001']);
    });
  });
});

// ---------------------------------------------------------------------------
// With the local mirror
// ---------------------------------------------------------------------------

describe('arxiv_get_metadata include_versions with the mirror enabled', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-version-history-test-'));
    config.mirrorEnabled = true;
    config.mirrorPath = join(dir, 'mirror.db');
    const store = await MirrorStore.open(join(dir, 'mirror.db'));
    store.applyBatch(
      [
        {
          paper_id: '1706.03762',
          identifier: 'oai:arXiv.org:1706.03762',
          datestamp: '2023-08-03',
          title: 'Attention Is All You Need',
          authors: 'Ashish Vaswani',
          abstract: 'The dominant sequence transduction models.',
          categories: 'cs.CL cs.LG',
          versions: (VERSION_DATES['1706.03762'] ?? []).map((date, i) => ({
            version: `v${i + 1}`,
            date,
          })),
        },
      ],
      [],
    );
    store.writeHarvestState({
      status: 'complete',
      started_at: '2026-12-01T00:00:00Z',
      completed_at: '2026-12-01T01:00:00Z',
      last_datestamp: '2023-08-03',
      total_records: 1,
    });
    store.close();
  });

  afterEach(async () => {
    resetStore();
    await rm(dir, { recursive: true, force: true });
  });

  it('answers the paper from the mirror and its history from arXiv', async () => {
    serveArxiv();
    const { output } = await lookUp({ paper_ids: ['1706.03762'], include_versions: true });

    expect(sent()).toEqual(['oai 1706.03762']);
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v7']);
    expect(output.version_history?.[0]).toHaveProperty('versions.length', 7);
  });

  it('dates a version the mirror lacks when live fallback is off, in place of version_unavailable', async () => {
    serveArxiv();
    config.mirrorFallbackLive = false;
    const { output } = await lookUp({ paper_ids: ['1706.03762v1'], include_versions: true });

    expect(sent()).toEqual(['oai 1706.03762']);
    expect(output.papers).toEqual([]);
    expect(output.not_found?.[0]?.reason).toBe('version_not_in_mirror');
    expect(output.version_history?.[0]).toMatchObject({
      versions: expect.arrayContaining([{ id: '1706.03762v1', submitted: '2017-06-12T17:57:34Z' }]),
    });
  });

  it('asks arXiv about a paper the mirror does not hold when live fallback is off', async () => {
    serveArxiv();
    config.mirrorFallbackLive = false;
    const { output } = await lookUp({
      paper_ids: ['2401.00001', '2312.99999'],
      include_versions: true,
    });

    expect(sent()).toEqual(['oai 2401.00001', 'oai 2312.99999']);
    expect(output.papers).toEqual([]);
    // Only the second is ruled out: arXiv answered that it has no record of it (#143).
    expect(output.not_found).toEqual([
      { id: '2401.00001', reason: 'not_in_mirror', detail: expect.any(String) },
      { id: '2312.99999', reason: 'not_in_arxiv' },
    ]);
    // arXiv has no record of the second, so it gets no entry.
    expect(output.version_history).toEqual([
      {
        id: '2401.00001',
        versions: [{ id: '2401.00001v1', submitted: '2023-11-18T05:01:37Z' }],
      },
    ]);
  });

  it('fails no_match, live fallback off, for a paper arXiv answers it has no record of (#143)', async () => {
    serveArxiv();
    config.mirrorFallbackLive = false;
    const { error } = await failure({ paper_ids: ['2312.99999'], include_versions: true });

    expect(sent()).toEqual(['oai 2312.99999']);
    expect(error).toMatchObject({
      data: { reason: 'no_match', not_found: [{ id: '2312.99999', reason: 'not_in_arxiv' }] },
    });
  });

  it('fails not_in_mirror, live fallback off, when arXiv could not be asked for the record (#143)', async () => {
    serveArxiv({ records: { '2401.00001': () => new Response('busy', { status: 503 }) } });
    config.mirrorFallbackLive = false;
    const { error } = await failure({ paper_ids: ['2401.00001'], include_versions: true });

    expect(error).toMatchObject({
      message: expect.stringContaining("No version history could be read for '2401.00001'"),
      data: {
        reason: 'not_in_mirror',
        not_found: [{ id: '2401.00001', reason: 'not_in_mirror' }],
        version_history: [unavailable('2401.00001')],
      },
    });
  });

  it('reads no history after arXiv throttled the live part of the lookup', async () => {
    serveArxiv({ api: () => new Response('Rate exceeded.', { status: 429 }) });
    const { output } = await lookUp({
      paper_ids: ['1706.03762', '2401.00001'],
      include_versions: true,
    });

    expect(sent()).toEqual(['api 2401.00001']);
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v7']);
    expect(output.not_found?.[0]).toMatchObject({ id: '2401.00001', reason: 'live_lookup_failed' });
    // Neither entry claims anything: the second paper was never looked up.
    expect(output.version_history).toEqual([unavailable('1706.03762'), unavailable('2401.00001')]);
  });
});

// ---------------------------------------------------------------------------
// One deadline for the whole call, on a fake clock at the shipped timeouts
// ---------------------------------------------------------------------------

/** The request timeout of MCP SDK clients that set none of their own. */
const CLIENT_REQUEST_TIMEOUT_MS = 60_000;

/** Reject with `signal`'s reason once it aborts, as `fetch` does for a request in flight. */
const hang: Answer = (signal) =>
  new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

/** Answer with `body()` after `ms`, or fail as `fetch` does if the request is aborted first. */
const delayed =
  (ms: number, body: () => Response): Answer =>
  (signal) =>
    Promise.race([
      new Promise<Response>((resolve) => setTimeout(() => resolve(body()), ms)),
      hang(signal),
    ]);

describe('arxiv_get_metadata include_versions on one deadline', () => {
  beforeEach(() => {
    Object.assign(config, {
      requestDelayMs: 3000,
      apiTimeoutMs: 15_000,
      contentTimeoutMs: 30_000,
      readTimeoutMs: 50_000,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // `AbortSignal.timeout` runs on a timer vitest cannot fake.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
        ms,
      );
      return controller.signal;
    });
    initArxivService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Drive `call` on the fake clock until it settles; `elapsedMs` is how long that took. */
  async function timed<T>(call: () => Promise<T>): Promise<{ elapsedMs: number; value: T }> {
    const startedAt = Date.now();
    let settled = false;
    const outcome = call().finally(() => {
      settled = true;
    });
    outcome.catch(() => undefined);
    while (!settled && Date.now() - startedAt < 200_000) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(settled).toBe(true);
    const elapsedMs = Date.now() - startedAt;
    return { elapsedMs, value: await outcome };
  }

  /** Queue `count` lookups from other callers, each settling once its own request does. */
  const queueOthers = (count: number): Promise<unknown>[] =>
    Array.from({ length: count }, () =>
      getArxivService()
        .getPapers(['2402.00009'], createMockContext())
        .catch(() => undefined),
    );

  /** Let pending work run, without moving the fake clock, until the first request has gone out. */
  async function untilRequested(): Promise<void> {
    for (let turn = 0; mockFetch.mock.calls.length === 0; turn += 1) {
      if (turn === 1000) throw new Error('No request went out');
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  it('spaces five histories 3 s apart and settles as the last one answers', async () => {
    serveArxiv();
    const { elapsedMs, value } = await timed(() =>
      lookUp({ paper_ids: papers(5), include_versions: true }),
    );
    expect(value.output.version_history?.every((history) => 'versions' in history)).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(15_000);
    expect(elapsedMs).toBeLessThan(16_000);
  });

  it('returns the papers at the deadline, with each history it did not reach unavailable', async () => {
    // 10 s an answer and 3 s between requests: three histories fit before 50 s.
    const slow = (id: string) => delayed(10_000, () => xmlResponse(listedRecord(id)));
    const ids = papers(5);
    serveArxiv({ records: Object.fromEntries(ids.map((id) => [id, slow(id)])) });
    const { elapsedMs, value } = await timed(() =>
      lookUp({ paper_ids: ids, include_versions: true }),
    );

    expect(value.output.papers).toHaveLength(5);
    expect(value.output.version_history?.slice(0, 3).every((h) => 'versions' in h)).toBe(true);
    expect(value.output.version_history?.slice(3)).toEqual(ids.slice(3).map(unavailable));
    expect(sent()).toEqual([`api ${ids.join(',')}`, ...ids.slice(0, 4).map((id) => `oai ${id}`)]);
    expect(elapsedMs).toBeGreaterThanOrEqual(50_000);
    expect(elapsedMs).toBeLessThan(CLIENT_REQUEST_TIMEOUT_MS - 5000);
  });

  it('counts the wait behind other callers: the papers come back, their histories never sent', async () => {
    // Four other lookups queue up while this one is being answered, and hold the queue past 50 s.
    let requests = 0;
    serveArxiv({
      api: (signal) => {
        requests += 1;
        return requests === 1
          ? delayed(1000, () => answerIdList(['hep-th/9711200']))(signal)
          : hang(signal);
      },
    });
    const call = timed(() => lookUp({ paper_ids: ['hep-th/9711200'], include_versions: true }));
    await untilRequested();
    const others = queueOthers(4);
    const { elapsedMs, value } = await call;

    expect(sent().filter((request) => request.startsWith('oai'))).toEqual([]);
    expect(value.output.papers.map((paper) => paper.id)).toEqual(['hep-th/9711200v3']);
    expect(value.output.version_history).toEqual([unavailable('hep-th/9711200')]);
    expect(elapsedMs).toBeGreaterThanOrEqual(50_000);
    expect(elapsedMs).toBeLessThan(CLIENT_REQUEST_TIMEOUT_MS - 5000);
    await timed(() => Promise.all(others));
  });

  it('fails with a Timeout naming the lookup when the papers themselves are not reached in time', async () => {
    serveArxiv({ api: hang });
    const others = queueOthers(4);
    await untilRequested();
    const { elapsedMs, value } = await timed(() =>
      failure({ paper_ids: ['hep-th/9711200'], include_versions: true }),
    );

    const message =
      'Looking up arXiv papers timed out after 50000ms; its arXiv API lookup had not finished.';
    expect(value.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message,
      data: { ids: ['hep-th/9711200'], timeoutMs: 50_000 },
    });
    expect(value.text).toContain(message);
    expect(elapsedMs).toBeLessThan(CLIENT_REQUEST_TIMEOUT_MS - 5000);
    expect(sent().filter((request) => request.includes('hep-th'))).toEqual([]);
    await timed(() => Promise.all(others));
  });

  // A lookup alone is one request, but its wait behind other callers has no bound of its own (#163).
  it.each([
    [
      'a call without the flag',
      async () => (await failure({ paper_ids: ['hep-th/9711200'] })).error,
    ],
    [
      'arxiv://paper/{paperId}',
      () =>
        Promise.resolve(
          paperResource.handler(
            { paperId: 'hep-th%2F9711200' },
            createMockContext({ errors: paperResource.errors! }) as Parameters<
              typeof paperResource.handler
            >[1],
          ),
        ).then(
          () => undefined,
          (err: unknown) => err,
        ),
    ],
  ])('bounds %s that waits behind other callers', async (_surface, call) => {
    serveArxiv({ api: hang });
    const others = queueOthers(4);
    await untilRequested();
    const { elapsedMs, value } = await timed(call);

    expect(value).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message:
        'Looking up arXiv papers timed out after 50000ms; its arXiv API lookup had not finished.',
      data: { ids: ['hep-th/9711200'], timeoutMs: 50_000 },
    });
    expect(elapsedMs).toBeLessThan(CLIENT_REQUEST_TIMEOUT_MS - 5000);
    expect(sent().filter((request) => request.includes('hep-th'))).toEqual([]);
    await timed(() => Promise.all(others));
  });

  it('answers a call without the flag that waits behind other callers and still has time', async () => {
    let requests = 0;
    serveArxiv({
      api: (signal) => {
        requests += 1;
        return requests <= 2 ? hang(signal) : answerIdList(['hep-th/9711200']);
      },
    });
    const others = queueOthers(2);
    await untilRequested();
    const { elapsedMs, value } = await timed(() => lookUp({ paper_ids: ['hep-th/9711200'] }));
    expect(value.output.papers.map((paper) => paper.id)).toEqual(['hep-th/9711200v3']);
    // Two lookups of 15 s, each followed by the 3 s gap, went first.
    expect(elapsedMs).toBeGreaterThanOrEqual(36_000);
    await Promise.all(others);
  });

  // The framework reports a cancelled call whatever the handler returns, so the
  // service's own answer is read here.
  it('rejects with the caller’s reason, logging no unavailable history, when cancelled at any point', async () => {
    for (const cancelAfterMs of [1000, 8000]) {
      initArxivService();
      serveArxiv({ records: { '2402.00002': hang } });
      const controller = new AbortController();
      const reason = new DOMException('The client cancelled the call.', 'AbortError');
      setTimeout(() => controller.abort(reason), cancelAfterMs);
      const ctx = createMockContext({ signal: controller.signal });
      const { value } = await timed(() =>
        getArxivService()
          .getPapersWithVersions(papers(2), ctx)
          .catch((err: unknown) => err),
      );
      expect(value, String(cancelAfterMs)).toBe(reason);
      expect((ctx.log as MockContextLogger).calls.map((call) => call.level)).not.toContain(
        'warning',
      );
    }

    // Cancelled as the last history arrives: nothing is left to wait for, and it still fails.
    initArxivService();
    const controller = new AbortController();
    const reason = new DOMException('The client cancelled the call.', 'AbortError');
    serveArxiv({
      records: {
        '2402.00001': () => {
          const response = xmlResponse(listedRecord('2402.00001'));
          const text = response.text.bind(response);
          return Object.assign(response, {
            text: async () => {
              const body = await text();
              controller.abort(reason);
              return body;
            },
          });
        },
      },
    });
    const { value } = await timed(() =>
      getArxivService()
        .getPapersWithVersions(papers(1), createMockContext({ signal: controller.signal }))
        .catch((err: unknown) => err),
    );
    expect(value).toBe(reason);
  });

  it('fails as cancelled, never as a partial result, when cancelled during a history or the wait for one', async () => {
    const waits: [name: string, cancelAfterMs: number, requests: string[]][] = [
      ['the wait for the first history', 1000, ['api 2402.00001,2402.00002']],
      [
        'the second history',
        8000,
        ['api 2402.00001,2402.00002', 'oai 2402.00001', 'oai 2402.00002'],
      ],
    ];
    for (const [name, cancelAfterMs, requests] of waits) {
      initArxivService();
      mockFetch.mockClear();
      serveArxiv({ records: { '2402.00002': hang } });
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException('The client cancelled the call.', 'AbortError')),
        cancelAfterMs,
      );
      const { elapsedMs, value } = await timed(() =>
        failure({ paper_ids: papers(2), include_versions: true }, controller.signal),
      );

      expect(value.error, name).toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: 'The client cancelled the call.',
      });
      expect(value.text, name).not.toContain('2402.00001');
      expect(elapsedMs, name).toBeLessThan(cancelAfterMs + 500);
      expect(sent(), name).toEqual(requests);
    }
  });
});
