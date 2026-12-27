/**
 * @fileoverview Puts `AbortSignal.timeout` on a clock a test can move.
 * @module tests/helpers/fake-timeout-signals
 */

import { vi } from 'vitest';

/**
 * `AbortSignal.timeout` runs on a timer vitest cannot fake, so it is rebuilt on
 * `setTimeout`. Call after `vi.useFakeTimers`; `vi.restoreAllMocks` undoes it.
 */
export function fakeTimeoutSignals(): void {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      ms,
    );
    return controller.signal;
  });
}
