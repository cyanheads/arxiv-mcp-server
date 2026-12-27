/**
 * @fileoverview Tests for arxiv_search_papers tool.
 * @module mcp-server/tools/definitions/arxiv-search-papers.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { arxivSearchPapers } from '@/mcp-server/tools/definitions/arxiv-search-papers.tool.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import type {
  PaperMetadata,
  SearchOptions,
  SearchPage,
  SearchResult,
} from '@/services/arxiv/types.js';
import {
  COMMONMARK_PRESETS,
  readCommonMarkFences,
  readCommonMarkText,
} from '../../../helpers/commonmark-text.js';
import { recordMetrics } from '../../../helpers/recorded-metrics.js';

vi.mock('@/services/arxiv/arxiv-service.js', () => ({
  getArxivService: vi.fn(),
}));

import { getArxivService } from '@/services/arxiv/arxiv-service.js';

const MOCK_PAPER: PaperMetadata = {
  id: '2401.12345v1',
  title: 'Attention Is All You Need',
  authors: ['Alice', 'Bob'],
  abstract: 'We propose a novel architecture.',
  primary_category: 'cs.CL',
  categories: ['cs.CL', 'cs.AI'],
  published: '2024-01-22T00:00:00Z',
  updated: '2024-01-23T00:00:00Z',
  pdf_url: 'https://arxiv.org/pdf/2401.12345v1',
  abstract_url: 'https://arxiv.org/abs/2401.12345v1',
};

const MOCK_RESULT: SearchResult = {
  total_results: 42,
  start: 0,
  papers: [MOCK_PAPER],
  effective_query: 'au:bengio AND ti:attention',
  metadata_source: 'arxiv_api',
};

const mockSearch =
  vi.fn<
    (query: string | undefined, options: SearchOptions, ctx: unknown) => Promise<SearchResult>
  >();

beforeEach(() => {
  mockSearch.mockReset();
  vi.mocked(getArxivService).mockReturnValue({ search: mockSearch } as any);
});

/** Every content block's text, joined — what a format-only client reads. */
const textOf = (result: { content: { type: string; text?: string }[] }): string =>
  result.content.map((block) => block.text ?? '').join('\n');

/** The `error` object a failed tool call carries on `structuredContent`. */
const errorOf = (result: { structuredContent?: unknown }): unknown =>
  (result.structuredContent as { error?: unknown } | undefined)?.error;

describe('arxivSearchPapers', () => {
  // Issue #46: the search tool names its object; the old bare name is gone, with no alias.
  it('registers as arxiv_search_papers beside the other tools and nothing else', () => {
    expect(arxivSearchPapers.name).toBe('arxiv_search_papers');
    expect(allToolDefinitions.map((def) => def.name)).toEqual([
      'arxiv_search_papers',
      'arxiv_search_full_text',
      'arxiv_get_metadata',
      'arxiv_get_citations',
      'arxiv_read_paper',
      'arxiv_save_paper',
      'arxiv_list_categories',
    ]);
  });

  it('calls service.search with correct options', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({
      query: 'au:bengio AND ti:attention',
      max_results: 5,
      sort_by: 'submitted',
      sort_order: 'descending',
      start: 10,
    });
    const result = await arxivSearchPapers.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(
      'au:bengio AND ti:attention',
      expect.objectContaining({
        maxResults: 5,
        sortBy: 'submitted',
        sortOrder: 'descending',
        start: 10,
      }),
      ctx,
    );
    expect(result.papers).toHaveLength(1);
  });

  it('populates enrichment with query, total, and page start', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({ query: 'au:bengio AND ti:attention', start: 5 });
    await arxivSearchPapers.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toBe('au:bengio AND ti:attention');
    expect(enrichment.totalFound).toBe(42);
    expect(enrichment.pageStart).toBe(0); // service echoes back start from result
  });

  // Issue #20: the echo has to be the service's computed query, not input.query.
  // Reconstructing it here would go stale the moment a filter dimension is added,
  // which is exactly how the category wrapper went missing.
  it('echoes the service effective_query rather than the raw input query', async () => {
    mockSearch.mockResolvedValue({
      total_results: 5,
      start: 0,
      papers: [MOCK_PAPER],
      effective_query:
        '(all:transformer) AND cat:cs.CL AND submittedDate:[202001010000 TO 202002010000]',
      metadata_source: 'arxiv_api',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({
      query: 'all:transformer',
      category: 'cs.CL',
      submitted_from: '2020-01-01',
      submitted_to: '2020-01-31',
    });
    await arxivSearchPapers.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toBe(
      '(all:transformer) AND cat:cs.CL AND submittedDate:[202001010000 TO 202002010000]',
    );
    expect(enrichment.effectiveQuery).not.toBe(input.query);
  });

  // Issue #27: the date window reaches the service as SearchOptions.
  it('passes the submitted-date window through to the service', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({
      query: 'all:transformer',
      submitted_from: '2024-01-01',
      submitted_to: '2024-01-31',
    });
    await arxivSearchPapers.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ submittedFrom: '2024-01-01', submittedTo: '2024-01-31' }),
      ctx,
    );
  });

  // Form-based clients submit the whole schema shape; empty strings are "unset",
  // not a window bounded by nothing.
  it('treats empty date strings from form clients as no window', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({
      query: 'all:transformer',
      submitted_from: '',
      submitted_to: '',
    });
    await arxivSearchPapers.handler(input, ctx);

    const [, options] = mockSearch.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(options).not.toHaveProperty('submittedFrom');
    expect(options).not.toHaveProperty('submittedTo');
  });

  // Issue #27: past the offset ceiling, "page further with start=N" names a call
  // the input schema rejects. The guidance has to point at a mechanism that works.
  it('points truncation guidance at date windows once matches exceed the reachable offset', async () => {
    mockSearch.mockResolvedValue({
      total_results: 13_549,
      start: 0,
      papers: [MOCK_PAPER],
      effective_query: '(all:transformer) AND cat:cs.CL',
      metadata_source: 'arxiv_api',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({
      query: 'all:transformer',
      category: 'cs.CL',
      max_results: 1,
    });
    await arxivSearchPapers.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.notice).toContain('submitted_from');
    expect(enrichment.notice).toContain('submitted_to');
    // The unreachable-offset branch must not hand back a start= the schema rejects.
    expect(enrichment.notice).not.toMatch(/start=/);
  });

  it('keeps the page-further guidance while the next offset is still reachable', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT); // 42 total, 1 shown at start 0
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({ query: 'all:transformer', max_results: 10 });
    await arxivSearchPapers.handler(input, ctx);

    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('start=1');
    // The suggested next offset must satisfy the schema it will be replayed against.
    const suggested = Number(/start=(\d+)/.exec(notice)?.[1]);
    expect(() =>
      arxivSearchPapers.input.parse({ query: 'all:transformer', start: suggested }),
    ).not.toThrow();
  });

  it('discloses truncation when matches exceed the returned page', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT); // 42 total, 1 returned at start 0
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({ query: 'all:transformer', max_results: 10 });
    await arxivSearchPapers.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(1);
    expect(enrichment.cap).toBe(10);
    expect(enrichment.notice).toContain('42 total matches');
  });

  it('omits truncation disclosure when the page holds all matches', async () => {
    mockSearch.mockResolvedValue({
      total_results: 1,
      start: 0,
      papers: [MOCK_PAPER],
      effective_query: 'all:transformer',
      metadata_source: 'arxiv_api',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({ query: 'all:transformer' });
    await arxivSearchPapers.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('passes category filter when provided', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({ query: 'all:transformer', category: 'cs.CL' });
    await arxivSearchPapers.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ category: 'cs.CL' }),
      ctx,
    );
  });

  it('applies defaults for optional fields', () => {
    const input = arxivSearchPapers.input.parse({ query: 'test' });
    expect(input.max_results).toBe(10);
    expect(input.sort_by).toBe('relevance');
    expect(input.sort_order).toBe('descending');
    expect(input.start).toBe(0);
  });

  it("hands service.search the canonical sort_by for arXiv's own sortBy names (#105)", async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    for (const sort_by of ['submittedDate', 'lastUpdatedDate', 'Relevance']) {
      const result = await runToolContract(arxivSearchPapers, { query: 'q', sort_by } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }
    expect(mockSearch.mock.calls.map(([, options]) => options?.sortBy)).toEqual([
      'submitted',
      'updated',
      'relevance',
    ]);
  });

  it('reads a sort_order in another case or padded, and a padded date, as the value it holds', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    for (const args of [
      { sort_order: 'Ascending' },
      { sort_order: ' ASCENDING ' },
      { sort_order: 'ascending', submitted_from: ' 2024-01-01 ', submitted_to: '2024-01-31\n' },
    ]) {
      const result = await runToolContract(arxivSearchPapers, { query: 'q', ...args } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(mockSearch.mock.lastCall?.[1]).toMatchObject({ sortOrder: 'ascending' });
    }
    expect(mockSearch.mock.lastCall?.[1]).toMatchObject({
      submittedFrom: '2024-01-01',
      submittedTo: '2024-01-31',
    });
  });

  it('refuses a sort_order or date no trimming or case makes valid, before any search', async () => {
    for (const args of [
      { sort_order: '  ' },
      { sort_order: 'desc' },
      { submitted_from: '  ' },
      { submitted_from: ' 2024-1-1 ' },
    ]) {
      const result = await runToolContract(arxivSearchPapers, { query: 'q', ...args } as never);
      expect(errorOf(result), JSON.stringify(args)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      });
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('records a blank sort field beside a blank the framework reads as unset (#126, #134)', async () => {
    const metrics = recordMetrics();
    try {
      mockSearch.mockResolvedValue(MOCK_RESULT);
      const result = await runToolContract(arxivSearchPapers, {
        query: 'q',
        max_results: '',
        sort_by: '',
        start: '',
      } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(mockSearch.mock.lastCall?.[1]).toMatchObject({
        maxResults: 10,
        sortBy: 'relevance',
        sortOrder: 'descending',
        start: 0,
      });
      expect(metrics.adds('arxiv.search.blank_sort_defaulted')).toEqual([
        { value: 1, attributes: { field: 'sort_by' } },
      ]);
    } finally {
      metrics.restore();
    }
  });

  it('sorts by relevance when sort_by is omitted or null', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    for (const args of [{ query: 'q' }, { query: 'q', sort_by: null }]) {
      const result = await runToolContract(arxivSearchPapers, args as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }
    expect(mockSearch.mock.calls.map(([, options]) => options?.sortBy)).toEqual([
      'relevance',
      'relevance',
    ]);
  });

  it('defaults both omitted and null sort fields without recording a blank', async () => {
    const metrics = recordMetrics();
    try {
      mockSearch.mockResolvedValue(MOCK_RESULT);
      for (const sort of [{}, { sort_by: null, sort_order: null }]) {
        const result = await runToolContract(arxivSearchPapers, { query: 'q', ...sort } as never);
        expect(result.isError).not.toBe(true);
        expect(mockSearch.mock.lastCall?.[1]).toMatchObject({
          sortBy: 'relevance',
          sortOrder: 'descending',
        });
      }
      expect(metrics.adds('arxiv.search.blank_sort_defaulted')).toEqual([]);
    } finally {
      metrics.restore();
    }
  });

  it('refuses a sort_by with no one reading before any search', async () => {
    for (const sort_by of ['bogus', 'submitted_date', 3]) {
      const result = await runToolContract(arxivSearchPapers, { query: 'q', sort_by } as never);
      expect(result.isError, JSON.stringify(sort_by)).toBe(true);
      // An error's text is Markdown-encoded: read it back as a CommonMark parse does.
      expect(readCommonMarkText(textOf(result))).toContain(
        'sort_by: Invalid option: expected one of "relevance"|"submitted"|"updated"',
      );
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('advertises empty sort choices alongside the canonical values and defaults', () => {
    // The inputSchema tools/list carries. Parsed JSON, so key order is not compared.
    const schema = arxivSearchPapers.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, unknown>; required?: string[] };
    expect(schema.properties.sort_by).toStrictEqual({
      type: 'string',
      enum: ['relevance', 'submitted', 'updated', ''],
      default: 'relevance',
      description:
        'Sort criterion. Use "submitted" for newest papers, "relevance" for best query matches. An empty string selects "relevance".',
    });
    expect(schema.properties.sort_order).toStrictEqual({
      type: 'string',
      enum: ['ascending', 'descending', ''],
      default: 'descending',
      description:
        'Sort direction. "descending" returns newest/most relevant first. An empty string selects "descending".',
    });
    // Nothing is required while ARXIV_OPTIONAL_QUERY is on (#121), sort_by included.
    expect(schema.required).toBeUndefined();
  });

  it.each([
    [{ sort_by: '', sort_order: 'ascending' }, 'relevance', 'ascending', ['sort_by']],
    [{ sort_by: ' LastUpdatedDate ', sort_order: '' }, 'updated', 'descending', ['sort_order']],
    [{ sort_by: '', sort_order: '' }, 'relevance', 'descending', ['sort_by', 'sort_order']],
  ] as const)(
    'defaults and records only the empty fields in %j',
    async (sort, sortBy, sortOrder, fields) => {
      const metrics = recordMetrics();
      try {
        mockSearch.mockResolvedValue(MOCK_RESULT);
        const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
          typeof arxivSearchPapers.handler
        >[1];
        const input = arxivSearchPapers.input.parse({ query: 'q', ...sort });
        await arxivSearchPapers.handler(input, ctx);
        expect(mockSearch.mock.lastCall?.[1]).toMatchObject({ sortBy, sortOrder });
        expect(metrics.adds('arxiv.search.blank_sort_defaulted')).toEqual(
          fields.map((field) => ({ value: 1, attributes: { field } })),
        );
        expect(
          (ctx.log as MockContextLogger).calls.filter(
            (call) => call.msg === 'Empty sort field defaulted',
          ),
        ).toEqual(
          fields.map((field) => ({
            level: 'info',
            msg: 'Empty sort field defaulted',
            data: { field, value: field === 'sort_by' ? 'relevance' : 'descending' },
          })),
        );
      } finally {
        metrics.restore();
      }
    },
  );

  it('sets empty-result notice in enrichment when no papers match', async () => {
    mockSearch.mockResolvedValue({
      total_results: 0,
      start: 0,
      papers: [],
      effective_query: 'xyzzy_nonexistent_term',
      metadata_source: 'arxiv_api',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({ query: 'xyzzy_nonexistent_term' });
    const result = await arxivSearchPapers.handler(input, ctx);

    expect(result.papers).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalFound).toBe(0);
    expect(enrichment.notice).toContain('No papers found');
  });

  // Issue #136. Which operands are named is tabled in query.test.ts.
  describe('a search emptied by an operand with no searchable word', () => {
    const GENERIC =
      'No papers found. Try broader search terms, remove field prefixes (ti:, au:), or check category codes with arxiv_list_categories.';
    const WHY =
      'no searchable word: arXiv\'s index leaves out punctuation and common words such as "of" and "the"';
    const run = async (args: Record<string, unknown>, result: Partial<SearchPage> = {}) => {
      mockSearch.mockResolvedValue({
        total_results: 0,
        start: 0,
        papers: [],
        effective_query: 'q',
        metadata_source: 'arxiv_api',
        ...result,
      });
      const called = await runToolContract(arxivSearchPapers, args as never);
      expect(called.isError, JSON.stringify(called)).not.toBe(true);
      const { notice } = called.structuredContent as { notice?: string };
      return { notice, text: textOf(called) };
    };

    it.each([
      [
        { query: '!!!', category: 'cs.CL' },
        `No papers found. \`!!!\` holds ${WHY}, so a search that needs it matches next to nothing. Remove it, or omit query to search by category or submitted date alone.`,
      ],
      [
        { query: '"!!!"', category: 'cs.CL' },
        `No papers found. \`"!!!"\` holds ${WHY}, so a search that needs it matches next to nothing. Remove it, or omit query to search by category or submitted date alone.`,
      ],
      [
        { query: 'ti:... AND ti:transformer AND the', category: 'cs.CL' },
        `No papers found. \`ti:...\`, \`the\` hold ${WHY}, so a search that needs them matches next to nothing. Remove them, or omit query to search by category or submitted date alone.`,
      ],
      // Read as arXiv's manual URL-encodes it, the same operand stands alone (#144).
      [
        { query: '!!!+AND+cat:cs.CL' },
        `No papers found. \`!!!\` holds ${WHY}, so a search that needs it matches next to nothing. Remove it, or omit query to search by category or submitted date alone.`,
      ],
      // Typographic double quotes normalize before wordless inspection (#149).
      [
        { query: 'ti:“of the” AND cat:cs.CL' },
        `No papers found. \`ti:"of the"\` holds ${WHY}, so a search that needs it matches next to nothing. Remove it, or omit query to search by category or submitted date alone.`,
      ],
      // Unicode dashes split unquoted stop words before wordless inspection (#150).
      [
        { query: 'ti:of—the AND cat:cs.CL' },
        `No papers found. \`ti:of—the\` holds ${WHY}, so a search that needs it matches next to nothing. Remove it, or omit query to search by category or submitted date alone.`,
      ],
    ])('names the operand of %j on both surfaces', async (args, expected) => {
      const { notice, text } = await run(args);
      expect(notice).toBe(expected);
      expect(text).toContain(`> ${expected}`);
    });

    it.each([
      'xyzzy',
      'C++ AND cat:cs.CL',
      'ti:transformer ANDNOT !!!',
      '!!! OR xyzzy',
      'ti:* AND xyzzy',
    ])('keeps the general notice for %s', async (query) => {
      const { notice, text } = await run({ query });
      expect(notice).toBe(GENERIC);
      expect(text).toContain(GENERIC);
    });

    it('says nothing on a page that holds papers', async () => {
      const { notice } = await run({ query: '!!!' }, { total_results: 1, papers: [MOCK_PAPER] });
      expect(notice).toBeUndefined();
    });

    it('keeps the overshoot notice past the last result', async () => {
      const { notice } = await run({ query: '!!!', start: 10 }, { total_results: 3, start: 10 });
      expect(notice).toBe('Offset 10 exceeds total results (3). Last valid page starts at 2.');
    });
  });

  it('sets pagination-overshoot notice in enrichment', async () => {
    mockSearch.mockResolvedValue({
      total_results: 27,
      start: 100,
      papers: [],
      effective_query: 'neural networks',
      metadata_source: 'arxiv_api',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({ query: 'neural networks', start: 100 });
    const result = await arxivSearchPapers.handler(input, ctx);

    expect(result.papers).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toContain('Offset 100 exceeds total results (27)');
    expect(enrichment.notice).toContain('Last valid page starts at 26');
  });

  it('formats papers', () => {
    const result = { papers: [MOCK_PAPER] };
    const blocks = arxivSearchPapers.format?.(result) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**`Attention Is All You Need`**');
  });

  it('formats empty results as empty string (notice is in enrichment)', () => {
    const blocks = arxivSearchPapers.format?.({ papers: [] }) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toBe('');
  });

  // formatPaper()'s encoding is tabled in security.test.ts, through this tool;
  // this pins the rest of the page: each paper set off by a rule, and the query
  // echo reading back from content[] as structuredContent carries it — a code
  // span, so the copied query carries no backslash escapes.
  it('sets each paper off by a rule and reads back the query echo (#87, #91)', async () => {
    const commented: PaperMetadata = {
      ...MOCK_PAPER,
      title: 'A commented paper',
      comment: '12 pages',
    };
    const query = 'ti:"Sgr A*" AND [x](y)';
    mockSearch.mockResolvedValue({
      ...MOCK_RESULT,
      total_results: 2,
      papers: [commented, MOCK_PAPER],
      effective_query: query,
    });
    const result = await runToolContract(arxivSearchPapers, { query });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const structured = result.structuredContent as {
      papers: PaperMetadata[];
      effectiveQuery: string;
    };
    expect(structured.papers).toEqual([commented, MOCK_PAPER]);
    expect(structured.effectiveQuery).toBe(query);
    const [papers, trailer] = result.content.map((c) => (c.type === 'text' ? c.text : ''));
    const meta = 'cs.CL, cs.AI | 2024-01-22 (updated 2024-01-23)';
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(papers ?? '', preset), preset).toBe(
        [
          `⟨strong⟩⟨code_inline:${commented.title}⟩⟨/strong⟩\narXiv:${commented.id} | ${meta}\n⟨code_inline:Alice, Bob⟩`,
          '⟨fence:text⟩',
          'Comment:',
          '⟨fence:text⟩',
          `Published: ${commented.published} | Updated: ${commented.updated}\nAbstract: ⟨a href=${commented.abstract_url}⟩${commented.abstract_url}⟨/a⟩\nPDF: ⟨a href=${commented.pdf_url}⟩${commented.pdf_url}⟨/a⟩`,
          '⟨hr⟩',
          `⟨strong⟩⟨code_inline:${MOCK_PAPER.title}⟩⟨/strong⟩\narXiv:${MOCK_PAPER.id} | ${meta}\n⟨code_inline:Alice, Bob⟩`,
          '⟨fence:text⟩',
          `Published: ${MOCK_PAPER.published} | Updated: ${MOCK_PAPER.updated}\nAbstract: ⟨a href=${MOCK_PAPER.abstract_url}⟩${MOCK_PAPER.abstract_url}⟨/a⟩\nPDF: ⟨a href=${MOCK_PAPER.pdf_url}⟩${MOCK_PAPER.pdf_url}⟨/a⟩`,
        ].join('\n\n'),
      );
      expect(readCommonMarkFences(papers ?? '', preset), preset).toEqual(
        [commented.abstract, '12 pages', MOCK_PAPER.abstract].map((value) => ({
          info: 'text',
          literal: `${value}\n`,
        })),
      );
      expect(readCommonMarkText(trailer ?? '', preset), preset).toBe(
        `⟨strong⟩Query:⟨/strong⟩ ⟨code_inline:${query}⟩\n⟨strong⟩Total Found:⟨/strong⟩ 2\n⟨strong⟩Page Start:⟨/strong⟩ 0\n⟨strong⟩Metadata Source:⟨/strong⟩ ⟨code_inline:arxiv_api⟩`,
      );
    }
  });
});

/** A page of `count` distinct papers. */
function page(count: number): PaperMetadata[] {
  return Array.from({ length: count }, (_, i) => ({
    ...MOCK_PAPER,
    id: `2401.${String(i + 1).padStart(5, '0')}v1`,
  }));
}

/** The `max_results` property of the inputSchema tools/list carries. */
function advertisedMaxResults(): Record<string, unknown> {
  const schema = arxivSearchPapers.input['~standard'].jsonSchema.input({
    target: 'draft-2020-12',
  }) as { properties: Record<string, Record<string, unknown>> };
  return schema.properties.max_results ?? {};
}

/** The clamp counter's name (#120). */
const CLAMP_COUNTER = 'arxiv.search.max_results_clamped';

// Issues #51, #120: max_results past the 500-per-call cap serves 500 and names
// the next page through the existing truncation disclosure instead of rejecting.
describe('arxivSearchPapers — max_results past the per-call cap', () => {
  it('requests 500, reports cap 500, and names start=500 for the next page', async () => {
    mockSearch.mockResolvedValue({
      total_results: 1_200,
      start: 0,
      papers: page(500),
      effective_query: 'all:transformer',
      metadata_source: 'arxiv_api',
    });
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:transformer',
      max_results: 20_000,
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ maxResults: 500, start: 0 }),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 500, cap: 500 });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toMatch(/\bstart=500\b/);
    expect(textOf(result)).toMatch(/\bstart=500\b/);
  });

  it('requests a max_results between the old cap of 50 and the cap of 500 as asked', async () => {
    mockSearch.mockResolvedValue({
      total_results: 1_200,
      start: 0,
      papers: page(200),
      effective_query: 'all:transformer',
      metadata_source: 'arxiv_api',
    });
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:transformer',
      max_results: 200,
    });

    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ maxResults: 200 }),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 200, cap: 200 });
    expect((result.structuredContent as { notice: string }).notice).toMatch(/\bstart=200\b/);
  });

  // An integer past Number.MAX_SAFE_INTEGER is still an integer, so it clamps.
  it('serves 500 for max_results 1e20', async () => {
    mockSearch.mockResolvedValue({
      total_results: 1_200,
      start: 0,
      papers: page(500),
      effective_query: 'all:transformer',
      metadata_source: 'arxiv_api',
    });
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:transformer',
      max_results: 1e20,
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ maxResults: 500 }),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({ shown: 500, cap: 500 });
  });

  // A mirror-answered page: no result_limit, so start caps at 10,000 plus a page.
  it('measures the reachable bound with the applied 500, not the requested max_results', async () => {
    mockSearch.mockResolvedValue({
      total_results: 10_600,
      start: 9_990,
      papers: page(500),
      effective_query: 'all:transformer',
      metadata_source: 'mirror',
      mirror_harvested_at: '2024-02-21T01:00:00.000Z',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    const input = arxivSearchPapers.input.parse({
      query: 'all:transformer',
      start: 9_990,
      max_results: 2_000,
    });
    await arxivSearchPapers.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.cap).toBe(500);
    expect(enrichment.notice).toContain('only the first 10500 are reachable');
    expect(enrichment.notice).toContain('submitted_from');
    expect(enrichment.notice).not.toMatch(/start=/);
  });

  // Issue #56: a live-answered page carries arXiv's result limit — the notice
  // names the 10,000 arXiv serves and cap reports the page the service cut.
  it('states arXiv’s 10,000-result limit on a live page and reports the cut page size', async () => {
    mockSearch.mockResolvedValue({
      total_results: 293_610,
      start: 9_990,
      papers: page(10),
      effective_query: 'cat:cs.LG',
      result_limit: 10_000,
      metadata_source: 'arxiv_api',
    });
    const result = await runToolContract(arxivSearchPapers, {
      query: 'cat:cs.LG',
      start: 9_990,
      max_results: 200,
    });

    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 10, cap: 10 });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('293610 total matches, but arXiv serves only the first 10000');
    expect(notice).not.toContain('10050');
    expect(notice).not.toMatch(/start=/);
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('arXiv serves only the first 10000');
  });

  it('keeps the page-further recipe on a live page whose matches end before 10,000', async () => {
    mockSearch.mockResolvedValue({
      total_results: 9_995,
      start: 9_900,
      papers: page(50),
      effective_query: 'all:transformer',
      result_limit: 10_000,
      metadata_source: 'arxiv_api',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    await arxivSearchPapers.handler(
      arxivSearchPapers.input.parse({ query: 'all:transformer', start: 9_900, max_results: 50 }),
      ctx,
    );

    const enrichment = getEnrichment(ctx);
    expect(enrichment.cap).toBe(50);
    expect(enrichment.notice).toMatch(/\bstart=9950\b/);
  });

  it('adds nothing when every match fits on the page', async () => {
    mockSearch.mockResolvedValue({
      total_results: 30,
      start: 0,
      papers: page(30),
      effective_query: 'all:transformer',
      metadata_source: 'arxiv_api',
    });
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    await arxivSearchPapers.handler(
      arxivSearchPapers.input.parse({ query: 'all:transformer', max_results: 10_000 }),
      ctx,
    );

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.cap).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('keeps a max_results of exactly 50 as requested', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
      typeof arxivSearchPapers.handler
    >[1];
    await arxivSearchPapers.handler(
      arxivSearchPapers.input.parse({ query: 'all:transformer', max_results: 50 }),
      ctx,
    );

    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ maxResults: 50 }),
      ctx,
    );
    expect(getEnrichment(ctx).cap).toBe(50);
  });

  it('keeps a max_results of exactly 500 as requested', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:transformer',
      max_results: 500,
    });

    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ maxResults: 500 }),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({ cap: 500 });
  });

  it('counts a clamp once and logs the requested and applied page sizes', async () => {
    const metrics = recordMetrics();
    try {
      mockSearch.mockResolvedValue(MOCK_RESULT);
      const run = async (max_results: number) => {
        const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
          typeof arxivSearchPapers.handler
        >[1];
        await arxivSearchPapers.handler(
          arxivSearchPapers.input.parse({ query: 'all:transformer', max_results }),
          ctx,
        );
        return (ctx.log as MockContextLogger).calls.filter(
          (call) => call.msg === 'Search completed',
        );
      };

      expect(await run(20_000)).toEqual([
        {
          level: 'info',
          msg: 'Search completed',
          data: expect.objectContaining({ maxResults: 20_000, pageSize: 500 }),
        },
      ]);
      expect(metrics.adds(CLAMP_COUNTER)).toEqual([{ value: 1, attributes: undefined }]);

      // At or under the cap nothing is clamped: logged as asked, never counted.
      expect(await run(500)).toEqual([
        {
          level: 'info',
          msg: 'Search completed',
          data: expect.objectContaining({ maxResults: 500, pageSize: 500 }),
        },
      ]);
      await run(10);
      expect(metrics.adds(CLAMP_COUNTER)).toHaveLength(1);
    } finally {
      metrics.restore();
    }
  });

  it('rejects a fractional max_results as not an integer', async () => {
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:transformer',
      max_results: 10.5,
    });

    expect(result.isError).toBe(true);
    // The issue `.int()` raised before #120 moved the integer test into `.check()`.
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: {
        issues: [
          expect.objectContaining({ code: 'invalid_type', expected: 'int', format: 'safeint' }),
        ],
      },
    });
    expect(textOf(result)).toContain('expected int');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('advertises max_results as an integer with a default and a minimum, and no maximum', () => {
    expect(advertisedMaxResults()).toStrictEqual({
      default: 10,
      description: expect.stringContaining(
        'At most 500 are returned per call: a larger value returns the first 500,',
      ),
      type: 'integer',
      minimum: 1,
    });
  });

  it('describes the applied page size as capped at 500', () => {
    expect(arxivSearchPapers.enrichment?.cap?.description).toContain(
      'The page size applied: max_results, capped at 500',
    );
  });
});

// Issue #120: ARXIV_CLAMP_LIMITS=false restores a strict maximum at the cap.
describe('arxivSearchPapers — max_results with ARXIV_CLAMP_LIMITS=false', () => {
  beforeEach(() => {
    vi.stubEnv('ARXIV_CLAMP_LIMITS', 'false');
    resetServerConfig();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('advertises maximum 500 and a description that names it as the limit', () => {
    const advertised = advertisedMaxResults();
    expect(advertised).toStrictEqual({
      default: 10,
      description: expect.stringContaining('At most 500 per call.'),
      type: 'integer',
      minimum: 1,
      maximum: 500,
    });
    expect(advertised.description).not.toContain('a larger value');
  });

  it('rejects 501 and 1e20 with -32602 before any search', async () => {
    for (const max_results of [501, 1e20]) {
      const result = await runToolContract(arxivSearchPapers, {
        query: 'all:transformer',
        max_results,
      });
      expect(result.isError, String(max_results)).toBe(true);
      expect(errorOf(result)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
      expect(textOf(result)).toContain('<=500');
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('serves 500 as asked', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:transformer',
      max_results: 500,
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockSearch).toHaveBeenCalledWith(
      'all:transformer',
      expect.objectContaining({ maxResults: 500 }),
      expect.anything(),
    );
  });
});

// Issue #118: the category description says a code is read in any case only
// while ARXIV_NORMALIZE_CATEGORY_CASE is on.
describe('arxivSearchPapers — category description and ARXIV_NORMALIZE_CATEGORY_CASE', () => {
  const ANY_CASE =
    'Restrict results to an arXiv category, its code read in any case ("cs.cl" as cs.CL). A leaf code';
  const advertisedCategory = () =>
    (
      arxivSearchPapers.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) as {
        properties: Record<string, { description?: string; type?: string }>;
      }
    ).properties.category;

  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('says a code is read in any case by default', () => {
    resetServerConfig();
    expect(advertisedCategory()).toMatchObject({ type: 'string' });
    expect(advertisedCategory()?.description).toContain(ANY_CASE);
  });

  it('says nothing of case with the switch off', () => {
    vi.stubEnv('ARXIV_NORMALIZE_CATEGORY_CASE', 'false');
    resetServerConfig();
    const description = advertisedCategory()?.description ?? '';
    expect(description).toContain('Restrict results to an arXiv category. A leaf code');
    expect(description).not.toContain('any case');
  });

  // The query description's cat: entry follows the same switch.
  it('says a cat: code in query is read in any case by default', () => {
    resetServerConfig();
    const description = String(advertisedInput().properties.query?.description);
    expect(description).toContain(ANY_CASE_CAT_ENTRY);
    expect(description).not.toContain(CAT_ENTRY_1_8_3);
  });

  it('describes the cat: entry in query as 1.8.3 did with the switch off', () => {
    vi.stubEnv('ARXIV_NORMALIZE_CATEGORY_CASE', 'false');
    resetServerConfig();
    const description = String(advertisedInput().properties.query?.description);
    expect(description).toBe(`${STRICT_QUERY_DESCRIPTION} ${OPTIONAL_QUERY_SENTENCE}`);
    expect(description).not.toContain('any case');
  });

  it('documents typographic double quotes, accent-sensitive fields, rn: prefix, and avoids internal routing language (#149, #152, #155, #158)', () => {
    resetServerConfig();
    const description = String(advertisedInput().properties.query?.description);
    expect(description).toContain('rn: (report number)');
    expect(description).toContain(
      'Quote a multi-word topic to match it as a phrase (typographic double quotes such as “…” read as straight quotes),',
    );
    expect(description).toContain(
      'In ti:, abs:, co:, jr:, all:, and unprefixed terms, accented and unaccented spellings can match as written; combine both with OR when searching accented terms, e.g. (ti:schrödinger OR ti:schrodinger) (au: already matches both).',
    );
    expect(description).not.toContain('go live');
    expect(description).not.toContain('use the mirror');
  });
});

/** The inputSchema tools/list carries for a definition of the search tool. */
function advertisedInput(def: typeof arxivSearchPapers = arxivSearchPapers): {
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
} {
  return def.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) as {
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

/** The required query description with category case folding disabled. */
const STRICT_QUERY_DESCRIPTION = `Search query. Field prefixes: ti: (title), au: (author — search the surname and narrow a common one with a category or topic: au:hinton AND cat:cs.LG; a quoted name such as au:"geoffrey hinton" matches when one author's name holds every quoted word, in any order, and an initial does not match a spelled-out first name), abs: (abstract), cat: (category — a leaf code matches exactly, an alias code such as cat:cs.NA matches its canonical code, math.NA, and a bare archive code such as cat:astro-ph matches its whole subtree), co: (comment), jr: (journal ref), rn: (report number), all: (all fields), doi: (journal DOI). Prefixes are case-sensitive (Ti:sapphire is plain text). Complete submittedDate:[YYYYMMDDHHMM TO YYYYMMDDHHMM] ranges accept any capitalization of submittedDate and TO; each bound must be a real UTC date and time, the earlier one first. An unquoted * or ? is a wildcard (ti:superconduct*) and needs a letter or digit before it, except that a lone * after ti:, au:, abs:, co: or jr: matches every paper with that field (jr:*). Boolean operators, uppercase only: AND, OR, ANDNOT. Space-separated terms are joined with OR, so "quantum computing" matches papers with either word; AND requires every term ("quantum AND computing"). The operators share one precedence and group to the right ("a AND b OR c" reads as "a AND (b OR c)"), so use parentheses for any other grouping. Quote a multi-word topic to match it as a phrase (typographic double quotes such as “…” read as straight quotes), and put alternatives in parentheses before a filter so the filter applies to all of them: '"graph neural networks" AND cat:cs.LG', '(ti:transformer OR ti:attention) AND cat:cs.CL'. Omit common words such as of, the, and, for, in when possible. Even inside quotes arXiv can skip them or match another word in their place (ti:"graph and networks" can match "Graph Mixer Networks"), and a phrase of only stop words (ti:"of the") matches nothing in ti:, co: or jr: and empties any AND it joins, while in abs:, all: and bare text it matches literally. In ti:, abs:, co:, jr:, all:, and unprefixed terms, accented and unaccented spellings can match as written; combine both with OR when searching accented terms, e.g. (ti:schrödinger OR ti:schrodinger) (au: already matches both). Examples: "au:bengio AND ti:attention", "all:transformer AND cat:cs.CL".`;

/** The query description's cat: entry in 1.8.3, and with ARXIV_NORMALIZE_CATEGORY_CASE on (#118). */
const CAT_ENTRY_1_8_3 = 'cat: (category — a leaf code matches exactly,';
const ANY_CASE_CAT_ENTRY =
  'cat: (category, its code read in any case — a leaf code matches exactly,';

/** The sentence the `query` description gains while a query is optional (#121). */
const OPTIONAL_QUERY_SENTENCE =
  'Omit query, or leave it empty, to search by category, submitted_from, or submitted_to alone; a call needs a query or at least one of those three.';

/** The one-of-four rejection, as the framework renders the issue on `query` (#121). */
const NO_QUERY_OR_FILTER =
  'query: Provide query, or at least one of category, submitted_from, submitted_to.';

/** The counter a search served with no query adds to (#121). */
const QUERY_OMITTED_COUNTER = 'arxiv.search.query_omitted';

// Issue #121: with ARXIV_OPTIONAL_QUERY on (the default), category and the
// submitted-date bounds search on their own, and a blank query reads as none.
describe('arxivSearchPapers — a search on its filters alone, with no query', () => {
  it('passes no query to the service for a category and date window, and echoes the filters', async () => {
    const effective = 'cat:q-bio.GN AND submittedDate:[202611010000 TO 300001010000]';
    mockSearch.mockResolvedValue({ ...MOCK_RESULT, total_results: 60, effective_query: effective });
    // The input type keeps `query` required: the switch that makes it optional is read at runtime.
    const result = await runToolContract(arxivSearchPapers, {
      category: 'q-bio.GN',
      submitted_from: '2026-11-01',
      sort_by: 'submitted',
      max_results: 10,
    } as never);

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch.mock.calls[0]?.[0]).toBeUndefined();
    expect(mockSearch.mock.calls[0]?.[1]).toStrictEqual({
      category: 'q-bio.GN',
      submittedFrom: '2026-11-01',
      maxResults: 10,
      sortBy: 'submitted',
      sortOrder: 'descending',
      start: 0,
    });
    expect(result.structuredContent).toMatchObject({ effectiveQuery: effective, totalFound: 60 });
    expect(readCommonMarkText(textOf(result))).toContain(
      `⟨strong⟩Query:⟨/strong⟩ ⟨code_inline:${effective}⟩`,
    );
  });

  it('searches a submitted_from bound alone', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const result = await runToolContract(arxivSearchPapers, {
      submitted_from: '2026-11-01',
    } as never);

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockSearch).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ submittedFrom: '2026-11-01' }),
      expect.anything(),
    );
    expect(mockSearch.mock.calls[0]?.[1]).not.toHaveProperty('category');
  });

  it('reads an empty or blank query beside a filter as no query', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    for (const query of ['', '   ', '\t\r\n']) {
      const result = await runToolContract(arxivSearchPapers, { query, category: 'cs.CL' });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }
    const result = await runToolContract(arxivSearchPapers, {
      query: ' ',
      submitted_to: '2026-11-30',
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);

    expect(mockSearch).toHaveBeenCalledTimes(4);
    for (const [query] of mockSearch.mock.calls) expect(query).toBeUndefined();
  });

  it('reads a blank category as no category, as the query-or-filter rule does', async () => {
    mockSearch.mockResolvedValue(MOCK_RESULT);
    const calls = [
      { category: '  ', submitted_from: '2026-11-01' },
      { query: 'all:transformer', category: ' \t ' },
    ];
    for (const args of calls) {
      const result = await runToolContract(arxivSearchPapers, args as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }

    expect(mockSearch).toHaveBeenCalledTimes(2);
    for (const [, options] of mockSearch.mock.calls) expect(options).not.toHaveProperty('category');
  });

  it('rejects a call with no query and no filter with -32602 before any search', async () => {
    const calls: Record<string, unknown>[] = [
      {},
      { query: '' },
      { query: '   ' },
      { max_results: 5 },
      { sort_by: 'submitted', start: 10 },
      { sort_by: '', sort_order: '' },
      // Form clients send every key; blank filters are no filters.
      { query: '', category: '', submitted_from: '', submitted_to: '' },
      { category: '  ' },
    ];
    for (const args of calls) {
      const result = await runToolContract(arxivSearchPapers, args as never);
      const label = JSON.stringify(args);
      expect(result.isError, label).toBe(true);
      expect(errorOf(result), label).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: expect.objectContaining({ reason: 'invalid_arguments' }),
      });
      // An error's text is Markdown-encoded: read it back as a CommonMark parse does.
      expect(readCommonMarkText(textOf(result)), label).toContain(NO_QUERY_OR_FILTER);
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('reports a missing query beside another rejected argument in one rejection', async () => {
    const result = await runToolContract(arxivSearchPapers, { max_results: 0 } as never);

    expect(result.isError).toBe(true);
    expect(readCommonMarkText(textOf(result))).toContain(NO_QUERY_OR_FILTER);
    expect(readCommonMarkText(textOf(result))).toContain('max_results: Too small');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('keeps the query checks for a query that is not blank', async () => {
    for (const query of ['valid\x01query', 'x'.repeat(1001)]) {
      const result = await runToolContract(arxivSearchPapers, { query, category: 'cs.CL' });
      expect(result.isError, query.slice(0, 20)).toBe(true);
      expect(errorOf(result)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('words the empty-result notice for the filters a search with no query ran on', async () => {
    mockSearch.mockImplementation(async (query, options) => ({
      total_results: 0,
      start: 0,
      papers: [],
      effective_query: query ?? JSON.stringify(options),
      metadata_source: 'arxiv_api',
    }));
    const WINDOW = 'widen the submitted_from/submitted_to window';
    const CATEGORY = 'check the category code with arxiv_list_categories';
    const cases: [Record<string, unknown>, string][] = [
      [
        { query: 'xyzzy', category: 'cs.CL', submitted_from: '2026-11-01' },
        'No papers found. Try broader search terms, remove field prefixes (ti:, au:), or check category codes with arxiv_list_categories.',
      ],
      [{ category: 'cs.CL' }, `No papers match these filters; ${CATEGORY}.`],
      [{ submitted_from: '2099-01-01' }, `No papers match these filters; ${WINDOW}.`],
      [{ query: '', submitted_to: '1990-01-01' }, `No papers match these filters; ${WINDOW}.`],
      [
        { category: 'cs.CL', submitted_from: '2099-01-01', submitted_to: '2099-12-31' },
        `No papers match these filters; ${WINDOW}, or ${CATEGORY}.`,
      ],
    ];

    for (const [args, notice] of cases) {
      const label = JSON.stringify(args);
      const result = await runToolContract(arxivSearchPapers, args as never);
      expect(result.isError, label).not.toBe(true);
      expect(result.structuredContent, label).toMatchObject({ totalFound: 0, notice, papers: [] });
      expect(readCommonMarkText(textOf(result)), label).toContain(notice);
    }
    expect(mockSearch).toHaveBeenCalledTimes(cases.length);
  });

  it('counts and logs each call served without a query, and no call with one', async () => {
    const metrics = recordMetrics();
    try {
      mockSearch.mockResolvedValue(MOCK_RESULT);
      const run = async (args: Record<string, unknown>) => {
        const ctx = createMockContext({ errors: arxivSearchPapers.errors! }) as Parameters<
          typeof arxivSearchPapers.handler
        >[1];
        await arxivSearchPapers.handler(arxivSearchPapers.input.parse(args), ctx);
        return (ctx.log as MockContextLogger).calls.filter(
          (call) =>
            call.msg === 'Search has no query; filtering by category and submitted date alone',
        );
      };

      expect(await run({ category: 'q-bio.GN', submitted_from: '2026-11-01' })).toEqual([
        {
          level: 'info',
          msg: 'Search has no query; filtering by category and submitted date alone',
          data: { category: 'q-bio.GN', submittedFrom: '2026-11-01' },
        },
      ]);
      expect(metrics.adds(QUERY_OMITTED_COUNTER)).toEqual([{ value: 1, attributes: undefined }]);

      expect(await run({ query: 'all:transformer', category: 'q-bio.GN' })).toEqual([]);
      expect(metrics.adds(QUERY_OMITTED_COUNTER)).toHaveLength(1);
    } finally {
      metrics.restore();
    }
  });

  it('advertises query as optional, with no required list and no combinator at the root', () => {
    const schema = advertisedInput();

    expect(schema).not.toHaveProperty('required');
    for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
      expect(schema).not.toHaveProperty(combinator);
    }
    expect(schema.properties.query).toStrictEqual({
      description: expect.stringMatching(/^Search query\. Field prefixes: /),
      type: 'string',
      maxLength: 1000,
      pattern: '^[^\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]*$',
    });
    expect(schema.properties.query?.description).toMatch(
      new RegExp(`all:transformer AND cat:cs\\.CL"\\. ${OPTIONAL_QUERY_SENTENCE}$`),
    );
  });
});

describe.each([true, false])('sort fields with optionalQuery=%s', (optional) => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([true, false])(
    'advertises and enforces acceptBlankSort=%s independently',
    async (accept) => {
      vi.stubEnv('ARXIV_OPTIONAL_QUERY', String(optional));
      vi.stubEnv('ARXIV_ACCEPT_BLANK_SORT', String(accept));
      vi.resetModules();
      const { arxivSearchPapers: search } = await import(
        '@/mcp-server/tools/definitions/arxiv-search-papers.tool.js'
      );
      const schema = advertisedInput(search);
      expect(schema.required).toEqual(optional ? undefined : ['query']);
      expect(schema.properties.query?.minLength).toBe(optional ? undefined : 1);
      expect(schema.properties.sort_by?.enum).toEqual([
        'relevance',
        'submitted',
        'updated',
        ...(accept ? [''] : []),
      ]);
      expect(schema.properties.sort_order?.enum).toEqual([
        'ascending',
        'descending',
        ...(accept ? [''] : []),
      ]);
      if (!accept) {
        expect(schema.properties.sort_by?.description).toBe(
          'Sort criterion. Use "submitted" for newest papers, "relevance" for best query matches.',
        );
        expect(schema.properties.sort_order?.description).toBe(
          'Sort direction. "descending" returns newest/most relevant first.',
        );
      }
      mockSearch.mockResolvedValue({ ...MOCK_RESULT, effective_query: 'ti:graphene' });
      for (const sort of [
        { sort_by: '' },
        { sort_order: '' },
        { sort_by: '', sort_order: '' },
      ] as const) {
        // The switch `src/index.ts` passes createApp() for this setting (#134).
        const result = await runToolContract(
          search,
          { query: 'ti:graphene', ...sort },
          { input: { blankAsUnset: accept } },
        );
        const text = readCommonMarkText(textOf(result));
        if (accept) {
          expect(result.structuredContent).toMatchObject({ effectiveQuery: 'ti:graphene' });
          expect(text).toContain('⟨strong⟩Query:⟨/strong⟩ ⟨code_inline:ti:graphene⟩');
          expect(mockSearch.mock.lastCall?.[1]).toMatchObject({
            sortBy: 'relevance',
            sortOrder: 'descending',
          });
        } else {
          expect(errorOf(result)).toMatchObject({
            code: -32602,
            data: { reason: 'invalid_arguments' },
          });
          if ('sort_by' in sort) {
            expect(text).toContain(
              'sort_by: Invalid option: expected one of "relevance"|"submitted"|"updated"',
            );
          }
          if ('sort_order' in sort) {
            expect(text).toContain(
              'sort_order: Invalid option: expected one of "ascending"|"descending"',
            );
          }
        }
      }
      expect(mockSearch).toHaveBeenCalledTimes(accept ? 3 : 0);
    },
  );
});

// The tool reads both switches when its module loads, before setup()
// parses the config. A malformed ARXIV_* variable must still reach setup(),
// whose configuration banner names it, rather than stop the import on a raw stack.
describe('arxivSearchPapers — a malformed ARXIV_* variable at load', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  for (const [name, value] of [
    ['ARXIV_OPTIONAL_QUERY', 'maybe'],
    ['ARXIV_ACCEPT_BLANK_SORT', 'maybe'],
    ['ARXIV_MIRROR_ENABLED', 'maybe'],
  ] as const) {
    it(`loads with ${name}=${value} and leaves the configuration error to setup()`, async () => {
      vi.stubEnv(name, value);
      vi.resetModules();
      const loaded = await import('@/mcp-server/tools/definitions/arxiv-search-papers.tool.js');
      expect(loaded.arxivSearchPapers.name).toBe('arxiv_search_papers');

      const freshConfig = await import('@/config/server-config.js');
      expect(() => freshConfig.getServerConfig()).toThrow(
        expect.objectContaining({
          code: JsonRpcErrorCode.ConfigurationError,
          message: expect.stringContaining(name),
        }),
      );
    });
  }
});

// Issue #121: ARXIV_OPTIONAL_QUERY=false restores the required query. The tool
// reads the switch when its module loads, so each case loads it afresh with the
// switch off.
describe('arxivSearchPapers — query required with ARXIV_OPTIONAL_QUERY=false', () => {
  let strictTool: typeof arxivSearchPapers;

  beforeEach(async () => {
    vi.stubEnv('ARXIV_OPTIONAL_QUERY', 'false');
    vi.resetModules();
    ({ arxivSearchPapers: strictTool } = await import(
      '@/mcp-server/tools/definitions/arxiv-search-papers.tool.js'
    ));
    const freshService = await import('@/services/arxiv/arxiv-service.js');
    vi.mocked(freshService.getArxivService).mockReturnValue({ search: mockSearch } as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('advertises query as required, described as before', () => {
    const strict = advertisedInput(strictTool);
    const optional = advertisedInput();

    expect(strict.required).toEqual(['query']);
    const { description, ...rest } = strict.properties.query ?? {};
    expect(rest).toStrictEqual({
      type: 'string',
      minLength: 1,
      maxLength: 1000,
      pattern: '^[^\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]*$',
    });
    expect(description).not.toContain(OPTIONAL_QUERY_SENTENCE);
    expect(optional.properties.query?.description).toBe(
      `${String(description)} ${OPTIONAL_QUERY_SENTENCE}`,
    );
  });

  it('describes the required query with category case folding disabled', async () => {
    const freshConfig = await import('@/config/server-config.js');
    expect(advertisedInput(strictTool).properties.query?.description).toContain(ANY_CASE_CAT_ENTRY);

    vi.stubEnv('ARXIV_NORMALIZE_CATEGORY_CASE', 'false');
    freshConfig.resetServerConfig();
    expect(advertisedInput(strictTool).properties.query?.description).toBe(
      STRICT_QUERY_DESCRIPTION,
    );
  });

  it('rejects a category alone, and an empty query, as before', async () => {
    const missing = await runToolContract(strictTool, { category: 'q-bio.GN' } as never);
    expect(missing.isError).toBe(true);
    expect(errorOf(missing)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(readCommonMarkText(textOf(missing))).toContain(
      'query: Invalid input: expected string, received undefined',
    );
    expect(textOf(missing)).not.toContain('Provide query, or at least one of');

    const empty = await runToolContract(strictTool, { query: '', category: 'cs.CL' });
    expect(empty.isError).toBe(true);
    expect(readCommonMarkText(textOf(empty))).toContain('Query cannot be empty.');

    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('keeps the trimmed minimum, control check and length limit even beside a filter', async () => {
    for (const query of [' \t ', 'valid\x01query', 'x'.repeat(1001)]) {
      const result = await runToolContract(strictTool, { query, category: 'cs.CL' });
      expect(errorOf(result)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('does not advise omitting a query it requires, when one holds no searchable word (#136)', async () => {
    mockSearch.mockResolvedValue({
      total_results: 0,
      start: 0,
      papers: [],
      effective_query: '(!!!) AND cat:cs.CL',
      metadata_source: 'arxiv_api',
    });
    const result = await runToolContract(strictTool, { query: '!!!', category: 'cs.CL' });
    const notice =
      'No papers found. `!!!` holds no searchable word: arXiv\'s index leaves out punctuation and common words such as "of" and "the", so a search that needs it matches next to nothing. Remove it or use another word.';
    expect(result.structuredContent).toMatchObject({ notice });
    expect(textOf(result)).toContain(`> ${notice}`);
  });

  it('serves a call that passes a query, counting nothing', async () => {
    const metrics = recordMetrics();
    try {
      mockSearch.mockResolvedValue(MOCK_RESULT);
      const result = await runToolContract(strictTool, {
        query: 'all:transformer',
        category: 'cs.CL',
      });

      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(mockSearch).toHaveBeenCalledWith(
        'all:transformer',
        expect.objectContaining({ category: 'cs.CL' }),
        expect.anything(),
      );
      expect(metrics.adds(QUERY_OMITTED_COUNTER)).toEqual([]);
    } finally {
      metrics.restore();
    }
  });
});

// Issue #78: a mirror search without a free-text term, other than one category
// code, stops counting at 50,000 and flags the total as a lower bound.
describe('arxivSearchPapers — a mirror total that stopped at the cap', () => {
  /** A page of `count` distinct papers. */
  function page(count: number): PaperMetadata[] {
    return Array.from({ length: count }, (_, i) => ({
      ...MOCK_PAPER,
      id: `2401.${String(i + 1).padStart(5, '0')}v1`,
    }));
  }
  const capped = (start: number, count: number): SearchResult => ({
    total_results: 50_000,
    total_is_lower_bound: true,
    start,
    papers: page(count),
    effective_query: 'cat:cs.*',
    metadata_source: 'mirror',
    mirror_harvested_at: '2024-02-21T01:00:00.000Z',
  });

  it('flags the total and says "or more" on both surfaces', async () => {
    mockSearch.mockResolvedValue(capped(0, 10));
    const result = await runToolContract(arxivSearchPapers, { query: 'cat:cs' });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      totalFound: 50_000,
      totalFoundIsLowerBound: true,
      truncated: true,
      shown: 10,
      cap: 10,
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('50000 or more total matches');
    expect(notice).toContain('only the first 10010 are reachable');
    expect(notice).toContain('submitted_from');
    expect(notice).not.toMatch(/start=/);
    const text = textOf(result);
    expect(text).toContain('**Total Found Is Lower Bound:** true');
    expect(text).toContain('50000 or more total matches');
  });

  it('keeps the date-window guidance on the deepest page, which is never empty', async () => {
    mockSearch.mockResolvedValue(capped(10_000, 50));
    const result = await runToolContract(arxivSearchPapers, {
      query: 'cat:cs',
      start: 10_000,
      max_results: 50,
    });

    expect(result.structuredContent).toMatchObject({
      totalFoundIsLowerBound: true,
      pageStart: 10_000,
      shown: 50,
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('50000 or more total matches, but only the first 10050 are reachable');
    expect(notice).not.toContain('exceeds total results');
    expect(notice).not.toContain('No papers found');
  });

  it('leaves the field out, and the count unqualified, when the total is exact', async () => {
    const { total_is_lower_bound: _flag, ...exact } = capped(0, 10);
    mockSearch.mockResolvedValue(exact);
    const result = await runToolContract(arxivSearchPapers, { query: 'cat:cs' });

    expect(result.structuredContent).not.toHaveProperty('totalFoundIsLowerBound');
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('50000 total matches');
    expect(notice).not.toContain('or more');
    expect(textOf(result)).not.toContain('Lower Bound');
  });

  it('describes totalFound as exact on arXiv and a floor for a capped mirror count', () => {
    const description = arxivSearchPapers.enrichment?.totalFound?.description ?? '';
    expect(description).toContain('50,000 or more');
    expect(description).toContain('totalFoundIsLowerBound');
  });
});
