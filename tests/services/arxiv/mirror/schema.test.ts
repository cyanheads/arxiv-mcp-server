/**
 * @fileoverview Tests that `schema.sql`, the review copy of the mirror schema,
 * holds what its header claims: every statement a writer runs from `schema.ts`
 * to create a file, the PRAGMAs first, and nothing else, at the schema version
 * `schema.ts` records. Nothing executes `schema.sql`, so only this keeps it in
 * step with the module. Runs on both test lanes.
 * @module services/arxiv/mirror/schema.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MIRROR_FTS_STATEMENTS,
  MIRROR_PRAGMA_STATEMENTS,
  MIRROR_SCHEMA_STATEMENTS,
  MIRROR_SCHEMA_VERSION,
  MIRROR_V4_STATEMENTS,
  MIRROR_V5_STATEMENTS,
} from '@/services/arxiv/mirror/schema.js';

const SCHEMA_SQL = readFileSync(
  new URL('../../../../src/services/arxiv/mirror/schema.sql', import.meta.url),
  'utf8',
);

/** `sql` without its `--` comments, every run of whitespace one space. No statement holds `--`. */
const normalized = (sql: string): string =>
  sql
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** `sql` as `schema.sql` ends a statement: normalized, then `;`. */
const terminated = (sql: string): string => `${normalized(sql)};`;

/** The statements a writer runs to create a file: the PRAGMAs, then the schema transaction's. */
const CREATION = [
  ...MIRROR_PRAGMA_STATEMENTS,
  ...MIRROR_SCHEMA_STATEMENTS,
  ...MIRROR_V4_STATEMENTS,
  ...MIRROR_V5_STATEMENTS,
  ...MIRROR_FTS_STATEMENTS,
];

describe('schema.sql, the review copy of schema.ts', () => {
  const file = normalized(SCHEMA_SQL);

  it('holds every statement a writer runs to create a file, the FTS index’s included', () => {
    const absent = CREATION.filter((sql) => !file.includes(terminated(sql)));
    expect(absent.map((sql) => normalized(sql).slice(0, 120))).toEqual([]);
  });

  it('opens with the PRAGMAs and holds no statement schema.ts lacks', () => {
    expect(file.startsWith(MIRROR_PRAGMA_STATEMENTS.map(terminated).join(' '))).toBe(true);
    const rest = CREATION.reduce((left, sql) => left.replace(terminated(sql), ''), file);
    expect(rest.trim()).toBe('');
  });

  it('names the schema version schema.ts records', () => {
    expect(SCHEMA_SQL.split('\n', 1)[0]).toMatch(
      new RegExp(`^-- arxiv-mcp-server OAI-PMH mirror schema v${MIRROR_SCHEMA_VERSION} `),
    );
  });
});
