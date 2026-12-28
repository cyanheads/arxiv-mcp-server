/**
 * @fileoverview Tests for the server's env config: the three request timers —
 * `ARXIV_READ_TIMEOUT_MS` (the deadline each `arxiv_read_paper` call starts
 * from), `ARXIV_API_TIMEOUT_MS`, and `ARXIV_CONTENT_TIMEOUT_MS` — accept only a
 * value their timer can hold, and refuse any other at startup; the off switches
 * for accepted input forms default on and parse as strict booleans; the save
 * folder is absolute or under `~/`, and turns its tool on over stdio alone; the
 * OpenAlex key is one an HTTP header can carry, and no refusal repeats it; the
 * upstream base URLs are HTTP(S), and a user name and password in one leave it.
 * @module config/server-config.test
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { savePaperEnabled } from '@/config/import-time-switches.js';
import { getServerConfig, resetServerConfig } from '@/config/server-config.js';

/** The configuration error `getServerConfig` stops startup with. */
function configFailure(): McpError {
  try {
    getServerConfig();
  } catch (err) {
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
    return err as McpError;
  }
  throw new Error('expected the configuration to be refused');
}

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
      expect(configFailure().message).toContain(envVar);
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
    expect(configFailure().message).toContain(envVar);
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

describe('OPENALEX_API_KEY (#170)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it.each([
    ['abcDEF123456', 'abcDEF123456'],
    // Pasted with the line break or spaces around it.
    ['abcDEF123456\n', 'abcDEF123456'],
    [' \tabcDEF123456\r\n', 'abcDEF123456'],
    // Anything a header value can hold is OpenAlex's to judge.
    ['key with spaces', 'key with spaces'],
    ['key\twith a tab', 'key\twith a tab'],
    ['cl\u00e9', 'cl\u00e9'],
    ['"quoted"', '"quoted"'],
    // No key at all.
    ['', undefined],
    ['   ', undefined],
    ['\n', undefined],
    [`$${'{user_config.openalex_api_key}'}`, undefined],
  ])('reads %j as %j', (value, expected) => {
    vi.stubEnv('OPENALEX_API_KEY', value);
    const { openalexApiKey } = getServerConfig();
    expect(openalexApiKey).toBe(expected);
    if (expected !== undefined) {
      expect(() => new Headers({ authorization: `Bearer ${openalexApiKey}` })).not.toThrow();
    }
  });

  it.each([
    ['a line break', 'sekret1\nsekret2'],
    ['a carriage return', 'sekret1\r\nsekret2'],
    ['a control character', 'sekret1\u0001sekret2'],
    ['a DEL', 'sekret1\u007fsekret2'],
    ['a character past U+00FF', 'sekret1\u2019sekret2'],
    ['a zero-width space at its end', 'sekret1\u200b'],
    ['an emoji', 'sekret1\u{1f511}'],
  ])('refuses a key with %s, naming the variable and never the value', (_what, value) => {
    vi.stubEnv('OPENALEX_API_KEY', value);
    const failure = configFailure();
    expect(failure.message).toContain('OPENALEX_API_KEY');
    const shown = JSON.stringify([failure.message, failure.data, failure.stack, failure.cause]);
    expect(shown).not.toContain('sekret');
  });
});

describe.each([
  ['ARXIV_API_BASE_URL', 'apiBaseUrl', 'apiAuthorization', 'https://export.arxiv.org/api'],
  ['OPENALEX_API_BASE_URL', 'openalexBaseUrl', 'openalexAuthorization', 'https://api.openalex.org'],
  [
    'ARXIV_MIRROR_OAI_BASE_URL',
    'mirrorOaiBaseUrl',
    'mirrorOaiAuthorization',
    'https://oaipmh.arxiv.org/oai',
  ],
] as const)('%s', (envVar, field, authorization, fallback) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it.each([
    ['', fallback],
    [fallback, fallback],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://localhost:8080/api', 'http://localhost:8080/api'],
    ['http://[::1]:8080/api', 'http://[::1]:8080/api'],
    ['http://arxiv-stub:8080/api', 'http://arxiv-stub:8080/api'],
    ['HTTPS://proxy.example.org/arxiv/', 'HTTPS://proxy.example.org/arxiv/'],
  ])('reads %j as %j', (value, expected) => {
    vi.stubEnv(envVar, value);
    expect(getServerConfig()[field]).toBe(expected);
    expect(getServerConfig()[authorization]).toBeUndefined();
  });

  // The header is `Basic` and the base64 of the user name, a colon, and the password.
  it.each([
    ['http://op:secret@127.0.0.1:8080/api', 'http://127.0.0.1:8080/api', 'b3A6c2VjcmV0'],
    ['https://op:secret@proxy.example.org', 'https://proxy.example.org', 'b3A6c2VjcmV0'],
    ['https://op:secret@proxy.example.org/', 'https://proxy.example.org', 'b3A6c2VjcmV0'],
    // `s@c:ret/` escaped, `@` left bare, `\u00fc` in UTF-8, and a `%` that escapes nothing.
    ['http://op:s%40c:ret%2F@[::1]:8080/api', 'http://[::1]:8080/api', 'b3A6c0BjOnJldC8='],
    ['http://op:s@c@proxy/api', 'http://proxy/api', 'b3A6c0Bj'],
    ['http://\u00fc:p@proxy/api', 'http://proxy/api', 'w7w6cA=='],
    ['http://u:50%@proxy/api', 'http://proxy/api', 'dTo1MCU='],
    ['http://token@proxy/api', 'http://proxy/api', 'dG9rZW46'],
    ['http://:secret@proxy/api', 'http://proxy/api', 'OnNlY3JldA=='],
  ])('takes the user name and password out of %s', (value, expected, encoded) => {
    vi.stubEnv(envVar, value);
    const config = getServerConfig();
    expect(config[field]).toBe(expected);
    expect(config[authorization]).toBe(`Basic ${encoded}`);
  });

  it('never repeats a password in a refusal', () => {
    vi.stubEnv(envVar, 'ftp://op:sekret@proxy/api');
    const failure = configFailure();
    const shown = JSON.stringify([failure.message, failure.data, failure.stack, failure.cause]);
    expect(shown).not.toContain('sekret');
  });

  it.each(['export.arxiv.org/api', 'localhost:8080', 'ftp://export.arxiv.org', '/api', 'https://'])(
    'refuses %s with a configuration error naming the variable',
    (value) => {
      vi.stubEnv(envVar, value);
      expect(configFailure().message).toContain(envVar);
    },
  );
});
