/**
 * @fileoverview Compare live Atom and SQLite mirror routes over a fixed corpus.
 * The upstream fake asserts the exact request; the mirror must perform no fetch.
 * Both routes run through the tool contract, including content and enrichment.
 * @module services/arxiv/mirror/parity.test
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { arxivGetMetadata } from '@/mcp-server/tools/definitions/arxiv-get-metadata.tool.js';
import { arxivSearchPapers } from '@/mcp-server/tools/definitions/arxiv-search-papers.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import { parseListRecords } from '@/services/arxiv/mirror/harvester.js';
import { searchInThread } from '@/services/arxiv/mirror/reader.js';
import { MirrorStore, resetStore } from '@/services/arxiv/mirror/store.js';
import type { ArxivRawRecord } from '@/services/arxiv/mirror/types.js';
import { readCommonMarkText } from '../../../helpers/commonmark-text.js';

const records: ArxivRawRecord[] = [
  {
    paper_id: '2401.10001',
    identifier: 'oai:arXiv.org:2401.10001',
    datestamp: '2024-01-22',
    title: 'Transformer Methods',
    authors: 'Alice Smith, Bob Jones',
    abstract: 'Attention for language models.',
    categories: 'cs.LG cs.CL',
    comments: 'Includes a convergence proof',
    journal_ref: 'Journal of Learning',
    doi: '10.1234/fixture',
    versions: [
      { version: 'v1', date: '2024-01-10T00:00:00.000Z' },
      { version: 'v2', date: '2024-01-22T00:00:00.000Z' },
    ],
  },
  {
    paper_id: '2401.10002',
    identifier: 'oai:arXiv.org:2401.10002',
    datestamp: '2024-01-15',
    title: 'Dark Matter Observations',
    authors: 'Donald Knuth',
    abstract: 'A study of cosmic structure.',
    categories: 'astro-ph.CO',
    versions: [{ version: 'v1', date: '2024-01-15T00:00:00.000Z' }],
  },
  {
    paper_id: '2401.10003',
    identifier: 'oai:arXiv.org:2401.10003',
    datestamp: '2024-01-20',
    title: 'Transformer Architecture',
    authors: 'Carol Adams',
    abstract: 'Attention models for vision.',
    categories: 'cs.CV',
    versions: [{ version: 'v1', date: '2024-01-20T00:00:00.000Z' }],
  },
  {
    // Text that reads as a number must keep its spelling on both paths (#45).
    paper_id: '2401.10004',
    identifier: 'oai:arXiv.org:2401.10004',
    datestamp: '2024-01-12',
    title: 'Numeric Comment Fields',
    authors: 'Erin Example',
    abstract: 'Notes with numeric metadata.',
    categories: 'math.NT',
    comments: '1.10',
    journal_ref: '007',
    versions: [{ version: 'v1', date: '2024-01-12T00:00:00.000Z' }],
  },
  // Issue #99: one paper per alias pair, listed as arXivRaw lists it (both codes).
  ...(
    [
      ['2401.10005', 'Polytopic Splines', 'math.NA cs.NA', '2024-01-13'],
      ['2401.10006', 'Polytopic Controllers', 'eess.SY cs.SY', '2024-01-14'],
      ['2401.10007', 'Polytopic Codes', 'cs.IT math.IT', '2024-01-16'],
      ['2401.10008', 'Polytopic Operators', 'math-ph math.MP', '2024-01-17'],
      ['2401.10009', 'Polytopic Estimators', 'math.ST stat.TH', '2024-01-18'],
      ['2401.10010', 'Polytopic Markets', 'econ.GN q-fin.EC', '2024-01-19'],
    ] as const
  ).map(([paper_id, title, categories, date]) => ({
    paper_id,
    identifier: `oai:arXiv.org:${paper_id}`,
    datestamp: date,
    title,
    authors: 'Grace Hopper',
    abstract: 'Bounds on a polytope.',
    categories,
    versions: [{ version: 'v1', date: `${date}T00:00:00.000Z` }],
  })),
  // Issue #106: a hyphenated pair of title words, and the same two words apart.
  ...(
    [
      ['2401.10011', 'Sobolev-Poincaré Inequalities', '2024-01-21'],
      ['2401.10012', 'Sobolev and Poincaré Constants', '2024-01-22'],
    ] as const
  ).map(([paper_id, title, date]) => ({
    paper_id,
    identifier: `oai:arXiv.org:${paper_id}`,
    datestamp: date,
    title,
    authors: 'Ida Example',
    abstract: 'Constants for elliptic operators.',
    categories: 'math.AP',
    versions: [{ version: 'v1', date: `${date}T00:00:00.000Z` }],
  })),
  // Issue #112: two inflections of one title word, and two surnames one letter apart.
  ...(
    [
      [
        '2401.10013',
        'Twisted Bilayers',
        'Jane Williams',
        'Exactly solvable lattices.',
        '2024-01-23',
      ],
      ['2401.10014', 'Twisting Moduli', 'Karl William', 'An exact sequence.', '2024-01-24'],
    ] as const
  ).map(([paper_id, title, authors, abstract, date]) => ({
    paper_id,
    identifier: `oai:arXiv.org:${paper_id}`,
    datestamp: date,
    title,
    authors,
    abstract,
    categories: 'cond-mat.str-el',
    versions: [{ version: 'v1', date: `${date}T00:00:00.000Z` }],
  })),
];

/**
 * The `<category>` terms the Atom API lists for the alias-pair papers: the
 * canonical code alone (arxiv-base `CATEGORY_ALIASES`). Every other record's
 * Atom terms are its arXivRaw list.
 */
const ATOM_CATEGORIES = new Map([
  ['2401.10005', 'math.NA'],
  ['2401.10006', 'eess.SY'],
  ['2401.10007', 'cs.IT'],
  ['2401.10008', 'math-ph'],
  ['2401.10009', 'math.ST'],
  ['2401.10010', 'econ.GN'],
]);

/** An instant in the arXiv API's form: whole seconds, no fraction (`2024-01-10T00:00:00Z`). */
const apiDate = (iso: string) => iso.replace(/\.000Z$/, 'Z');

/** Encode the fixed upstream record shape without invoking server normalization. */
function atom(record: ArxivRawRecord): string {
  const first = record.versions[0]!;
  const last = record.versions.at(-1)!;
  return `<entry>
    <id>http://arxiv.org/abs/${record.paper_id}${last.version}</id>
    <title>${record.title}</title><summary>${record.abstract}</summary>
    ${record.authors
      .split(', ')
      .map((name) => `<author><name>${name}</name></author>`)
      .join('')}
    ${(ATOM_CATEGORIES.get(record.paper_id) ?? record.categories)
      .split(' ')
      .map((category) => `<category term="${category}"/>`)
      .join('')}
    <published>${apiDate(first.date)}</published><updated>${apiDate(last.date)}</updated>
    ${record.comments ? `<arxiv:comment>${record.comments}</arxiv:comment>` : ''}
    ${record.journal_ref ? `<arxiv:journal_ref>${record.journal_ref}</arxiv:journal_ref>` : ''}
    ${record.doi ? `<arxiv:doi>${record.doi}</arxiv:doi>` : ''}
  </entry>`;
}

describe('mirror and live search contract parity', () => {
  /** When the mirror's one harvest completed. */
  const HARVESTED_AT = '2024-01-23T00:00:00.000Z';

  /**
   * Both surfaces of a live answer as the mirror gives the same page: equal but
   * for the fields that say which backend answered (#138).
   */
  function asMirrorServed(live: Awaited<ReturnType<typeof runToolContract>>) {
    expect(live.structuredContent).toMatchObject({ metadataSource: 'arxiv_api' });
    return {
      structuredContent: {
        ...(live.structuredContent as object),
        metadataSource: 'mirror',
        mirrorHarvestedAt: HARVESTED_AT,
      },
      content: live.content.map((block) =>
        block.type === 'text'
          ? {
              ...block,
              text: block.text.replace(
                '**Metadata Source:** `arxiv_api`',
                `**Metadata Source:** \`mirror\`\n**Mirror Harvested At:** \`${HARVESTED_AT}\``,
              ),
            }
          : block,
      ),
    };
  }

  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'arxiv-parity-'));
    vi.stubEnv('ARXIV_MIRROR_PATH', join(directory, 'mirror.db'));
    vi.stubEnv('ARXIV_MIRROR_ENABLED', 'false');
    vi.stubEnv('ARXIV_MIRROR_RECENT_DAYS_LIVE', '0');
    vi.stubEnv('ARXIV_REQUEST_DELAY_MS', '0');
    vi.stubEnv('ARXIV_API_BASE_URL', 'https://export.arxiv.org/api');
    resetServerConfig();
    resetStore();
    const store = await MirrorStore.open(join(directory, 'mirror.db'));
    try {
      store.applyBatch(records, []);
      store.writeHarvestState({
        status: 'complete',
        completed_at: HARVESTED_AT,
        total_records: 3,
      });
    } finally {
      store.close();
    }
    initArxivService();
  });

  afterEach(async () => {
    resetStore();
    resetServerConfig();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  const cases = [
    {
      query: 'ti:transformer AND cat:cs.LG',
      expectedQuery: 'ti:transformer AND cat:cs.LG',
      ids: [0],
    },
    { query: 'au:knuth', expectedQuery: 'au:knuth', ids: [1] },
    { query: 'all:"dark matter"', expectedQuery: 'all:"dark matter"', ids: [1] },
    { query: 'all:convergence', expectedQuery: 'all:convergence', ids: [0] },
    { query: 'jr:Learning', expectedQuery: 'jr:Learning', ids: [0] },
    { query: 'au:erin', expectedQuery: 'au:erin', ids: [3] },
    {
      query: 'ti:transformer',
      category: 'cs',
      expectedQuery: '(ti:transformer) AND (cat:cs* OR cat:math.NA OR cat:eess.SY)',
      ids: [0, 2],
    },
    {
      query: 'ti:transformer',
      submitted_from: '2024-01-15',
      submitted_to: '2024-01-31',
      expectedQuery: '(ti:transformer) AND submittedDate:[202401150000 TO 202402010000]',
      ids: [2],
    },
    {
      query: 'ti:transformer',
      expectedQuery: 'ti:transformer',
      ids: [0, 2],
      start: 1,
      max_results: 1,
    },
    { query: 'ti:transformer', expectedQuery: 'ti:transformer', ids: [0, 2], max_results: 1 },
    // Past the per-call cap both paths serve 500 (#51, #120).
    { query: 'ti:transformer', expectedQuery: 'ti:transformer', ids: [0, 2], max_results: 2_000 },
    // The deepest full page arXiv serves: start + max_results = 10,000 (#56).
    { query: 'ti:transformer', expectedQuery: 'ti:transformer', ids: [0, 2], start: 9_990 },
    { query: 'ti:unfindable', expectedQuery: 'ti:unfindable', ids: [] },
    // Boolean operators around lifted operands keep arXiv's meaning (#65): each
    // AND-ed cat: is its own filter, and every operator groups to the right (#82).
    {
      query: 'cat:cs AND cat:cs.CL',
      expectedQuery: '(cat:cs* OR cat:math.NA OR cat:eess.SY) AND cat:cs.CL',
      ids: [0],
    },
    // An OR-ed set of cat: operands is one filter: each code admits one paper,
    // and together they keep out the third paper the residual matches.
    {
      query: '(cat:cs.LG OR cat:astro-ph.CO) AND (ti:transformer OR ti:dark)',
      expectedQuery: '(cat:cs.LG OR cat:astro-ph.CO) AND (ti:transformer OR ti:dark)',
      ids: [0, 1],
    },
    {
      query: 'ti:transformer ANDNOT abs:vision AND ti:architecture',
      expectedQuery: 'ti:transformer ANDNOT abs:vision AND ti:architecture',
      ids: [0],
    },
    {
      query: 'ti:transformer AND cat:cs ANDNOT abs:language',
      expectedQuery:
        'ti:transformer AND (cat:cs* OR cat:math.NA OR cat:eess.SY) ANDNOT abs:language',
      ids: [2],
    },
    // arXiv's grammar (#82): adjacency is OR, and everything right of an ANDNOT
    // is one operand.
    { query: 'ti:transformer ti:dark', expectedQuery: 'ti:transformer ti:dark', ids: [0, 1, 2] },
    {
      query: 'ti:transformer ANDNOT abs:vision OR ti:dark',
      expectedQuery: 'ti:transformer ANDNOT abs:vision OR ti:dark',
      ids: [0],
    },
    // Issue #99: an alias code means its canonical code on both paths, and each
    // paper lists the canonical code alone, as the API lists it.
    {
      query: 'ti:polytopic AND cat:cs.NA',
      expectedQuery: 'ti:polytopic AND cat:math.NA',
      ids: [4],
    },
    {
      query: 'ti:polytopic',
      category: 'cs.SY',
      expectedQuery: '(ti:polytopic) AND cat:eess.SY',
      ids: [5],
    },
    {
      query:
        'ti:polytopic AND (cat:cs.NA OR cat:cs.SY OR cat:math.IT OR cat:math.MP OR cat:stat.TH OR cat:q-fin.EC)',
      expectedQuery:
        'ti:polytopic AND (cat:math.NA OR cat:eess.SY OR cat:cs.IT OR cat:math-ph OR cat:math.ST OR cat:econ.GN)',
      ids: [4, 5, 6, 7, 8, 9],
    },
    // An archive, or a wildcard the caller wrote, reaches the canonical codes of
    // the aliases inside it.
    {
      query: 'ti:polytopic',
      category: 'cs',
      expectedQuery: '(ti:polytopic) AND (cat:cs* OR cat:math.NA OR cat:eess.SY)',
      ids: [4, 5, 6],
    },
    {
      query: 'ti:polytopic AND cat:cs.*',
      expectedQuery: 'ti:polytopic AND (cat:cs.* OR cat:math.NA OR cat:eess.SY)',
      ids: [4, 5, 6],
    },
    {
      query: 'ti:polytopic',
      category: 'math',
      expectedQuery: '(ti:polytopic) AND (cat:math.* OR cat:math OR cat:cs.IT OR cat:math-ph)',
      ids: [4, 6, 7, 8],
    },
    {
      query: 'ti:polytopic',
      category: 'stat',
      expectedQuery: '(ti:polytopic) AND (cat:stat* OR cat:math.ST)',
      ids: [8],
    },
    {
      query: 'ti:polytopic',
      category: 'q-fin',
      expectedQuery: '(ti:polytopic) AND (cat:q-fin* OR cat:econ.GN)',
      ids: [9],
    },
    // Issue #106: an unquoted hyphenated title word is the AND of its parts, and
    // each part matches the hyphenated title, as arXiv's title search reads them.
    { query: 'ti:Sobolev-Poincaré', expectedQuery: 'ti:Sobolev-Poincaré', ids: [10, 11] },
    { query: 'ti:Poincaré', expectedQuery: 'ti:Poincaré', ids: [10, 11] },
    // Issue #113: so is a value split at `/` or another in-word separator — the
    // AND of its parts, not the phrase the tokenizer would make of it.
    { query: 'ti:Sobolev/Poincaré', expectedQuery: 'ti:Sobolev/Poincaré', ids: [10, 11] },
    // Issue #112: arXiv stems title and abstract words (Porter), and matches an
    // author name as written.
    { query: 'ti:twisting', expectedQuery: 'ti:twisting', ids: [12, 13] },
    {
      query: 'abs:exactly ANDNOT abs:exact',
      expectedQuery: 'abs:exactly ANDNOT abs:exact',
      ids: [12],
    },
    { query: 'au:Williams', expectedQuery: 'au:Williams', ids: [12] },
    { query: 'au:William', expectedQuery: 'au:William', ids: [13] },
  ];

  // Issue #65: a filter the mirror cannot apply as arXiv does sends the query
  // live with the mirror enabled too, so both runs return arXiv's answer.
  it('answers a cat: OR-ed with a term from the live API whether or not the mirror is enabled', async () => {
    const input = { query: 'ti:transformer OR cat:astro-ph.CO', sort_by: 'submitted' as const };
    const fetch = vi.fn(async (request: string | URL | Request) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      expect(url.searchParams.get('search_query')).toBe('ti:transformer OR cat:astro-ph.CO');
      return new Response(
        `<feed xmlns="http://www.w3.org/2005/Atom"
        xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
        xmlns:arxiv="http://arxiv.org/schemas/atom">
        <opensearch:totalResults>3</opensearch:totalResults>
        <opensearch:startIndex>0</opensearch:startIndex>
        ${[0, 1, 2].map((index) => atom(records[index]!)).join('')}</feed>`,
        { headers: { 'content-type': 'application/atom+xml' } },
      );
    });
    vi.stubGlobal('fetch', fetch);
    const live = await runToolContract(arxivSearchPapers, input);
    expect(live.isError, JSON.stringify(live)).not.toBe(true);

    vi.stubEnv('ARXIV_MIRROR_ENABLED', 'true');
    resetServerConfig();
    initArxivService();
    const mirror = await runToolContract(arxivSearchPapers, input);
    expect(mirror.isError, JSON.stringify(mirror)).not.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(mirror.structuredContent).toEqual(live.structuredContent);
    expect(mirror.content).toEqual(live.content);
    expect(
      (mirror.structuredContent as { papers: { id: string }[] }).papers.map((paper) => paper.id),
    ).toEqual(['2401.10001v2', '2401.10002v1', '2401.10003v1']);
  });

  // Issue #56: past arXiv's 10,000-result limit the two paths part ways — the
  // live path refuses before any request, the mirror keeps serving the page.
  it('refuses start=10000 on the live path without a request, while the mirror serves it', async () => {
    const input = { query: 'ti:transformer', start: 10_000 };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const live = await runToolContract(arxivSearchPapers, input);
    expect(live.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(
      (live.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
    ).toBe('start_beyond_result_limit');

    vi.stubEnv('ARXIV_MIRROR_ENABLED', 'true');
    resetServerConfig();
    initArxivService();
    const mirror = await runToolContract(arxivSearchPapers, input);
    expect(mirror.isError, JSON.stringify(mirror)).not.toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(mirror.structuredContent).toMatchObject({
      papers: [],
      totalFound: 2,
      pageStart: 10_000,
      notice: 'Offset 10000 exceeds total results (2). Last valid page starts at 1.',
    });
  });

  // Issue #99: the echo of a filter that reaches alias canonicals replays to the same papers.
  it('replays the effective query of an archive holding aliases to the same papers on both paths', async () => {
    const order = { sort_by: 'submitted' as const, sort_order: 'ascending' as const };
    const sent: string[] = [];
    const fetch = vi.fn(async (request: string | URL | Request) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      sent.push(url.searchParams.get('search_query') ?? '');
      return new Response(
        `<feed xmlns="http://www.w3.org/2005/Atom"
        xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
        xmlns:arxiv="http://arxiv.org/schemas/atom">
        <opensearch:totalResults>3</opensearch:totalResults>
        <opensearch:startIndex>0</opensearch:startIndex>
        ${[4, 5, 6].map((index) => atom(records[index]!)).join('')}</feed>`,
        { headers: { 'content-type': 'application/atom+xml' } },
      );
    });
    vi.stubGlobal('fetch', fetch);
    const effectiveQuery = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { effectiveQuery: string }).effectiveQuery;
    const ids = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { papers: { id: string }[] }).papers.map((paper) => paper.id);

    const live = await runToolContract(arxivSearchPapers, {
      query: 'ti:polytopic',
      category: 'cs',
      ...order,
    });
    const echo = effectiveQuery(live);
    expect(echo).toBe('(ti:polytopic) AND (cat:cs* OR cat:math.NA OR cat:eess.SY)');
    await runToolContract(arxivSearchPapers, { query: echo, ...order });
    // The replay expands its `cat:cs*` once more: the OR set it sends names the same codes.
    expect(sent).toEqual([
      echo,
      '(ti:polytopic) AND ((cat:cs* OR cat:math.NA OR cat:eess.SY) OR cat:math.NA OR cat:eess.SY)',
    ]);

    vi.stubEnv('ARXIV_MIRROR_ENABLED', 'true');
    resetServerConfig();
    initArxivService();
    const mirror = await runToolContract(arxivSearchPapers, {
      query: 'ti:polytopic',
      category: 'cs',
      ...order,
    });
    const replayed = await runToolContract(arxivSearchPapers, { query: echo, ...order });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(mirror.structuredContent).toEqual(asMirrorServed(live).structuredContent);
    expect(ids(mirror)).toEqual(['2401.10005v1', '2401.10006v1', '2401.10007v1']);
    expect(ids(replayed)).toEqual(ids(mirror));
    expect(effectiveQuery(replayed)).toBe(sent[1]);
  });

  for (const example of cases) {
    it(`${example.query}${example.category ? `, category=${example.category}` : ''}, start=${example.start ?? 0}, limit=${example.max_results ?? 10}`, async () => {
      const { ids, expectedQuery, ...args } = example;
      const input = { ...args, sort_by: 'submitted' as const, sort_order: 'ascending' as const };
      const start = example.start ?? 0;
      const limit = Math.min(example.max_results ?? 10, 500);
      const page = ids.slice(start, start + limit).map((index) => records[index]!);
      const fetch = vi.fn(async (request: string | URL | Request) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        expect(url.origin + url.pathname).toBe('https://export.arxiv.org/api/query');
        expect(Object.fromEntries(url.searchParams)).toEqual({
          search_query: expectedQuery,
          start: String(start),
          max_results: String(limit),
          sortBy: 'submittedDate',
          sortOrder: 'ascending',
        });
        return new Response(
          `<feed xmlns="http://www.w3.org/2005/Atom"
          xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
          xmlns:arxiv="http://arxiv.org/schemas/atom">
          <opensearch:totalResults>${ids.length}</opensearch:totalResults>
          <opensearch:startIndex>${start}</opensearch:startIndex>
          ${page.map(atom).join('')}</feed>`,
          { headers: { 'content-type': 'application/atom+xml' } },
        );
      });
      vi.stubGlobal('fetch', fetch);
      const live = await runToolContract(arxivSearchPapers, input);
      expect(live.isError, JSON.stringify(live)).not.toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);

      vi.stubEnv('ARXIV_MIRROR_ENABLED', 'true');
      resetServerConfig();
      initArxivService();
      const mirror = await runToolContract(arxivSearchPapers, input);
      expect(mirror.isError, JSON.stringify(mirror)).not.toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      const expected = asMirrorServed(live);
      expect(mirror.structuredContent).toEqual(expected.structuredContent);
      expect(mirror.content).toEqual(expected.content);
      const papers = arxivSearchPapers.output.parse(mirror.structuredContent).papers;
      expect(papers.map((paper) => paper.id)).toEqual(
        page.map((record) => `${record.paper_id}${record.versions.at(-1)!.version}`),
      );
      const text = mirror.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      // The query echo trailer is Markdown-encoded: read it back as a CommonMark parse does.
      expect(readCommonMarkText(text)).toContain(expectedQuery);
      for (const paper of papers) {
        for (const value of [
          paper.id,
          paper.title,
          paper.abstract,
          paper.pdf_url,
          paper.abstract_url,
          paper.published,
          paper.updated,
          ...paper.authors,
          ...paper.categories,
          ...[paper.comment, paper.journal_ref, paper.doi].filter((value) => value !== undefined),
        ]) {
          expect(text).toContain(value);
        }
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Issue #89 — a paper reads the same on both paths. The pairs are arXivRaw
// records and the Atom entries arXiv's API served for the same papers, so the
// expected text is arXiv's own conversion and author split, not this server's.
// ---------------------------------------------------------------------------

describe('mirror and live metadata parity on arXiv-served record pairs (#89)', () => {
  const fixtures = fileURLToPath(new URL('../../../fixtures/arxiv-metadata/', import.meta.url));
  const unzip = (file: string) => gunzipSync(readFileSync(join(fixtures, file))).toString('utf8');
  const meta = JSON.parse(readFileSync(join(fixtures, 'meta.json'), 'utf8')) as {
    license: { id: string; url: string };
    pairs: { id: string; license: string }[];
  };
  const oai = unzip('oai-arxivraw.xml.gz');
  const entries = new Map(
    [...unzip('atom.xml.gz').matchAll(/<entry>[\s\S]*?<\/entry>/g)].map(([entry]) => [
      /<id>http:\/\/arxiv\.org\/abs\/(.+?)v\d+<\/id>/.exec(entry)?.[1] ?? '',
      entry,
    ]),
  );
  /**
   * arxiv-base rejoins a `, Jr.` suffix to the name before it; the API returns
   * `James F. Leathrum,` and drops the suffix. The mirror keeps arxiv-base's
   * reading, so this one paper is compared on its own.
   */
  const SUFFIX_PAPER = '2610.24335';
  /**
   * Papers whose arXivRaw categories list both codes of an alias pair
   * (`math.NA cs.NA`, `math-ph math.MP`, `math.ST stat.TH`, …) where the API
   * lists the canonical code alone (#99).
   */
  const ALIAS_PAPERS = [
    '2403.00682',
    '2502.06399',
    '2502.13098',
    '2506.07939',
    '2509.18059',
    '2511.08647',
    '2608.12143',
    '2609.28762',
    '2610.09249',
    '2610.24166',
    '2610.24192',
  ];
  const ids = meta.pairs.map((pair) => pair.id);
  const compared = ids.filter((id) => id !== SUFFIX_PAPER);
  const tenEach = (list: string[]) =>
    Array.from({ length: Math.ceil(list.length / 10) }, (_, k) => list.slice(k * 10, k * 10 + 10));

  /** The arXiv API's answer to one `id_list` lookup, built from the stored entries. */
  const fetchAtom = vi.fn(async (request: string | URL | Request) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    const requested = (url.searchParams.get('id_list') ?? '').split(',');
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>${requested.length}</opensearch:totalResults>
  <opensearch:startIndex>0</opensearch:startIndex>
  ${requested.map((id) => entries.get(id) ?? '').join('\n')}
</feed>`,
      { headers: { 'content-type': 'application/atom+xml' } },
    );
  });

  /** When the mirror's one harvest completed. */
  const HARVESTED_AT = '2026-10-21T00:00:00.000Z';

  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'arxiv-parity-pairs-'));
    vi.stubEnv('ARXIV_MIRROR_PATH', join(directory, 'mirror.db'));
    vi.stubEnv('ARXIV_MIRROR_ENABLED', 'false');
    vi.stubEnv('ARXIV_MIRROR_RECENT_DAYS_LIVE', '0');
    vi.stubEnv('ARXIV_REQUEST_DELAY_MS', '0');
    vi.stubEnv('ARXIV_API_BASE_URL', 'https://export.arxiv.org/api');
    resetServerConfig();
    resetStore();
    const store = await MirrorStore.open(join(directory, 'mirror.db'));
    try {
      store.applyBatch(parseListRecords(oai).records, []);
      store.writeHarvestState({
        status: 'complete',
        completed_at: HARVESTED_AT,
        total_records: ids.length,
      });
    } finally {
      store.close();
    }
    fetchAtom.mockClear();
    vi.stubGlobal('fetch', fetchAtom);
    initArxivService();
  });

  afterEach(async () => {
    resetStore();
    resetServerConfig();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  /** `arxiv_get_metadata` on each batch, live first, then from the mirror. */
  async function bothPaths(idBatches: string[][]) {
    const live = [];
    for (const paper_ids of idBatches)
      live.push(await runToolContract(arxivGetMetadata, { paper_ids }));
    expect(fetchAtom).toHaveBeenCalledTimes(idBatches.length);
    vi.stubEnv('ARXIV_MIRROR_ENABLED', 'true');
    resetServerConfig();
    initArxivService();
    const mirror = [];
    for (const paper_ids of idBatches) {
      mirror.push(await runToolContract(arxivGetMetadata, { paper_ids }));
    }
    // The mirror answered every lookup: no request beyond the live ones.
    expect(fetchAtom).toHaveBeenCalledTimes(idBatches.length);
    return { live, mirror };
  }

  type Paper = { authors: string[]; id: string } & Record<string, unknown>;
  const papersOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { papers: Paper[] }).papers;

  it('holds one CC0 record and one entry for every pair', () => {
    expect(meta.license).toEqual({
      id: 'CC0-1.0',
      url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      confirmedBy: 'https://info.arxiv.org/help/license/index.html',
    });
    expect(ids).toHaveLength(174);
    expect(meta.pairs.every((pair) => pair.license === 'CC0-1.0')).toBe(true);
    expect(
      parseListRecords(oai)
        .records.map((record) => record.paper_id)
        .sort(),
    ).toEqual([...ids].sort());
    expect([...entries.keys()].sort()).toEqual([...ids].sort());
  });

  it('returns the same structuredContent and content on both paths for every pair', async () => {
    expect(compared).toHaveLength(173);
    const { live, mirror } = await bothPaths(tenEach(compared));
    expect(mirror.flatMap(papersOf).map((paper) => paper.id.replace(/v\d+$/, ''))).toEqual(
      compared,
    );
    // Equal but for what says the mirror served every paper of the batch (#138).
    for (const [k, result] of mirror.entries()) {
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const served = papersOf(result).map((paper) => paper.id);
      expect(result.structuredContent).toEqual({
        ...(live[k]?.structuredContent as object),
        mirror_ids: served,
        mirror_harvested_at: HARVESTED_AT,
      });
      const [block] = live[k]?.content ?? [];
      const found = `Found ${served.length} of ${served.length} papers.`;
      expect(result.content).toEqual([
        {
          type: 'text',
          text: (block?.type === 'text' ? block.text : '').replace(
            found,
            `${found}\n\nFrom the local mirror, whose last harvest completed ${HARVESTED_AT}: ${served.join(', ')}. Any other paper came from arXiv.`,
          ),
        },
      ]);
    }
  });

  it('lists the canonical code alone for every alias pair, where arXivRaw lists both (#99)', async () => {
    const { live, mirror } = await bothPaths(tenEach(ALIAS_PAPERS));
    const pick = ({ id, primary_category, categories }: Paper) => ({
      id,
      primary_category,
      categories,
    });
    expect(mirror.flatMap(papersOf).map(pick)).toEqual(live.flatMap(papersOf).map(pick));
    const aliases = new Set(['cs.NA', 'cs.SY', 'math.IT', 'math.MP', 'q-fin.EC', 'stat.TH']);
    const listed = mirror.flatMap(papersOf).flatMap((paper) => paper.categories as string[]);
    expect(listed.filter((code) => aliases.has(code))).toEqual([]);
    // Not vacuous: every one of these papers stores an alias code.
    const stored = parseListRecords(oai).records.filter((record) =>
      ALIAS_PAPERS.includes(record.paper_id),
    );
    expect(stored).toHaveLength(ALIAS_PAPERS.length);
    for (const record of stored) {
      expect(record.categories.split(' ').some((code) => aliases.has(code))).toBe(true);
    }
  });

  it.each([
    // TeX in the text columns, converted as arXiv converts it.
    ['2610.24049', 'abstract', '$\\sim$4~Å from the line core'],
    ['2605.22701', 'abstract', '$L\\simeq \\ell_\u03c6$'],
    ['2607.23034', 'abstract', '$\\varphi:C_p^*(X)\\to C_p^*(Y)$'],
    ['2502.06399', 'abstract', 'order $α\\in (0,1)'],
    ['2610.24442', 'title', 'A proof of the strong Erdős--Frankl--Füredi cover-free conjecture'],
    ['2609.36176', 'comment', '©2026 IEEE. Personal use'],
    ['2610.24106', 'comment', '† Farid Zare and Timothy Hulshof contributed equally'],
  ])('converts %s %s as the API does', async (id, field, expected) => {
    const { live, mirror } = await bothPaths([[id]]);
    const [paper] = papersOf(mirror[0]!);
    expect(paper?.[field]).toContain(expected);
    expect(paper?.[field]).toBe(papersOf(live[0]!)[0]?.[field]);
  });

  it.each([
    ['1305.4829', ['Redouane Zamoum', 'Adeline Crépieux']],
    [
      '2610.24278',
      [
        'Dariush Wahdany',
        'Jesse Cresswell',
        'Naiqing Guan',
        'Atiyeh Ashari Ghomi',
        'Franziska Boenisch',
        'Adam Dziedzic',
      ],
    ],
    ['2610.07315', ['L. S. Klyachko']],
    [
      '2605.14781',
      ['Leon Davies', 'Qinggang Meng', 'Mohamad Saada', 'Baihua Li', 'Simon Sølvsten'],
    ],
    [
      '2610.24554',
      [
        'Yiğit C. Atılgan',
        'Aleyna Demirci',
        'Nazım Aksaker',
        'Ammar Abbas Elmas',
        'Mehmet Sarıgül',
        'Aysun Akyüz',
      ],
    ],
    ['2610.24106', ['Farid Zare†', 'Timothy Hulshof†', 'Ines Thiele', 'Ronan M. T. Fleming']],
  ])('lists the authors of %s as the API does', async (id, authors) => {
    const { live, mirror } = await bothPaths([[id]]);
    expect(papersOf(mirror[0]!)[0]?.authors).toEqual(authors);
    expect(papersOf(live[0]!)[0]?.authors).toEqual(authors);
  });

  it('returns the API date form for published and updated', async () => {
    const { live, mirror } = await bothPaths([['1305.4829']]);
    expect(papersOf(mirror[0]!)[0]).toMatchObject({
      published: '2013-05-21T14:11:16Z',
      updated: '2013-10-03T11:28:27Z',
    });
    expect(papersOf(mirror[0]!)[0]).toMatchObject({
      published: papersOf(live[0]!)[0]?.published,
      updated: papersOf(live[0]!)[0]?.updated,
    });
  });

  it('keeps a Jr. suffix with its name, where the API drops it', async () => {
    const { live, mirror } = await bothPaths([[SUFFIX_PAPER]]);
    const head = ['William DeShong', 'Barath Kannan', 'Auberon Palma', 'Brenda Bradshaw'];
    expect(papersOf(mirror[0]!)[0]?.authors).toEqual([
      ...head,
      'James F. Leathrum, Jr.',
      'Yuzhong Shen',
    ]);
    expect(papersOf(live[0]!)[0]?.authors).toEqual([...head, 'James F. Leathrum,', 'Yuzhong Shen']);
    const { authors: _mirrorAuthors, ...mirrorRest } = papersOf(mirror[0]!)[0]!;
    const { authors: _liveAuthors, ...liveRest } = papersOf(live[0]!)[0]!;
    expect(mirrorRest).toEqual(liveRest);
  });

  // The index holds the converted text, so diacritic folding meets both
  // spellings, as arXiv's own search does.
  it.each([
    ['au:Crepieux', '1305.4829v2'],
    ['au:Crépieux', '1305.4829v2'],
    ['au:Gokturk', '2410.14056v3'],
    ['au:Göktürk', '2410.14056v3'],
    ['au:Sølvsten', '2605.14781v2'],
  ])('finds the paper %s names on the mirror', async (query, id) => {
    vi.stubEnv('ARXIV_MIRROR_ENABLED', 'true');
    resetServerConfig();
    /**
     * In-thread: this test is about the index. Under Vitest on Node the reader
     * worker's `.ts` entry fails to resolve its relative `.js` imports.
     */
    initArxivService({ mirrorSearcher: searchInThread });
    const result = await runToolContract(arxivSearchPapers, { query });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(
      (result.structuredContent as { papers: Paper[] }).papers.map((paper) => paper.id),
    ).toEqual([id]);
    expect(fetchAtom).not.toHaveBeenCalled();
  });
});
