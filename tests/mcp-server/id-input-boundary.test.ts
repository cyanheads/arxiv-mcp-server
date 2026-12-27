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
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paperResource } from '@/mcp-server/resources/definitions/paper.resource.js';
import { arxivGetCitations } from '@/mcp-server/tools/definitions/arxiv-get-citations.tool.js';
import { arxivGetMetadata } from '@/mcp-server/tools/definitions/arxiv-get-metadata.tool.js';
import { arxivReadPaper } from '@/mcp-server/tools/definitions/arxiv-read-paper.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import { paperIdForms } from '@/services/arxiv/paper-id.js';
import { readCommonMarkText } from '../helpers/commonmark-text.js';
import { recordMetrics } from '../helpers/recorded-metrics.js';

/** The server config every case reads; a case that flips a switch restores it. */
const config = vi.hoisted(() => ({
  apiBaseUrl: 'https://export.arxiv.org/api',
  requestDelayMs: 0,
  contentTimeoutMs: 5000,
  apiTimeoutMs: 5000,
  readTimeoutMs: 50_000,
  mirrorEnabled: false,
  mirrorPath: '',
  mirrorFallbackLive: true,
  mirrorRecentDaysLive: 0,
  acceptDoiAndAr5ivIds: true,
  clampLimits: true,
}));

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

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

  it('arxiv_get_citations — paper_id', async () => {
    const parsed = arxivGetCitations.input.safeParse({ paper_id: '   ' });
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      const ctx = createMockContext({ errors: arxivGetCitations.errors! }) as Parameters<
        typeof arxivGetCitations.handler
      >[1];
      await runIgnoringFailure(() => arxivGetCitations.handler(parsed.data, ctx));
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
    // A prefix without its colon, and the citations arXiv prints (#141).
    ['arXiv 1706.03762', '1706.03762'],
    ['arxiv 1706.03762v7', '1706.03762v7'],
    ['arXiv hep-th/9901001', 'hep-th/9901001'],
    ['arXiv:1706.03762 [cs.CL]', '1706.03762'],
    ['arXiv:1501.00001v1 [hep-th] 1 Jan 2015', '1501.00001v1'],
    ['arXiv:math/9901001v1 [math.GT] 1 Jan 1999', 'math/9901001v1'],
    ['arXiv:hep-th/9901001v2 10 May 1999', 'hep-th/9901001v2'],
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

describe('every ID surface reads an arXiv DOI or an ar5iv URL as its arXiv ID (#122)', () => {
  const COUNTER = 'arxiv.paper_id.doi_or_ar5iv';
  const forms: [input: string, canonical: string, form: 'doi' | 'ar5iv'][] = [
    ['10.48550/arXiv.1706.03762', '1706.03762', 'doi'],
    ['10.48550/ARXIV.1706.03762', '1706.03762', 'doi'],
    ['DOI: 10.48550/arxiv.1706.03762', '1706.03762', 'doi'],
    ['https://doi.org/10.48550/arXiv.1706.03762', '1706.03762', 'doi'],
    ['http://dx.doi.org/10.48550/arXiv.1706.03762', '1706.03762', 'doi'],
    ['https://doi.org/10.48550/arXiv.hep-th/9901001', 'hep-th/9901001', 'doi'],
    ['ar5iv.labs.arxiv.org/html/hep-th/9901001/', 'hep-th/9901001', 'ar5iv'],
    ['https://ar5iv.labs.arxiv.org/html/1706.03762', '1706.03762', 'ar5iv'],
    ['ar5iv.org/abs/1706.03762', '1706.03762', 'ar5iv'],
    ['https://ar5iv.org/html/1706.03762#S3', '1706.03762', 'ar5iv'],
    ['ar5iv.labs.arxiv.org/html/1706.03762v5', '1706.03762v5', 'ar5iv'],
  ];

  afterEach(() => {
    config.acceptDoiAndAr5ivIds = true;
  });

  for (const [input, canonical, form] of forms) {
    const resolved = /v\d+$/.test(canonical) ? canonical : `${canonical}v1`;
    it(`${input} → ${canonical} on all three surfaces, counted once on each as ${form}`, async () => {
      const metrics = recordMetrics();
      try {
        serveArxiv();
        const metadata = await runToolContract(arxivGetMetadata, { paper_ids: [input] });
        expect(metadata.isError, JSON.stringify(metadata)).not.toBe(true);
        const output = arxivGetMetadata.output.parse(metadata.structuredContent) as MetadataOutput;
        expect(output.papers.map((paper) => paper.id)).toEqual([resolved]);
        expect(output.not_found).toBeUndefined();

        const read = await runToolContract(arxivReadPaper, { paper_id: input });
        expect(read.isError, JSON.stringify(read)).not.toBe(true);
        expect(arxivReadPaper.output.parse(read.structuredContent).paper_id).toBe(resolved);

        await expect(readResource(encodeURIComponent(input))).resolves.toMatchObject({
          id: resolved,
        });
        expect(idLists()).toEqual([canonical, canonical, canonical]);
        expect(metrics.adds(COUNTER)).toEqual(
          Array.from({ length: 3 }, () => ({ value: 1, attributes: { form } })),
        );
      } finally {
        metrics.restore();
      }
    });
  }

  it('a DOI, an ar5iv URL, and the bare ID of one paper are one lookup', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: [
        '10.48550/arXiv.1706.03762',
        '1706.03762',
        'https://ar5iv.labs.arxiv.org/html/1706.03762',
      ],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1']);
    expect(idLists()).toEqual(['1706.03762']);
  });

  it('names both forms in each surface’s invalid_id message while on', async () => {
    const read = await runToolContract(arxivReadPaper, { paper_id: 'not an id' });
    expect(errorOf(read)).toMatchObject({ data: { reason: 'invalid_id' } });
    const message = (errorOf(read) as { message: string }).message;
    expect(message).toContain('"10.48550/arXiv.2401.12345"');
    expect(message).toContain('ar5iv.labs.arxiv.org');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('advertises both forms on every ID input while on, and neither with ARXIV_ACCEPT_DOI_AND_AR5IV_IDS=false', () => {
    const described = () => {
      const read = z.toJSONSchema(arxivReadPaper.input, { io: 'input' }).properties?.paper_id;
      const lookup = z.toJSONSchema(arxivGetMetadata.input, { io: 'input' }).properties?.paper_ids;
      const resource = z.toJSONSchema(paperResource.params as z.ZodType, { io: 'input' }).properties
        ?.paperId;
      return [read, lookup, resource].map(
        (schema) => (schema as { description?: string } | undefined)?.description ?? '',
      );
    };
    const on = described();
    expect(on).toHaveLength(3);
    for (const text of on) {
      expect(text).toContain('"10.48550/arXiv.2401.12345"');
      expect(text).toContain('ar5iv.labs.arxiv.org');
      // Each input lists the forms in the words its invalid_id message uses.
      expect(text).toContain(paperIdForms());
      expect(text).toContain('versions count from v1');
      expect(text).toContain('"arXiv:2401.12345v2 [cs.CL] 1 Jan 2024"');
    }
    config.acceptDoiAndAr5ivIds = false;
    const off = described();
    for (const text of off) {
      expect(text).toContain(paperIdForms());
      expect(text).toContain('"hep-th/9901001"');
      expect(text).not.toContain('10.48550');
      expect(text).not.toContain('ar5iv');
    }
  });

  it('with ARXIV_ACCEPT_DOI_AND_AR5IV_IDS=false, fails each form invalid_id before any fetch on all three surfaces, naming neither form', async () => {
    config.acceptDoiAndAr5ivIds = false;
    const offForms = paperIdForms();
    expect(offForms).not.toContain('10.48550');
    expect(offForms).not.toContain('ar5iv');
    const metrics = recordMetrics();
    try {
      serveArxiv();
      for (const [input] of forms) {
        const metadata = await runToolContract(arxivGetMetadata, { paper_ids: [input] });
        expect(errorOf(metadata), input).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: `None of the requested IDs is an arXiv ID: '${input}'. Use ${offForms}.`,
          data: { reason: 'invalid_id' },
        });

        const read = await runToolContract(arxivReadPaper, { paper_id: input });
        expect(errorOf(read), input).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: `'${input}' is not an arXiv ID. Use ${offForms}.`,
          data: { reason: 'invalid_id' },
        });

        await expect(readResource(encodeURIComponent(input)), input).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: `'${input}' is not an arXiv ID. Use ${offForms}.`,
          data: { reason: 'invalid_id' },
        });
      }
      expect(mockFetch).not.toHaveBeenCalled();
      // A bare ID still resolves, uncounted.
      const bare = await runToolContract(arxivGetMetadata, { paper_ids: ['1706.03762'] });
      expect(bare.isError, JSON.stringify(bare)).not.toBe(true);
      expect(idLists()).toEqual(['1706.03762']);
      expect(metrics.adds(COUNTER)).toEqual([]);
    } finally {
      metrics.restore();
    }
  });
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
    // Papers and versions are counted from 1 (#135).
    'hep-th/9901000',
    'hep-th/9901001v0',
    'https://arxiv.org/abs/1706.03762v0',
    '10.48550/arXiv.2401.00000',
    // Only arXiv's own class and date may follow an ID, and neither a URL (#141).
    'arXiv1706.03762',
    'biorxiv 1706.03762',
    'arXiv:1706.03762 attention',
    'https://arxiv.org/abs/1706.03762 [cs.CL]',
    // A versioned arXiv DOI is no registered DOI; nor is another DOI, ar5iv path, or host (#122).
    '10.48550/arXiv.1706.03762v7',
    '10.48550/arXiv.2400.00001',
    '10.5281/zenodo.123',
    'https://ar5iv.labs.arxiv.org/pdf/1706.03762',
    'https://example.org/html/1706.03762',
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

  it('a batch looks up the real versions of a paper and reports version zero, a padded version, and sequence zero (#135)', async () => {
    serveArxiv();
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762v0', '1706.03762v01', '1706.03762v1', '2401.00000', '1706.03762v7'],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['1706.03762v1', '1706.03762v7']);
    expect(output.not_found?.map((miss) => [miss.id, miss.reason])).toEqual([
      ['1706.03762v0', 'invalid_id'],
      ['1706.03762v01', 'invalid_id'],
      ['2401.00000', 'invalid_id'],
    ]);
    expect(output.not_found?.[0]?.detail).toContain('versions count from v1');
    const text = readCommonMarkText(textOf(result));
    expect(text).toContain('1706.03762v0 (invalid_id): Not an arXiv ID.');
    expect(text).toContain('versions count from v1');
    expect(idLists()).toEqual(['1706.03762v1,1706.03762v7']);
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
      // A citation's bracketed class and its date read as no list (#141).
      ['arXiv:1706.03762 [cs.CL]', '1706.03762'],
      ['arXiv:1706.03762v7  [cs.CL]  2 Aug 2023\n', '1706.03762v7'],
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
      maxItems: 1000,
      items: { type: 'string', minLength: 1 },
    });
    expect(description).toEqual(expect.stringContaining('arXiv paper IDs, up to 1000.'));
  });

  it('advertises paper_ids as its one required key, beside its two include flags, with no other key allowed', () => {
    // The inputSchema tools/list carries; a key alias must not change it (#102).
    const schema = arxivGetMetadata.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    });
    expect(schema).toStrictEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        paper_ids: {
          description: expect.stringContaining('arXiv paper IDs, up to 1000.'),
          type: 'array',
          minItems: 1,
          maxItems: 1000,
          items: { type: 'string', minLength: 1 },
        },
        include_versions: {
          description: expect.stringContaining('version_history'),
          type: 'boolean',
          default: false,
        },
        include_published_version: {
          description: expect.stringContaining('published_versions'),
          type: 'boolean',
          default: false,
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
        message: `'1706.0376' is not an arXiv ID. Use ${paperIdForms()}.`,
        data: { reason: 'invalid_id', paperId: '1706.0376' },
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('advertises paper_id, find, max_characters, start and confirmed_version, requiring only paper_id', () => {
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
        find: expect.objectContaining({ type: 'string', minLength: 2 }),
        max_characters: expect.objectContaining({ default: 100_000 }),
        start: expect.objectContaining({ type: 'integer', default: 0 }),
        confirmed_version: expect.objectContaining({ type: 'boolean', default: false }),
      },
      required: ['paper_id'],
      additionalProperties: false,
    });
  });
});

describe('arxiv_get_metadata looks up every well-formed ID in one request (#51, #120)', () => {
  // At or under the old cap of 10, a call returns what it always has.
  it('10 IDs: one request, every paper, and a summary that counts them', async () => {
    serveArxiv();
    const ids = wellFormedIds(10);
    const result = await runToolContract(arxivGetMetadata, { paper_ids: ids });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(ids.map((id) => `${id}v1`));
    expect(output.remaining_ids).toBeUndefined();
    expect(idLists()).toEqual([ids.join(',')]);
    expect(textOf(result).split('\n')[0]).toBe('Found 10 of 10 papers.');
  });

  it('25 IDs: one request, and the summary line counts all 25', async () => {
    serveArxiv();
    const ids = wellFormedIds(25);
    const result = await runToolContract(arxivGetMetadata, { paper_ids: ids });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers).toHaveLength(25);
    expect(output.remaining_ids).toBeUndefined();
    expect(idLists()).toEqual([ids.join(',')]);
    expect(textOf(result).split('\n')[0]).toBe('Found 25 of 25 papers.');
    expect(textOf(result)).not.toContain('Remaining');
  });

  it('100 IDs go out as one id_list request with no remaining_ids', async () => {
    serveArxiv();
    const ids = wellFormedIds(100);
    const hundred = await runToolContract(arxivGetMetadata, { paper_ids: ids });
    expect(hundred.isError, JSON.stringify(hundred)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(hundred.structuredContent) as MetadataOutput;
    expect(output.papers).toHaveLength(100);
    expect(output.remaining_ids).toBeUndefined();
    expect(idLists()).toEqual([ids.join(',')]);
    expect(textOf(hundred).split('\n')[0]).toBe('Found 100 of 100 papers.');
    expect(textOf(hundred)).not.toContain('Remaining');
  });

  it('a malformed ID among them is reported invalid_id; the well-formed ones go out in one request', async () => {
    serveArxiv();
    const ids = wellFormedIds(12);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: [ids[0]!, 'arXiv:bogus', ...ids.slice(1), 'not-an-id'],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(idLists()).toEqual([ids.join(',')]);
    expect(output.papers).toHaveLength(12);
    expect(output.remaining_ids).toBeUndefined();
    expect(output.not_found?.map((miss) => [miss.id, miss.reason])).toEqual([
      ['arXiv:bogus', 'invalid_id'],
      ['not-an-id', 'invalid_id'],
    ]);
    expect(textOf(result)).not.toContain('Remaining');
  });

  it('returns the one paper found beside ten misses, all from one request', async () => {
    const misses = Array.from({ length: 10 }, (_, i) => `hep-th/99010${i + 10}`);
    serveArxiv(misses);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: [...misses, '2401.00001'],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(['2401.00001v1']);
    expect(output.not_found?.map((miss) => miss.reason)).toEqual(
      Array.from({ length: 10 }, () => 'not_in_arxiv'),
    );
    expect(output.remaining_ids).toBeUndefined();
    expect(idLists()).toEqual([[...misses, '2401.00001'].join(',')]);
    expect(textOf(result).split('\n')[0]).toBe('Found 1 of 11 papers.');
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

describe('arxiv_get_metadata looks up the first 100 distinct IDs and returns the rest (#137)', () => {
  const COUNTER = 'arxiv.get_metadata.ids_left';

  /** A call that must succeed, with its parsed output and its text. */
  async function lookUp(paper_ids: string[]) {
    const result = await runToolContract(arxivGetMetadata, { paper_ids });
    expect(result.isError, JSON.stringify(result).slice(0, 2000)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    return { output, text: textOf(result), summary: textOf(result).split('\n')[0] };
  }

  /** The text line naming the IDs to send next, as `content[]` must carry `ids`. */
  const remainingLine = (ids: string[]) =>
    `Remaining IDs (not looked up; pass as paper_ids in the next call): ${JSON.stringify(ids)}`;

  afterEach(() => {
    config.clampLimits = true;
  });

  it('101 IDs: one request with the first 100, the last in remaining_ids on both surfaces', async () => {
    serveArxiv();
    const ids = wellFormedIds(101);
    const { output, text, summary } = await lookUp(ids);

    expect(idLists()).toEqual([ids.slice(0, 100).join(',')]);
    expect(output.papers.map((paper) => paper.id)).toEqual(
      ids.slice(0, 100).map((id) => `${id}v1`),
    );
    expect(output.not_found).toBeUndefined();
    expect(output.remaining_ids).toEqual(['2401.00101']);
    expect(summary).toBe(
      'Found 100 of 100 papers. Looked up 100 distinct well-formed IDs; 1 more ID is listed under Remaining IDs below.',
    );
    expect(text).toContain(remainingLine(['2401.00101']));
  });

  it('1,000 IDs: one request, and ten calls on the remainder reach every ID in order', async () => {
    serveArxiv();
    const ids = wellFormedIds(1000);
    const found: string[] = [];
    let next: string[] | undefined = ids;
    for (let call = 0; next && call < 11; call += 1) {
      const { output }: { output: MetadataOutput } = await lookUp(next);
      found.push(...output.papers.map((paper) => paper.id));
      next = output.remaining_ids;
    }

    expect(idLists()).toHaveLength(10);
    expect(found).toEqual(ids.map((id) => `${id}v1`));
  });

  it('150 entries that name 90 distinct IDs are all looked up, with no remaining_ids', async () => {
    serveArxiv();
    const ids = wellFormedIds(90);
    const { output, text, summary } = await lookUp([
      ...ids,
      ...ids.slice(0, 60).map((id) => `https://arxiv.org/abs/${id}`),
    ]);

    expect(idLists()).toEqual([ids.join(',')]);
    expect(output.papers).toHaveLength(90);
    expect(output.remaining_ids).toBeUndefined();
    expect(summary).toBe('Found 90 of 90 papers.');
    expect(text).not.toContain('Remaining');
  });

  it('1,000 entries of one ID are one lookup', async () => {
    serveArxiv();
    const { output, summary } = await lookUp(Array.from({ length: 1000 }, () => '2401.00001'));

    expect(idLists()).toEqual(['2401.00001']);
    expect(output.papers.map((paper) => paper.id)).toEqual(['2401.00001v1']);
    expect(output.remaining_ids).toBeUndefined();
    expect(summary).toBe('Found 1 of 1 papers.');
  });

  it('a malformed ID in any position is invalid_id, spends no slot, and never remains; repeats and spellings of the rest collapse', async () => {
    serveArxiv(['2401.00002']);
    const ids = wellFormedIds(102);
    const { output, summary } = await lookUp([
      'bad first',
      ids[0]!,
      `arXiv:${ids[0]}`,
      ...ids.slice(1, 50),
      'bad middle',
      ...ids.slice(50),
      `https://arxiv.org/abs/${ids[101]}`,
      'bad last',
    ]);

    expect(idLists()).toEqual([ids.slice(0, 100).join(',')]);
    expect(output.papers).toHaveLength(99);
    expect(output.not_found?.map((miss) => [miss.id, miss.reason])).toEqual([
      ['bad first', 'invalid_id'],
      ['2401.00002', 'not_in_arxiv'],
      ['bad middle', 'invalid_id'],
      ['bad last', 'invalid_id'],
    ]);
    expect(output.remaining_ids).toEqual(['2401.00101', '2401.00102']);
    // 99 papers and one miss are the 100 looked up; the malformed ones are not.
    expect(summary).toBe(
      'Found 99 of 103 papers. Looked up 100 distinct well-formed IDs; 2 more IDs are listed under Remaining IDs below.',
    );
  });

  it('an all-miss page with IDs left is a result that names them, not a no_match failure', async () => {
    const ids = wellFormedIds(101);
    serveArxiv(ids);
    const { output, text, summary } = await lookUp(ids);

    expect(output.papers).toEqual([]);
    expect(output.not_found).toHaveLength(100);
    expect(output.remaining_ids).toEqual(['2401.00101']);
    expect(summary).toBe(
      'Found 0 of 100 papers. Looked up 100 distinct well-formed IDs; 1 more ID is listed under Remaining IDs below.',
    );
    expect(text).toContain(remainingLine(['2401.00101']));
  });

  it('1,000 malformed entries fail invalid_id before any fetch, every one named', async () => {
    const bad = Array.from({ length: 1000 }, (_, i) => `bad ${i}`);
    const result = await runToolContract(arxivGetMetadata, { paper_ids: bad });

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_id', ids: bad },
    });
    expect(textOf(result)).toContain("'bad 0'");
    expect(textOf(result)).toContain("'bad 999'");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('1,001 entries fail with -32602 before any fetch, repeats included', async () => {
    for (const paper_ids of [
      wellFormedIds(1001),
      Array.from({ length: 1001 }, () => '2401.00001'),
    ]) {
      const result = await runToolContract(arxivGetMetadata, { paper_ids });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
      expect(textOf(result)).toContain('<=1000');
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('writes one info line and adds to a counter when IDs are left, and neither when none are', async () => {
    serveArxiv();
    const metrics = recordMetrics();
    try {
      const run = async (count: number) => {
        const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
          typeof arxivGetMetadata.handler
        >[1];
        const input = arxivGetMetadata.input.parse({ paper_ids: wellFormedIds(count) });
        await arxivGetMetadata.handler(input, ctx);
        return (ctx.log as unknown as MockContextLogger).calls.filter((call) =>
          call.msg.includes('left for the next call'),
        );
      };

      expect(await run(100)).toEqual([]);
      expect(metrics.adds(COUNTER)).toEqual([]);
      expect(await run(103)).toEqual([
        expect.objectContaining({
          level: 'info',
          data: expect.objectContaining({ lookedUp: 100, remaining: 3 }),
        }),
      ]);
      expect(metrics.adds(COUNTER)).toEqual([
        { value: 1, attributes: { include_versions: false } },
      ]);
    } finally {
      metrics.restore();
    }
  });

  it('with ARXIV_CLAMP_LIMITS=false, advertises 100 and rejects 101 with -32602 before any fetch', async () => {
    config.clampLimits = false;
    serveArxiv();
    const paperIds = arxivGetMetadata.input['~standard'].jsonSchema.input({
      target: 'draft-2020-12',
    }) as { properties: { paper_ids: { description: string; maxItems: number } } };
    expect(paperIds.properties.paper_ids).toMatchObject({ type: 'array', minItems: 1 });
    expect(paperIds.properties.paper_ids.maxItems).toBe(100);
    expect(paperIds.properties.paper_ids.description).toContain('arXiv paper IDs, up to 100.');
    expect(paperIds.properties.paper_ids.description).not.toContain('first 100');

    const over = await runToolContract(arxivGetMetadata, { paper_ids: wellFormedIds(101) });
    expect(over.isError).toBe(true);
    expect(errorOf(over)).toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(textOf(over)).toContain('<=100');
    expect(mockFetch).not.toHaveBeenCalled();

    const { output, summary } = await lookUp(wellFormedIds(100));
    expect(output.papers).toHaveLength(100);
    expect(output.remaining_ids).toBeUndefined();
    expect(summary).toBe('Found 100 of 100 papers.');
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

  it('a repeat goes out once: 12 IDs with one repeat are 11 lookups in one request', async () => {
    serveArxiv();
    const ids = wellFormedIds(10);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['1706.03762', '1706.03762', ...ids],
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual([
      '1706.03762v1',
      ...ids.map((id) => `${id}v1`),
    ]);
    expect(output.remaining_ids).toBeUndefined();
    expect(idLists()).toEqual([['1706.03762', ...ids].join(',')]);
    expect(textOf(result).split('\n')[0]).toBe('Found 11 of 11 papers.');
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

  it('a repeat past the old cap of 10, in any spelling, is looked up once', async () => {
    serveArxiv();
    const ids = wellFormedIds(12);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: [...ids, 'arXiv:2401.00011', ids[11]!],
    });
    const output = arxivGetMetadata.output.parse(result.structuredContent) as MetadataOutput;
    expect(output.papers.map((paper) => paper.id)).toEqual(ids.map((id) => `${id}v1`));
    expect(output.remaining_ids).toBeUndefined();
    expect(idLists()).toEqual([ids.join(',')]);
    expect(textOf(result).split('\n')[0]).toBe('Found 12 of 12 papers.');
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
  const metadataRecovery = `Send IDs like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); a citation like "arXiv:2401.12345v2 [cs.CL] 1 Jan 2024" or an arxiv.org abs, pdf, or html URL also works. ${SEARCH_ROUTE}`;
  const readRecovery = `Send an ID like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it); a citation like "arXiv:2401.12345v2 [cs.CL] 1 Jan 2024" or an arxiv.org abs, pdf, or html URL also works. ${SEARCH_ROUTE}`;
  const resourceRecovery = `Read the URI with an ID like "2401.12345", "2401.12345v2" (versions count from v1), or "hep-th/9901001" (a pre-2007 archive spelled as arXiv issued it; percent-encode the slash). ${SEARCH_ROUTE}`;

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
      message: `'attention is all you need' is not an arXiv ID. Use ${paperIdForms()}.`,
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
      message: `None of the requested IDs is an arXiv ID: '${query}'. Use ${paperIdForms()}.`,
      data: { reason: 'invalid_id', ids: [query], recovery: { hint: metadataRecovery } },
    });
    expect(readCommonMarkText(textOf(result))).toContain(`Recovery: ${metadataRecovery}`);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('arxiv://paper/{paperId} fails with its message and data unchanged', async () => {
    await expect(readResource('attention%20is%20all%20you%20need')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `'attention is all you need' is not an arXiv ID. Use ${paperIdForms()}.`,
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
        // This tool alone can date a version it cannot serve (#139).
        version_not_served:
          'Request the latest version each not_found detail names, or drop the version suffix; a version whose detail says to request it alone may be served that way. For the date each version was submitted, call with include_versions: true.',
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

describe('an HTTP 403 from arXiv fails access_denied on all three ID surfaces, never an ID-format hint (#124)', () => {
  /** The API answers every lookup with `status`: a bare 403 page, or an Atom error feed. */
  function answerApi(status: 400 | 403): void {
    mockFetch.mockImplementation(async (request) => {
      const url = new URL(String(request));
      if (url.hostname !== 'export.arxiv.org') throw new Error(`Unmocked request: ${url}`);
      return status === 403
        ? new Response('<html><head><title>403 Forbidden</title></head></html>', {
            status,
            headers: { 'content-type': 'text/html' },
          })
        : new Response('<feed><summary>incorrect id format</summary></feed>', {
            status,
            headers: { 'content-type': 'application/atom+xml' },
          });
    });
  }

  const recoveryOf = (
    errors: readonly { reason: string; recovery: string }[] | undefined,
    reason: string,
  ) => errors?.find((entry) => entry.reason === reason)?.recovery ?? '<missing>';

  const tools = [
    [
      'arxiv_get_metadata',
      () => runToolContract(arxivGetMetadata, { paper_ids: ['1706.03762'] }),
      arxivGetMetadata.errors,
    ],
    [
      'arxiv_read_paper',
      () => runToolContract(arxivReadPaper, { paper_id: '1706.03762' }),
      arxivReadPaper.errors,
    ],
  ] as const;

  for (const [name, call, errors] of tools) {
    it(`${name}: 403 → access_denied, 400 → invalid_request, one request each`, async () => {
      answerApi(403);
      const refused = await call();
      expect(refused.isError).toBe(true);
      expect(errorOf(refused)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'access_denied',
          status: 403,
          recovery: { hint: recoveryOf(errors, 'access_denied') },
        },
      });
      const refusedText = readCommonMarkText(textOf(refused));
      expect(refusedText).toContain(`Recovery: ${recoveryOf(errors, 'access_denied')}`);
      expect(refusedText.toLowerCase()).not.toContain('format');

      answerApi(400);
      const rejected = await call();
      expect(errorOf(rejected)).toMatchObject({
        code: JsonRpcErrorCode.InvalidRequest,
        data: { reason: 'invalid_request', status: 400 },
      });
      expect(readCommonMarkText(textOf(rejected))).toContain(
        `Recovery: ${recoveryOf(errors, 'invalid_request')}`,
      );
      expect(idLists()).toEqual(['1706.03762', '1706.03762']);
    });
  }

  it('arxiv://paper/{paperId}: 403 → access_denied, 400 → invalid_request, one request each', async () => {
    answerApi(403);
    await expect(readResource('1706.03762')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'access_denied', status: 403 },
    });
    answerApi(400);
    await expect(readResource('1706.03762')).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidRequest,
      data: { reason: 'invalid_request', status: 400 },
    });
    expect(idLists()).toEqual(['1706.03762', '1706.03762']);
  });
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
