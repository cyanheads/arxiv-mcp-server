/**
 * @fileoverview Server-specific configuration for arXiv MCP server.
 * @module config/server-config
 */

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

/**
 * A request timeout in whole ms from 1 to 2^31 - 1, the range of the timer it
 * runs on: any other value would fail every request rather than bound it.
 * See issues #69, #74.
 */
const TimerMs = z.coerce.number().int().min(1).max(2_147_483_647);

/**
 * A folder as an absolute path, a leading `~/` read as the user's home. A
 * relative path would follow whatever directory the client started the server in.
 */
const FolderPath = z
  .string()
  .refine((path) => isAbsolute(path) || path.startsWith('~/'), {
    message: 'Must be an absolute path, or start with ~/',
  })
  .transform((path) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path));

const ServerConfigSchema = z.object({
  apiBaseUrl: z.string().default('https://export.arxiv.org/api'),
  requestDelayMs: z.coerce.number().default(3000),
  contentTimeoutMs: TimerMs.default(30000),
  apiTimeoutMs: TimerMs.default(15000),
  // Wall-clock budget (ms) for one call of any tool that looks papers up by ID
  // or asks OpenAlex: its lookup, every later request, retry, and wait between
  // them, and PDF text extraction. The default sits under the 60 s request
  // timeout of MCP SDK clients, leaving room for the work no signal stops (HTML
  // cleaning). See issues #69, #73, #139, #163.
  readTimeoutMs: TimerMs.default(50_000),

  // Folder arxiv_save_paper writes PDFs to, over stdio only; unset, the tool is
  // off (#162).
  saveDir: FolderPath.optional(),

  // OpenAlex, behind the full-text search, the citation lists, and published
  // versions. Works without a key, on a daily budget shared by everyone on the
  // address; a free key raises it (#163).
  openalexApiKey: z.string().optional(),
  openalexBaseUrl: z.string().default('https://api.openalex.org'),

  // OAI-PMH mirror (issue #12). All optional; mirror is disabled by default.
  mirrorEnabled: z.stringbool().default(false),
  mirrorPath: z.string().default('./data/arxiv-mirror.db'),
  mirrorRefreshCron: z.string().optional(),
  mirrorFallbackLive: z.stringbool().default(true),
  mirrorRecentDaysLive: z.coerce.number().min(0).default(2),
  mirrorOaiBaseUrl: z.string().default('https://oaipmh.arxiv.org/oai'),
  mirrorOaiRequestDelayMs: z.coerce.number().min(0).default(3000),
  // Wall-clock budget for one in-process refresh subprocess (ms). The child
  // stops starting pages once a worst-case page cycle no longer fits, exits
  // cleanly, and the next run resumes from its checkpoint; SIGTERM, then
  // SIGKILL, at the budget are only the backstop for a child that overruns.
  // Default 2h. See issues #22, #39.
  mirrorRefreshTimeoutMs: z.coerce.number().min(0).default(7_200_000),

  /**
   * Off switches for input forms the server accepts that earlier releases
   * rejected. Each defaults on; `false` restores the earlier, stricter
   * behavior.
   */
  // Fold category codes in another case to their taxonomy spelling (#118).
  normalizeCategoryCase: z.stringbool().default(true),
  // Accept arXiv DOIs and ar5iv URLs as paper IDs (#122).
  acceptDoiAndAr5ivIds: z.stringbool().default(true),
  // Serve an over-cap arxiv_search_papers max_results at the page cap (#120), and
  // the first 100 IDs of a longer arxiv_get_metadata paper_ids (#137), instead of
  // rejecting either.
  clampLimits: z.stringbool().default(true),
  // Let arxiv_search_papers run on its filters alone, with no query (#121).
  optionalQuery: z.stringbool().default(true),
  // An empty sort field selects its default (#126), and `""` in any other
  // optional input reads as unset (#134).
  acceptBlankSort: z.stringbool().default(true),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

/** Lazy-parsed server config from env vars. */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiBaseUrl: 'ARXIV_API_BASE_URL',
    requestDelayMs: 'ARXIV_REQUEST_DELAY_MS',
    contentTimeoutMs: 'ARXIV_CONTENT_TIMEOUT_MS',
    apiTimeoutMs: 'ARXIV_API_TIMEOUT_MS',
    readTimeoutMs: 'ARXIV_READ_TIMEOUT_MS',
    saveDir: 'ARXIV_SAVE_DIR',
    openalexApiKey: 'OPENALEX_API_KEY',
    openalexBaseUrl: 'OPENALEX_API_BASE_URL',
    mirrorEnabled: 'ARXIV_MIRROR_ENABLED',
    mirrorPath: 'ARXIV_MIRROR_PATH',
    mirrorRefreshCron: 'ARXIV_MIRROR_REFRESH_CRON',
    mirrorFallbackLive: 'ARXIV_MIRROR_FALLBACK_LIVE',
    mirrorRecentDaysLive: 'ARXIV_MIRROR_RECENT_DAYS_LIVE',
    mirrorOaiBaseUrl: 'ARXIV_MIRROR_OAI_BASE_URL',
    mirrorOaiRequestDelayMs: 'ARXIV_MIRROR_OAI_REQUEST_DELAY_MS',
    mirrorRefreshTimeoutMs: 'ARXIV_MIRROR_REFRESH_TIMEOUT_MS',
    normalizeCategoryCase: 'ARXIV_NORMALIZE_CATEGORY_CASE',
    acceptDoiAndAr5ivIds: 'ARXIV_ACCEPT_DOI_AND_AR5IV_IDS',
    clampLimits: 'ARXIV_CLAMP_LIMITS',
    optionalQuery: 'ARXIV_OPTIONAL_QUERY',
    acceptBlankSort: 'ARXIV_ACCEPT_BLANK_SORT',
  });
  return _config;
}

/** Reset the cached config — test-only. */
export function resetServerConfig(): void {
  _config = undefined;
}
