/**
 * @fileoverview One request to OpenAlex's `/works` list, its failures, and the arXiv IDs a work holds.
 * @module services/openalex/openalex-client
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { z } from '@cyanheads/mcp-ts-core';
import {
  type McpError,
  rateLimited,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  httpErrorFromResponse,
  type RequestContext,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { type CallDeadline, callSignal, requestSignal } from '@/services/arxiv/call-deadline.js';
import { normalizePaperId } from '@/services/arxiv/paper-id.js';
import type { OpenAlexFailureReason } from '@/services/arxiv/types.js';
import { stripVersion } from '@/services/arxiv/version-history.js';
import { USER_AGENT } from '@/services/user-agent.js';

/** OpenAlex's source ID for arXiv, as filters take it. */
export const ARXIV_SOURCE_ID = 'S4306400194';

/** Longest request URL OpenAlex reads, in bytes; it answers a longer one with a 400. */
const MAX_URL_BYTES = 8190;

/** The wait before the one retry when OpenAlex names none. */
const RETRY_DELAY_MS = 1000;

/**
 * A field of a work: `null` where OpenAlex holds no value, `undefined` where the
 * request left it out or its value has a type this server does not know. So one
 * odd field never fails the page it came on, and never reads as a stated `null`.
 */
const field = <T extends z.ZodType>(type: T) => type.nullish().catch(undefined);

const LocationSchema = z.object({
  doi: field(z.string()),
  is_published: field(z.boolean()),
  landing_page_url: field(z.string()),
  pdf_url: field(z.string()),
  raw_source_name: field(z.string()),
  source: field(
    z.object({
      display_name: field(z.string()),
      id: field(z.string()),
      type: field(z.string()),
    }),
  ),
});

export type OpenAlexLocation = z.infer<typeof LocationSchema>;

/** A work as this server's `select` lists ask for it. */
const WorkSchema = z.object({
  cited_by_count: field(z.int()),
  id: field(z.string()),
  ids: field(z.object({ arxiv: field(z.string()) })),
  /** Withdrawn, retracted, or removed by its authors, its host, or its publisher; arXiv can still serve it. */
  is_pulled: field(z.boolean()),
  is_retracted: field(z.boolean()),
  locations: field(z.array(LocationSchema.catch({}))),
  primary_location: field(LocationSchema),
  publication_year: field(z.int()),
  referenced_works_count: field(z.int()),
  title: field(z.string()),
});

export type OpenAlexWork = z.infer<typeof WorkSchema>;

/**
 * One page of `/works`. An answer without its count or its list is no page. A row
 * that is no work at all stays as an empty one, so `results` is as long as the
 * page OpenAlex sent.
 */
export const WorksPageSchema = z.object({
  meta: z.object({ count: z.int(), timed_out: z.boolean().nullish() }),
  results: z.array(WorkSchema.catch({})),
});

export type WorksPage = z.infer<typeof WorksPageSchema>;

/** The `/works` parameters a request sets; `corpus=all` is added to every one. */
export interface WorksRequest {
  filter: string;
  /** Keep pulled works in a list and in its count, which leave them out by default; a lookup by ID never does. */
  include_pulled?: true;
  page?: number;
  per_page?: number;
  'search.exact'?: string;
  select: string;
  sort?: string;
}

/** A failed attempt, and whether sending the same request again can get past it. */
interface FailedAttempt {
  failure: McpError;
  replay: boolean;
}

/** An OpenAlex error body, as far as it is read. */
const ErrorBodySchema = z.object({
  message: field(z.string()),
  reason: field(z.string()),
});

/**
 * Send one `GET /works` and read its page, on the call's deadline.
 *
 * An outage (a 5xx, a network error, a body cut short) and a rate limit get one
 * more try, after the `Retry-After` OpenAlex names; a wait longer than what is
 * left of the deadline fails at once instead. A spent budget, a rejected key, a
 * refused request, one too broad to finish, and one that hung get none.
 *
 * @throws `openalex_budget_spent`, `openalex_rate_limited`, `openalex_key_rejected`,
 *   `openalex_unavailable`, or `invalid_query` (a search OpenAlex refused, with
 *   its message, or one too long to send); a caller cancellation is rethrown as
 *   the caller's own reason, and a call out of time throws its deadline's `Timeout`.
 */
export async function fetchWorks(
  request: WorksRequest,
  ctx: Context,
  deadline: CallDeadline,
): Promise<WorksPage> {
  const url = worksUrl(request);
  const isSearch = request['search.exact'] !== undefined;
  let replay = false;
  try {
    return await withRetry(
      async () => {
        replay = false;
        const attempt = await requestWorks(url, isSearch, ctx, deadline);
        if (!('failure' in attempt)) return attempt;
        replay = attempt.replay && retryDelayMs(attempt.failure) < deadline.remainingMs();
        throw attempt.failure;
      },
      {
        operation: 'openalexWorks',
        context: ctx as unknown as RequestContext,
        signal: callSignal(ctx, deadline),
        isTransient: () => replay,
        maxRetries: 1,
        baseDelayMs: RETRY_DELAY_MS,
        maxDelayMs: deadline.remainingMs(),
        jitter: 0,
      },
    );
  } catch (err) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    // The wait before a retry ends with the deadline's own reason.
    throw err === deadline.signal.reason
      ? deadline.exceeded('it was waiting to ask OpenAlex again')
      : err;
  }
}

/** The arXiv papers a work holds, as canonical IDs with no version, the work's own first. */
export function arxivIdsOf(work: OpenAlexWork): string[] {
  const held = (work.locations ?? [])
    .filter((location) => location.source?.id === `https://openalex.org/${ARXIV_SOURCE_ID}`)
    .map(
      ({ doi, landing_page_url, pdf_url }) =>
        linkedPaperId(doi) ?? linkedPaperId(landing_page_url) ?? linkedPaperId(pdf_url),
    );
  const ids = [linkedPaperId(work.ids?.arxiv), ...held].filter((id) => id !== undefined);
  return [...new Set(ids)];
}

/** `text` of a work on one line, as a code span holds it, or `undefined` when nothing is left. */
export function oneLine(text: string | null | undefined): string | undefined {
  return text?.replace(/\s+/g, ' ').trim() || undefined;
}

/**
 * A title as two records of one paper share it: letters and digits alone, with
 * case, punctuation, accents, and markup off.
 */
export function foldTitle(title: string | null | undefined): string {
  return (title ?? '')
    .replace(/<\/?[a-z][^<>]*>/gi, '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The arXiv paper a DOI or URL links to, without a version, or `undefined` when it links to none. */
export function linkedPaperId(link: string | null | undefined): string | undefined {
  const id = link ? normalizePaperId(link) : undefined;
  return id && stripVersion(id);
}

/**
 * The URL of a `/works` request, every value percent-encoded: OpenAlex decodes a
 * filter before it reads the commas, colons, and pipes in it.
 */
function worksUrl(request: WorksRequest): string {
  const query = Object.entries({ ...request, corpus: 'all' })
    .filter(([, value]) => value !== undefined)
    // A lone surrogate, which a search can carry, has no percent-encoding.
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value).toWellFormed())}`)
    .join('&');
  const url = `${getServerConfig().openalexBaseUrl}/works?${query}`;
  if (url.length > MAX_URL_BYTES) {
    throw validationError(
      `The query is too long for OpenAlex: encoded, the request takes ${url.length} bytes and the limit is ${MAX_URL_BYTES}. Shorten the query; a character outside ASCII takes 6 to 12 bytes.`,
      { reason: 'invalid_query', urlBytes: url.length, maxUrlBytes: MAX_URL_BYTES },
    );
  }
  return url;
}

/** One attempt at `url`. A cancelled call and one out of time throw; any other failure is returned. */
async function requestWorks(
  url: string,
  isSearch: boolean,
  ctx: Context,
  deadline: CallDeadline,
): Promise<WorksPage | FailedAttempt> {
  const { apiTimeoutMs, openalexApiKey, openalexAuthorization } = getServerConfig();
  const authorization = openalexApiKey ? `Bearer ${openalexApiKey}` : openalexAuthorization;
  let response: Response;
  let body: string;
  try {
    response = await fetch(url, {
      signal: requestSignal(ctx, apiTimeoutMs, deadline),
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
        ...(authorization && { authorization }),
      },
    });
    // The request's timeout covers the body, which can stall after the headers.
    body = await response.text();
  } catch (err) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    if (deadline.signal.aborted) throw deadline.exceeded('the request to OpenAlex was still open');
    const hung = err instanceof Error && err.name === 'TimeoutError';
    return {
      failure: unavailable(
        hung
          ? `OpenAlex did not answer within ${apiTimeoutMs}ms`
          : 'The connection to OpenAlex failed',
        {},
        err,
      ),
      replay: !hung,
    };
  }

  const { status } = response;
  const answer = parseJson(body);
  if (!response.ok) {
    const { message, reason } = ErrorBodySchema.catch({}).parse(answer);
    const hasKey = Boolean(openalexApiKey);
    ctx.log.warning('OpenAlex answered with an error', {
      status,
      reason,
      openalexKeyConfigured: hasKey,
    });
    return refusal({
      status,
      reason,
      isSearch,
      hasKey,
      message,
      retryAfter: await readRetryAfter(response),
    });
  }
  const page = WorksPageSchema.safeParse(answer);
  if (page.success) return page.data;
  // JSON that does not parse, or no body at all, was cut short on its way here.
  const cutShort =
    answer === undefined &&
    (body.trim() === '' || (response.headers.get('content-type') ?? '').includes('json'));
  return {
    failure: unavailable(
      cutShort
        ? "OpenAlex's answer was cut short"
        : 'OpenAlex answered with something other than a page of works',
      { status },
      page.error,
    ),
    replay: cutShort,
  };
}

/** What an HTTP error from OpenAlex says, and what was asked of it. */
interface HttpRefusal {
  hasKey: boolean;
  isSearch: boolean;
  message: string | null | undefined;
  reason: string | null | undefined;
  retryAfter: number | undefined;
  status: number;
}

/**
 * The failure an HTTP error stands for, by its status and its body's `reason`:
 * OpenAlex says the wording of its messages can change. Its message on a 401 or a
 * 429 tells whoever reads it to register an API key, so only the one about a
 * refused search is passed on. A message names the wait OpenAlex asks for wherever
 * waiting can help, since `published_versions_failed` carries the message alone.
 */
function refusal(answer: HttpRefusal): FailedAttempt {
  const { hasKey, isSearch, message, reason, retryAfter, status } = answer;
  const data = { status, ...(retryAfter !== undefined && { retryAfter }) };
  const wait = retryAfter ? ` and asks for a wait of ${describeSeconds(retryAfter)}` : '';

  if (status === 429 && reason === 'daily_budget') {
    const resets =
      retryAfter === undefined ? 'resets once a day' : `resets in ${describeSeconds(retryAfter)}`;
    return {
      failure: rateLimited(
        hasKey
          ? `The daily OpenAlex budget of this server's API key is spent and ${resets}.`
          : `The daily OpenAlex budget of a server without an API key, shared by everyone on its network address, is spent and ${resets}. The operator of this server can set OPENALEX_API_KEY for a larger budget of its own.`,
        { ...data, reason: 'openalex_budget_spent' satisfies OpenAlexFailureReason },
      ),
      replay: false,
    };
  }
  if (status === 429) {
    return {
      failure: rateLimited(`OpenAlex is limiting this server's requests${wait}`, {
        ...data,
        reason: 'openalex_rate_limited' satisfies OpenAlexFailureReason,
      }),
      replay: true,
    };
  }
  // A 403 without a key refuses the server itself: there is no key to have rejected.
  if (status === 401 || (status === 403 && hasKey)) {
    return {
      failure: serviceUnavailable(
        hasKey
          ? `OpenAlex rejected the API key this server is set up with (HTTP ${status}). The operator of this server has to correct or activate OPENALEX_API_KEY.`
          : `OpenAlex wants an API key and this server has none (HTTP ${status}). The operator of this server has to set OPENALEX_API_KEY.`,
        { ...data, reason: 'openalex_key_rejected' satisfies OpenAlexFailureReason },
      ),
      replay: false,
    };
  }
  if (status === 400 && isSearch) {
    return {
      failure: validationError(
        message ? `OpenAlex refused the query: ${message}` : 'OpenAlex refused the query',
        { ...data, reason: 'invalid_query' },
      ),
      replay: false,
    };
  }
  if (status === 504 && reason === 'query_timeout') {
    return {
      failure: unavailable(
        `OpenAlex ran out of time on a ${isSearch ? 'query' : 'request'} too broad for it${wait}`,
        data,
      ),
      replay: false,
    };
  }
  return status >= 500
    ? {
        failure: unavailable(`OpenAlex is not answering (HTTP ${status})${wait}`, data),
        replay: true,
      }
    : {
        failure: unavailable(
          `OpenAlex refused this server's request (HTTP ${status})${wait}`,
          data,
        ),
        replay: false,
      };
}

function unavailable(message: string, data: Record<string, unknown>, cause?: unknown): McpError {
  return serviceUnavailable(
    message,
    { ...data, reason: 'openalex_unavailable' satisfies OpenAlexFailureReason },
    { cause },
  );
}

/** `text` as JSON, or `undefined` when it is none. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}

/**
 * The response's `Retry-After` in whole seconds, a part of one counted as one.
 * The framework reads the header's two standard forms, neither of which has a
 * fraction; OpenAlex counts in fractions elsewhere in the same answer.
 */
async function readRetryAfter(response: Response): Promise<number | undefined> {
  const header = response.headers.get('retry-after')?.trim() ?? '';
  if (/^\d*\.\d+$/.test(header)) return Math.ceil(Number(header));
  const { data } = await httpErrorFromResponse(response, { captureBody: false });
  return typeof data?.retryAfter === 'number' ? data.retryAfter : undefined;
}

/** How long the one retry of `failure` waits. */
function retryDelayMs(failure: McpError): number {
  const retryAfter = failure.data?.retryAfter;
  return typeof retryAfter === 'number' ? retryAfter * 1000 : RETRY_DELAY_MS;
}

/** `81969` → `22 h 47 min`; from one minute on it rounds up, so it never names a time too early. */
function describeSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours > 0 && `${hours} h`, minutes % 60 > 0 && `${minutes % 60} min`]
    .filter(Boolean)
    .join(' ');
}
