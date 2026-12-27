/**
 * @fileoverview What `src/index.ts` hands `createApp()`: its instructions, and its
 * input switches run over the server's own tools. Each of those calls goes through `runToolContract` with the
 * `input` the entry point passed, so a case fails if the entry point stops
 * passing the setting as well as if a tool stops reading it.
 * @module index.test
 */

import { readFileSync } from 'node:fs';
import type { CreateAppOptions } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ options: undefined as CreateAppOptions | undefined }));

vi.mock('@cyanheads/mcp-ts-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core')>()),
  createApp: async (options: CreateAppOptions) => {
    app.options = options;
  },
}));

const FEED = readFileSync(
  new URL('./fixtures/arxiv-api/1706.03762v1.xml', import.meta.url),
  'utf8',
);
const PAGE = `<!DOCTYPE html><html><head><title>Paper</title></head><body><article class="ltx_document"><h1 class="ltx_title ltx_title_document">Attention Is All You Need</h1><section class="ltx_section" id="S1"><h2 class="ltx_title ltx_title_section">1 Introduction</h2><p>${'Recurrent models. '.repeat(20)}</p></section><section class="ltx_section" id="S2"><h2 class="ltx_title ltx_title_section">2 Background</h2><p>Self-attention.</p></section></article></body></html>`;

/** One work, OpenAlex's record of the paper in {@link FEED}. */
const WORKS = JSON.stringify({
  meta: { count: 1 },
  results: [
    {
      id: 'https://openalex.org/W1',
      title: 'Attention Is All You Need',
      ids: { arxiv: 'https://arxiv.org/abs/1706.03762' },
      cited_by_count: 1,
      referenced_works_count: 1,
      primary_location: null,
      locations: [],
    },
  ],
});

const mockFetch = vi.fn<(url: string) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  vi.stubEnv('ARXIV_REQUEST_DELAY_MS', '0');
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (url) => {
    const { hostname } = new URL(url);
    if (hostname === 'export.arxiv.org') {
      return new Response(FEED, { headers: { 'content-type': 'application/atom+xml' } });
    }
    return hostname === 'api.openalex.org'
      ? new Response(WORKS, { headers: { 'content-type': 'application/json' } })
      : new Response(PAGE, { headers: { 'content-type': 'text/html' } });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Load the entry point afresh, as a process started in this environment does, up to `setup()`. */
async function load(): Promise<CreateAppOptions> {
  vi.resetModules();
  app.options = undefined;
  await import('@/index.js');
  expect(app.options).toBeDefined();
  return app.options as unknown as CreateAppOptions;
}

/** Start the app and return a caller for its tools, under the switches it passed `createApp()`. */
async function start() {
  const options = await load();
  await options.setup?.({ config: { mcpTransportType: 'stdio' } } as never);
  return (name: string, args: Record<string, unknown>) => {
    const tool = (options.tools ?? []).find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`No tool named ${name}`);
    return runToolContract(tool as never, args as never, {
      ...(options.input && { input: options.input }),
    });
  };
}

const QUERY = { query: 'ti:attention' };
const PAPER = { paper_id: '1706.03762v1' };

/** Each optional input whose own schema refuses `""`, beside the arguments its tool needs. */
const refusesBlank: [tool: string, field: string, rest: Record<string, unknown>][] = [
  ['arxiv_list_categories', 'group', {}],
  ['arxiv_read_paper', 'find', { ...PAPER, max_characters: 100 }],
  ['arxiv_read_paper', 'max_characters', PAPER],
  ['arxiv_read_paper', 'start', PAPER],
  ['arxiv_read_paper', 'confirmed_version', PAPER],
  ['arxiv_get_metadata', 'include_versions', { paper_ids: ['1706.03762v1'] }],
  ['arxiv_get_metadata', 'include_published_version', { paper_ids: ['1706.03762v1'] }],
  ['arxiv_search_full_text', 'max_results', { query: 'attention' }],
  ['arxiv_search_full_text', 'start', { query: 'attention' }],
  ['arxiv_get_citations', 'direction', PAPER],
  ['arxiv_get_citations', 'max_results', PAPER],
  ['arxiv_get_citations', 'start', PAPER],
  ['arxiv_search_papers', 'max_results', QUERY],
  ['arxiv_search_papers', 'start', QUERY],
];

describe('an empty string in an optional input (#134)', () => {
  it.each(refusesBlank)(
    '%s: a blank %s answers as if it were omitted',
    async (tool, field, rest) => {
      const call = await start();
      const omitted = await call(tool, rest);
      const requests = mockFetch.mock.calls.map(([url]) => url);
      mockFetch.mockClear();
      const blank = await call(tool, { ...rest, [field]: '' });

      expect(blank.isError, JSON.stringify(blank)).not.toBe(true);
      expect(blank).toEqual(omitted);
      expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(requests);
    },
  );

  it('returns every category for a blank group, and the outline for a blank find', async () => {
    const call = await start();
    const categories = await call('arxiv_list_categories', { group: '' });
    expect(categories.structuredContent).toMatchObject({ totalCount: 155 });

    const read = await call('arxiv_read_paper', { ...PAPER, find: '', max_characters: 100 });
    expect(read.structuredContent).toMatchObject({
      truncated: true,
      outline: [
        expect.objectContaining({ title: '1 Introduction' }),
        expect.objectContaining({ title: '2 Background' }),
      ],
    });
    expect(read.structuredContent).not.toHaveProperty('matches');
  });

  it('keeps refusing an unknown group, a short find, and a blank paper ID, before any request', async () => {
    const call = await start();
    for (const [tool, args] of [
      ['arxiv_list_categories', { group: 'bogus' }],
      ['arxiv_list_categories', { group: '  ' }],
      ['arxiv_read_paper', { ...PAPER, find: '  ' }],
      ['arxiv_read_paper', { ...PAPER, find: ' x ' }],
      ['arxiv_read_paper', { ...PAPER, find: '\u{1F680}' }],
      ['arxiv_read_paper', { paper_id: '' }],
      ['arxiv_get_metadata', { paper_ids: '' }],
      ['arxiv_get_metadata', { paper_ids: [''] }],
    ] as const) {
      const result = await call(tool, args);
      expect(result.structuredContent, JSON.stringify(args)).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('ARXIV_ACCEPT_BLANK_SORT=false', () => {
  beforeEach(() => {
    vi.stubEnv('ARXIV_ACCEPT_BLANK_SORT', 'false');
  });

  it.each([
    ...refusesBlank,
    ['arxiv_search_papers', 'sort_by', QUERY],
    ['arxiv_search_papers', 'sort_order', QUERY],
  ] as typeof refusesBlank)(
    '%s: refuses a blank %s before any request',
    async (tool, field, rest) => {
      const call = await start();
      const result = await call(tool, { ...rest, [field]: '' });
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(JSON.stringify(result.content)).toContain(field);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('still takes a blank in the text inputs of arxiv_search_papers, whose schemas accept one', async () => {
    const call = await start();
    for (const args of [
      { ...QUERY, category: '', submitted_from: '', submitted_to: '' },
      { query: '', category: 'cs.CL' },
    ]) {
      const result = await call('arxiv_search_papers', args);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }
  });
});

describe('a malformed ARXIV_* variable', () => {
  it.each(['ARXIV_ACCEPT_BLANK_SORT', 'ARXIV_CLAMP_LIMITS'])(
    'lets the entry point load with %s=maybe and leaves the error to setup(), whose banner names it',
    async (name) => {
      vi.stubEnv(name, 'maybe');
      const options = await load();
      await expect(
        (async () => options.setup?.({ config: { mcpTransportType: 'stdio' } } as never))(),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        message: expect.stringContaining(name),
      });
    },
  );
});

describe('instructions', () => {
  it.each([
    ['stdio with a save folder', { ARXIV_SAVE_DIR: '/tmp/papers' }, true],
    ['stdio without one', {}, false],
    ['HTTP', { ARXIV_SAVE_DIR: '/tmp/papers', MCP_TRANSPORT_TYPE: 'http' }, false],
  ])('name saving a PDF only when the tool is listed: %s (#162)', async (_label, env, listed) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const { instructions } = await load();
    const text = typeof instructions === 'string' ? instructions : '';
    expect(text.includes("save a paper's PDF")).toBe(listed);
    expect(text).toContain('search the full text of papers');
  });
});
