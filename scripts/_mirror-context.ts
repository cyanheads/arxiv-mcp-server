/**
 * @fileoverview Minimal Context-shaped helper for mirror scripts (init/refresh).
 * Scripts run outside the MCP request pipeline; they don't have a real Context.
 * This helper exposes the `log` + `signal` surface that the harvest runner
 * consumes, wired to console output and a SIGINT-driven AbortController, and
 * the exit every mirror script takes when another writer is migrating the file
 * or harvesting into it.
 * @module scripts/_mirror-context
 */

import { isWriterConflict } from '@/services/arxiv/mirror/index.js';

/**
 * Exit status of a mirror script that found another writer migrating the
 * mirror file (issue #71) or harvesting into it (issue #111) (sysexits
 * `EX_TEMPFAIL`): the run changed nothing, or, for a harvest another writer
 * took over, stopped before its next write, and the same command succeeds
 * once that writer finishes.
 */
export const EXIT_MIRROR_BUSY = 75;

/**
 * Exit with {@link EXIT_MIRROR_BUSY} and the store's explanation — which writer
 * holds the migration or the harvest, since when, and when its claim lapses —
 * when `err` says another writer owns the file's migration or harvest. Returns
 * for any other error.
 */
export function exitIfMirrorBusy(label: string, err: unknown): void {
  if (!isWriterConflict(err)) return;
  const outcome = err.data.reason === 'harvest_lease_lost' ? 'stopped' : 'did not run';
  console.error(`\n${label} ${outcome}: ${err.message}`);
  process.exit(EXIT_MIRROR_BUSY);
}

type LogLevel = 'debug' | 'info' | 'notice' | 'warning' | 'error';

function makeLogger(prefix: string) {
  const emit = (
    level: LogLevel,
    message: string,
    meta?: Readonly<Record<string, unknown>>,
  ): void => {
    const tag = `[${new Date().toISOString()}] ${level.toUpperCase()} ${prefix}`;
    const metaStr = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
    const line = `${tag} ${message}${metaStr}`;
    if (level === 'error') console.error(line);
    else if (level === 'warning') console.warn(line);
    else console.log(line);
  };
  return {
    debug: (m: string, meta?: Readonly<Record<string, unknown>>) => emit('debug', m, meta),
    info: (m: string, meta?: Readonly<Record<string, unknown>>) => emit('info', m, meta),
    notice: (m: string, meta?: Readonly<Record<string, unknown>>) => emit('notice', m, meta),
    warning: (m: string, meta?: Readonly<Record<string, unknown>>) => emit('warning', m, meta),
    error: (m: string, meta?: Readonly<Record<string, unknown>>) => emit('error', m, meta),
  };
}

/**
 * Build a minimal Context-shaped object for use by mirror scripts. Wires
 * Ctrl+C / SIGTERM to the returned `signal` so a long harvest can be
 * interrupted cleanly — the runner persists `harvest_state` before exiting.
 */
export function makeScriptContext(prefix: string): {
  log: ReturnType<typeof makeLogger>;
  signal: AbortSignal;
} {
  const controller = new AbortController();
  const onSignal = (sig: string) => () => {
    console.error(`\nReceived ${sig}; aborting harvest...`);
    controller.abort(new Error(`Aborted by ${sig}`));
  };
  process.once('SIGINT', onSignal('SIGINT'));
  process.once('SIGTERM', onSignal('SIGTERM'));
  return { log: makeLogger(prefix), signal: controller.signal };
}
