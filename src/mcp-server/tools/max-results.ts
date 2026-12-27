/**
 * @fileoverview The `max_results` input of every tool that pages through a list of papers.
 * @module mcp-server/tools/max-results
 */

import { z } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from '@/config/server-config.js';

/**
 * `max_results`: an integer from 1 up, 10 by default. With `ARXIV_CLAMP_LIMITS`
 * on (the default) it advertises no maximum and the handler serves a larger value
 * at `cap`; off, it advertises and enforces `maximum: cap`. `.int()` would
 * advertise and enforce `Number.MAX_SAFE_INTEGER`, so the integer test is a
 * `.check()` that `.meta()` advertises as `type: 'integer'`. The advertised
 * `maximum` and description are getters, read each time tools/list is emitted, by
 * which time `setup()` has parsed the config (#120).
 */
export function maxResultsSchema(cap: number, describe: (clamp: boolean) => string) {
  return z
    .number()
    .min(1)
    .check((payload) => {
      if (!Number.isInteger(payload.value)) {
        payload.issues.push({
          code: 'invalid_type',
          expected: 'int',
          format: 'safeint',
          input: payload.value,
        });
      } else if (!getServerConfig().clampLimits && payload.value > cap) {
        payload.issues.push({
          code: 'too_big',
          origin: 'number',
          maximum: cap,
          inclusive: true,
          input: payload.value,
        });
      }
    })
    .meta({
      type: 'integer',
      get maximum() {
        return getServerConfig().clampLimits ? undefined : cap;
      },
    })
    .default(10)
    .meta({
      get description() {
        return describe(getServerConfig().clampLimits);
      },
    });
}
