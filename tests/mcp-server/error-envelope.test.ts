/**
 * @fileoverview Contract-boundary guard for the two error envelopes a client
 * receives: an argument rejection raised before the handler runs, and a domain
 * failure thrown from the service. Both consumption paths are asserted —
 * `structuredContent.error` for schema-aware clients and the `content[]` text a
 * format-only client reads — because the framework renders them separately and
 * a change to one has shipped without the other.
 * @module mcp-server/error-envelope.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { paperResource } from '@/mcp-server/resources/definitions/paper.resource.js';
import { arxivGetMetadata } from '@/mcp-server/tools/definitions/arxiv-get-metadata.tool.js';
import { arxivReadPaper } from '@/mcp-server/tools/definitions/arxiv-read-paper.tool.js';
import { arxivSearchPapers } from '@/mcp-server/tools/definitions/arxiv-search-papers.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiBaseUrl: 'https://export.arxiv.org/api',
    requestDelayMs: 0,
    contentTimeoutMs: 5000,
    apiTimeoutMs: 5000,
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
  initArxivService();
});

/** The `error` object the framework writes onto `structuredContent`. */
function errorOf(result: { structuredContent?: unknown }): Record<string, unknown> {
  const structured = result.structuredContent as { error?: Record<string, unknown> } | undefined;
  expect(structured?.error, JSON.stringify(result)).toBeDefined();
  return structured!.error!;
}

/** Every text block of the result, joined — what a format-only client reads. */
function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

/** A well-formed Atom feed with no entries — enough to reach a successful return. */
function emptyFeed(): Response {
  return new Response(
    `<feed xmlns="http://www.w3.org/2005/Atom"
      xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
      <opensearch:totalResults>0</opensearch:totalResults>
      <opensearch:startIndex>0</opensearch:startIndex></feed>`,
    { headers: { 'content-type': 'application/atom+xml' } },
  );
}

/**
 * An argument rejection never reaches the handler, so it is the framework's
 * envelope end to end. Assertions name the offending field rather than pinning
 * the sentence, which the framework rewords between releases.
 */
describe('argument rejection envelope', () => {
  it('names the omitted required field on both surfaces', async () => {
    const result = await runToolContract(arxivSearchPapers, {} as never);

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect((error.data as Record<string, unknown>).reason).toBe('invalid_arguments');
    const text = textOf(result);
    expect(text).toContain('query');
    expect(text).toContain('Recovery:');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('names the wrongly-typed field on both surfaces', async () => {
    // A boolean, not an integer: the framework repairs an integer sent for a
    // string field into its digits before validation.
    const result = await runToolContract(arxivSearchPapers, { query: true } as never);

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(textOf(result)).toContain('query');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('drops a client-injected root key instead of rejecting the call', async () => {
    mockFetch.mockResolvedValue(emptyFeed());

    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:test',
      toolCallId: 'call_abc123',
      _meta: { progressToken: 1 },
    } as never);

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
  });

  it('rewrites a case-style spelling of a declared key onto the declared one', async () => {
    mockFetch.mockResolvedValue(emptyFeed());

    const result = await runToolContract(arxivSearchPapers, {
      query: 'all:test',
      maxResults: 3,
    } as never);

    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(mockFetch.mock.calls[0]?.[0]).toContain('max_results=3');
  });
});

describe('domain failure envelope', () => {
  it('carries the rate_limited reason and its recovery hint on both surfaces', async () => {
    // arXiv's usual throttle: HTTP 200 with a plain-text body, no Retry-After.
    mockFetch.mockResolvedValue(
      new Response('Rate exceeded.', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );

    const result = await runToolContract(arxivSearchPapers, { query: 'all:test' });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect((error.data as Record<string, unknown>).reason).toBe('rate_limited');
    expect((error.data as Record<string, unknown>).retryAfter).toBe(5);
    // The contract advertises retryable: true; a service-layer factory throw has
    // to put it on the wire itself, since only ctx.fail injects it from errors[].
    expect((error.data as Record<string, unknown>).retryable).toBe(true);

    // The text surface has to carry the branchable terms too — a format-only
    // client never sees `data`.
    const text = textOf(result);
    expect(text).toContain('Recovery:');
    expect(text).toContain('error.data.retryAfter');
    expect(text).toContain('(reason rate_limited · retryable · retry after 5 s)');
  });

  it('names one wait for an HTTP 429 with a long Retry-After on both surfaces (#161, #169)', async () => {
    mockFetch.mockResolvedValue(
      new Response('Rate exceeded.', { status: 429, headers: { 'retry-after': '60' } }),
    );

    const result = await runToolContract(arxivSearchPapers, { query: 'all:test' });

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited', status: 429, retryAfter: 60 },
    });
    const text = textOf(result);
    expect(text).toContain('arXiv rate limit exceeded. Wait 60 s before the next call.');
    expect(text).toContain('(reason rate_limited · retryable · retry after 60 s)');
    // The server's own cooldown stops at 30 s: no surface names it beside arXiv's wait.
    expect(`${text}${JSON.stringify(result.structuredContent)}`).not.toMatch(/30_?000|cooldown/);
  });

  it('carries access_denied and its recovery, never a query-syntax hint, on both surfaces for an HTTP 403 (#124)', async () => {
    mockFetch.mockImplementation(
      async () =>
        new Response('<html><head><title>403 Forbidden</title></head></html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
    );
    const recovery = arxivSearchPapers.errors?.find(
      (entry) => entry.reason === 'access_denied',
    )?.recovery;
    expect(recovery).toBeDefined();

    const result = await runToolContract(arxivSearchPapers, {
      query: 'University',
      max_results: 3,
    });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    const data = error.data as Record<string, unknown>;
    expect(data).toMatchObject({
      reason: 'access_denied',
      status: 403,
      recovery: { hint: recovery },
    });
    expect(data).not.toHaveProperty('retryable');
    expect(data).not.toHaveProperty('body');

    const text = textOf(result);
    expect(text).toContain(`Recovery: ${recovery}`);
    expect(text).not.toContain('query syntax');
    expect(text).not.toContain('403 Forbidden</title>');
    // No retryable marker: a replay within the call meets the same refusal.
    expect(text).toContain('(reason access_denied)');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps arXiv's response body off both surfaces of a request arXiv rejected", async () => {
    mockFetch.mockImplementation(
      async () =>
        new Response('<feed><summary>upstream-response-body</summary></feed>', {
          status: 400,
          headers: { 'content-type': 'application/atom+xml' },
        }),
    );

    const result = await runToolContract(arxivSearchPapers, { query: 'all:test' });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidRequest);
    expect(error.data).toMatchObject({ reason: 'invalid_request', status: 400 });
    expect(error.data).not.toHaveProperty('body');
    expect(JSON.stringify(result)).not.toContain('upstream-response-body');
  });
});

describe('every definition that calls the arXiv API declares the 403 refusal apart from a rejected request (#124)', () => {
  const definitions = [
    ['arxiv_search_papers', arxivSearchPapers.errors],
    ['arxiv_get_metadata', arxivGetMetadata.errors],
    ['arxiv_read_paper', arxivReadPaper.errors],
    ['arxiv://paper/{paperId}', paperResource.errors],
  ] as const;

  it.each(definitions)('%s', (_name, errors) => {
    const accessDenied = errors?.find((entry) => entry.reason === 'access_denied');
    expect(accessDenied).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
    });
    expect(accessDenied).not.toHaveProperty('retryable');
    expect(accessDenied?.when).toContain('HTTP 403');
    expect(accessDenied?.recovery).toContain('will not help');

    const invalidRequest = errors?.find((entry) => entry.reason === 'invalid_request');
    expect(invalidRequest?.code).toBe(JsonRpcErrorCode.InvalidRequest);
    expect(invalidRequest?.when).toContain('HTTP 4xx other than 403 and 429');
  });
});
