/**
 * @fileoverview The input switches read at import, before `setup()` parses the config.
 * @module config/import-time-switches
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig, type ServerConfig } from '@/config/server-config.js';

/**
 * `ARXIV_OPTIONAL_QUERY` and `ARXIV_ACCEPT_BLANK_SORT`, for the search schema
 * and the `createApp()` options, and `ARXIV_SAVE_DIR`, for the tool it turns on,
 * all read before `setup()` runs. A malformed variable fails the config parse
 * here as well; the defaults stand in and the error is left to `setup()`, which
 * parses again, names the variable in its configuration banner, and stops
 * startup before any schema serves.
 */
export function importTimeSwitches(): Pick<
  ServerConfig,
  'acceptBlankSort' | 'optionalQuery' | 'saveDir'
> {
  try {
    return getServerConfig();
  } catch (err) {
    if (err instanceof McpError && err.code === JsonRpcErrorCode.ConfigurationError) {
      return { acceptBlankSort: true, optionalQuery: true };
    }
    throw err;
  }
}

/** An unknown transport reads as HTTP, and the framework stops startup on it. */
const TransportSchema = z.object({
  transport: z.enum(['stdio', 'http']).default('stdio').catch('http'),
});

/**
 * Whether `arxiv_save_paper` is listed: over stdio, with a folder set. A path on
 * a remote host is no use to the caller, so HTTP never lists it (#162).
 */
export function savePaperEnabled(): boolean {
  const { transport } = parseEnvConfig(TransportSchema, { transport: 'MCP_TRANSPORT_TYPE' });
  return transport === 'stdio' && importTimeSwitches().saveDir !== undefined;
}
