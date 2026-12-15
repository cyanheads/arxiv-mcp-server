/**
 * @fileoverview Tests for arxiv://paper/{paperId} resource.
 * @module mcp-server/resources/definitions/paper.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { paperResource } from '@/mcp-server/resources/definitions/paper.resource.js';
import type { PaperLookupResult, PaperMetadata } from '@/services/arxiv/types.js';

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

describe('paperResource', () => {
  it('returns paper for valid ID', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];
    const result = await paperResource.handler({ paperId: '2401.12345' }, ctx);
    expect(mockGetPapers).toHaveBeenCalledWith(['2401.12345'], ctx);
    expect(result).toEqual({ ...MOCK_PAPER, metadata_source: 'arxiv_api' });
  });

  it('returns the paper with its harvest time when the mirror served it (#138)', async () => {
    const harvested_at = '2026-12-14T04:12:09.123Z';
    mockGetPapers.mockResolvedValue({
      papers: [MOCK_PAPER],
      from_mirror: { harvested_at, ids: [MOCK_PAPER.id] },
    });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];
    await expect(paperResource.handler({ paperId: '2401.12345' }, ctx)).resolves.toEqual({
      ...MOCK_PAPER,
      metadata_source: 'mirror',
      mirror_harvested_at: harvested_at,
    });
  });

  it('rejects an empty or whitespace-only paperId before the handler runs', () => {
    expect(() => paperResource.params!.parse({ paperId: '' })).toThrow(/cannot be empty/i);
    expect(() => paperResource.params!.parse({ paperId: '   ' })).toThrow(/cannot be empty/i);
    expect(mockGetPapers).not.toHaveBeenCalled();
  });

  it('trims surrounding whitespace off an accepted paperId', () => {
    expect(paperResource.params!.parse({ paperId: '  2401.12345  ' }).paperId).toBe('2401.12345');
  });

  it('rejects a percent-encoded blank paperId without an arXiv lookup', async () => {
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    // URI-template matching hands the handler raw segment text, so `%20%20%20`
    // arrives as nine ordinary characters and clears the schema's blank check.
    await expect(paperResource.handler({ paperId: '%20%20%20' }, ctx)).rejects.toMatchObject({
      data: { reason: 'empty_id' },
    });
    expect(mockGetPapers).not.toHaveBeenCalled();
  });

  it('decodes a percent-encoded legacy paperId before lookup', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await paperResource.handler({ paperId: 'hep-th%2F9901001' }, ctx);
    expect(mockGetPapers).toHaveBeenCalledWith(['hep-th/9901001'], ctx);
  });

  it('passes a malformed escape through rather than throwing a URIError', async () => {
    // The undecodable text reaches the ID parser as written and fails it (#41)
    // without an arXiv lookup.
    mockGetPapers.mockResolvedValue({ papers: [] });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await expect(paperResource.handler({ paperId: '%zz' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_id', paperId: '%zz' },
    });
    expect(mockGetPapers).not.toHaveBeenCalled();
  });

  it('looks up a prefixed or subject-class paperId in canonical form (#41)', async () => {
    mockGetPapers.mockResolvedValue({ papers: [MOCK_PAPER] });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await paperResource.handler({ paperId: 'arXiv%3A2401.12345' }, ctx);
    await paperResource.handler({ paperId: 'math.GT%2F0309136' }, ctx);
    expect(mockGetPapers.mock.calls).toEqual([
      [['2401.12345'], ctx],
      [['math/0309136'], ctx],
    ]);
  });

  it('throws when paper not found', async () => {
    mockGetPapers.mockResolvedValue({ papers: [] });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];
    await expect(paperResource.handler({ paperId: '2312.99999' }, ctx)).rejects.toThrow(
      "arXiv has no paper with ID '2312.99999'.",
    );
  });

  it('fails with version_unavailable, not no_match, on a mirror version miss (#35)', async () => {
    // `no_match` says the ID is absent from arXiv. It is not — this deployment
    // just cannot reach that version, and the detail names the one it can.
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
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await expect(paperResource.handler({ paperId: '1706.03762v7' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'version_unavailable' },
      message: expect.stringContaining("'1706.03762v3'"),
    });
  });

  it('fails with version_not_served, not no_match, on a version arXiv will not serve (#53)', async () => {
    const detail =
      "arXiv's API answered HTTP 500 for the lookup holding this version; the latest version is v3.";
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [{ id: 'hep-th/9901001v1', reason: 'version_not_served', detail }],
    });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await expect(
      paperResource.handler({ paperId: 'hep-th%2F9901001v1' }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'version_not_served', paperId: 'hep-th/9901001v1' },
      message: `Paper 'hep-th/9901001v1' could not be served. ${detail}`,
    });
  });

  it('still fails with no_match when the ID is genuinely absent from arXiv (#35)', async () => {
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [{ id: '2312.99999', reason: 'not_in_arxiv' }],
    });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await expect(paperResource.handler({ paperId: '2312.99999' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match', paperId: '2312.99999' },
      message: "arXiv has no paper with ID '2312.99999'.",
    });
  });

  it('names "paper or version" when a pinned ID is absent from arXiv (#93)', async () => {
    mockGetPapers.mockResolvedValue({
      papers: [],
      not_found: [{ id: '1706.03762v99', reason: 'not_in_arxiv' }],
    });
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await expect(
      paperResource.handler({ paperId: 'arXiv%3A1706.03762v99' }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match', paperId: '1706.03762v99' },
      message: "arXiv has no paper or version with ID '1706.03762v99'.",
    });
  });

  it('rejects an ID whose month cannot exist as invalid_id, before any lookup (#98)', async () => {
    const ctx = createMockContext({ errors: paperResource.errors! }) as Parameters<
      typeof paperResource.handler
    >[1];

    await expect(paperResource.handler({ paperId: '2400.00001' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_id', paperId: '2400.00001' },
    });
    expect(mockGetPapers).not.toHaveBeenCalled();
  });
});
