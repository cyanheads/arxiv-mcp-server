/**
 * @fileoverview Tests for arxiv_get_metadata tool.
 * @module mcp-server/tools/definitions/arxiv-get-metadata.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { arxivGetMetadata } from '@/mcp-server/tools/definitions/arxiv-get-metadata.tool.js';
import { paperIdForms } from '@/services/arxiv/paper-id.js';
import type { PaperLookupResult, PaperMetadata } from '@/services/arxiv/types.js';
import {
  COMMONMARK_PRESETS,
  readCommonMarkFences,
  readCommonMarkText,
} from '../../../helpers/commonmark-text.js';

vi.mock('@/services/arxiv/arxiv-service.js', () => ({
  getArxivService: vi.fn(),
}));

import { getArxivService } from '@/services/arxiv/arxiv-service.js';

const MOCK_PAPER: PaperMetadata = {
  id: '2401.12345v1',
  title: 'Test Paper',
  authors: ['Alice'],
  abstract: 'An abstract.',
  primary_category: 'cs.AI',
  categories: ['cs.AI'],
  published: '2024-01-22T00:00:00Z',
  updated: '2024-01-22T00:00:00Z',
  pdf_url: 'https://arxiv.org/pdf/2401.12345v1',
  abstract_url: 'https://arxiv.org/abs/2401.12345v1',
};

const mockGetPapers = vi.fn<() => Promise<PaperLookupResult>>();

beforeEach(() => {
  mockGetPapers.mockReset();
  vi.mocked(getArxivService).mockReturnValue({ getPapers: mockGetPapers } as any);
});

describe('arxivGetMetadata', () => {
  it('normalizes string input to array', async () => {
    // The schema takes an array and wraps a lone string into it.
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const result = await runToolContract(arxivGetMetadata, { paper_ids: '2401.12345' } as never);

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockGetPapers).toHaveBeenCalledWith(['2401.12345'], expect.anything());
  });

  it('looks up each ID in canonical form (#41)', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({
      paper_ids: ['arXiv:2401.12345', 'HEP-TH/9901001V2', 'https://arxiv.org/abs/math.GT/0309136'],
    });
    await arxivGetMetadata.handler(input, ctx);

    expect(mockGetPapers).toHaveBeenCalledWith(
      ['2401.12345', 'hep-th/9901001v2', 'math/0309136'],
      ctx,
    );
  });

  it('looks up each canonical ID once, in first-occurrence order (#92)', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({
      paper_ids: [
        'arXiv:2401.12345',
        '2401.67890',
        'https://arxiv.org/abs/2401.12345',
        '2401.12345v1',
        '2401.67890',
      ],
    });
    const result = await arxivGetMetadata.handler(input, ctx);

    expect(mockGetPapers).toHaveBeenCalledWith(['2401.12345', '2401.67890', '2401.12345v1'], ctx);
    expect(result.papers).toEqual([MOCK_PAPER]);
  });

  // Issue #137: what paper_ids says about its limit follows ARXIV_CLAMP_LIMITS;
  // remaining_ids is described once, in words that hold either way.
  it('describes the limit of paper_ids by ARXIV_CLAMP_LIMITS, and remaining_ids the same under both', () => {
    const described = () => ({
      ids: arxivGetMetadata.input.shape.paper_ids.description ?? '',
      remaining: arxivGetMetadata.output.shape.remaining_ids.description ?? '',
    });
    resetServerConfig();
    const on = described();
    vi.stubEnv('ARXIV_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const off = described();
    vi.unstubAllEnvs();
    resetServerConfig();

    expect(on.ids).toContain(
      'arXiv paper IDs, up to 1000. A call looks up the first 100 distinct well-formed IDs in one request',
    );
    expect(off.ids).toContain('arXiv paper IDs, up to 100. Every distinct well-formed ID is');
    for (const { ids } of [on, off]) {
      // include_versions leaves IDs under either setting (#139).
      expect(ids).toContain('every requested version of the first 5 distinct papers');
      expect(ids).toContain('returns the rest in remaining_ids');
      expect(ids).toContain('is looked up once');
    }
    expect(off.remaining).toBe(on.remaining);
    expect(on.remaining).toContain('first 100 distinct well-formed IDs');
    expect(on.remaining).toContain('every requested version of the first 5 distinct papers');
    expect(on.remaining).not.toContain('so this field is absent');
  });

  it('renders version_history on content[] as structuredContent carries it (#139)', () => {
    const output = arxivGetMetadata.output.parse({
      papers: [],
      totalSucceeded: 0,
      not_found: [{ id: 'hep-th/9711200v1', reason: 'version_not_served' }],
      version_history: [
        {
          id: 'hep-th/9711200',
          versions: [
            { id: 'hep-th/9711200v1', submitted: '1997-11-27T23:53:13Z' },
            { id: 'hep-th/9711200v2', submitted: '1997-12-08T18:59:11Z' },
          ],
        },
        { id: '1706.03762', reason: 'history_unavailable' },
      ],
      remaining_ids: ['2401.00002'],
    });
    const blocks = arxivGetMetadata.format?.(output) ?? [];
    const text = (blocks[0] as { text: string }).text;
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(text, preset), preset).toBe(
        [
          'Found 0 of 1 papers. Looked up 1 distinct well-formed ID; 1 more ID is listed under Remaining IDs below.',
          'Not found:',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          'hep-th/9711200v1 (version_not_served)',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          'Version history (when each version was submitted):',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          'hep-th/9711200',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          'hep-th/9711200v1: 1997-11-27T23:53:13Z',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          'hep-th/9711200v2: 1997-12-08T18:59:11Z',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '1706.03762 (history_unavailable)',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          'Remaining IDs (not looked up; pass as paper_ids in the next call): ["2401.00002"]',
        ].join('\n\n'),
      );
    }
  });

  it('parses withdrawn: true (never false) and renders (withdrawn) on content[] with CommonMark parity (#148)', () => {
    expect(
      arxivGetMetadata.output.safeParse({
        papers: [],
        totalSucceeded: 0,
        version_history: [
          {
            id: '2403.02902',
            versions: [{ id: '2403.02902v1', submitted: '2024-03-05T12:11:32Z', withdrawn: false }],
          },
        ],
      }).success,
    ).toBe(false);

    const output = arxivGetMetadata.output.parse({
      papers: [],
      totalSucceeded: 0,
      version_history: [
        {
          id: '2307.09059',
          versions: [
            { id: '2307.09059v1', submitted: '2023-07-18T08:23:46Z' },
            { id: '2307.09059v3', submitted: '2025-01-14T16:11:11Z', withdrawn: true },
            { id: '2307.09059v4', submitted: '2025-01-17T08:32:40Z' },
          ],
        },
      ],
    });
    expect(output.version_history?.[0]).toEqual({
      id: '2307.09059',
      versions: [
        { id: '2307.09059v1', submitted: '2023-07-18T08:23:46Z' },
        { id: '2307.09059v3', submitted: '2025-01-14T16:11:11Z', withdrawn: true },
        { id: '2307.09059v4', submitted: '2025-01-17T08:32:40Z' },
      ],
    });

    const blocks = arxivGetMetadata.format?.(output) ?? [];
    const text = (blocks[0] as { text: string }).text;
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(text, preset), preset).toBe(
        [
          'Found 0 of 0 papers.',
          'Version history (when each version was submitted):',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          '2307.09059',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          '2307.09059v1: 2023-07-18T08:23:46Z',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2307.09059v3: 2025-01-14T16:11:11Z (withdrawn)',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2307.09059v4: 2025-01-17T08:32:40Z',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
        ].join('\n\n'),
      );
    }

    expect(arxivGetMetadata.input.shape.include_versions.description).toContain('withdrawn');
    expect(arxivGetMetadata.output.shape.version_history.description).toContain('withdrawn');
  });

  it('parses and renders license and report_no on version_history with CommonMark parity (#158)', () => {
    const output = arxivGetMetadata.output.parse({
      papers: [],
      totalSucceeded: 0,
      version_history: [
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
          id: 'hep-th/9711200',
          report_no: 'HUTP-98/A097 *special*_`[ref](x)`_<b>',
          versions: [{ id: 'hep-th/9711200v1', submitted: '1997-11-27T23:53:13Z' }],
        },
        {
          id: '2311.03558',
          license: 'https://example.org/licenses/by(4.0)/[v1]',
          versions: [{ id: '2311.03558v1', submitted: '2023-11-06T21:59:46Z' }],
        },
        {
          id: '2401.00001',
          license: 'javascript:alert(1)',
          versions: [{ id: '2401.00001v1', submitted: '2024-01-01T00:00:00Z' }],
        },
        {
          id: '2401.00002',
          reason: 'history_unavailable',
          license: 'http://should-be-stripped.example/',
          report_no: 'SHOULD-BE-STRIPPED',
        },
      ],
    });

    expect(output.version_history?.[0]).toEqual({
      id: '1207.7214',
      license: 'http://arxiv.org/licenses/nonexclusive-distrib/1.0/',
      report_no: 'CERN-PH-EP-2012-218',
      versions: [
        { id: '1207.7214v1', submitted: '2012-07-31T11:59:59Z' },
        { id: '1207.7214v2', submitted: '2012-08-31T19:29:54Z' },
      ],
    });
    expect(output.version_history?.[4]).toEqual({
      id: '2401.00002',
      reason: 'history_unavailable',
    });
    expect(Object.hasOwn(output.version_history![4]!, 'license')).toBe(false);
    expect(Object.hasOwn(output.version_history![4]!, 'report_no')).toBe(false);

    const blocks = arxivGetMetadata.format?.(output) ?? [];
    const text = (blocks[0] as { text: string }).text;
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(text, preset), preset).toBe(
        [
          'Found 0 of 0 papers.',
          'Version history (when each version was submitted):',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          '1207.7214',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          'License: ⟨a href=http://arxiv.org/licenses/nonexclusive-distrib/1.0/⟩http://arxiv.org/licenses/nonexclusive-distrib/1.0/⟨/a⟩',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          'Report number: CERN-PH-EP-2012-218',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '1207.7214v1: 2012-07-31T11:59:59Z',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '1207.7214v2: 2012-08-31T19:29:54Z',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          'hep-th/9711200',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          'Report number: HUTP-98/A097 *special*_`[ref](x)`_<b>',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          'hep-th/9711200v1: 1997-11-27T23:53:13Z',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2311.03558',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          'License: ⟨a href=https://example.org/licenses/by(4.0)/[v1]⟩https://example.org/licenses/by(4.0)/[v1]⟨/a⟩',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2311.03558v1: 2023-11-06T21:59:46Z',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2401.00001',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          'License: javascript:alert(1) (javascript:alert(1))',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2401.00001v1: 2024-01-01T00:00:00Z',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2401.00002 (history_unavailable)',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
        ].join('\n\n'),
      );
    }

    expect(arxivGetMetadata.input.shape.include_versions.description).toContain('license');
    expect(arxivGetMetadata.input.shape.include_versions.description).toContain('report_no');
    expect(arxivGetMetadata.output.shape.version_history.description).toContain('license');
    expect(arxivGetMetadata.output.shape.version_history.description).toContain('report_no');
  });

  it('lists the papers the mirror served in one line that reads back on content[] (#138)', async () => {
    const harvested_at = '2026-12-14T04:12:09.123Z';
    const old = { ...MOCK_PAPER, id: 'hep-th/9901001v3' };
    mockGetPapers.mockResolvedValue({
      papers: [old, MOCK_PAPER, { ...MOCK_PAPER, id: '2402.00001v2' }],
      from_mirror: { harvested_at, ids: [old.id, MOCK_PAPER.id] },
    });
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['hep-th/9901001', '2401.12345', '2402.00001'],
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      mirror_ids: [old.id, MOCK_PAPER.id],
      mirror_harvested_at: harvested_at,
    });
    const [block] = result.content;
    const text = block?.type === 'text' ? block.text : '';
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(text, preset).split('\n\n').slice(0, 2), preset).toEqual([
        'Found 3 of 3 papers.',
        `From the local mirror, whose last harvest completed ${harvested_at}: hep-th/9901001v3, 2401.12345v1. Any other paper came from arXiv.`,
      ]);
    }
  });

  it('asks the service for versions only with include_versions (#139)', async () => {
    const getPapersWithVersions = vi.fn<() => Promise<PaperLookupResult>>();
    vi.mocked(getArxivService).mockReturnValue({
      getPapers: mockGetPapers,
      getPapersWithVersions,
    } as any);
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    getPapersWithVersions.mockResolvedValue({
      papers: [MOCK_PAPER],
      version_history: [{ id: '2401.12345', reason: 'history_unavailable' }],
    });

    const plain = await runToolContract(arxivGetMetadata, { paper_ids: ['2401.12345'] });
    expect(plain.structuredContent).not.toHaveProperty('version_history');
    expect(getPapersWithVersions).not.toHaveBeenCalled();

    const dated = await runToolContract(arxivGetMetadata, {
      paper_ids: ['2401.12345'],
      include_versions: true,
    });
    expect(dated.structuredContent).toHaveProperty('version_history');
    expect(getPapersWithVersions).toHaveBeenCalledWith(['2401.12345'], expect.anything());
    expect(mockGetPapers).toHaveBeenCalledTimes(1);
  });

  it('passes array input directly', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({ paper_ids: ['2401.12345', '2401.67890'] });
    await arxivGetMetadata.handler(input, ctx);

    expect(mockGetPapers).toHaveBeenCalledWith(['2401.12345', '2401.67890'], ctx);
  });

  it('throws when no papers found', async () => {
    mockGetPapers.mockResolvedValue({ papers: [] });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({ paper_ids: ['2312.99999'] });

    await expect(arxivGetMetadata.handler(input, ctx)).rejects.toThrow(/not found|no papers/i);
  });

  it('names the malformed IDs in the no_match message (#41)', async () => {
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [{ id: '2312.99999', reason: 'not_in_arxiv' }],
    });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({ paper_ids: ['2312.99999', 'doi:10.1/x'] });

    await expect(arxivGetMetadata.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'no_match',
        not_found: [
          { id: '2312.99999', reason: 'not_in_arxiv' },
          expect.objectContaining({ id: 'doi:10.1/x', reason: 'invalid_id' }),
        ],
      },
      message: expect.stringContaining("'doi:10.1/x'"),
    });
    expect(mockGetPapers).toHaveBeenCalledWith(['2312.99999'], ctx);
  });

  it('fails with version_unavailable, not no_match, when every miss is a mirror version miss (#35)', async () => {
    // `no_match` recovery tells the caller to doubt the ID. The ID is fine —
    // this deployment just cannot reach that version.
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [
        {
          id: '1706.03762v7',
          reason: 'version_not_in_mirror',
          detail: "The local mirror holds version 3 only. Request '1706.03762v3' instead.",
        },
      ],
    });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({ paper_ids: ['1706.03762v7'] });

    await expect(arxivGetMetadata.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'version_unavailable' },
      message: expect.stringContaining("'1706.03762v3'"),
    });
  });

  it('fails with version_not_served, not no_match, when every miss is a version arXiv will not serve (#53)', async () => {
    const detail =
      "arXiv's API answered HTTP 500 for the lookup holding this version; the latest version is v3.";
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [{ id: 'hep-th/9901001v1', reason: 'version_not_served', detail }],
    });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({ paper_ids: ['hep-th/9901001v1', 'not an id'] });

    await expect(arxivGetMetadata.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'version_not_served',
        not_found: [
          { id: 'hep-th/9901001v1', reason: 'version_not_served', detail },
          expect.objectContaining({ id: 'not an id', reason: 'invalid_id' }),
        ],
      },
      message: `'hep-th/9901001v1' could not be served. ${detail} Not arXiv IDs, so never looked up: 'not an id'.`,
    });
  });

  it('fails with no_match when version_not_served misses mix with IDs absent from arXiv (#53)', async () => {
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [
        { id: 'hep-th/9901001v1', reason: 'version_not_served', detail: 'Latest is v3.' },
        { id: 'hep-th/9901001v4', reason: 'not_in_arxiv' },
      ],
    });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({
      paper_ids: ['hep-th/9901001v1', 'hep-th/9901001v4'],
    });

    // The message still names the version that can be served, so a caller
    // reading only the text is not told to doubt a real version.
    await expect(arxivGetMetadata.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
      message:
        "No papers found for the given IDs. 'hep-th/9901001v1' could not be served. Latest is v3.",
    });
  });

  it('still fails with no_match when the IDs are genuinely absent from arXiv (#35)', async () => {
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [{ id: '2312.99999', reason: 'not_in_arxiv' }],
    });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({ paper_ids: ['2312.99999'] });

    await expect(arxivGetMetadata.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });
  });

  it('forwards each miss with the reason the service assigned (#35)', async () => {
    mockGetPapers.mockResolvedValue({
      papers: [MOCK_PAPER],
      not_found: [
        { id: '1706.03762v7', reason: 'version_not_in_mirror', detail: 'Mirror holds version 3.' },
        { id: '2312.99999', reason: 'not_in_arxiv' },
      ],
    });
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({
      paper_ids: ['2401.12345', '1706.03762v7', '2312.99999'],
    });
    const result = await arxivGetMetadata.handler(input, ctx);

    expect(result.not_found).toEqual([
      { id: '1706.03762v7', reason: 'version_not_in_mirror', detail: 'Mirror holds version 3.' },
      { id: '2312.99999', reason: 'not_in_arxiv' },
    ]);
  });

  it('formats papers and not-found list', () => {
    const blocks =
      arxivGetMetadata.format?.({
        papers: [MOCK_PAPER],
        totalSucceeded: 1,
        not_found: [
          { id: '2312.99999', reason: 'not_in_arxiv' },
          {
            id: '1706.03762v7',
            reason: 'version_not_in_mirror',
            detail: 'Mirror holds version 3.',
          },
        ],
      }) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**`Test Paper`**');
    expect(text).toContain('Found 1 of 3 papers');
    expect(text).toContain('2312.99999 (not_in_arxiv)');
    expect(text).toContain('1706.03762v7 (version_not_in_mirror): Mirror holds version 3.');
  });

  it('advertises version_not_served in the not_found reason enum and errors[], and renders it (#53)', () => {
    const result = {
      papers: [MOCK_PAPER],
      totalSucceeded: 1,
      not_found: [
        { id: 'hep-th/9901001v1', reason: 'version_not_served' as const, detail: 'Latest is v3.' },
      ],
    };
    const output = arxivGetMetadata.output.parse(result);
    expect(output.not_found?.[0]?.reason).toBe('version_not_served');
    const blocks = arxivGetMetadata.format?.(output) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Found 1 of 2 papers');
    expect(text).toContain('- hep-th/9901001v1 (version_not_served): Latest is v3.');
    const contract = arxivGetMetadata.errors?.find((e) => e.reason === 'version_not_served');
    expect(contract).toMatchObject({ code: JsonRpcErrorCode.NotFound });
    expect(contract).not.toHaveProperty('retryable', true);
  });

  it('looks up 11 IDs in one call and carries invalid_id entries on both surfaces (#41, #120)', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const ids = Array.from({ length: 11 }, (_, i) => `2401.${String(i + 12345).padStart(5, '0')}`);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['not an id', ...ids],
    });

    expect(mockGetPapers).toHaveBeenCalledWith(ids, expect.anything());
    const output = arxivGetMetadata.output.parse(result.structuredContent);
    expect(output.remaining_ids).toBeUndefined();
    expect(output.not_found).toEqual([
      expect.objectContaining({ id: 'not an id', reason: 'invalid_id' }),
    ]);
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('Found 1 of 2 papers.');
    expect(text).toContain('- not an id (invalid_id): Not an arXiv ID.');
    expect(text).not.toContain('Remaining');
  });

  // The count line says how many IDs were looked up, read off the entries: each
  // one is a paper or a miss, and a malformed ID is neither (#137).
  it('renders remaining_ids on content[] as structuredContent carries it', () => {
    const blocks =
      arxivGetMetadata.format?.({
        papers: [],
        totalSucceeded: 0,
        not_found: [
          { id: 'bad one', reason: 'invalid_id' },
          { id: '2401.00001', reason: 'not_in_arxiv' },
        ],
        remaining_ids: ['2401.00002', '2401.00003'],
      }) ?? [];
    const text = (blocks[0] as { text: string }).text;
    expect(text.split('\n')[0]).toBe(
      'Found 0 of 2 papers. Looked up 1 distinct well-formed ID; 2 more IDs are listed under Remaining IDs below.',
    );
    // One blank line between the summary and the not-found list, not two.
    expect(text).toContain('below.\n\nNot found:\n');
    expect(text).not.toContain('\n\n\n');
    expect(text).toContain(
      'Remaining IDs (not looked up; pass as paper_ids in the next call): ["2401.00002","2401.00003"]',
    );
  });

  it('spells out the accepted forms on the first malformed ID alone (#137)', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const malformed = Array.from({ length: 999 }, (_, i) => `title ${i}`);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['title a', MOCK_PAPER.id, ...malformed.slice(1)],
    });

    expect(result.isError, JSON.stringify(result).slice(0, 500)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent);
    const [first, ...rest] = output.not_found ?? [];
    expect(first).toEqual({
      id: 'title a',
      reason: 'invalid_id',
      detail: `Not an arXiv ID. Use ${paperIdForms()}. To find a paper by title, author, or topic, search with arxiv_search_papers.`,
    });
    expect(rest).toEqual(
      malformed.slice(1).map((id) => ({
        id,
        reason: 'invalid_id',
        detail: 'Not an arXiv ID. The first invalid_id entry lists the accepted forms.',
      })),
    );
  });

  // formatPaper()'s encoding is tabled in security.test.ts; one TeX title in a
  // code span proves this tool routes papers through it. The not_found lines are
  // this tool's own: an id and a detail, with and without the detail, read back
  // from content[] as structuredContent carries them.
  it('reads back every paper and not_found entry as structuredContent carries it (#87, #91)', async () => {
    const paper: PaperMetadata = {
      ...MOCK_PAPER,
      id: 'astro-ph/9705060v1',
      title: 'Line strength indices Hb, <Fe>, and Mg2 in AdS$_2$',
    };
    mockGetPapers.mockResolvedValue({
      papers: [paper],
      not_found: [
        {
          id: '2401.00002',
          reason: 'live_lookup_failed',
          detail: 'arXiv API returned *HTTP 503* <html> [retry](x)',
        },
        { id: '2401.00010', reason: 'not_in_arxiv' },
      ],
    });
    const ids = Array.from({ length: 9 }, (_, i) => `2401.${String(i + 10).padStart(5, '0')}`);
    const result = await runToolContract(arxivGetMetadata, {
      paper_ids: ['*bad* [x](y) <b>', 'astro-ph/9705060', '2401.00002', ...ids],
    });

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const output = arxivGetMetadata.output.parse(result.structuredContent);
    expect(output.papers).toEqual([paper]);
    expect(output.remaining_ids).toBeUndefined();
    const [invalid] = output.not_found ?? [];
    expect(output.not_found).toEqual([
      {
        id: '*bad* [x](y) <b>',
        reason: 'invalid_id',
        // The accepted forms, then the route for a title or query sent as an ID (#104).
        detail: `Not an arXiv ID. Use ${paperIdForms()}. To find a paper by title, author, or topic, search with arxiv_search_papers.`,
      },
      {
        id: '2401.00002',
        reason: 'live_lookup_failed',
        detail: 'arXiv API returned *HTTP 503* <html> [retry](x)',
      },
      { id: '2401.00010', reason: 'not_in_arxiv' },
    ]);
    const block = result.content[0];
    const text = block?.type === 'text' ? block.text : '';
    expect(text).toContain(paper.title);
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkFences(text, preset), preset).toEqual([
        { info: 'text', literal: `${paper.abstract}\n` },
      ]);
      expect(readCommonMarkText(text, preset), preset).toBe(
        [
          'Found 1 of 4 papers.',
          `⟨strong⟩⟨code_inline:${paper.title}⟩⟨/strong⟩\narXiv:${paper.id} | cs.AI | 2024-01-22\n⟨code_inline:Alice⟩`,
          '⟨fence:text⟩',
          `Published: ${paper.published} | Updated: ${paper.updated}\nAbstract: ⟨a href=${paper.abstract_url}⟩${paper.abstract_url}⟨/a⟩\nPDF: ⟨a href=${paper.pdf_url}⟩${paper.pdf_url}⟨/a⟩`,
          'Not found:',
          '⟨bullet_list_open⟩',
          '⟨list_item_open⟩',
          `*bad* [x](y) <b> (invalid_id): ${invalid?.detail}`,
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2401.00002 (live_lookup_failed): arXiv API returned *HTTP 503* <html> [retry](x)',
          '⟨list_item_close⟩',
          '⟨list_item_open⟩',
          '2401.00010 (not_in_arxiv)',
          '⟨list_item_close⟩',
          '⟨bullet_list_close⟩',
        ].join('\n\n'),
      );
    }
  });

  it('fails invalid_id without a lookup when no ID is well-formed (#41)', async () => {
    const ctx = createMockContext({ errors: arxivGetMetadata.errors! }) as Parameters<
      typeof arxivGetMetadata.handler
    >[1];
    const input = arxivGetMetadata.input.parse({ paper_ids: ['doi:10.1/x', '1706.03762 | cs'] });

    await expect(arxivGetMetadata.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_id', ids: ['doi:10.1/x', '1706.03762 | cs'] },
    });
    expect(mockGetPapers).not.toHaveBeenCalled();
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

/**
 * Assert a `paper_ids` parse stays linear on `make(size)` as `size` doubles from
 * 5k to 320k characters. Each size must meet an absolute CPU bound before the
 * next runs, so a superlinear cost fails at the first doubling it outgrows; the
 * full 64× span must cost under 256× (a quadratic costs ~4,096×).
 */
function expectLinear(make: (size: number) => string): void {
  const times: number[] = [];
  for (let size = 5_000; size <= 320_000; size *= 2) {
    const paper_ids = make(size);
    const ms = cpuMs(() => arxivGetMetadata.input.safeParse({ paper_ids }));
    expect(ms, `${size} characters took ${ms.toFixed(3)} ms`).toBeLessThan(2 + size / 2_000);
    times.push(ms);
  }
  expect((times.at(-1) ?? 0) / (times[0] ?? 1)).toBeLessThan(256);
}

// The bound is thread CPU; the wall-clock timeout only has to outlast a loaded machine.
describe('arxivGetMetadata paper_ids parse cost on caller-sized input', { timeout: 30_000 }, () => {
  // A lone string is trimmed and scanned for a list separator before it is
  // wrapped or refused; both outcomes stay within the linear bound.
  it('keeps the parse of a lone string it wraps linear in input length', () => {
    const make = (size: number) => 'a'.repeat(size);
    expect(arxivGetMetadata.input.safeParse({ paper_ids: make(5_000) }).success).toBe(true);
    expectLinear(make);
  });

  it('keeps the parse of a lone string it refuses linear in input length', () => {
    const make = (size: number) => `${' \t'.repeat(size / 2)}x\n${' '.repeat(size / 2)}y`;
    expect(arxivGetMetadata.input.safeParse({ paper_ids: make(5_000) }).success).toBe(false);
    expectLinear(make);
  });
});
