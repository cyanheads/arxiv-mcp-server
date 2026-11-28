/**
 * @fileoverview Boundary guard for arXiv ID inputs (issue #26) — a whitespace-only
 * ID must be rejected by the tool/resource schema and never dispatched to the
 * rate-limited arXiv API. These cases drive the real `ArxivService` with a stubbed
 * `fetch`, so the assertion is "no upstream request happened", not merely "an
 * error was returned": if a schema stops guarding, the handler runs and the
 * stubbed fetch records the call.
 * @module mcp-server/id-input-boundary.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { paperResource } from '@/mcp-server/resources/definitions/paper.resource.js';
import { arxivGetMetadata } from '@/mcp-server/tools/definitions/arxiv-get-metadata.tool.js';
import { arxivReadPaper } from '@/mcp-server/tools/definitions/arxiv-read-paper.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import { PAPER_ID_FORMS } from '@/services/arxiv/paper-id.js';
import { readCommonMarkText } from '../helpers/commonmark-text.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://export.arxiv.org/api',
    requestDelayMs: 0,
    contentTimeoutMs: 5000,
    apiTimeoutMs: 5000,
    readTimeoutMs: 50_000,
    mirrorEnabled: false,
    mirrorPath: '',
    mirrorFallbackLive: true,
    mirrorRecentDaysLive: 0,
  }),
}));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  // A request no test mocked is refused rather than answered.
  mockFetch.mockImplementation(async (url) => {
    throw new Error(`Unmocked request: ${url}`);
  });
  initArxivService();
});

/**
 * Run a handler for its side effects only. A whitespace ID that slips past the
 * schema fails somewhere downstream; the upstream call it makes on the way is
 * what the surrounding assertion is looking for.
 */
async function runIgnoringFailure(invoke: () => unknown): Promise<void> {
  try {
    await invoke();
  } catch {
    // Intentionally ignored — see doc comment.
  }
}

describe('whitespace-only paper IDs never reach the arXiv API (#26)', () => {
  it('arxiv_get_metadata — scalar paper_ids', async () => {
    const parsed = arxivGetMetadata.input.safeParse({ paper_ids: '   ' });
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
        typeof arxivGetMetadata.handler
      >[1];
      await runIgnoringFailure(() => arxivGetMetadata.handler(parsed.data, ctx));
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('arxiv_get_metadata — array element', async () => {
    const parsed = arxivGetMetadata.input.safeParse({ paper_ids: ['2401.12345', ' \t '] });
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
        typeof arxivGetMetadata.handler
      >[1];
      await runIgnoringFailure(() => arxivGetMetadata.handler(parsed.data, ctx));
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('arxiv_read_paper — paper_id', async () => {
    const parsed = arxivReadPaper.input.safeParse({ paper_id: '   ', max_characters: 100 });
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      const ctx = createMockContext({ errors: arxivReadPaper.errors! }) as Parameters<
        typeof arxivReadPaper.handler
      >[1];
      await runIgnoringFailure(() => arxivReadPaper.handler(parsed.data, ctx));
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('arxiv://paper/{paperId} — resource parameter', async () => {
    const parsed = paperResource.params!.safeParse({ paperId: '   ' });
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
        typeof paperResource.handler
      >[1];
      const params = parsed.data as Parameters<typeof paperResource.handler>[0];
      await runIgnoringFailure(() => paperResource.handler(params, ctx));
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('arxiv://paper/{paperId} — percent-encoded blank segment', async () => {
    // URI-template matching yields raw segment text, so `%20%20%20` is nine
    // ordinary characters to the params schema and reaches the handler. The
    // decoded blank must still stop short of arXiv.
    const params = paperResource.params!.parse({ paperId: '%20%20%20' }) as Parameters<
      typeof paperResource.handler
    >[0];
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];
    await runIgnoringFailure(() => paperResource.handler(params, ctx));
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Paper ID normalization (#41) and batch remainder (#51)
// ---------------------------------------------------------------------------

/** arXiv's own spelling of an ID: new-style or archive/YYMMNNN, optional version. */
const CANONICAL_ID = /^(?:\d{4}\.\d{4,5}|[a-z]+(?:-[a-z]+)?\/\d{7})(?:v\d+)?$/;

/**
 * Answer the way arXiv does: one entry per `id_list` member spelled the way
 * arXiv spells IDs (an unversioned ID resolves to v1), no entry for any other
 * spelling or for an `absent` member, and HTTP 400 for a batch holding a
 * foreign identifier. Any request off the API host is an HTML render of the paper.
 */
function serveArxiv(absent: readonly string[] = []): void {
  mockFetch.mockImplementation(async (request) => {
    const url = new URL(String(request));
    if (url.hostname !== 'export.arxiv.org') {
      return new Response(
        '<html><body><article><h2 class="ltx_title ltx_title_section">1 Intro</h2><p>Body.</p></article></body></html>',
        { headers: { 'content-type': 'text/html' } },
      );
    }
    const requested = (url.searchParams.get('id_list') ?? '').split(',');
    if (requested.some((id) => id.startsWith('biorxiv:') || id.startsWith('hepth/'))) {
      return new Response('<feed><entry><summary>incorrect id format</summary></entry></feed>', {
        status: 400,
        headers: { 'content-type': 'application/atom+xml' },
      });
    }
    const entries = requested
      .filter((id) => CANONICAL_ID.test(id) && !absent.includes(id))
      .map((id) => (/v\d+$/.test(id) ? id : `${id}v1`))
      .map(
        (id) => `<entry><id>http://arxiv.org/abs/${id}</id><title>Paper ${id}</title>
          <summary>s</summary><author><name>A</name></author>
          <published>2020-01-01T00:00:00Z</published><updated>2020-01-01T00:00:00Z</updated></entry>`,
      );
    return new Response(
      `<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
        <opensearch:totalResults>${entries.length}</opensearch:totalResults>
        <opensearch:startIndex>0</opensearch:startIndex>${entries.join('')}</feed>`,
      { headers: { 'content-type': 'application/atom+xml' } },
    );
  });
}

/** The `id_list` of every arXiv API request made so far, in order. */
function idLists(): string[] {
  return mockFetch.mock.calls
    .map(([request]) => new URL(String(request)))
    .filter((url) => url.hostname === 'export.arxiv.org')
    .map((url) => url.searchParams.get('id_list') ?? '');
}

/** Every text block of a tool result, joined — what a format-only client reads. */
function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

type MetadataOutput = {
  papers: { id: string }[];
  totalSucceeded: number;
  not_found?: { id: string; reason: string; detail?: string }[];
  remaining_ids?: string[];
};

async function readResource(paperId: string): Promise<unknown> {
  const params = paperResource.params!.parse({ paperId }) as Parameters<
    typeof paperResource.handler
  >[0];
  const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
    typeof paperResource.handler
  >[1];
  return paperResource.handler(params, ctx);
}

describe('IDs that resolve today keep resolving with an unchanged id_list (#41)', () => {
  const regression: [input: string, resolved: string][] = [
    ['0704.0001', '0704.0001v1'],
    ['0704.0001v1', '0704.0001v1'],
    ['1706.03762', '1706.03762v1'],
    ['1706.03762v7', '1706.03762v7'],
    ['2401.12345', '2401.12345v1'],
    ['hep-th/9901001', 'hep-th/9901001v1'],
    ['math/0309136', 'math/0309136v1'],
    ['math/0309136v1', 'math/0309136v1'],
    ['cs/0001001', 'cs/0001001v1'],
    ['cond-mat/0501001', 'cond-mat/0501001v1'],
    ['q-bio/0401001', 'q-bio/0401001v1'],
    [' 1706.03762v7 ', '1706.03762v7'],
    ['\thep-th/9901001\n', 'hep-th/9901001v1'],
  ];

  for (const [input, resolved] of regression) {
    it(`${JSON.stringify(input)} on arxiv_get_metadata and arxiv://paper`, async () => {
      serveArxiv();
      const result = await runToolContract(arxivGetMetadata, { paper_ids: input } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
      expect(output.papers.map((paper) => paper.id)).toEqual([resolved]);

      await expect(readResource(input)).resolves.toMatchObject({ id: resolved });
      expect(idLists()).toEqual([input.trim(), input.trim()]);
    });
  }

  it('a batch pairing a valid ID with a malformed one still returns the valid paper', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', '1706.03762v7 | cs.CL'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1']);
    expect(output.not_found?.map((miss) => miss.id)).toEqual(['1706.03762v7 | cs.CL']);
  });
});

/** The `error` object a failed tool call carries on `structuredContent`. */
function errorOf(result: { structuredContent?: unknown }): Record<string, unknown> {
  const structured = result.structuredContent as { error?: Record<string, unknown> } | undefined;
  expect(structured?.error, JSON.stringify(result)).toBeDefined();
  return structured!.error!;
}

/** `count` well-formed, distinct new-style IDs. */
function wellFormedIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `2401.${String(i + 1).padStart(5, '0')}`);
}

describe('every ID surface normalizes one-reading spellings before the lookup (#41)', () => {
  const spellings: [input: string, canonical: string][] = [
    ['arXiv:1706.03762', '1706.03762'],
    ['ARXIV:1706.03762', '1706.03762'],
    ['arXiv: 1706.03762', '1706.03762'],
    ['arxiv:hep-th/9901001', 'hep-th/9901001'],
    ['math.GT/0309136', 'math/0309136'],
    ['HEP-TH/9901001', 'hep-th/9901001'],
    ['https://arxiv.org/abs/1706.03762', '1706.03762'],
    ['https://arxiv.org/pdf/1706.03762v7.pdf', '1706.03762v7'],
  ];

  for (const [input, canonical] of spellings) {
    const resolved = /v\d+$/.test(canonical) ? canonical : `${canonical}v1`;
    it(`${input} → ${canonical} on all three surfaces`, async () => {
      serveArxiv();
      const metadata = await runToolContract(arxivGetMetadata, { paper_ids: [input] });
      expect(metadata.isError, JSON.stringify(metadata)).not.toBe(true);
      const output = arxivGetMetadata.output.parse(metadata.structuredContent) as MetadataOutput;
      expect(output.papers.map((paper) => paper.id)).toEqual([resolved]);
      expect(output.not_found).toBeUndefined();
      expect(textOf(metadata)).toContain(`arXiv:${resolved} |`);

      const read = await runToolContract(arxivReadPaper, { paper_id: input });
      expect(read.isError, JSON.stringify(read)).not.toBe(true);
      expect(arxivReadPaper.output.parse(read.structuredContent).paper_id).toBe(resolved);
      expect(textOf(read)).toContain(`arXiv:${resolved} |`);

      await expect(readResource(encodeURIComponent(input))).resolves.toMatchObject({
        id: resolved,
      });
      expect(idLists()).toEqual([canonical, canonical, canonical]);
    });
  }
});

describe('a malformed ID fails invalid_id before any upstream request (#41)', () => {
  const malformed = [
    'biorxiv:10.64898/2026.07.22.740050',
    '1706.03762v7 | cs.CL',
    'https://example.org/abs/1706.03762',
    '1706.0376',
    // A month that cannot exist can only be a typo (#98).
    '9999.99999',
    '2400.00001',
    'hep-th/9913001',
  ];

  for (const input of malformed) {
    it(`${input} on all three surfaces`, async () => {
      serveArxiv();
      const metadata = await runToolContract(arxivGetMetadata, { paper_ids: [input] });
      expect(metadata.isError).toBe(true);
      expect(errorOf(metadata)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_id' },
      });
      // An error's text is Markdown-encoded: read it back as a CommonMark parse does.
      expect(readCommonMarkText(textOf(metadata))).toContain(input);
      expect(readCommonMarkText(textOf(metadata))).toContain('hep-th/9901001');

      const read = await runToolContract(arxivReadPaper, { paper_id: input });
      expect(read.isError).toBe(true);
      expect(errorOf(read)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_id' },
      });
      expect(readCommonMarkText(textOf(read))).toContain(input);

      await expect(readResource(encodeURIComponent(input))).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_id' },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  }

  it('a batch reports the malformed ID as not_found and still looks up the rest', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', 'biorxiv:10.64898/2026.07.22.740050'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1']);
    expect(output.not_found).toEqual([
      expect.objectContaining({ id: 'biorxiv:10.64898/2026.07.22.740050', reason: 'invalid_id' }),
    ]);
    expect(textOf(result)).toContain('biorxiv:10.64898/2026.07.22.740050 (invalid_id)');
    expect(idLists()).toEqual(['1706.03762']);
  });

  it('keeps not_found in input order across malformed IDs and arXiv misses', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['bad one', 'arXiv:1706.03762', 'hep-th/9901001x', 'math.GT/0309136'],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1', 'math/0309136v1']);
    expect(output.not_found?.map((miss) => [miss.id, miss.reason])).toEqual([
      ['bad one', 'invalid_id'],
      ['hep-th/9901001x', 'invalid_id'],
    ]);
  });

  it('decodes a stringified array and wraps a lone string', async () => {
    serveArxiv();
    const decoded = await runToolContract(arxivGetMetadata, {
      paper_ids: '["2303.08774","hep-th/9901001"]',
    } as never);
    expect(decoded.isError, JSON.stringify(decoded)).not.toBe(true);
    expect(
      (arxivGetMetadata.output.parse(decoded.structuredContent) as MetadataOutput).papers.map(
        (paper) => paper.id,
      ),
    ).toEqual(['2303.08774v1', 'hep-th/9901001v1']);

    const wrapped = await runToolContract(arxivGetMetadata, { paper_ids: '2303.08774' } as never);
    expect(wrapped.isError, JSON.stringify(wrapped)).not.toBe(true);
    expect(idLists()).toEqual(['2303.08774,hep-th/9901001', '2303.08774']);
  });

  it('looks up the IDs sent as paper_id, arxiv_id, id, or ids as if sent as paper_ids (#102)', async () => {
    serveArxiv();
    const calls: [args: Record<string, unknown>, ids: string[]][] = [
      [{ paper_id: '1706.03762' }, ['1706.03762v1']],
      [{ arxiv_id: 'arXiv:1706.03762' }, ['1706.03762v1']],
      [{ id: '1706.03762' }, ['1706.03762v1']],
      [{ ids: ['1706.03762', '2401.12345'] }, ['1706.03762v1', '2401.12345v1']],
      // The lone-string wrap and the stringified-array decode, as under paper_ids.
      [{ ids: '["1706.03762","2401.12345"]' }, ['1706.03762v1', '2401.12345v1']],
      [{ ids: '1706.03762\n' }, ['1706.03762v1']],
    ];
    for (const [args, ids] of calls) {
      const result = await runToolContract(arxivGetMetadata, args as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
      expect(output.papers.map((paper) => paper.id)).toEqual(ids);
    }
    expect(idLists()).toEqual([
      '1706.03762',
      '1706.03762',
      '1706.03762',
      '1706.03762,2401.12345',
      '1706.03762,2401.12345',
      '1706.03762',
    ]);
  });

  it('refuses under ids what it refuses under paper_ids, and an alias beside paper_ids, before any fetch (#102)', async () => {
    serveArxiv();
    const joined = await runToolContract(arxivGetMetadata, {
      ids: '1706.03762,2401.12345',
    } as never);
    expect(joined.isError).toBe(true);
    expect(errorOf(joined)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(textOf(joined)).toContain('Send paper_ids as an array, not a string.');

    const both = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762'],
      id: '2401.12345',
    } as never);
    expect(both.isError).toBe(true);
    expect(errorOf(both)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(textOf(both)).toContain('id is an alias of paper_ids; send one of them, not both.');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('resolves a lone string whose only line breaks sit at its edges', async () => {
    const edges: [input: string, canonical: string][] = [
      ['hep-th/9901001\n', 'hep-th/9901001'],
      ['1706.03762\r\n', '1706.03762'],
      ['\n2401.12345', '2401.12345'],
      [' arXiv:1706.03762v7 \r\n', '1706.03762v7'],
      ['\u20282401.12345\u2029', '2401.12345'],
    ];
    serveArxiv();
    for (const [input, canonical] of edges) {
      const resolved = /v\d+$/.test(canonical) ? canonical : `${canonical}v1`;
      const result = await runToolContract(arxivGetMetadata, { paper_ids: input } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
      expect(output.papers.map((paper) => paper.id)).toEqual([resolved]);
      expect(textOf(result)).toContain(`arXiv:${resolved} |`);
    }
    expect(idLists()).toEqual(edges.map(([, canonical]) => canonical));
  });

  it('decodes a stringified array framed by line breaks and wraps a space-padded lone string', async () => {
    serveArxiv();
    for (const paper_ids of ['\n["2303.08774","hep-th/9901001"]\r\n', '  2303.08774  ']) {
      const result = await runToolContract(arxivGetMetadata, { paper_ids } as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }
    expect(idLists()).toEqual(['2303.08774,hep-th/9901001', '2303.08774']);
  });

  it('refuses a lone string holding a comma or an inner line break, before any fetch', async () => {
    serveArxiv();
    for (const paper_ids of [
      '2401.12345,2401.12346',
      '2401.12345\r2401.12346',
      '2401.12345\n2401.12346',
      ' 2401.12345\n2401.12346\n',
      '2401.12345\u2028x',
    ]) {
      const result = await runToolContract(arxivGetMetadata, { paper_ids } as never);
      expect(result.isError, JSON.stringify(paper_ids)).toBe(true);
      expect(errorOf(result)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
      expect(textOf(result)).toContain('Send paper_ids as an array, not a string.');
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // A blank lone string is one empty ID, not a misshapen list: it fails with the
  // message a blank array element gets, never the send-an-array hint, so
  // following the hint with ["   "] no longer turns up a second, different error.
  it('refuses a blank lone string with the blank-element message, before any fetch', async () => {
    serveArxiv();
    const element = await runToolContract(arxivGetMetadata, { paper_ids: ['   '] });
    expect(element.isError).toBe(true);
    const elementMessage = (errorOf(element) as { message: string }).message;
    expect(elementMessage).toContain('Paper ID cannot be empty');
    for (const paper_ids of ['', '   ', '\n', ' \t\r\n']) {
      const result = await runToolContract(arxivGetMetadata, { paper_ids } as never);
      expect(result.isError, JSON.stringify(paper_ids)).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message: elementMessage,
      });
      expect(textOf(result)).toContain('Paper ID cannot be empty');
      expect(textOf(result)).not.toContain('Send paper_ids as an array');
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('advertises paper_ids as a plain array of strings', () => {
    const { properties } = z.toJSONSchema(arxivGetMetadata.input, { io: 'input' });
    expect(properties).toBeDefined();
    const { description, ...shape } = properties!.paper_ids as Record<string, unknown>;
    expect(shape).toEqual({
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: { type: 'string', minLength: 1 },
    });
    expect(description).toEqual(expect.stringContaining('arXiv paper IDs, up to 100.'));
  });

  it('advertises paper_ids as its one key, required, with no other key allowed', () => {
    // The inputSchema tools/list carries; a key alias must not change it (#102).
    const schema = arxivGetMetadata.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    });
    expect(schema).toStrictEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        paper_ids: {
          description: expect.stringContaining('arXiv paper IDs, up to 100.'),
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: { type: 'string', minLength: 1 },
        },
      },
      required: ['paper_ids'],
      additionalProperties: false,
    });
  });
});

describe('arxiv_read_paper reads the paper sent as arxiv_id or id as if sent as paper_id (#110)', () => {
  /** The paper_ids of every read's structuredContent and the arXiv API id_lists behind them. */
  async function readAll(calls: readonly Record<string, unknown>[]) {
    const read: { paper_id: string; start: number; content: string }[] = [];
    for (const args of calls) {
      const result = await runToolContract(arxivReadPaper, args as never);
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const output = arxivReadPaper.output.parse(result.structuredContent);
      expect(textOf(result)).toContain(`arXiv:${output.paper_id} |`);
      read.push({ paper_id: output.paper_id, start: output.start, content: output.content });
    }
    return read;
  }

  it('reads the same paper, slice included, under each key', async () => {
    serveArxiv();
    const slice = { max_characters: 5, start: 2 };
    const read = await readAll([
      { paper_id: 'arXiv:1706.03762', ...slice },
      { arxiv_id: 'arXiv:1706.03762', ...slice },
      { id: 'arXiv:1706.03762', ...slice },
      { arxiv_id: 'https://arxiv.org/abs/hep-th/9901001v2' },
      { id: '1706.03762v7' },
    ]);
    expect(read.slice(0, 3)).toEqual([
      { paper_id: '1706.03762v1', start: 2, content: read[0]!.content },
      { paper_id: '1706.03762v1', start: 2, content: read[0]!.content },
      { paper_id: '1706.03762v1', start: 2, content: read[0]!.content },
    ]);
    expect(read[0]!.content).toHaveLength(5);
    expect(read.slice(3).map((entry) => entry.paper_id)).toEqual([
      'hep-th/9901001v2',
      '1706.03762v7',
    ]);
    expect(idLists()).toEqual([
      '1706.03762',
      '1706.03762',
      '1706.03762',
      'hep-th/9901001v2',
      '1706.03762v7',
    ]);
  });

  it('refuses an alias sent beside paper_id, naming both keys, before any fetch', async () => {
    serveArxiv();
    for (const alias of ['arxiv_id', 'id']) {
      const both = await runToolContract(arxivReadPaper, {
        paper_id: '1706.03762',
        [alias]: '2401.12345',
      } as never);
      expect(both.isError).toBe(true);
      expect(errorOf(both)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
      expect(textOf(both)).toContain(
        `${alias} is an alias of paper_id; send one of them, not both.`,
      );
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('still refuses ids and paper_ids as unknown keys', async () => {
    serveArxiv();
    for (const key of ['ids', 'paper_ids']) {
      const result = await runToolContract(arxivReadPaper, { [key]: ['1706.03762'] } as never);
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
      expect(textOf(result)).toContain(`Unrecognized key: "${key}"`);
      expect(textOf(result)).not.toContain('is an alias of');
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a blank ID and fails a malformed one under each key as under paper_id', async () => {
    serveArxiv();
    for (const key of ['paper_id', 'arxiv_id', 'id']) {
      const blank = await runToolContract(arxivReadPaper, { [key]: ' \t ' } as never);
      expect(blank.isError).toBe(true);
      expect(errorOf(blank)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
      expect(textOf(blank)).toContain('Paper ID cannot be empty');

      const malformed = await runToolContract(arxivReadPaper, { [key]: '1706.0376' } as never);
      expect(malformed.isError).toBe(true);
      expect(errorOf(malformed)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `'1706.0376' is not an arXiv ID. Use ${PAPER_ID_FORMS}.`,
        data: { reason: 'invalid_id', paperId: '1706.0376' },
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('advertises paper_id, max_characters, and start, with paper_id required and no other key', () => {
    // The inputSchema tools/list carries; a key alias must not change it.
    const schema = arxivReadPaper.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: Record<string, Record<string, unknown>> };
    expect(schema).toStrictEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        paper_id: {
          description: expect.stringContaining('arXiv paper ID:'),
          type: 'string',
          minLength: 1,
        },
        max_characters: expect.objectContaining({ default: 100_000 }),
        start: expect.objectContaining({ type: 'integer', default: 0 }),
      },
      required: ['paper_id'],
      additionalProperties: false,
    });
  });
});

describe('arxiv_get_metadata looks up the first 10 well-formed IDs and names the rest (#51)', () => {
  it('12 IDs: the first 10 are looked up, the last 2 come back in remaining_ids', async () => {
    serveArxiv();
    const ids = wellFormedIds(12);
    const result = await runToolContract(arxivGetMetadata, { paper_ids: ids });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers).toHaveLength(10);
    expect(output.remaining_ids).toEqual(ids.slice(10));
    expect(idLists()).toEqual([ids.slice(0, 10).join(',')]);
    expect(textOf(result)).toContain('Found 10 of 10 papers.');
    expect(textOf(result)).toContain(JSON.stringify(ids.slice(10)));
  });

  // The summary line counts what was looked up and says the rest are named —
  // "Found 10 of 10 papers." alone read as the whole request.
  it('25 IDs: the summary line says 10 were looked up and 15 are named below', async () => {
    serveArxiv();
    const ids = wellFormedIds(25);
    const result = await runToolContract(arxivGetMetadata, { paper_ids: ids });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.remaining_ids).toHaveLength(15);
    expect(textOf(result).split('\n')[0]).toBe(
      'Found 10 of 10 papers. Looked up the first 10 distinct well-formed IDs; 15 more IDs are listed under Remaining IDs below.',
    );
  });

  it('a single remaining ID reads in the singular', () => {
    const text = (
      (arxivGetMetadata.format?.({
        papers: [],
        totalSucceeded: 0,
        not_found: wellFormedIds(10).map((id) => ({ id, reason: 'not_in_arxiv' as const })),
        remaining_ids: ['2401.99999'],
      }) ?? [])[0] as { text: string }
    ).text;
    expect(text.split('\n')[0]).toBe(
      'Found 0 of 10 papers. Looked up the first 10 distinct well-formed IDs; 1 more ID is listed under Remaining IDs below.',
    );
  });

  it('100 IDs: 10 looked up, 90 remaining; 101 IDs are rejected before any fetch', async () => {
    serveArxiv();
    const ids = wellFormedIds(101);
    const hundred = await runToolContract(arxivGetMetadata, { paper_ids: ids.slice(0, 100) });
    const output = arxivGetMetadata.output.parse(hundred.structuredContent) as MetadataOutput;
    expect(output.papers).toHaveLength(10);
    expect(output.remaining_ids).toEqual(ids.slice(10, 100));
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const over = await runToolContract(arxivGetMetadata, { paper_ids: ids });
    expect(over.isError).toBe(true);
    expect(errorOf(over)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('counts only well-formed IDs toward the 10: a malformed eleventh leaves nothing remaining', async () => {
    serveArxiv();
    const ids = [...wellFormedIds(10), 'not-an-id'];
    const result = await runToolContract(arxivGetMetadata, { paper_ids: ids });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers).toHaveLength(10);
    expect(output.remaining_ids).toBeUndefined();
    expect(output.not_found).toEqual([
      expect.objectContaining({ id: 'not-an-id', reason: 'invalid_id' }),
    ]);
    expect(textOf(result)).not.toContain('Remaining');
  });

  it('a malformed ID among the first ten is skipped, so the eleventh well-formed one is looked up', async () => {
    serveArxiv();
    const ids = wellFormedIds(12);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: [ids[0]!, 'arXiv:bogus', ...ids.slice(1)],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(idLists()).toEqual([ids.slice(0, 10).join(',')]);
    expect(output.remaining_ids).toEqual(ids.slice(10));
    expect(output.not_found?.map((miss) => miss.id)).toEqual(['arXiv:bogus']);
  });

  it('names the remainder instead of failing when every looked-up ID misses', async () => {
    serveArxiv();
    const misses = Array.from({ length: 10 }, (_, i) => `hep-th/990100${i}`);
    mockFetch.mockImplementationOnce(
      async () =>
        new Response(
          '<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>0</opensearch:totalResults></feed>',
          { headers: { 'content-type': 'application/atom+xml' } },
        ),
    );
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: [...misses, '2401.00001'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers).toEqual([]);
    expect(output.not_found).toHaveLength(10);
    expect(output.remaining_ids).toEqual(['2401.00001']);
    expect(textOf(result)).toContain('Found 0 of 10 papers.');
    // One blank line between the summary and the not-found list, not two.
    expect(textOf(result)).toContain('below.\n\nNot found:\n');
    expect(textOf(result)).not.toContain('\n\n\n');
  });

  it('reports an unknown legacy archive as invalid_id and keeps it out of the id_list', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', 'hepth/9901001'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1']);
    expect(output.not_found).toEqual([
      expect.objectContaining({ id: 'hepth/9901001', reason: 'invalid_id' }),
    ]);
    expect(idLists()).toEqual(['1706.03762']);
  });

  it('interleaves arXiv misses and malformed IDs in input order', async () => {
    serveArxiv();
    mockFetch.mockImplementationOnce(
      async () =>
        new Response(
          `<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
            <opensearch:totalResults>1</opensearch:totalResults>
            <entry><id>http://arxiv.org/abs/2401.00002v1</id><title>T</title><summary>s</summary>
            <author><name>A</name></author><published>2020-01-01T00:00:00Z</published>
            <updated>2020-01-01T00:00:00Z</updated></entry></feed>`,
          { headers: { 'content-type': 'application/atom+xml' } },
        ),
    );
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['2401.00001', 'bad one', '2401.00002', '2401.00003'],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['2401.00002v1']);
    expect(output.not_found?.map((miss) => [miss.id, miss.reason])).toEqual([
      ['2401.00001', 'not_in_arxiv'],
      ['bad one', 'invalid_id'],
      ['2401.00003', 'not_in_arxiv'],
    ]);
  });
});

describe('arxiv_get_metadata keeps distinct versions of one paper as distinct lookups (#28)', () => {
  it('an unversioned ID and a pin on the same paper are two entries from one request', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', '1706.03762v7'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    // The feed's latest version answers the unversioned ID; the pin is its own entry.
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v7', '1706.03762v7']);
    expect(idLists()).toEqual(['1706.03762,1706.03762v7']);
    expect(textOf(result)).toContain('Found 2 of 2 papers.');
  });
});

describe('arxiv_get_metadata looks up each distinct ID once (#92)', () => {
  it('one paper in three spellings is one lookup and one record', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', 'arXiv:1706.03762', 'https://arxiv.org/abs/1706.03762'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1']);
    expect(output.totalSucceeded).toBe(1);
    expect(output.not_found).toBeUndefined();
    expect(idLists()).toEqual(['1706.03762']);
    expect(textOf(result).split('\n')[0]).toBe('Found 1 of 1 papers.');
  });

  it('a repeat spends no lookup slot: 12 IDs with one repeat look up 10 and leave 1', async () => {
    serveArxiv();
    const ids = wellFormedIds(10);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', '1706.03762', ...ids],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual([
      '1706.03762v1',
      ...ids.slice(0, 9).map((id) => `${id}v1`),
    ]);
    expect(output.remaining_ids).toEqual(['2401.00010']);
    expect(idLists()).toEqual([['1706.03762', ...ids.slice(0, 9)].join(',')]);
    expect(textOf(result).split('\n')[0]).toBe(
      'Found 10 of 10 papers. Looked up the first 10 distinct well-formed IDs; 1 more ID is listed under Remaining IDs below.',
    );
  });

  it('repeated pins collapse to their first position; distinct versions stay distinct', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762v1', '1706.03762v7', '1706.03762v1'],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1', '1706.03762v7']);
    expect(idLists()).toEqual(['1706.03762v1,1706.03762v7']);
  });

  it('a repeat of an ID past the cap is listed once in remaining_ids', async () => {
    serveArxiv();
    const ids = wellFormedIds(12);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: [...ids, 'arXiv:2401.00011', ids[11]!],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers).toHaveLength(10);
    expect(output.remaining_ids).toEqual(['2401.00011', '2401.00012']);
    expect(textOf(result)).toContain(
      'Remaining IDs (not looked up; pass as paper_ids in the next call): ["2401.00011","2401.00012"]',
    );
  });

  it('a repeated miss is one not_found entry; a repeated malformed ID keeps one per occurrence', async () => {
    serveArxiv(['2312.99999']);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', 'bad one', '2312.99999', 'bad one', 'arXiv:2312.99999'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1']);
    expect(output.not_found?.map((miss) => [miss.id, miss.reason])).toEqual([
      ['bad one', 'invalid_id'],
      ['2312.99999', 'not_in_arxiv'],
      ['bad one', 'invalid_id'],
    ]);
    expect(idLists()).toEqual(['1706.03762,2312.99999']);
    expect(textOf(result).split('\n')[0]).toBe('Found 1 of 4 papers.');
  });

  it('an all-miss call fails no_match naming each distinct ID once in data.ids and data.not_found', async () => {
    serveArxiv(['2312.99999']);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['2312.99999', 'https://arxiv.org/abs/2312.99999', '2312.99999'],
    });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'no_match',
        ids: ['2312.99999'],
        not_found: [{ id: '2312.99999', reason: 'not_in_arxiv' }],
      },
    });
    expect(idLists()).toEqual(['2312.99999']);
  });
});

/** The no_match recovery every ID surface declares (#93). */
const NO_MATCH_RECOVERY =
  'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.';

describe('a well-formed ID arXiv has no paper for is never told to check its format (#93)', () => {
  /** Assert one failed tool call's no_match wire text: message, hint, and content[]. */
  function expectNoMatch(
    result: Awaited<ReturnType<typeof runToolContract>>,
    message: string,
    data: Record<string, unknown>,
  ): void {
    expect(result.isError).toBe(true);
    const error = errorOf(result) as {
      code: number;
      message: string;
      data: Record<string, unknown> & { recovery?: { hint: string } };
    };
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe(message);
    expect(error.data).toMatchObject({ reason: 'no_match', ...data });
    expect(error.data.recovery?.hint).toBe(NO_MATCH_RECOVERY);
    const text = readCommonMarkText(textOf(result));
    expect(text).toContain(message);
    expect(text).toContain(NO_MATCH_RECOVERY);
    expect(text.toLowerCase()).not.toContain('format');
  }

  it('arxiv_read_paper names the missing paper, and "paper or version" for a pin', async () => {
    serveArxiv(['2312.99999', '1706.03762v99']);
    expectNoMatch(
      await runToolContract(arxivReadPaper, { paper_id: '2312.99999' }),
      "arXiv has no paper with ID '2312.99999'.",
      { paperId: '2312.99999' },
    );
    expectNoMatch(
      await runToolContract(arxivReadPaper, { paper_id: 'arXiv:1706.03762v99' }),
      "arXiv has no paper or version with ID '1706.03762v99'.",
      { paperId: '1706.03762v99' },
    );
    expect(idLists()).toEqual(['2312.99999', '1706.03762v99']);
  });

  it('arxiv_get_metadata keeps its message and takes the new recovery', async () => {
    serveArxiv(['2312.99999']);
    expectNoMatch(
      await runToolContract(arxivGetMetadata, { paper_ids: ['2312.99999'] }),
      'No papers found for the given IDs.',
      { ids: ['2312.99999'], not_found: [{ id: '2312.99999', reason: 'not_in_arxiv' }] },
    );
  });

  it('arxiv://paper/{paperId} names the missing paper, and "paper or version" for a pin', async () => {
    serveArxiv(['2312.99999', '1706.03762v99']);
    await expect(readResource('2312.99999')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: "arXiv has no paper with ID '2312.99999'.",
      data: { reason: 'no_match', paperId: '2312.99999' },
    });
    await expect(readResource('1706.03762v99')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: "arXiv has no paper or version with ID '1706.03762v99'.",
      data: { reason: 'no_match', paperId: '1706.03762v99' },
    });
  });

  it('declares the same no_match recovery on all three surfaces, with no format hint', () => {
    for (const errors of [arxivReadPaper.errors, arxivGetMetadata.errors, paperResource.errors]) {
      const entry = errors?.find((candidate) => candidate.reason === 'no_match');
      expect(entry?.recovery).toBe(NO_MATCH_RECOVERY);
      expect(`${entry?.when} ${entry?.recovery}`.toLowerCase()).not.toContain('format');
    }
  });
});

/** The sentence every invalid_id recovery closes with (#104). */
const SEARCH_ROUTE = 'To find a paper by title, author, or topic, search with arxiv_search_papers.';

describe('invalid_id sends a title, author, or query to arxiv_search_papers on all three surfaces (#104)', () => {
  const metadataRecovery = `Send IDs like "2401.12345", "2401.12345v2", or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); an arXiv: prefix or an arxiv.org abs, pdf, or html URL also works. ${SEARCH_ROUTE}`;
  const readRecovery = `Send an ID like "2401.12345", "2401.12345v2", or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); an arXiv: prefix or an arxiv.org abs, pdf, or html URL also works. ${SEARCH_ROUTE}`;
  const resourceRecovery = `Read the URI with an ID like "2401.12345", "2401.12345v2", or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it; percent-encode the slash). ${SEARCH_ROUTE}`;

  it('declares the accepted forms, then the search route, as each invalid_id recovery', () => {
    const recoveryOf = (errors: readonly { reason: string; recovery: string }[] | undefined) =>
      errors?.find((entry) => entry.reason === 'invalid_id')?.recovery;
    expect(recoveryOf(arxivGetMetadata.errors)).toBe(metadataRecovery);
    expect(recoveryOf(arxivReadPaper.errors)).toBe(readRecovery);
    expect(recoveryOf(paperResource.errors)).toBe(resourceRecovery);
  });

  it('arxiv_read_paper carries the route in its hint and its text, message and data unchanged', async () => {
    const result = await runToolContract(arxivReadPaper, { paper_id: 'attention is all you need' });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `'attention is all you need' is not an arXiv ID. Use ${PAPER_ID_FORMS}.`,
      data: {
        reason: 'invalid_id',
        paperId: 'attention is all you need',
        recovery: { hint: readRecovery },
      },
    });
    expect(readCommonMarkText(textOf(result))).toContain(`Recovery: ${readRecovery}`);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('arxiv_get_metadata carries the route in its hint and its text, message and data unchanged', async () => {
    const query = 'au:vaswani AND ti:attention';
    const result = await runToolContract(arxivGetMetadata, { paper_ids: [query] });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `None of the requested IDs is an arXiv ID: '${query}'. Use ${PAPER_ID_FORMS}.`,
      data: { reason: 'invalid_id', ids: [query], recovery: { hint: metadataRecovery } },
    });
    expect(readCommonMarkText(textOf(result))).toContain(`Recovery: ${metadataRecovery}`);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('arxiv://paper/{paperId} fails with its message and data unchanged', async () => {
    await expect(readResource('attention%20is%20all%20you%20need')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `'attention is all you need' is not an arXiv ID. Use ${PAPER_ID_FORMS}.`,
      data: { reason: 'invalid_id', paperId: 'attention is all you need' },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('every reason but no_match and invalid_id keeps its recovery wording on all three surfaces (#93, #104)', () => {
  type Contract = readonly { reason: string; recovery: string }[] | undefined;
  const unchanged: [name: string, errors: Contract, recovery: Record<string, string>][] = [
    [
      'arxiv_get_metadata',
      arxivGetMetadata.errors,
      {
        version_unavailable:
          'Request the version named in the error detail, or drop the version suffix to get the latest.',
        version_not_served:
          'Request the latest version each not_found detail names, or drop the version suffix; a version whose detail says to request it alone may be served that way.',
        invalid_request: 'Verify the ID format (e.g., "2401.12345" or "2401.12345v2") and retry.',
      },
    ],
    [
      'arxiv_read_paper',
      arxivReadPaper.errors,
      {
        version_unavailable:
          'Retry once arXiv is reachable, or request the version reported in error.data.mirrorVersion.',
        version_not_served:
          'Read the latest version the error message names, or download this version from error.data.pdfUrl.',
        invalid_request:
          'Verify the paper ID format (e.g., "2401.12345" or "2401.12345v2") and retry.',
      },
    ],
    [
      'arxiv://paper/{paperId}',
      paperResource.errors,
      {
        empty_id: 'Supply a non-blank arXiv ID such as "2401.12345" and read the URI again.',
        version_unavailable:
          'Read the version named in the error detail, or drop the version suffix to get the latest.',
        version_not_served:
          'Read the latest version named in the error detail, or drop the version suffix to get the latest.',
        invalid_request: 'Verify the paper ID format (e.g., "2401.12345") and retry.',
      },
    ],
  ];

  for (const [name, errors, recovery] of unchanged) {
    it(name, () => {
      for (const [reason, text] of Object.entries(recovery)) {
        expect(errors?.find((entry) => entry.reason === reason)?.recovery, reason).toBe(text);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Superseded old-style versions arXiv answers HTTP 500 for (#53)
// ---------------------------------------------------------------------------

/** A captured arXiv API response from `tests/fixtures/arxiv-api/`. */
function capturedFeed(name: string): string {
  return readFileSync(new URL(`../fixtures/arxiv-api/${name}.xml`, import.meta.url), 'utf8');
}

/**
 * Answer the way arXiv does for `hep-th/9901001` (latest v3): HTTP 500 with its
 * internal-error feed for an `id_list` holding `v1`, otherwise the response
 * captured for that list. Anything else is refused, the paper's HTML and PDF
 * included. `onFailure` runs as the 500 is served.
 */
function serveSupersededVersion(onFailure?: () => void): void {
  mockFetch.mockImplementation(async (request) => {
    const url = new URL(String(request));
    if (url.hostname !== 'export.arxiv.org') throw new Error(`Unexpected request: ${url}`);
    const idList = url.searchParams.get('id_list') ?? '';
    if (idList.split(',').includes('hep-th/9901001v1')) {
      onFailure?.();
      return new Response(capturedFeed('http-500'), {
        status: 500,
        headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
      });
    }
    return new Response(capturedFeed(idList.replaceAll('/', '_').replaceAll(',', '+')), {
      headers: { 'content-type': 'application/atom+xml; charset=UTF-8' },
    });
  });
}

describe('a superseded old-style version arXiv answers HTTP 500 for resolves per ID (#53)', () => {
  it('arxiv_get_metadata returns the rest of the batch and names the latest version', async () => {
    serveSupersededVersion();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', 'hep-th/9901001v1'],
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v7']);
    expect(output.not_found).toEqual([
      {
        id: 'hep-th/9901001v1',
        reason: 'version_not_served',
        detail: expect.stringContaining('the latest version is v3'),
      },
    ]);
    const text = textOf(result);
    expect(text).toContain('Found 1 of 2 papers.');
    expect(text).toContain('arXiv:1706.03762v7 |');
    expect(text).toContain(
      `- hep-th/9901001v1 (version_not_served): ${output.not_found?.[0]?.detail}`,
    );
    expect(idLists()).toEqual(['1706.03762,hep-th/9901001v1', '1706.03762,hep-th/9901001']);
  });

  it('arxiv_get_metadata names the latest version in the text when such a pin misses beside an ID absent from arXiv', async () => {
    serveSupersededVersion();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['hep-th/9901001v1', 'hep-th/9901001v4'],
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });
    const text = textOf(result);
    expect(text).toContain('No papers found for the given IDs.');
    expect(text).toContain("'hep-th/9901001v1' could not be served.");
    expect(text).toContain('the latest version is v3');
    expect(text).toContain('https://arxiv.org/pdf/hep-th/9901001v1');
    expect(idLists()).toEqual(['hep-th/9901001v1,hep-th/9901001v4', 'hep-th/9901001']);
  });

  it('a lone pin fails version_not_served on all three surfaces, never no_match or a 500', async () => {
    serveSupersededVersion();

    const metadata = await runToolContract(arxivGetMetadata, { paper_ids: ['hep-th/9901001v1'] });
    expect(metadata.isError).toBe(true);
    const metadataError = errorOf(metadata) as { code: number; data: Record<string, unknown> };
    expect(metadataError.code).toBe(JsonRpcErrorCode.NotFound);
    expect(metadataError.data.reason).toBe('version_not_served');
    expect(metadataError.data.retryable).not.toBe(true);
    expect(textOf(metadata)).toContain('the latest version is v3');
    expect(textOf(metadata)).toContain('https://arxiv.org/pdf/hep-th/9901001v1');
    expect(textOf(metadata)).toContain('(reason version_not_served)');

    const read = await runToolContract(arxivReadPaper, { paper_id: 'hep-th/9901001v1' });
    expect(read.isError).toBe(true);
    expect(errorOf(read)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'version_not_served', pdfUrl: 'https://arxiv.org/pdf/hep-th/9901001v1' },
    });
    expect(textOf(read)).toContain('the latest version is v3');
    expect(textOf(read)).toContain('https://arxiv.org/pdf/hep-th/9901001v1');

    await expect(readResource('hep-th%2F9901001v1')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'version_not_served' },
      message: expect.stringMatching(
        /the latest version is v3.*https:\/\/arxiv\.org\/pdf\/hep-th\/9901001v1/,
      ),
    });

    // Two API requests per surface, and no body fetch for the version not served.
    expect(idLists()).toEqual(Array(3).fill(['hep-th/9901001v1', 'hep-th/9901001']).flat());
    expect(mockFetch).toHaveBeenCalledTimes(6);
  });

  it('arxiv_get_metadata reports a call cancelled at the 500 as cancelled on both surfaces', async () => {
    const controller = new AbortController();
    serveSupersededVersion(() =>
      controller.abort(new DOMException('The client cancelled the call.', 'AbortError')),
    );
    const result = await runToolContract(
      arxivGetMetadata,
      { paper_ids: ['1706.03762', 'hep-th/9901001v1'] },
      { context: { signal: controller.signal } },
    );

    expect(result.isError).toBe(true);
    const error = errorOf(result) as { code: number; message: string };
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.message).toBe('The client cancelled the call.');
    expect(textOf(result)).toContain('The client cancelled the call.');
    expect(textOf(result)).not.toContain('1706.03762v7');
    expect(idLists()).toEqual(['1706.03762,hep-th/9901001v1']);
  });
});
