/**
 * @fileoverview One deadline for a whole tool call, and the signals its requests and waits end on.
 * @module services/arxiv/call-deadline
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { type McpError, timeout } from '@cyanheads/mcp-ts-core/errors';

/**
 * The time a call has for everything it chains: its lookup (the wait for the API
 * queue included), every later request, each retry, and the waits between them.
 * Per-request timeouts alone cannot bound a call that chains requests. Each one
 * and each wait carries `signal`, so the call settles once
 * `ARXIV_READ_TIMEOUT_MS` has passed, inside the request timeout of the client
 * waiting on it. See issues #69, #139.
 */
export interface CallDeadline {
  /** The `Timeout` the call fails with once `signal` has fired; `detail` says what was pending. */
  exceeded(detail: string): McpError;
  /** What is left of the call's time in milliseconds, 0 once it is up: a wait longer than this cannot finish. */
  remainingMs(): number;
  /** Aborts once the call's time is up. */
  readonly signal: AbortSignal;
}

/** Start a call's deadline; `call` and `data` are how its `Timeout` names the call. */
export function startDeadline(
  call: string,
  data: Record<string, unknown>,
  timeoutMs: number,
): CallDeadline {
  const signal = AbortSignal.timeout(timeoutMs);
  const endsAt = performance.now() + timeoutMs;
  return {
    signal,
    remainingMs: () => Math.max(0, endsAt - performance.now()),
    exceeded: (detail) =>
      timeout(
        `${call} timed out after ${timeoutMs}ms; ${detail}.`,
        { ...data, timeoutMs },
        { cause: signal.reason },
      ),
  };
}

/** The signal a call's waits end on: the caller's, joined by the call's deadline when it has one. */
export function callSignal(ctx: Context, deadline?: CallDeadline): AbortSignal {
  return deadline ? AbortSignal.any([ctx.signal, deadline.signal]) : ctx.signal;
}

/** One request's signal: the call's, plus the request's own timeout. */
export function requestSignal(
  ctx: Context,
  timeoutMs: number,
  deadline?: CallDeadline,
): AbortSignal {
  return AbortSignal.any([callSignal(ctx, deadline), AbortSignal.timeout(timeoutMs)]);
}
