/**
 * @fileoverview Tests for the server's env config: the three request timers —
 * `ARXIV_READ_TIMEOUT_MS` (the deadline each `arxiv_read_paper` call starts
 * from), `ARXIV_API_TIMEOUT_MS`, and `ARXIV_CONTENT_TIMEOUT_MS` — accept only a
 * value their timer can hold, and refuse any other at startup; the off switches
 * for accepted input forms default on and parse as strict booleans; the save
 * folder is absolute or under `~/`, and turns its tool on over stdio alone.
 * @module config/server-config.test
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { savePaperEnabled } from '@/config/import-time-switches.js';
import { getServerConfig, resetServerConfig } from '@/config/server-config.js';

describe.each([
  ['ARXIV_READ_TIMEOUT_MS', 'readTimeoutMs', 50_000],
  ['ARXIV_API_TIMEOUT_MS', 'apiTimeoutMs', 15_000],
  ['ARXIV_CONTENT_TIMEOUT_MS', 'contentTimeoutMs', 30_000],
] as const)('%s', (envVar, field, fallback) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it.each(['-5', '0', '25.5', '2147483648'])(
    'refuses %s with a configuration error naming the variable',
    (value) => {
      vi.stubEnv(envVar, value);
      let failure: unknown;
      try {
        getServerConfig();
      } catch (err) {
        failure = err;
      }
      expect(failure).toBeInstanceOf(McpError);
      expect((failure as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
      expect((failure as McpError).message).toContain(envVar);
    },
  );

  it.each([
    ['1', 1],
    [String(fallback), fallback],
    ['2147483647', 2_147_483_647],
  ])('accepts %s', (value, expected) => {
    vi.stubEnv(envVar, value);
    expect(getServerConfig()[field]).toBe(expected);
  });

  it(`defaults to ${fallback} when empty`, () => {
    vi.stubEnv(envVar, '');
    expect(getServerConfig()[field]).toBe(fallback);
  });
});

describe.each([
  ['ARXIV_NORMALIZE_CATEGORY_CASE', 'normalizeCategoryCase'],
  ['ARXIV_ACCEPT_DOI_AND_AR5IV_IDS', 'acceptDoiAndAr5ivIds'],
  ['ARXIV_CLAMP_LIMITS', 'clampLimits'],
  ['ARXIV_OPTIONAL_QUERY', 'optionalQuery'],
  ['ARXIV_ACCEPT_BLANK_SORT', 'acceptBlankSort'],
] as const)('%s', (envVar, field) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('defaults on when unset', () => {
    vi.stubEnv(envVar, undefined);
    expect(getServerConfig()[field]).toBe(true);
  });

  it.each([
    ['false', false],
    ['0', false],
    ['true', true],
  ])('reads %s as %s', (value, expected) => {
    vi.stubEnv(envVar, value);
    expect(getServerConfig()[field]).toBe(expected);
  });

  it('refuses a value that is not a boolean with a configuration error naming the variable', () => {
    vi.stubEnv(envVar, 'maybe');
    let failure: unknown;
    try {
      getServerConfig();
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(McpError);
    expect((failure as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect((failure as McpError).message).toContain(envVar);
  });
});

describe('ARXIV_SAVE_DIR', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it.each([
    ['/Users/reader/Papers', '/Users/reader/Papers'],
    ['~/Papers', join(homedir(), 'Papers')],
    ['', undefined],
    // An option a client left unsubstituted.
    [`$${'{user_config.save_dir}'}`, undefined],
  ])('reads %j as %j', (value, expected) => {
    vi.stubEnv('ARXIV_SAVE_DIR', value);
    expect(getServerConfig().saveDir).toBe(expected);
  });

  it.each(['Papers', './Papers', '~', '~reader/Papers'])(
    'refuses %s with a configuration error naming the variable, and leaves the tool off',
    (value) => {
      vi.stubEnv('MCP_TRANSPORT_TYPE', 'stdio');
      vi.stubEnv('ARXIV_SAVE_DIR', value);
      expect(savePaperEnabled()).toBe(false);
      expect(() => getServerConfig()).toThrow(/ARXIV_SAVE_DIR/);
    },
  );

  it.each([
    ['stdio', '/papers', true],
    [undefined, '/papers', true],
    ['stdio', undefined, false],
    ['http', '/papers', false],
    ['http', undefined, false],
    ['carrier-pigeon', '/papers', false],
  ])('over %s with the folder %s lists arxiv_save_paper: %s', (transport, saveDir, listed) => {
    vi.stubEnv('MCP_TRANSPORT_TYPE', transport);
    vi.stubEnv('ARXIV_SAVE_DIR', saveDir);
    expect(savePaperEnabled()).toBe(listed);
  });
});
