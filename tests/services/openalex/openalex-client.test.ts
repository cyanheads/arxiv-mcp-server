/**
 * @fileoverview Tests for the OpenAlex client (#163, #165): the request it sends,
 * what it makes of each answer, when it asks again, and the arXiv IDs it reads
 * from a work. The client runs over a stubbed `fetch`, so its retry, its status
 * mapping, and its parsing are the shipped ones. Error bodies are OpenAlex's own,
 * captured or, where its docs are the only source, as they print them.
 * @module services/openalex/openalex-client.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CallDeadline, startDeadline } from '@/services/arxiv/call-deadline.js';
import {
  arxivIdsOf,
  fetchWorks,
  type OpenAlexWork,
  WorksPageSchema,
  type WorksRequest,
} from '@/services/openalex/openalex-client.js';
import { fakeTimeoutSignals } from '../../helpers/fake-timeout-signals.js';

const config = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  Object.assign(config, {
    apiTimeoutMs: 15_000,
    openalexApiKey: undefined,
    openalexAuthorization: undefined,
    openalexBaseUrl: 'https://api.openalex.org',
  });
  mockFetch.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SEARCH: WorksRequest = {
  filter: 'locations.source.id:S4306400194',
  'search.exact': 'healpy',
  select: 'id,title',
  per_page: 25,
  page: 1,
};
const LIST: WorksRequest = { filter: 'doi:10.48550/arxiv.1706.03762', select: 'title' };

const PAGE = { meta: { count: 1 }, results: [{ title: 'One work' }] };

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  });

/** OpenAlex's answer to a sixth boolean operator within a second, as captured. */
const BROAD_QUERY = {
  error: 'Rate limit exceeded',
  message:
    'Your query uses 7 boolean operators (OR/AND/NOT). Broad boolean searches are heavy for our search cluster, so searches with more than 5 operators are limited to 1 a second for this key. A free API key gets 2 a second (https://openalex.org/rest-api); Member+ and Partner plans get 5.',
  reason: 'broad_boolean_query',
  perSecondLimit: 1,
  booleanOperators: 7,
  retryAfter: 1,
};

/** OpenAlex's answer to a key it does not know, as captured. */
const UNKNOWN_KEY = {
  error: 'Invalid or missing API key',
  message:
    'API key not found. Get a free key at https://openalex.org/settings/api-key. An AI agent can get one for its user in one call: POST https://api.openalex.org/api-keys with {"email": "<your user\'s email>"}; we email them a link, and the key works once they click it.',
};

const DAILY_BUDGET = {
  error: 'Rate limit exceeded',
  message: "Today's budget is spent. Get a free key at https://openalex.org/settings/api-key.",
  reason: 'daily_budget',
};

/** A deadline with `remainingMs` left that never ends on its own. */
function openDeadline(remainingMs = 50_000): CallDeadline {
  return { ...startDeadline('Test call', {}, 60_000), remainingMs: () => remainingMs };
}

/** A clock the test moves. */
function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  fakeTimeoutSignals();
}

/** A `fetch` that never answers, and fails with its signal's reason. */
const hang = (_url: string, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason));
  });

/** The error `fetchWorks` failed with, once its waits have run out on a fake clock. */
async function failureOf(
  request: WorksRequest,
  { ctx = createMockContext(), deadline = openDeadline() } = {},
): Promise<McpError> {
  const settled = fetchWorks(request, ctx, deadline).then(
    () => new Error('fetchWorks did not fail'),
    (err: unknown) => err,
  );
  if (vi.isFakeTimers()) await vi.runAllTimersAsync();
  const err = await settled;
  expect(err).toBeInstanceOf(McpError);
  return err as McpError;
}

describe('the request', () => {
  it('asks every corpus, with each value percent-encoded', async () => {
    mockFetch.mockResolvedValue(json(PAGE));
    await fetchWorks(
      { ...SEARCH, 'search.exact': '"a b",type:book&page=9|c+d', sort: 'cited_by_count:desc' },
      createMockContext(),
      openDeadline(),
    );
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe(
      'https://api.openalex.org/works?filter=locations.source.id%3AS4306400194&search.exact=%22a%20b%22%2Ctype%3Abook%26page%3D9%7Cc%2Bd&select=id%2Ctitle&per_page=25&page=1&sort=cited_by_count%3Adesc&corpus=all',
    );
    expect(init?.headers).toEqual({
      accept: 'application/json',
      'user-agent': 'arxiv-mcp-server (+https://github.com/cyanheads/arxiv-mcp-server)',
    });
  });

  it('leaves out a parameter that is undefined and encodes a lone surrogate', async () => {
    mockFetch.mockResolvedValue(json(PAGE));
    await fetchWorks(
      { ...SEARCH, 'search.exact': 'a\u{d800}b', page: undefined } as unknown as WorksRequest,
      createMockContext(),
      openDeadline(),
    );
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      'https://api.openalex.org/works?filter=locations.source.id%3AS4306400194&search.exact=a%EF%BF%BDb&select=id%2Ctitle&per_page=25&corpus=all',
    );
  });

  it('sends the authorization its base URL carried, which a key replaces', async () => {
    mockFetch.mockImplementation(async () => json(PAGE));
    const sent = async () => {
      await fetchWorks(SEARCH, createMockContext(), openDeadline());
      return new Headers(mockFetch.mock.calls.at(-1)?.[1]?.headers).get('authorization');
    };
    expect(await sent()).toBeNull();
    config.openalexAuthorization = 'Basic b3A6c2VjcmV0';
    expect(await sent()).toBe('Basic b3A6c2VjcmV0');
    config.openalexApiKey = 'k-123456';
    expect(await sent()).toBe('Bearer k-123456');
  });

  it('sends a key as a bearer header and nowhere else', async () => {
    config.openalexApiKey = 'k-123456';
    mockFetch.mockImplementation(async () => json(UNKNOWN_KEY, { status: 401 }));
    const ctx = createMockContext();
    const err = await failureOf(SEARCH, { ctx });
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(init?.headers).toMatchObject({ authorization: 'Bearer k-123456' });
    expect(url).not.toContain('k-123456');
    const logged = JSON.stringify((ctx.log as MockContextLogger).calls);
    expect(logged).toContain('"openalexKeyConfigured":true');
    expect(logged).not.toContain('k-123456');
    expect(
      JSON.stringify({ message: err.message, data: err.data, stack: err.stack }),
    ).not.toContain('k-123456');
  });

  it('refuses a query its URL has no room for without sending it, and sends the longest that fits', async () => {
    mockFetch.mockImplementation(async () => json(PAGE));
    const bare =
      'https://api.openalex.org/works?filter=locations.source.id%3AS4306400194&search.exact=&select=id%2Ctitle&per_page=25&page=1&corpus=all';
    const longest = 'x'.repeat(8190 - bare.length);
    await fetchWorks({ ...SEARCH, 'search.exact': longest }, createMockContext(), openDeadline());
    expect(mockFetch.mock.calls[0]?.[0]).toHaveLength(8190);

    const err = await failureOf({ ...SEARCH, 'search.exact': `${longest}x` });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({ reason: 'invalid_query', urlBytes: 8191, maxUrlBytes: 8190 });
    expect(err.message).toContain('Shorten the query');
    expect(err.message).not.toContain('POST');

    // 1,000 characters is the most a search takes; in Chinese they encode to 9,000 bytes.
    const cjk = await failureOf({ ...SEARCH, 'search.exact': '\u{5b57}'.repeat(1000) });
    expect(cjk.data).toMatchObject({ reason: 'invalid_query' });
  });
});

describe('a page', () => {
  it('reads what OpenAlex sent, a partial count marked as one', async () => {
    mockFetch.mockResolvedValue(
      json({ meta: { count: 7, timed_out: true, page: 1 }, results: [{ title: 'T' }] }),
    );
    expect(await fetchWorks(SEARCH, createMockContext(), openDeadline())).toEqual({
      meta: { count: 7, timed_out: true },
      results: [{ title: 'T' }],
    });
  });

  it('keeps every field of the captured works', () => {
    const captured = JSON.parse(
      readFileSync(
        new URL('../../fixtures/openalex/published-versions.json', import.meta.url),
        'utf8',
      ),
    );
    const page = WorksPageSchema.parse(captured);
    expect(page.results).toEqual(captured.results);
    expect(page.results).toHaveLength(12);
  });

  it.each([
    ['cited_by_count', '12'],
    ['id', 7],
    ['ids', 'https://arxiv.org/abs/1706.03762'],
    ['is_retracted', 'yes'],
    ['locations', {}],
    ['primary_location', []],
    ['publication_year', '2017'],
    ['referenced_works_count', [1]],
    ['title', { en: 'T' }],
  ])('leaves out an unreadable %s and keeps the rest of the page', (name, value) => {
    const odd = { title: 'T', publication_year: 2017, [name]: value };
    const { results } = WorksPageSchema.parse({
      meta: { count: 2 },
      results: [odd, { title: 'Next' }],
    });
    const { [name]: _dropped, ...rest } = odd as Record<string, unknown>;
    expect(results).toEqual([{ ...rest, [name]: undefined }, { title: 'Next' }]);
  });

  it('tells a stated null from a value it cannot read, inside a location too', () => {
    const { results } = WorksPageSchema.parse({
      meta: { count: 4 },
      results: [
        { primary_location: null },
        { primary_location: { doi: null, is_published: 'no', source: null } },
        { locations: [null, { doi: 'https://doi.org/10.1/x', source: { type: 5, id: 'S1' } }] },
        'not a work',
      ],
    });
    expect(results).toEqual([
      { primary_location: null },
      { primary_location: { doi: null, is_published: undefined, source: null } },
      {
        locations: [{}, { doi: 'https://doi.org/10.1/x', source: { type: undefined, id: 'S1' } }],
      },
      {},
    ]);
  });
});

describe('failures', () => {
  beforeEach(useFakeClock);

  it('reports a spent daily budget at once, with the time it resets', async () => {
    mockFetch.mockImplementation(async () =>
      json(DAILY_BUDGET, { status: 429, headers: { 'retry-after': '81969' } }),
    );
    const err = await failureOf(SEARCH);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.data).toEqual({ reason: 'openalex_budget_spent', status: 429, retryAfter: 81_969 });
    expect(err.message).toBe(
      'The daily OpenAlex budget of a server without an API key, shared by everyone on its network address, is spent and resets in 22 h 47 min. The operator of this server can set OPENALEX_API_KEY for a larger budget of its own.',
    );
  });

  it('names no key to set when the spent budget is that of a key', async () => {
    config.openalexApiKey = 'k-123456';
    mockFetch.mockImplementation(async () =>
      json(DAILY_BUDGET, { status: 429, headers: { 'retry-after': '3600' } }),
    );
    expect((await failureOf(LIST)).message).toBe(
      "The daily OpenAlex budget of this server's API key is spent and resets in 1 h.",
    );
  });

  it('asks again once after a rate limit, when OpenAlex says', async () => {
    mockFetch
      .mockResolvedValueOnce(json(BROAD_QUERY, { status: 429, headers: { 'retry-after': '3' } }))
      .mockResolvedValueOnce(json(PAGE));
    const page = fetchWorks(SEARCH, createMockContext(), openDeadline());
    await vi.advanceTimersByTimeAsync(2999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await page).toEqual(PAGE);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a per-second limit', BROAD_QUERY],
    ['a 429 that gives no reason', { error: 'Too many requests' }],
    ['a 429 with no JSON body', 'slow down'],
  ])('gives up on %s after one retry', async (_name, body) => {
    mockFetch.mockImplementation(async () =>
      json(body, { status: 429, headers: { 'retry-after': '1' } }),
    );
    const err = await failureOf(SEARCH);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.data).toMatchObject({
      reason: 'openalex_rate_limited',
      status: 429,
      retryAfter: 1,
    });
    expect(err.message).toContain('asks for a wait of 1 s');
  });

  it.each([
    ['whole seconds', '2', 2],
    ['a fraction of a second', '0.012', 1],
    ['seconds with a fraction', '1.5', 2],
    ['a date', 'Sun, 27 Dec 2026 18:00:30 GMT', 30],
    ['a date gone by', 'Sun, 27 Dec 2026 17:00:00 GMT', 0],
    ['neither form', 'soon', undefined],
  ])('reads a Retry-After of %s', async (_name, header, seconds) => {
    vi.setSystemTime(Date.UTC(2026, 11, 27, 18, 0, 0));
    mockFetch.mockImplementation(async () =>
      json(DAILY_BUDGET, { status: 429, headers: { 'retry-after': header } }),
    );
    expect((await failureOf(SEARCH)).data?.retryAfter).toBe(seconds);
  });

  it('fails at once when the wait is longer than what is left of the call', async () => {
    mockFetch.mockImplementation(async () =>
      json(BROAD_QUERY, { status: 429, headers: { 'retry-after': '8' } }),
    );
    const err = await failureOf(SEARCH, { deadline: openDeadline(7999) });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.data).toEqual({ reason: 'openalex_rate_limited', status: 429, retryAfter: 8 });

    await failureOf(SEARCH, { deadline: openDeadline(8001) });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('counts what is left when a request fails, not when the first one was sent', async () => {
    let left = 9000;
    const deadline = { ...openDeadline(), remainingMs: () => left };
    mockFetch.mockImplementation(async () => {
      left = 7999;
      return json(BROAD_QUERY, { status: 429, headers: { 'retry-after': '8' } });
    });
    const limited = await failureOf(SEARCH, { deadline });
    expect(limited.data?.reason).toBe('openalex_rate_limited');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // An outage names no wait, and its retry waits a second.
    mockFetch.mockImplementation(async () => {
      left = 999;
      return new Response('down', { status: 503 });
    });
    const down = await failureOf(SEARCH, { deadline });
    expect(down.data).toEqual({ reason: 'openalex_unavailable', status: 503 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each<[name: string, status: number, body: object, message: string]>([
    ['an outage', 503, {}, 'OpenAlex is not answering (HTTP 503)'],
    ['a server error', 500, {}, 'OpenAlex is not answering (HTTP 500)'],
    [
      'a query too broad',
      504,
      { reason: 'query_timeout' },
      'OpenAlex ran out of time on a query too broad for it',
    ],
    ['a refusal', 403, {}, "OpenAlex refused this server's request (HTTP 403)"],
    ['a rate limit', 429, {}, "OpenAlex is limiting this server's requests"],
  ])(
    'says how long OpenAlex asks to wait after %s (#172)',
    async (_name, status, body, message) => {
      const answered = (header?: string) => {
        mockFetch.mockImplementation(async () =>
          json(body, { status, ...(header && { headers: { 'retry-after': header } }) }),
        );
        return failureOf(SEARCH);
      };
      const waiting = await answered('900');
      expect(waiting.message).toBe(`${message} and asks for a wait of 15 min`);
      expect(waiting.data?.retryAfter).toBe(900);
      // None named, or one already over: nothing to say.
      for (const header of [undefined, '0']) {
        const { message: said } = await answered(header);
        expect(said).toContain(message);
        expect(said).not.toContain('wait');
      }
    },
  );

  it('ends as cancelled when the caller leaves while a failed answer is read', async () => {
    const caller = new AbortController();
    const reason = new Error('caller went away');
    mockFetch.mockImplementation(async () => {
      caller.abort(reason);
      return new Response('down', { status: 503 });
    });
    const ctx = createMockContext({ signal: caller.signal });
    await expect(fetchWorks(SEARCH, ctx, openDeadline())).rejects.toBe(reason);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['401', 401, UNKNOWN_KEY, 'k-123456', 'rejected the API key'],
    [
      '403',
      403,
      { error: 'Forbidden', reason: 'key_not_activated', message: 'Get a key at openalex.org' },
      'k-123456',
      'correct or activate OPENALEX_API_KEY',
    ],
    ['401 without a key', 401, UNKNOWN_KEY, undefined, 'has to set OPENALEX_API_KEY'],
  ])(
    'reports a rejected key on a %s, and never falls back to none',
    async (_name, status, body, key, text) => {
      config.openalexApiKey = key;
      mockFetch.mockImplementation(async () => json(body, { status }));
      const err = await failureOf(SEARCH);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toEqual({ reason: 'openalex_key_rejected', status });
      expect(err.message).toContain(text);
    },
  );

  it('does not blame a key it was never given for a 403', async () => {
    mockFetch.mockImplementation(async () => new Response('<h1>Blocked</h1>', { status: 403 }));
    const err = await failureOf(LIST);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.data).toEqual({ reason: 'openalex_unavailable', status: 403 });
    expect(err.message).toBe("OpenAlex refused this server's request (HTTP 403)");
  });

  it.each([
    ['401', 401, UNKNOWN_KEY],
    ['429', 429, BROAD_QUERY],
    ['spent budget', 429, DAILY_BUDGET],
    ['403', 403, UNKNOWN_KEY],
  ])('keeps its sign-up text out of the error for a %s', async (_name, status, body) => {
    for (const key of [undefined, 'k-123456']) {
      config.openalexApiKey = key;
      mockFetch.mockImplementation(async () => json(body, { status }));
      const err = await failureOf(SEARCH);
      expect(JSON.stringify({ message: err.message, data: err.data })).not.toMatch(
        /openalex\.org|email|free key|free API key/i,
      );
    }
  });

  it('passes on why OpenAlex refused a search', async () => {
    mockFetch.mockImplementation(async () =>
      json(
        {
          error: 'Invalid query parameters error.',
          message:
            'A * wildcard needs at least 3 leading characters: "he*". Add characters before the *, e.g. abc*.',
        },
        { status: 400 },
      ),
    );
    const err = await failureOf({ ...SEARCH, 'search.exact': 'he*' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toEqual({ reason: 'invalid_query', status: 400 });
    expect(err.message).toBe(
      'OpenAlex refused the query: A * wildcard needs at least 3 leading characters: "he*". Add characters before the *, e.g. abc*.',
    );
  });

  it('does not call a refused list request a bad query', async () => {
    mockFetch.mockImplementation(async () =>
      json({ error: 'Pagination error.', message: 'Maximum results size' }, { status: 400 }),
    );
    const err = await failureOf(LIST);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.data).toEqual({ reason: 'openalex_unavailable', status: 400 });
  });

  it.each([
    ['a 500', () => new Response('oops', { status: 500 })],
    ['a 503', () => json({ error: 'down' }, { status: 503 })],
    ['a 504 for a slow API', () => json({ reason: 'api_slow' }, { status: 504 })],
    ['a dropped connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['JSON cut short', () => json('{"meta":{"count":1},"results":[{"ti')],
    ['an empty body', () => new Response('')],
  ])('asks once more after %s', async (_name, answer) => {
    mockFetch.mockImplementationOnce(async () => answer()).mockResolvedValueOnce(json(PAGE));
    const page = fetchWorks(LIST, createMockContext(), openDeadline());
    await vi.advanceTimersByTimeAsync(1000);
    expect(await page).toEqual(PAGE);

    mockFetch.mockReset().mockImplementation(async () => answer());
    const err = await failureOf(LIST);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data?.reason).toBe('openalex_unavailable');
  });

  it.each([
    [
      'a request too broad to finish',
      () => json({ reason: 'query_timeout' }, { status: 504 }),
      'too broad',
    ],
    ['a page of HTML', () => new Response('<html>'), 'something other than a page'],
    ['JSON with no list of works', () => json({ meta: { count: 3 } }), 'something other than'],
    ['JSON with no count', () => json({ meta: {}, results: [] }), 'something other than a page'],
    ['a status OpenAlex does not document', () => json({}, { status: 410 }), 'HTTP 410'],
  ])('does not repeat %s', async (_name, answer, text) => {
    mockFetch.mockImplementation(async () => answer());
    const err = await failureOf(SEARCH);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data?.reason).toBe('openalex_unavailable');
    expect(err.message).toContain(text);
  });

  it.each([
    ['the answer', hang],
    [
      'the rest of a body',
      async (_url: string, init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"meta":'));
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    ],
  ])('stops waiting for %s after the request timeout, with no retry', async (_name, answer) => {
    mockFetch.mockImplementation(answer);
    const err = await failureOf(SEARCH);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.data).toEqual({ reason: 'openalex_unavailable' });
    expect(err.message).toBe('OpenAlex did not answer within 15000ms');
  });

  it.each([
    ['during the request', hang],
    [
      'during the wait for a retry',
      async () => json(BROAD_QUERY, { status: 429, headers: { 'retry-after': '9' } }),
    ],
  ])("fails with the deadline's Timeout when it ends %s", async (_name, answer) => {
    mockFetch.mockImplementation(answer);
    const { signal, exceeded } = startDeadline('Searching full text', { query: 'x' }, 4000);
    const err = await failureOf(SEARCH, {
      deadline: { signal, exceeded, remainingMs: () => 10_000 },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data).toEqual({ query: 'x', timeoutMs: 4000 });
    expect(err.message).toContain('Searching full text timed out after 4000ms');
    expect(err.message).toContain('OpenAlex');
  });

  it.each([
    ['during the request', hang],
    [
      'during the wait for a retry',
      async () => json(BROAD_QUERY, { status: 429, headers: { 'retry-after': '9' } }),
    ],
  ])("ends with the caller's own reason when cancelled %s", async (_name, answer) => {
    mockFetch.mockImplementation(answer);
    const caller = new AbortController();
    const reason = new Error('caller went away');
    const settled = fetchWorks(
      SEARCH,
      createMockContext({ signal: caller.signal }),
      openDeadline(),
    ).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    caller.abort(reason);
    expect(await settled).toBe(reason);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('arxivIdsOf', () => {
  const ARXIV = { id: 'https://openalex.org/S4306400194', type: 'repository' };
  const HAL = { id: 'https://openalex.org/S4306402512', type: 'repository' };

  it.each<[name: string, work: OpenAlexWork, ids: string[]]>([
    [
      'its own ID first, then the other papers of its record',
      {
        ids: { arxiv: 'https://arxiv.org/abs/2205.08597' },
        locations: [
          { doi: 'https://doi.org/10.1007/jhep11(2021)055', source: { id: 'https://x/S1' } },
          { doi: 'https://doi.org/10.48550/arxiv.2104.14244', source: ARXIV },
          { doi: 'https://doi.org/10.48550/arxiv.2205.08597', source: ARXIV },
        ],
      },
      ['2205.08597', '2104.14244'],
    ],
    [
      'a location by its landing page when it has no DOI (W2105739999)',
      {
        ids: {},
        locations: [
          {
            doi: null,
            landing_page_url: 'http://arxiv.org/abs/1306.2557?context=stat',
            source: ARXIV,
          },
        ],
      },
      ['1306.2557'],
    ],
    [
      'a location by its PDF when nothing else names it, without the version',
      {
        locations: [
          {
            doi: 'https://doi.org/10.48550/arxiv.1306.2557v2',
            landing_page_url: 'http://arxiv.org/abs/xxxx.yyyyy',
            pdf_url: 'https://arxiv.org/pdf/hep-th/9711200v3.pdf',
            source: ARXIV,
          },
        ],
      },
      ['hep-th/9711200'],
    ],
    [
      'nothing from a page that names no paper (W2265830679)',
      {
        locations: [
          {
            landing_page_url: 'http://arxiv.org/PS_cache/hep-ph/pdf/9412/9412258v1.pdf',
            source: ARXIV,
          },
        ],
      },
      [],
    ],
    [
      'nothing from the location of another repository',
      {
        locations: [
          { pdf_url: 'https://arxiv.org/pdf/2403.04328', source: HAL },
          { landing_page_url: 'http://export.arxiv.org/pdf/1804.02086', source: null },
        ],
      },
      [],
    ],
    ['nothing from a work with no readable field', {}, []],
  ])('reads %s', (_name, work, ids) => {
    expect(arxivIdsOf(work)).toEqual(ids);
  });
});
