/**
 * @fileoverview Tests for arxiv_read_paper tool.
 * @module mcp-server/tools/definitions/arxiv-read-paper.test
 */

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  JsonRpcErrorCode,
  notFound,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arxivReadPaper } from '@/mcp-server/tools/definitions/arxiv-read-paper.tool.js';
import type { PaperContent } from '@/services/arxiv/types.js';
import {
  COMMONMARK_PRESETS,
  readCommonMarkFences,
  readCommonMarkText,
} from '../../../helpers/commonmark-text.js';
import { pdfResponse } from '../../../helpers/pdf-fixture.js';

vi.mock('@/services/arxiv/arxiv-service.js', () => ({
  getArxivService: vi.fn(),
}));

// Read by the real service the fixture-body cases construct; mirror off, no pacing.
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

import { getArxivService } from '@/services/arxiv/arxiv-service.js';

const MOCK_CONTENT: PaperContent = {
  paper_id: '2401.12345v1',
  title: 'Test Paper',
  content: '<html><body>Full paper content</body></html>',
  source: 'arxiv_html',
  truncated: false,
  start: 0,
  total_characters: 44,
  body_characters: 44,
  pdf_url: 'https://arxiv.org/pdf/2401.12345v1',
  abstract_url: 'https://arxiv.org/abs/2401.12345v1',
  metadata_source: 'arxiv_api',
};

const mockReadContent = vi.fn<() => Promise<PaperContent>>();

beforeEach(() => {
  mockReadContent.mockReset();
  vi.mocked(getArxivService).mockReturnValue({ readContent: mockReadContent } as any);
});

describe('arxivReadPaper', () => {
  it('calls service.readContent and returns result', async () => {
    mockReadContent.mockResolvedValue(MOCK_CONTENT);
    const ctx = createMockContext({ errors: arxivReadPaper.errors! }) as Parameters<
      typeof arxivReadPaper.handler
    >[1];
    const input = arxivReadPaper.input.parse({ paper_id: '2401.12345', max_characters: 5000 });
    const result = await arxivReadPaper.handler(input, ctx);

    expect(mockReadContent).toHaveBeenCalledWith(
      '2401.12345',
      { maxCharacters: 5000, start: 0 },
      ctx,
    );
    expect(result.paper_id).toBe('2401.12345v1');
    expect(result.source).toBe('arxiv_html');
  });

  it('passes start offset through to the service', async () => {
    mockReadContent.mockResolvedValue({ ...MOCK_CONTENT, start: 100_000 });
    const ctx = createMockContext({ errors: arxivReadPaper.errors! }) as Parameters<
      typeof arxivReadPaper.handler
    >[1];
    const input = arxivReadPaper.input.parse({
      paper_id: '2401.12345',
      max_characters: 100_000,
      start: 100_000,
    });
    await arxivReadPaper.handler(input, ctx);

    expect(mockReadContent).toHaveBeenCalledWith(
      '2401.12345',
      { maxCharacters: 100_000, start: 100_000 },
      ctx,
    );
  });

  it('formats with truncation notice including slice range and next-start hint', () => {
    const truncated: PaperContent = {
      ...MOCK_CONTENT,
      content: 'x'.repeat(20_000),
      truncated: true,
      start: 0,
      total_characters: 150_000,
      body_characters: 50_000,
    };
    const blocks = arxivReadPaper.format?.(truncated) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('# `Test Paper`');
    expect(text).toContain('[Truncated:');
    expect(text).toContain('50,000 body characters');
    expect(text).toContain('chars 0–19,999');
    expect(text).toContain('start=20000');
  });

  it('formats with mid-paper slice notice when start > 0 and truncated', () => {
    const slice: PaperContent = {
      ...MOCK_CONTENT,
      content: 'y'.repeat(10_000),
      truncated: true,
      start: 100_000,
      body_characters: 250_000,
    };
    const blocks = arxivReadPaper.format?.(slice) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('chars 100,000–109,999');
    expect(text).toContain('start=110000');
  });

  it('formats final-chunk notice when start > 0 and not truncated', () => {
    const finalChunk: PaperContent = {
      ...MOCK_CONTENT,
      content: 'z'.repeat(50_000),
      truncated: false,
      start: 200_000,
      body_characters: 250_000,
    };
    const blocks = arxivReadPaper.format?.(finalChunk) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('final chunk');
    expect(text).toContain('chars 200,000–249,999');
    expect(text).not.toContain('Truncated:');
  });

  it('formats past-end notice when start exceeds body_characters', () => {
    const pastEnd: PaperContent = {
      ...MOCK_CONTENT,
      content: '',
      truncated: false,
      start: 999_999,
      body_characters: 50_000,
    };
    const blocks = arxivReadPaper.format?.(pastEnd) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('past end of body');
    expect(text).toContain('999,999');
    expect(text).toContain('start=0');
  });

  it('surfaces raw and cleaned body character counts distinctly in the header', () => {
    const mixed: PaperContent = {
      ...MOCK_CONTENT,
      total_characters: 150_000,
      body_characters: 40_000,
    };
    const blocks = arxivReadPaper.format?.(mixed) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Raw: 150000 chars');
    expect(text).toContain('Body: 40000 chars');
  });

  it('passes max_characters: null through as an unbounded read (#24)', async () => {
    mockReadContent.mockResolvedValue(MOCK_CONTENT);
    const ctx = createMockContext({ errors: arxivReadPaper.errors! }) as Parameters<
      typeof arxivReadPaper.handler
    >[1];
    const input = arxivReadPaper.input.parse({ paper_id: '2401.12345', max_characters: null });
    await arxivReadPaper.handler(input, ctx);

    expect(mockReadContent).toHaveBeenCalledWith(
      '2401.12345',
      { maxCharacters: null, start: 0 },
      ctx,
    );
  });

  it('defaults max_characters to 100,000 when omitted (#24)', async () => {
    mockReadContent.mockResolvedValue(MOCK_CONTENT);
    const ctx = createMockContext({ errors: arxivReadPaper.errors! }) as Parameters<
      typeof arxivReadPaper.handler
    >[1];
    const input = arxivReadPaper.input.parse({ paper_id: '2401.12345' });
    await arxivReadPaper.handler(input, ctx);

    expect(mockReadContent).toHaveBeenCalledWith(
      '2401.12345',
      { maxCharacters: 100_000, start: 0 },
      ctx,
    );
  });

  it('flags PDF-extracted content with its fidelity caveat in the text block (#23)', () => {
    const pdfText: PaperContent = {
      ...MOCK_CONTENT,
      content: 'Chip-Scale Rydberg Atomic Electrometer',
      source: 'pdf_text',
    };
    const blocks = arxivReadPaper.format?.(pdfText) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Source: pdf_text');
    expect(text).toContain('Extracted from the PDF');
    expect(text).toContain('flattened');
  });

  it('omits the PDF caveat for HTML sources (#23)', () => {
    const blocks = arxivReadPaper.format?.(MOCK_CONTENT) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('Extracted from the PDF');
  });

  it('advertises pdf_text in the source output enum (#23)', () => {
    expect(arxivReadPaper.output.shape.source.options).toEqual(['arxiv_html', 'ar5iv', 'pdf_text']);
  });

  it('formats without truncation notice when not truncated and start=0', () => {
    const blocks = arxivReadPaper.format?.(MOCK_CONTENT) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('# `Test Paper`');
    expect(text).not.toContain('Truncated');
    expect(text).not.toContain('final chunk');
    expect(text).toContain('<html><body>Full paper content</body></html>');
  });

  // -------------------------------------------------------------------------
  // Section outline (#44)
  // -------------------------------------------------------------------------

  const OUTLINED: PaperContent = {
    ...MOCK_CONTENT,
    outline: [
      { level: 1, title: '1 Introduction', start: 5912 },
      { level: 2, title: '3.1 Encoder and Decoder Stacks', start: 12593 },
      { level: 4, title: 'Encoder:', start: 12701 },
      { level: 1, title: 'References', start: 50002 },
    ],
  };

  it('carries the outline through the output schema', () => {
    const parsed = arxivReadPaper.output.parse({ ...OUTLINED, outline_omitted_levels: [3] });

    expect(parsed.outline).toEqual(OUTLINED.outline);
    expect(parsed.outline_omitted_levels).toEqual([3]);
    expect(arxivReadPaper.output.parse(MOCK_CONTENT)).not.toHaveProperty('outline');
  });

  const formatText = (result: PaperContent) =>
    ((arxivReadPaper.format?.(result) ?? [])[0] as { text: string }).text;

  it('renders each outline entry with its level and start, nested under the heading above it', () => {
    const text = formatText(OUTLINED);

    expect(text).toContain("Outline (pass an entry's start to read from that heading):");
    expect(text).toContain('\n- `1 Introduction` (level 1, start=5912)\n');
    expect(text).toContain('\n  - `3.1 Encoder and Decoder Stacks` (level 2, start=12593)\n');
    expect(text).toContain('\n    - `Encoder:` (level 4, start=12701)\n');
    expect(text).toContain('\n- `References` (level 1, start=50002)\n');
    expect(text.indexOf('Outline')).toBeLessThan(text.indexOf(MOCK_CONTENT.content));
  });

  // Indenting by level number put a level 4 after a level 1 six columns in:
  // past its parent's content, so CommonMark read it as that entry's text (#87).
  it('keeps each entry its own list item across a jump of several levels', () => {
    const outline = [
      { level: 1, title: '7 Conclusion', start: 41_289 },
      { level: 4, title: 'Acknowledgements', start: 42_627 },
      { level: 4, title: 'Funding', start: 42_700 },
      { level: 2, title: '7.1 Limits', start: 42_800 },
      { level: 1, title: 'References', start: 42_881 },
    ];
    const text = formatText({ ...MOCK_CONTENT, outline });

    expect(text).toContain(
      '\n- `7 Conclusion` (level 1, start=41289)\n  - `Acknowledgements` (level 4, start=42627)\n  - `Funding` (level 4, start=42700)\n  - `7.1 Limits` (level 2, start=42800)\n- `References` (level 1, start=42881)\n',
    );
    for (const preset of COMMONMARK_PRESETS) {
      const readout = readCommonMarkText(text, preset);
      expect(readout.match(/⟨list_item_open⟩/g), preset).toHaveLength(outline.length);
      expect(inlineRuns(readout).slice(-outline.length), preset).toEqual(outline.map(itemReadsAs));
    }
  });

  it('indents from the shallowest level present', () => {
    const text = formatText({
      ...MOCK_CONTENT,
      outline: [
        { level: 2, title: 'A', start: 1 },
        { level: 3, title: 'A.1', start: 2 },
      ],
    });

    expect(text).toContain('\n- `A` (level 2, start=1)\n  - `A.1` (level 3, start=2)');
  });

  it('says which heading levels were left out of a capped outline', () => {
    const text = formatText({ ...OUTLINED, outline_omitted_levels: [4, 3] });

    expect(text).toContain(
      '[Outline capped at 200 entries: level 3 and level 4 headings omitted. Page through the body to reach them.]',
    );
  });

  // A single level over 200 entries is cut, not dropped; both surfaces name the
  // start that reads on past the cut.
  it('discloses a cut single-level outline through structuredContent and content[]', async () => {
    const outline = Array.from({ length: 200 }, (_, i) => ({
      level: 1,
      title: `${i + 1} Part`,
      start: 100 + i * 50,
    }));
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      outline,
      outline_continues_at: 10_100,
    });
    const result = await runToolContract(arxivReadPaper, { paper_id: '2401.12345' });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const structured = result.structuredContent as {
      outline: unknown[];
      outline_continues_at: number;
    };
    expect(structured.outline).toHaveLength(200);
    expect(structured.outline_continues_at).toBe(10_100);
    expect(structured).not.toHaveProperty('outline_omitted_levels');
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(text).toContain(
      '[Outline cut at 200 entries: more level 1 headings follow. Read on with start=10100 to reach them.]',
    );
    // The notice is a paragraph of its own: a line right after the last item
    // would read as that item's text (#87).
    const runs = inlineRuns(readCommonMarkText(text));
    expect(runs.slice(-2)).toEqual([
      '⟨code_inline:200 Part⟩ (level 1, start=10050)',
      '[Outline cut at 200 entries: more level 1 headings follow. Read on with start=10100 to reach them.]',
    ]);
  });

  it('renders no cut line when the outline was not cut', () => {
    expect(formatText(OUTLINED)).not.toContain('Outline cut');
  });

  it('renders "Outline: none" for an empty outline', () => {
    const text = formatText({ ...MOCK_CONTENT, source: 'pdf_text', outline: [] });

    expect(text).toContain('\nOutline: none\n');
  });

  it('renders no outline lines when the outline was not returned', () => {
    expect(formatText({ ...MOCK_CONTENT, start: 100 })).not.toContain('Outline');
  });

  it('names the outline-then-start chain in the tool and start descriptions', () => {
    expect(arxivReadPaper.description).toContain('outline from the first page');
    expect(arxivReadPaper.input.shape.start.description).toContain("outline entry's start");
  });

  it('renders pdf_url so the LLM can reach the PDF without inspecting structuredContent', () => {
    const blocks = arxivReadPaper.format?.(MOCK_CONTENT) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain(
      'Abstract: [https://arxiv.org/abs/2401.12345v1](<https://arxiv.org/abs/2401.12345v1>)\nPDF: [https://arxiv.org/pdf/2401.12345v1](<https://arxiv.org/pdf/2401.12345v1>)',
    );
  });

  // -------------------------------------------------------------------------
  // ar5iv keeps one render per paper (#63)
  // -------------------------------------------------------------------------

  const AR5IV_UNCONFIRMED: PaperContent = {
    ...MOCK_CONTENT,
    paper_id: '2411.15218v2',
    source: 'ar5iv',
    pdf_url: 'https://arxiv.org/pdf/2411.15218v2',
    abstract_url: 'https://arxiv.org/abs/2411.15218v2',
    revision_unconfirmed: true,
  };

  const NOTICE =
    '[Revision unconfirmed: ar5iv keeps one render per paper, so this body may be another revision than arXiv:2411.15218v2. [https://arxiv.org/pdf/2411.15218v2](<https://arxiv.org/pdf/2411.15218v2>) names arXiv:2411.15218v2, though arXiv may not serve it (for example, a withdrawn version). Pass confirmed_version: true to skip ar5iv and read the versioned PDF text instead.]';

  it('discloses an unconfirmed ar5iv revision through structuredContent and content[]', async () => {
    mockReadContent.mockResolvedValue(AR5IV_UNCONFIRMED);
    const result = await runToolContract(arxivReadPaper, { paper_id: '2411.15218v2' });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const structured = result.structuredContent as { revision_unconfirmed?: boolean };
    expect(structured.revision_unconfirmed).toBe(true);
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(text).toContain(NOTICE);
    expect(text.indexOf(NOTICE)).toBeLessThan(text.indexOf(AR5IV_UNCONFIRMED.content));
  });

  it('carries no flag and no notice when the service sets none', async () => {
    for (const source of ['arxiv_html', 'ar5iv', 'pdf_text'] as const) {
      mockReadContent.mockResolvedValue({ ...MOCK_CONTENT, source });
      const result = await runToolContract(arxivReadPaper, { paper_id: '2401.12345' });

      expect(result.structuredContent, source).not.toHaveProperty('revision_unconfirmed');
      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      expect(text, source).not.toContain('Revision unconfirmed');
    }
  });

  it('declares the flag as present-or-absent, never false', () => {
    const shape = arxivReadPaper.output.shape;
    expect(shape.revision_unconfirmed.safeParse(true).success).toBe(true);
    expect(shape.revision_unconfirmed.safeParse(undefined).success).toBe(true);
    expect(shape.revision_unconfirmed.safeParse(false).success).toBe(false);
    expect(shape.revision_unconfirmed.description).not.toContain('is exactly');
    expect(shape.revision_unconfirmed.description).toContain('confirmed_version: true');
    expect(shape.metadata_source.description).toContain('comment');
    expect(shape.source.description).toContain('ar5iv keeps one render per paper');
  });

  // -------------------------------------------------------------------------
  // comment on arxiv_read_paper (#147) and confirmed_version (#151)
  // -------------------------------------------------------------------------

  it('surfaces comment on structuredContent and as a Comment: text fence in slice and find modes (#147)', async () => {
    const withdrawalComment =
      'The co-authors have requested that the manuscript be withdrawn. And the paper has major flaws';
    mockReadContent.mockResolvedValue({
      ...AR5IV_UNCONFIRMED,
      paper_id: '2403.02902v2',
      pdf_url: 'https://arxiv.org/pdf/2403.02902v2',
      abstract_url: 'https://arxiv.org/abs/2403.02902v2',
      comment: withdrawalComment,
    });

    const slice = await readText({ paper_id: '2403.02902' });
    expect(slice.structured.comment).toBe(withdrawalComment);
    expect(slice.text).toContain(`Comment:\n\`\`\`text\n${withdrawalComment}\n\`\`\``);
    expect(slice.text).not.toContain('is exactly');
    expect(slice.text).toContain('confirmed_version: true');
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkFences(slice.text, preset), preset).toEqual([
        { info: 'text', literal: `${withdrawalComment}\n` },
        { info: 'html', literal: `${MOCK_CONTENT.content}\n` },
      ]);
    }

    mockReadContent.mockResolvedValue({
      ...AR5IV_UNCONFIRMED,
      paper_id: '2402.18121v2',
      pdf_url: 'https://arxiv.org/pdf/2402.18121v2',
      abstract_url: 'https://arxiv.org/abs/2402.18121v2',
      comment:
        'arXiv admin note: This submission has been withdrawn due to violation of arXiv policies for acceptable submissions',
      content: '',
      matches: [{ start: 0, context: 'match text' }],
      total_matches: 1,
      matches_truncated: false,
    });

    const found = await readText({ paper_id: '2402.18121', find: 'match' });
    expect(found.structured.comment).toBe(
      'arXiv admin note: This submission has been withdrawn due to violation of arXiv policies for acceptable submissions',
    );
    expect(found.text).toContain('Comment:\n```text\n');
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkFences(found.text, preset), preset).toEqual([
        {
          info: 'text',
          literal:
            'arXiv admin note: This submission has been withdrawn due to violation of arXiv policies for acceptable submissions\n',
        },
        { info: 'html', literal: 'match text\n' },
      ]);
    }
  });

  it('omits comment from structuredContent and content[] when absent (#147)', async () => {
    mockReadContent.mockResolvedValue(MOCK_CONTENT);
    const { structured, text } = await readText({ paper_id: '2401.12345' });
    expect(structured).not.toHaveProperty('comment');
    expect(text).not.toContain('Comment:');
  });

  it.each([
    ['TeX and Markdown syntax', '12 pages; $\\mathcal{N}=2$ *star* [x](y) # heading\n- list item'],
    ['backtick runs and HTML', 'Withdrawn: see ```code``` and <Fe> notes\nSecond line'],
  ])(
    'round-trips comment byte-for-byte under CommonMark for %s (#147)',
    async (_label, comment) => {
      mockReadContent.mockResolvedValue({ ...MOCK_CONTENT, comment });
      const { structured, text } = await readText({ paper_id: '2401.12345' });
      expect(structured.comment).toBe(comment);
      for (const preset of COMMONMARK_PRESETS) {
        expect(readCommonMarkFences(text, preset), preset).toEqual([
          { info: 'text', literal: `${comment}\n` },
          { info: 'html', literal: `${MOCK_CONTENT.content}\n` },
        ]);
      }
    },
  );

  it('forwards confirmed_version only when true, defaults to false, and rejects non-boolean (#151)', async () => {
    expect(arxivReadPaper.input.parse({ paper_id: '2411.15218v2' }).confirmed_version).toBe(false);
    expect(() =>
      arxivReadPaper.input.parse({ paper_id: '2411.15218v2', confirmed_version: 'true' }),
    ).toThrow();

    mockReadContent.mockResolvedValue({ ...MOCK_CONTENT, source: 'pdf_text' });
    const ctx = createMockContext({ errors: arxivReadPaper.errors! }) as Parameters<
      typeof arxivReadPaper.handler
    >[1];

    await arxivReadPaper.handler(
      arxivReadPaper.input.parse({ paper_id: '2411.15218v2', confirmed_version: false }),
      ctx,
    );
    expect(mockReadContent).toHaveBeenLastCalledWith(
      '2411.15218v2',
      { maxCharacters: 100_000, start: 0 },
      ctx,
    );

    await arxivReadPaper.handler(
      arxivReadPaper.input.parse({ paper_id: '2411.15218v2', confirmed_version: true }),
      ctx,
    );
    expect(mockReadContent).toHaveBeenLastCalledWith(
      '2411.15218v2',
      { maxCharacters: 100_000, start: 0, confirmedVersion: true },
      ctx,
    );
  });

  it('keeps pdf_text notice and error descriptions truthful when ar5iv is skipped (#151)', () => {
    const text = formatText({ ...MOCK_CONTENT, source: 'pdf_text' });
    expect(text).toContain('Extracted from the PDF');
    expect(text).toContain('flattened');
    expect(text).not.toContain('no HTML render exists for this paper');
    expect(text).toContain('confirmed_version');

    const unavailable = arxivReadPaper.errors?.find((e) => e.reason === 'content_unavailable');
    const extraction = arxivReadPaper.errors?.find((e) => e.reason === 'pdf_extraction_failed');
    expect(unavailable?.when).toContain('confirmed_version');
    expect(extraction?.when).toContain('confirmed_version');
  });

  it('scopes content_unavailable recovery and when to the requested version on both surfaces (#157)', async () => {
    const expectedRecovery =
      'This version has no readable full text; another version may. Call arxiv_get_metadata with include_versions for the abstract and the version list, then read another by its pinned ID. If there is no other, only the abstract is available.';
    const message =
      "No readable content for version '2403.02902v2': arxiv.org/html has no render (ar5iv was skipped under confirmed_version), and arXiv served no PDF at https://arxiv.org/pdf/2403.02902v2.";
    mockReadContent.mockRejectedValue(
      notFound(message, {
        paperId: '2403.02902v2',
        pdfUrl: 'https://arxiv.org/pdf/2403.02902v2',
        reason: 'content_unavailable',
      }),
    );

    const result = await runToolContract(arxivReadPaper, {
      paper_id: '2403.02902v2',
      confirmed_version: true,
    });

    expect(result.isError).toBe(true);
    const contract = arxivReadPaper.errors?.find((e) => e.reason === 'content_unavailable');
    expect(contract).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      severity: 'notice',
      thrownBy: 'service',
      recovery: expectedRecovery,
    });
    expect(contract?.when.toLowerCase()).toContain('version');
    expect(contract?.when).toContain('confirmed_version');
    expect(contract?.recovery).not.toContain('for this paper');

    const error = (
      result.structuredContent as {
        error: {
          code: number;
          message: string;
          data: { reason?: string; recovery?: { hint: string } };
        };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.reason).toBe('content_unavailable');
    expect(error.data.recovery?.hint).toBe(expectedRecovery);

    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(text).toContain(expectedRecovery);
    expect(text).not.toContain('for this paper');
    expect(text).not.toContain('no full-text artifact exists');

    // pdf_extraction_failed recovery stays unchanged (#157).
    const pdfExtraction = arxivReadPaper.errors?.find((e) => e.reason === 'pdf_extraction_failed');
    expect(pdfExtraction?.recovery).toContain('optical character recognition');
  });

  it('puts the version_not_served recovery on both surfaces, as a failure not to retry (#53)', async () => {
    mockReadContent.mockRejectedValue(
      notFound(
        "Paper 'hep-th/9901001v1' could not be served. arXiv's API answered HTTP 500 for the lookup holding this version; the latest version is v3.",
        {
          paperId: 'hep-th/9901001v1',
          pdfUrl: 'https://arxiv.org/pdf/hep-th/9901001v1',
          reason: 'version_not_served',
        },
      ),
    );
    const result = await runToolContract(arxivReadPaper, { paper_id: 'hep-th/9901001v1' });

    expect(result.isError).toBe(true);
    const contract = arxivReadPaper.errors?.find((e) => e.reason === 'version_not_served');
    expect(contract).toMatchObject({ code: JsonRpcErrorCode.NotFound });
    expect(contract).not.toHaveProperty('retryable', true);
    const error = (
      result.structuredContent as {
        error: {
          code: number;
          data: { pdfUrl?: string; recovery?: { hint: string }; retryable?: boolean };
        };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data.recovery?.hint).toBe(contract?.recovery);
    expect(error.data.retryable).not.toBe(true);
    // The recovery sends the caller to error.data.pdfUrl, so that field must arrive.
    expect(contract?.recovery).toContain('error.data.pdfUrl');
    expect(error.data.pdfUrl).toBe('https://arxiv.org/pdf/hep-th/9901001v1');
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(text).toContain('the latest version is v3');
    expect(text).toContain(contract?.recovery ?? '<missing>');
  });

  it('puts the no_match recovery on both surfaces, with no format hint (#93)', async () => {
    const message = "arXiv has no paper with ID '2312.99999'.";
    mockReadContent.mockRejectedValue(
      notFound(message, { paperId: '2312.99999', reason: 'no_match' }),
    );
    const result = await runToolContract(arxivReadPaper, { paper_id: '2312.99999' });

    expect(result.isError).toBe(true);
    const contract = arxivReadPaper.errors?.find((e) => e.reason === 'no_match');
    expect(contract?.recovery).toBe(
      'Find the paper with arxiv_search_papers, or recheck the ID against its source; if the ID pins a version, retry without the suffix.',
    );
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data: { recovery?: { hint: string } } };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe(message);
    expect(error.data.recovery?.hint).toBe(contract?.recovery);
    const text = readCommonMarkText(
      result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'),
    );
    expect(text).toContain(message);
    expect(text).toContain(contract?.recovery ?? '<missing>');
    expect(`${contract?.when} ${text}`.toLowerCase()).not.toContain('format');
  });

  it('passes a live outage through as itself on both surfaces, with no not-found guidance (#68)', async () => {
    mockReadContent.mockRejectedValue(
      serviceUnavailable('arXiv API returned HTTP 503 (failed after 2 attempts)', {
        url: 'https://export.arxiv.org/api/query?id_list=0704.0001v1&max_results=1',
        status: 503,
        body: '<feed/>',
      }),
    );
    const result = await runToolContract(arxivReadPaper, { paper_id: '0704.0001v1' });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data: { reason?: string; status?: number } };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('arXiv API returned HTTP 503 (failed after 2 attempts)');
    expect(error.data).toMatchObject({ status: 503 });
    expect(error.data).not.toHaveProperty('reason');
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(text).toContain('arXiv API returned HTTP 503 (failed after 2 attempts)');
    for (const contract of arxivReadPaper.errors ?? []) {
      expect(text).not.toContain(contract.recovery);
    }
  });

  it('passes a read that ran out of time through as a retryable Timeout on both surfaces (#69)', async () => {
    const message =
      "Reading arXiv paper '2401.12345' timed out after 50000ms; the request to arXiv PDF was still open.";
    mockReadContent.mockRejectedValue(
      timeout(message, { paperId: '2401.12345', timeoutMs: 50_000 }),
    );
    const result = await runToolContract(arxivReadPaper, { paper_id: '2401.12345' });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data: { reason?: string; timeoutMs?: number } };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.message).toBe(message);
    expect(error.data).toMatchObject({ paperId: '2401.12345', timeoutMs: 50_000 });
    expect(error.data).not.toHaveProperty('reason');
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(text).toContain(message);
    expect(text).not.toContain('not retryable');
    for (const contract of arxivReadPaper.errors ?? []) {
      expect(text).not.toContain(contract.recovery);
    }
  });
});

// ---------------------------------------------------------------------------
// content[] reads back as structuredContent carries it (#87): the title and
// outline titles in code spans, byte-for-byte (#91), the body in a fence whose
// literal is the body itself
// ---------------------------------------------------------------------------

/** The main text block (plus optional enrichment trailer on zero-match find) of a successful call. */
async function readText(input: Parameters<typeof runToolContract<typeof arxivReadPaper>>[1]) {
  const result = await runToolContract(arxivReadPaper, input);
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const structured = result.structuredContent as PaperContent & { notice?: string };
  const expectTrailer = input.find !== undefined && structured.total_matches === 0;
  expect(result.content).toHaveLength(expectTrailer ? 2 : 1);
  const block = result.content[0];
  const trailer = result.content[1];
  return {
    structured,
    text: block?.type === 'text' ? block.text : '',
    trailer: trailer?.type === 'text' ? trailer.text : undefined,
  };
}

/** The inline runs a parse reads, in order, leaving out the block markers between them (a run that is one code span stays). */
const inlineRuns = (readout: string) =>
  readout.split('\n\n').filter((part) => !/^⟨(?!code_inline:)[a-z_]+(?::[^⟩]*)?⟩$/.test(part));

/** One outline entry as a parse reads its list item: the title span, then its level and start. */
const itemReadsAs = (e: { level: number; title: string; start: number }) =>
  `⟨code_inline:${e.title}⟩ (level ${e.level}, start=${e.start})`;

// Code-span sizing and padding are codeSpan()'s, tabled in mcp-ts-core; these
// rows are the titles an inline escape altered or a heading could misread:
// TeX (#91), a backtick at either end, and a trailing # run a heading would
// strip as its closing sequence.
describe('arxivReadPaper — the header title reads back as written (#87, #91)', () => {
  it.each([
    ['<Fe>', 'Hb, <Fe>, and Mg2'],
    ["2610.37667's TeX", "The 't Hooft model on (A)dS$_2$"],
    ['$a*b*c$ and a TeX break', 'Bounds on $a*b*c$ and $1.84\\ R_{\\oplus}$'],
    ['a backtick opening', '`code` first'],
    ['a backtick run closing', 'last ``code``'],
    ['a closing # run', 'Programming in C #'],
    ['a closing # run after a tab', 'Ends on\t#'],
    ['a lone #', '#'],
  ])('%s', async (_name, title) => {
    mockReadContent.mockResolvedValue({ ...MOCK_CONTENT, title });
    const { structured, text } = await readText({ paper_id: '2401.12345' });

    expect(structured.title).toBe(title);
    expect(text.split('\n')[0]).toContain(title);
    const heading = `⟨heading_open⟩\n\n⟨code_inline:${title}⟩\n\n⟨heading_close⟩\n\n`;
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(text, preset).slice(0, heading.length), preset).toBe(heading);
    }
  });

  it('reads the whole page as its fields: heading, header lines, notices, outline, body fence', async () => {
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      title: 'Sgr A* and <Fe>',
      source: 'ar5iv',
      revision_unconfirmed: true,
      outline: [{ level: 1, title: '1. Go Somewhere (33.0%)', start: 5 }],
    });
    const { text } = await readText({ paper_id: '2401.12345' });

    expect(readCommonMarkText(text)).toBe(
      [
        '⟨heading_open⟩',
        '⟨code_inline:Sgr A* and <Fe>⟩',
        '⟨heading_close⟩',
        'arXiv:2401.12345v1 | Source: ar5iv | Raw: 44 chars | Body: 44 chars\nAbstract: ⟨a href=https://arxiv.org/abs/2401.12345v1⟩https://arxiv.org/abs/2401.12345v1⟨/a⟩\nPDF: ⟨a href=https://arxiv.org/pdf/2401.12345v1⟩https://arxiv.org/pdf/2401.12345v1⟨/a⟩\nMetadata source (not the body): arxiv_api',
        '[Revision unconfirmed: ar5iv keeps one render per paper, so this body may be another revision than arXiv:2401.12345v1. ⟨a href=https://arxiv.org/pdf/2401.12345v1⟩https://arxiv.org/pdf/2401.12345v1⟨/a⟩ names arXiv:2401.12345v1, though arXiv may not serve it (for example, a withdrawn version). Pass confirmed_version: true to skip ar5iv and read the versioned PDF text instead.]',
        "Outline (pass an entry's start to read from that heading):",
        '⟨bullet_list_open⟩',
        '⟨list_item_open⟩',
        '⟨code_inline:1. Go Somewhere (33.0%)⟩ (level 1, start=5)',
        '⟨list_item_close⟩',
        '⟨bullet_list_close⟩',
        '⟨fence:html⟩',
      ].join('\n\n'),
    );
    expect(readCommonMarkFences(text)).toEqual([
      { info: 'html', literal: '<html><body>Full paper content</body></html>\n' },
    ]);
  });
});

describe('arxivReadPaper — outline titles read back as written (#87, #91)', () => {
  // One title per kind of syntax a list item's text could open: an ordered and
  // a bullet marker (a nested list), and inline markup; then TeX an inline
  // escape altered and a backtick at either end of the span.
  const titles = [
    '1. Go Somewhere (33.0%)',
    '- Dash opening',
    '<b>Bold</b> *star* [x](y) `code`',
    '2 The $\\mathcal{N}=2$ case on AdS$_2$',
    '3 $a*b*c$ and ~17 pc',
    '`code` first',
  ];

  it('renders each title as one list item, nested by level, reading back as its title', async () => {
    const outline = titles.map((title, i) => ({ level: 1 + (i % 3), title, start: 100 * i }));
    mockReadContent.mockResolvedValue({ ...MOCK_CONTENT, outline });
    const { structured, text } = await readText({ paper_id: '2401.12345' });

    expect(structured.outline).toEqual(outline);
    for (const title of titles) expect(text).toContain(title);
    for (const preset of COMMONMARK_PRESETS) {
      const readout = readCommonMarkText(text, preset);
      expect(readout.match(/⟨list_item_open⟩/g), preset).toHaveLength(titles.length);
      const runs = inlineRuns(readout);
      const first = runs.indexOf("Outline (pass an entry's start to read from that heading):");
      expect(runs.slice(first + 1), preset).toEqual(outline.map(itemReadsAs));
    }
  });

  // An empty span would read back as two literal backticks.
  it('renders a heading with no text as its level and start alone', async () => {
    const outline = [
      { level: 1, title: '', start: 7 },
      { level: 2, title: '1.1 Next', start: 9 },
    ];
    mockReadContent.mockResolvedValue({ ...MOCK_CONTENT, outline });
    const { text } = await readText({ paper_id: '2401.12345' });

    expect(text).toContain('\n- (level 1, start=7)\n  - `1.1 Next` (level 2, start=9)\n');
    for (const preset of COMMONMARK_PRESETS) {
      const runs = inlineRuns(readCommonMarkText(text, preset));
      const first = runs.indexOf("Outline (pass an entry's start to read from that heading):");
      expect(runs.slice(first + 1), preset).toEqual([
        '(level 1, start=7)',
        itemReadsAs(outline[1] ?? { level: 0, title: '', start: 0 }),
      ]);
    }
  });
});

/** Assert `text` carries `content` as its one fence, last in the page, read under both presets. */
function expectFencedBody(text: string, content: string, info: 'html' | 'text' = 'html'): void {
  for (const preset of COMMONMARK_PRESETS) {
    // A fence's literal holds every content line plus the line end before the closing fence.
    expect(readCommonMarkFences(text, preset), preset).toEqual([{ info, literal: `${content}\n` }]);
    expect(readCommonMarkText(text, preset).endsWith(`⟨fence:${info}⟩`), preset).toBe(true);
  }
}

describe('arxivReadPaper — the body reads back byte-for-byte from its fence (#87)', () => {
  // Fence sizing past the longest backtick run is markdown().codeBlock's, tabled in mcp-ts-core.
  it.each([
    [
      'leading indentation and blank lines that would end an HTML block',
      '    <div>\n<p>a</p>\n\n    </span>\n\n<span>b</span>\n</div>',
    ],
    [
      'a run of three backticks and fence-shaped lines',
      '<p>a ``` b</p>\n```html\n~~~\nnot a fence',
    ],
    ['a final line end', '<p>end</p>\n'],
  ])('an HTML body with %s', async (_name, content) => {
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      content,
      total_characters: content.length,
      body_characters: content.length,
    });
    const { structured, text } = await readText({ paper_id: '2401.12345' });

    expect(structured.content).toBe(content);
    expectFencedBody(text, content, 'html');
  });

  it('labels a pdf_text body as text', async () => {
    const content = '> not a quote\n\n# not a heading\n\n1. not a list ``` x';
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      source: 'pdf_text',
      content,
      outline: [],
    });
    const { text } = await readText({ paper_id: '2401.12345' });

    expectFencedBody(text, content, 'text');
  });

  it('fences every page of a sliced body, a backtick run cut across pages included', async () => {
    const body = 'a``b```c````d\n\n    e```\n```\nf'.repeat(3);
    const pageSize = 7;
    for (let start = 0; start < body.length; start += pageSize) {
      const content = body.slice(start, start + pageSize);
      mockReadContent.mockResolvedValue({
        ...MOCK_CONTENT,
        content,
        start,
        truncated: start + pageSize < body.length,
        total_characters: body.length,
        body_characters: body.length,
      });
      const { structured, text } = await readText({ paper_id: '2401.12345', start });

      expect(structured.start).toBe(start);
      expectFencedBody(text, content, 'html');
    }
  });

  it('emits no fence for a slice past the end, after the past-end notice', async () => {
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      content: '',
      start: 999,
      body_characters: 44,
    });
    const { text } = await readText({ paper_id: '2401.12345', start: 999 });

    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkFences(text, preset), preset).toEqual([]);
      expect(readCommonMarkText(text, preset), preset).toMatch(
        /\[Offset 999 is past end of body \(44 characters\)\. Use start=0 to read from the beginning\.\]$/,
      );
    }
  });

  it('emits no fence for an empty body', async () => {
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      content: '',
      total_characters: 0,
      body_characters: 0,
    });
    const { text } = await readText({ paper_id: '2401.12345' });

    expect(readCommonMarkFences(text)).toEqual([]);
    expect(
      readCommonMarkText(text).endsWith(
        'PDF: ⟨a href=https://arxiv.org/pdf/2401.12345v1⟩https://arxiv.org/pdf/2401.12345v1⟨/a⟩\nMetadata source (not the body): arxiv_api',
      ),
    ).toBe(true);
  });
});

describe('arxivReadPaper — find (#128, #156)', () => {
  it('reads the page and outline for an empty string, as when find is omitted (#134)', async () => {
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      outline: [{ level: 2, title: '1 Introduction', start: 12 }],
    });
    const omitted = await runToolContract(arxivReadPaper, { paper_id: '2401.12345' });
    const blank = await runToolContract(arxivReadPaper, { paper_id: '2401.12345', find: '' });

    expect(blank.isError).not.toBe(true);
    expect(blank).toEqual(omitted);
    expect(blank.structuredContent).toMatchObject({ outline: [{ title: '1 Introduction' }] });
    const [first, second] = mockReadContent.mock.calls as unknown[][];
    expect(second?.slice(0, 2)).toEqual(first?.slice(0, 2));
    expect(second?.[1]).not.toHaveProperty('find', '');
  });

  it.each(['  ', ' x ', '🚀'])('rejects %j before fetching', async (find) => {
    const result = await runToolContract(arxivReadPaper, { paper_id: '2401.12345', find });
    expect(result.isError).toBe(true);
    expect(mockReadContent).not.toHaveBeenCalled();
    expect(JSON.stringify(result.structuredContent)).toContain('at least 2 characters');
    expect(JSON.stringify(result.content)).toContain('at least 2 characters');
  });

  it('emits a single Zod issue for a single astral code point ("🚀") without duplicate refine errors (#156)', () => {
    const parsed = arxivReadPaper.input.shape.find.safeParse('🚀');
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toHaveLength(1);
    }
  });

  it.each([
    ['combining marks only', '\u0301\u0302', 'no searchable characters'],
    ['NFD 1 folded char (e + combining acute)', 'e\u0301', 'at least 2 searchable characters'],
    ['combining marks separated by spaces', '\u0301 \u0302', 'no searchable characters'],
    [
      'three combining marks separated by spaces',
      '\u0301 \u0302 \u0303',
      'no searchable characters',
    ],
    [
      'one letter wrapped in combining marks and spaces',
      '\u0301 a \u0302',
      'at least 2 searchable characters',
    ],
    ['leading combining mark + space + one letter', '\u0301 a', 'at least 2 searchable characters'],
    ['a decomposed negated relation', '=\u0338', 'at least 2 searchable characters'],
    ['a slashed letter', 'D\u0338', 'at least 2 searchable characters'],
    [
      'one letter + space + trailing combining mark',
      'a \u0302',
      'at least 2 searchable characters',
    ],
  ])(
    'rejects %s (%j) pre-fetch with invalid_find on both surfaces (#156)',
    async (_label, find, expectedSnippet) => {
      const result = await runToolContract(arxivReadPaper, { paper_id: '2401.12345', find });
      expect(result.isError).toBe(true);
      expect(mockReadContent).not.toHaveBeenCalled();

      const contract = arxivReadPaper.errors?.find((e) => e.reason === 'invalid_find');
      expect(contract).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        severity: 'notice',
      });

      const error = (
        result.structuredContent as {
          error: {
            code: number;
            message: string;
            data: { reason?: string; recovery?: { hint: string } };
          };
        }
      ).error;
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toContain(expectedSnippet);
      expect(error.data.reason).toBe('invalid_find');
      expect(error.data.recovery?.hint).toBe(contract?.recovery);

      const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      expect(text).toContain(expectedSnippet);
      expect(text).toContain(contract?.recovery ?? '<missing>');
      expect(text).toContain('reason invalid_find');
    },
  );

  it.each(['e\u0301a', 'a\u00A0b', '\u0301 ab \u0302', '/\u2208'])(
    'accepts find %j, two searchable characters (#156, #160)',
    async (find) => {
      mockReadContent.mockResolvedValue({
        ...MOCK_CONTENT,
        content: '',
        matches: [{ start: 0, context: find }],
        total_matches: 1,
        matches_truncated: false,
      });
      const { structured, trailer } = await readText({ paper_id: '2401.12345', find });
      expect(mockReadContent).toHaveBeenCalledTimes(1);
      expect(structured.total_matches).toBe(1);
      expect(structured).not.toHaveProperty('notice');
      expect(trailer).toBeUndefined();
    },
  );

  it('emits enrichment notice on zero-match find and omits it on non-empty find and slice reads (#156)', async () => {
    // Zero-match find emits notice on both surfaces.
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      content: '',
      matches: [],
      total_matches: 0,
      matches_truncated: false,
    });
    const zero = await readText({ paper_id: '2401.12345', find: 'absent phrase' });
    expect(zero.structured.notice).toBeDefined();
    expect(zero.structured.notice).toMatch(/markup|hyphen/i);
    expect(zero.structured.notice).toMatch(/shorter/i);
    expect(zero.trailer).toContain(zero.structured.notice!);
    expect(zero.trailer).not.toMatch(/past end|continue|final chunk/);

    // 1-match find: no notice, 1 content block.
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      content: '',
      matches: [{ start: 0, context: 'present phrase' }],
      total_matches: 1,
      matches_truncated: false,
    });
    const one = await readText({ paper_id: '2401.12345', find: 'present phrase' });
    expect(one.structured).not.toHaveProperty('notice');
    expect(one.trailer).toBeUndefined();

    // >20-match truncated find: no notice, 1 content block.
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      content: '',
      matches: Array.from({ length: 20 }, (_, i) => ({ start: i, context: 'hit' })),
      total_matches: 25,
      matches_truncated: true,
    });
    const many = await readText({ paper_id: '2401.12345', find: 'hit' });
    expect(many.structured).not.toHaveProperty('notice');
    expect(many.trailer).toBeUndefined();

    // Normal slice read: no notice, 1 content block.
    mockReadContent.mockResolvedValue(MOCK_CONTENT);
    const slice = await readText({ paper_id: '2401.12345' });
    expect(slice.structured).not.toHaveProperty('notice');
    expect(slice.trailer).toBeUndefined();
  });

  it.each([
    ['arxiv_html', true],
    ['ar5iv', true],
    ['pdf_text', false],
  ] as const)(
    'says how a zero-match %s body spells a negated relation (#160)',
    async (source, tex) => {
      mockReadContent.mockResolvedValue({
        ...MOCK_CONTENT,
        source,
        content: '',
        matches: [],
        total_matches: 0,
        matches_truncated: false,
      });
      const { structured, trailer } = await readText({ paper_id: '2401.12345', find: 'NP ≠ coNP' });
      expect(structured.notice?.includes('TeX')).toBe(tex);
      expect(structured.notice?.includes('markup')).toBe(tex);
      expect(structured.notice).toContain('hyphen');
      if (tex) expect(structured.notice).toContain(String.raw`\neq`);
      expect(trailer).toContain(structured.notice);
    },
  );

  it('says a negation slash is kept (#160)', () => {
    expect(arxivReadPaper.input.shape.find.description).toContain('= does not find ≠');
  });

  it('documents folded find behavior in tool input descriptions (#156)', () => {
    const findDesc = arxivReadPaper.input.shape.find.description ?? '';
    expect(findDesc).toContain('whitespace');
    expect(findDesc).toContain('quotes');
    expect(findDesc).toContain('dashes');
    expect(findDesc).toContain('accents');
  });

  it.each(['ar5iv', 'pdf_text'] as const)('fences %s contexts', async (source) => {
    const context = '  <b>x.y</b>\n```\n**x.y**\n';
    const matches = [5, 19].map((start) => ({ start, context }));
    mockReadContent.mockResolvedValue({
      ...MOCK_CONTENT,
      source,
      ...(source === 'ar5iv' ? { revision_unconfirmed: true as const } : {}),
      content: '',
      matches,
      total_matches: 2,
      matches_truncated: false,
    });
    const { structured, text } = await readText({ paper_id: '2401.12345', find: '  X.Y  ' });
    expect(mockReadContent).toHaveBeenCalledWith(
      '2401.12345',
      expect.objectContaining({ find: 'X.Y' }),
      expect.anything(),
    );
    expect(structured).toMatchObject({ matches, total_matches: 2, matches_truncated: false });
    expect(text).toContain(source === 'ar5iv' ? 'Revision unconfirmed' : 'Extracted from the PDF');
    expect(text).toContain('2 of 2 matches from start=0');
    expect(text).toContain('start=5');
    expect(text).toContain('start=19');
    expect(text).not.toContain('continue');
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkFences(text, preset)).toEqual(
        matches.map(() => ({
          info: source === 'ar5iv' ? 'html' : 'text',
          literal: `${context}\n`,
        })),
      );
    }
  });
});

describe('arxivReadPaper — corpus bodies read back whole and page by page (#87)', () => {
  /**
   * The real service reading the `tests/corpus/render/<dir>` fixture: its rung
   * (arxiv.org/html or ar5iv) answers with the stored page, every other page
   * request with a 404.
   */
  async function serveCorpusFixture(dir: string): Promise<{ paperId: string }> {
    const fixture = new URL(`../../../corpus/render/${dir}/`, import.meta.url);
    const meta = JSON.parse(readFileSync(new URL('meta.json', fixture), 'utf8')) as {
      paperId: string;
      rung: 'arxiv_html' | 'ar5iv';
    };
    const html = gunzipSync(readFileSync(new URL('source.html.gz', fixture))).toString('utf8');
    vi.stubGlobal('fetch', async (url: string) => {
      const { host, pathname } = new URL(String(url));
      if (pathname.includes('/api/query')) {
        return new Response(
          `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>1</opensearch:totalResults><entry><id>http://arxiv.org/abs/${meta.paperId}</id><title>Captured &lt;Fe&gt; [x](n) *body*</title><summary>x</summary><author><name>X</name></author><published>2024-01-01T00:00:00Z</published><updated>2024-02-01T00:00:00Z</updated></entry></feed>`,
          { status: 200, headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      const serves =
        meta.rung === 'ar5iv'
          ? host.startsWith('ar5iv.')
          : host === 'arxiv.org' && pathname.startsWith('/html/');
      return serves
        ? new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
        : new Response('Not Found', { status: 404 });
    });
    const { ArxivService } = await vi.importActual<
      typeof import('@/services/arxiv/arxiv-service.js')
    >('@/services/arxiv/arxiv-service.js');
    vi.mocked(getArxivService).mockReturnValue(new ArxivService());
    return { paperId: meta.paperId };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pages real HTML hits and reads a matched offset without find (#128)', async () => {
    const { paperId } = await serveCorpusFixture('arxiv-2409.09856v3');
    const args = { paper_id: paperId, find: '<P', max_characters: 1 };
    const first = await readText(args);
    expect(first.structured.matches).toHaveLength(20);
    expect(first.structured.matches_truncated).toBe(true);
    expect(first.structured).not.toHaveProperty('outline');
    expect(first.structured).not.toHaveProperty('outline_omitted_levels');
    expect(first.structured).not.toHaveProperty('outline_continues_at');
    expect(first.text).not.toMatch(/\[Truncated:|Outline \(pass/);
    const offset = first.structured.matches![19]!.start;
    expect(first.text).toContain(`continue with start=${offset + 1}`);
    const next = await readText({ ...args, start: offset + 1 });
    expect(next.structured.total_matches).toBe(first.structured.total_matches! - 20);
    expect(next.structured.matches![0]!.start).toBeGreaterThan(offset);
    expect(next.text).not.toContain('Showing chars');
    const replay = await readText({ paper_id: paperId, start: offset, max_characters: 2 });
    expect(replay.structured.content).toBe('<p');

    const start = first.structured.body_characters + 1;
    const last = await readText({ ...args, start });
    expect(last.structured).toMatchObject({
      start,
      content: '',
      truncated: false,
      matches: [],
      total_matches: 0,
      matches_truncated: false,
    });
    expect(last.text).toContain(`0 of 0 matches from start=${start}`);
    expect(last.text).not.toMatch(/past end|continue|final chunk/);
    expect(last.structured.notice).toMatch(/markup|hyphen/i);
    expect(last.trailer).toContain(last.structured.notice!);
    expect(last.trailer).not.toMatch(/past end|continue|final chunk/);
    expect(readCommonMarkFences(last.text)).toEqual([]);
  });

  it('finds folded passages (line wraps, NBSP, curly quotes, en-dash, accents) through ArxivService and reads back matched spans (#156)', async () => {
    const html =
      '<html><body><article><p>The models\nproposed recently for neural machine\u00A0translation use RNN\u2019s encoder\u2013decoder at Universit\u00E9\u2009de\u00A0Montre\u0301al.</p></article></body></html>';
    vi.stubGlobal('fetch', async (url: string) => {
      const { pathname } = new URL(String(url));
      if (pathname.includes('/api/query')) {
        return new Response(
          `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"><opensearch:totalResults>1</opensearch:totalResults><entry><id>http://arxiv.org/abs/1409.0473v7</id><title>Neural Machine Translation</title><summary>x</summary><author><name>Dzmitry Bahdanau</name></author><published>2014-09-01T00:00:00Z</published><updated>2016-05-19T00:00:00Z</updated></entry></feed>`,
          { status: 200, headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      if (pathname === '/html/1409.0473v7') {
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('Not Found', { status: 404 });
    });
    const { ArxivService } = await vi.importActual<
      typeof import('@/services/arxiv/arxiv-service.js')
    >('@/services/arxiv/arxiv-service.js');
    vi.mocked(getArxivService).mockReturnValue(new ArxivService());

    const found = await readText({
      paper_id: '1409.0473v7',
      find: "neural machine translation use RNN's encoder-decoder at Universite de Montreal",
    });
    expect(found.structured.total_matches).toBe(1);
    expect(found.structured).not.toHaveProperty('notice');
    const offset = found.structured.matches![0]!.start;
    const slice = await readText({ paper_id: '1409.0473v7', start: offset, max_characters: 80 });
    expect(slice.structured.content).toContain(
      'neural machine\u00A0translation use RNN\u2019s encoder\u2013decoder at Universit\u00E9\u2009de\u00A0Montre\u0301al',
    );
  });

  it('finds the target of an in-page link by its id, on both surfaces (#133)', async () => {
    const { paperId } = await serveCorpusFixture('arxiv-2405.03599v3');
    const whole = await readText({ paper_id: paperId, max_characters: null });
    for (const body of [whole.structured.content, readCommonMarkFences(whole.text)[0]!.literal]) {
      expect(body.match(/<a href="#S1\.E3">/g)).toHaveLength(4);
      expect(body.match(/<table id="S1\.E3">/g)).toHaveLength(1);
    }

    const found = await readText({ paper_id: paperId, find: 'id="S1.E3"' });
    const offset = whole.structured.content.indexOf('id="S1.E3"');
    expect(found.structured).toMatchObject({ total_matches: 1, matches: [{ start: offset }] });
    expect(found.text).toContain(`Match at start=${offset}\n`);
    expect(readCommonMarkFences(found.text)[0]!.literal).toContain('<table id="S1.E3">');

    const equation = await readText({ paper_id: paperId, start: offset, max_characters: 400 });
    for (const text of [equation.structured.content, equation.text]) {
      expect(text).toContain('(1.3)');
      expect(text).toContain('$$');
    }
    expect(arxivReadPaper.output.shape.content.description).toContain('find with id="S1.E3"');
  });

  it('skips ar5iv for 2411.15218v2 with confirmed_version: true and surfaces comment + PDF text on both surfaces (#147, #151)', async () => {
    const emptyHtml = gunzipSync(
      readFileSync(
        new URL('../../../corpus/empty/arxiv-2411.15218v2/source.html.gz', import.meta.url),
      ),
    ).toString('utf8');
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const parsed = new URL(String(url));
      requested.push(parsed.href);
      if (parsed.pathname.includes('/api/query')) {
        return new Response(
          `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom"><opensearch:totalResults>1</opensearch:totalResults><entry><id>http://arxiv.org/abs/2411.15218v2</id><title>Academ-AI: documenting the undisclosed use of generative artificial intelligence in academic publishing</title><summary>x</summary><author><name>Alex Glynn</name></author><published>2024-11-20T21:29:36Z</published><updated>2025-11-15T15:24:36Z</updated><arxiv:comment>24 pages, 8 figures</arxiv:comment></entry></feed>`,
          { status: 200, headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      if (parsed.hostname === 'arxiv.org' && parsed.pathname === '/html/2411.15218v2') {
        return new Response(emptyHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (parsed.hostname === 'arxiv.org' && parsed.pathname === '/pdf/2411.15218v2') {
        return pdfResponse('Academ-AI v2 PDF body');
      }
      throw new Error(`Unexpected request: ${parsed.href}`);
    });
    const { ArxivService } = await vi.importActual<
      typeof import('@/services/arxiv/arxiv-service.js')
    >('@/services/arxiv/arxiv-service.js');
    vi.mocked(getArxivService).mockReturnValue(new ArxivService());

    const { structured, text } = await readText({
      paper_id: '2411.15218v2',
      confirmed_version: true,
    });
    expect(structured).toMatchObject({
      paper_id: '2411.15218v2',
      source: 'pdf_text',
      comment: '24 pages, 8 figures',
    });
    expect(structured).not.toHaveProperty('revision_unconfirmed');
    expect(structured.content).toContain('Academ-AI v2 PDF body');
    expect(text).toContain('Comment:\n```text\n24 pages, 8 figures\n```');
    expect(text).toContain('Academ-AI v2 PDF body');
    expect(text).not.toContain('Revision unconfirmed');
    expect(requested.filter((u) => u.includes('ar5iv'))).toEqual([]);
  });

  it.each([
    // Each fixture's body length, page count, outline, and omitted levels are
    // pinned by its tests/corpus expected.json; these columns size the reads
    // below so none passes on an empty outline or a single page.
    {
      // 802 blank lines (each would end a raw HTML block), 4 pages at 100k, and
      // 276 headings capped at 200 by dropping level 3.
      dir: 'arxiv-2409.09856v3',
      source: 'arxiv_html',
      outlineEntries: 57,
      omittedLevels: [3],
      pages: 4,
      hazard: /\n\n/,
    },
    {
      // Numbered outline titles ("1. …") that would open nested ordered lists.
      dir: 'arxiv-2405.03599v3',
      source: 'arxiv_html',
      outlineEntries: 183,
      omittedLevels: undefined,
      pages: 3,
      hazard: /^\d+[.)] /,
    },
    {
      // An ar5iv body whose outline steps from level 1 to level 3.
      dir: 'ar5iv-1906.00591',
      source: 'ar5iv',
      outlineEntries: 15,
      omittedLevels: undefined,
      pages: 1,
      hazard: /\n\n/,
    },
  ])('$dir', async (row) => {
    const { dir, source, outlineEntries, omittedLevels, pages, hazard } = row;
    const { paperId } = await serveCorpusFixture(dir);
    const whole = await readText({ paper_id: paperId, max_characters: null });
    expect(whole.structured.source).toBe(source);
    expect(whole.structured.outline_omitted_levels).toEqual(omittedLevels);
    expect(
      [whole.structured.content, ...(whole.structured.outline ?? []).map((e) => e.title)].some(
        (text) => hazard.test(text),
      ),
    ).toBe(true);
    expectFencedBody(whole.text, whole.structured.content);

    const outline = whole.structured.outline ?? [];
    expect(outline).toHaveLength(outlineEntries);
    for (const preset of COMMONMARK_PRESETS) {
      const readout = readCommonMarkText(whole.text, preset);
      const runs = inlineRuns(readout);
      expect(runs[0], preset).toBe('⟨code_inline:Captured <Fe> [x](n) *body*⟩');
      expect(readout.match(/⟨list_item_open⟩/g), preset).toHaveLength(outlineEntries);
      const first = runs.indexOf("Outline (pass an entry's start to read from that heading):");
      expect(runs.slice(first + 1), preset).toEqual([
        ...outline.map(itemReadsAs),
        ...(omittedLevels
          ? [
              `[Outline capped at 200 entries: level ${omittedLevels.join(' and level ')} headings omitted. Page through the body to reach them.]`,
            ]
          : []),
      ]);
    }

    const contents: string[] = [];
    for (let start = 0; ; start += 100_000) {
      const page = await readText({ paper_id: paperId, start, max_characters: 100_000 });
      expectFencedBody(page.text, page.structured.content);
      contents.push(page.structured.content);
      if (!page.structured.truncated) break;
    }
    expect(contents).toHaveLength(pages);
    expect(contents.join('')).toBe(whole.structured.content);
  });
});

/**
 * Per-call thread CPU of `fn`, in ms: the fastest of three samples, each
 * repeating `fn` until it has used ~20 ms of CPU.
 */
function cpuMs(fn: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 3; sample++) {
    const start = process.threadCpuUsage();
    let calls = 0;
    let usedMs = 0;
    do {
      fn();
      calls++;
      const used = process.threadCpuUsage(start);
      usedMs = (used.user + used.system) / 1000;
    } while (usedMs < 20);
    best = Math.min(best, usedMs / calls);
  }
  return best;
}

// The bound is thread CPU; the wall-clock timeout only has to outlast a loaded machine.
describe('arxivReadPaper header title cost on upstream-sized titles (#87, #91)', {
  timeout: 60_000,
}, () => {
  /**
   * Format a page whose title is `make(size)` as `size` doubles from 5k to
   * 320k characters. Each size meets an absolute CPU bound before the next
   * runs, so a superlinear cost fails at the first doubling it outgrows; the
   * full 64× span must cost under 256× (a quadratic costs ~4,096×).
   */
  function expectLinear(make: (size: number) => string): void {
    const times: number[] = [];
    for (let size = 5_000; size <= 320_000; size *= 2) {
      const page = { ...MOCK_CONTENT, title: make(size) };
      const ms = cpuMs(() => arxivReadPaper.format?.(page));
      expect(ms, `${size} characters took ${ms.toFixed(3)} ms`).toBeLessThan(2 + size / 1_000);
      times.push(ms);
    }
    expect((times.at(-1) ?? 0) / (times[0] ?? 1)).toBeLessThan(256);
  }

  it.each<[string, (size: number) => string]>([
    // The code span's delimiter scan walks every backtick run.
    ['a title ending in one long backtick run', (size) => `a ${'`'.repeat(size - 2)}`],
    ['a title of many short backtick runs', (size) => ' `a'.repeat(size / 3)],
    ['a title ending in one long # run', (size) => `a ${'#'.repeat(size - 2)}`],
    ['one long line ending in a break', (size) => `${'§1 x'.repeat(size / 4)}\ny`],
    ['breaks throughout', (size) => '  \r\n'.repeat(size / 4)],
  ])('stays linear on %s', (_shape, make) => {
    expectLinear(make);
  });
});
