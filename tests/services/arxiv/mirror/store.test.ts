/**
 * @fileoverview Tests for the MirrorStore — schema migration, batch upsert
 * idempotency, FTS5 round-trip via `search()`, category filter matching,
 * harvest-state read/write, the server's query-only open (#55), and the
 * better-sqlite3 driver, which the last block runs under Node.
 * @module services/arxiv/mirror/store.test
 */

import { Database } from 'bun:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeSync,
} from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { categorySubtree } from '@/services/arxiv/categories.js';
import { parseListRecords } from '@/services/arxiv/mirror/harvester.js';
import { translateQuery } from '@/services/arxiv/mirror/query.js';
import { fromWireError, toWireError } from '@/services/arxiv/mirror/reader.js';
import {
  MIRROR_FTS_DROP_STATEMENTS,
  MIRROR_FTS_STATEMENTS,
  MIRROR_PAPER_ID_INDEX,
  MIRROR_PRAGMA_STATEMENTS,
  MIRROR_SCHEMA_STATEMENTS,
  MIRROR_SCHEMA_VERSION,
  MIRROR_V4_STATEMENTS,
  MIRROR_V5_STATEMENTS,
} from '@/services/arxiv/mirror/schema.js';
import {
  EXACT_TITLE_AUTHOR_CHARS,
  EXACT_TITLE_MATCHES,
  isDriverError,
  MIRROR_SEARCH_MATCH_CAP,
  MirrorStore,
  rawToRow,
} from '@/services/arxiv/mirror/store.js';
import type { ArxivRawRecord } from '@/services/arxiv/mirror/types.js';
import { shielded } from '../../../helpers/author-shield.js';
import { PRE_V7_FTS_STATEMENTS } from '../../../helpers/pre-v7-fts-statements.js';
import { V7_FTS_STATEMENTS } from '../../../helpers/v7-fts-statements.js';
import { V8_FTS_STATEMENTS } from '../../../helpers/v8-fts-statements.js';

/** What the author fold writes for `-` (U+E000, invisible), so a hyphenated name is one word (#106). */
const PUA_HYPHEN = String.fromCharCode(0xe000);

const mkRecord = (overrides: Partial<ArxivRawRecord> = {}): ArxivRawRecord => ({
  paper_id: '2401.00001',
  identifier: 'oai:arXiv.org:2401.00001',
  datestamp: '2024-01-22',
  title: 'Default title',
  authors: 'Default Author',
  abstract: 'Default abstract.',
  categories: 'cs.LG',
  versions: [{ version: 'v1', date: '2024-01-22T00:00:00Z' }],
  ...overrides,
});

/** The SQLite error code a driver error carries (`SQLITE_BUSY`, `SQLITE_READONLY`, …). */
function sqliteCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return;
}

/** Hold `path`'s write lock from a second connection in this process until `release()`. */
function holdWriteLock(path: string): { release: () => void } {
  const holder = new Database(path);
  holder.run('BEGIN IMMEDIATE');
  return {
    release: () => {
      holder.run('COMMIT');
      holder.close();
    },
  };
}

/**
 * How many of this process's file descriptors are open on `path`'s file. A
 * connection holds one for as long as SQLite keeps the file open, so a
 * connection that was closed but kept alive holds it still.
 */
function fdsOpenOn(path: string): number {
  const { dev, ino } = statSync(path);
  let open = 0;
  for (const entry of readdirSync('/dev/fd')) {
    try {
      const fd = fstatSync(Number(entry));
      if (fd.dev === dev && fd.ino === ino) open += 1;
    } catch {
      // The descriptor the listing itself used is closed by the time it is checked.
    }
  }
  return open;
}

/** Names of the schema objects of `type` that `path` holds, read on a separate connection. */
function schemaNames(path: string, type: 'table' | 'trigger'): string[] {
  const db = new Database(path, { readonly: true });
  const rows = db.query(`SELECT name FROM sqlite_master WHERE type = ?`).all(type) as {
    name: string;
  }[];
  db.close();
  return rows.map((r) => r.name).sort();
}
const tableNames = (path: string) => schemaNames(path, 'table');
const triggerNames = (path: string) => schemaNames(path, 'trigger');

/** The SQL of every statement `fn` prepares through `bun:sqlite`, in order. */
function preparedBy(fn: () => unknown): string[] {
  const prepared = vi.spyOn(Database.prototype, 'prepare');
  try {
    fn();
    return prepared.mock.calls.map(([sql]) => String(sql));
  } finally {
    prepared.mockRestore();
  }
}

/** Every statement `fn` runs through `bun:sqlite`, with the values bound to it, in order. */
function boundBy(fn: () => unknown): { params: unknown[]; sql: string }[] {
  const runs: { params: unknown[]; sql: string }[] = [];
  const prepare = Database.prototype.prepare;
  const prepared = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database,
    sql: string,
  ) {
    const statement = prepare.call(this, sql);
    for (const method of ['all', 'get', 'run'] as const) {
      const call = statement[method].bind(statement) as (...params: unknown[]) => unknown;
      Object.assign(statement, {
        [method]: (...params: unknown[]) => {
          runs.push({ params, sql });
          return call(...params);
        },
      });
    }
    return statement;
  } as typeof prepare);
  try {
    fn();
    return runs;
  } finally {
    prepared.mockRestore();
  }
}

/** `EXPLAIN QUERY PLAN` of `sql` against `path`, read on a separate connection. */
function planOf(path: string, sql: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(
      (r) => r.detail,
    );
  } finally {
    db.close();
  }
}

/** The page fetch: `papers` columns for rows already chosen, read by key. */
const isPageFetch = (sql: string) => /FROM papers\s+WHERE (papers\.rowid|id) IN \(/.test(sql);

/** The `CREATE TRIGGER` statement the schema defines for the FTS sync trigger `name`. */
function ftsTrigger(name: string): string {
  const create = MIRROR_FTS_STATEMENTS.find((sql) => sql.startsWith(`CREATE TRIGGER ${name} `));
  if (create === undefined) throw new Error(`MIRROR_FTS_STATEMENTS defines no trigger ${name}`);
  return create;
}

describe('MirrorStore', () => {
  let dir: string;
  let dbPath: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-mirror-test-'));
    dbPath = join(dir, 'mirror.db');
    store = await MirrorStore.open(dbPath);
  });

  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('starts with an empty papers table and pending harvest state', () => {
    expect(store.countPapers()).toBe(0);
    expect(store.readHarvestState().status).toBe('pending');
  });

  it('upserts records and indexes them in FTS5', () => {
    const records = [
      mkRecord({
        paper_id: '2401.10001',
        title: 'Transformers for protein folding',
        abstract: 'A novel architecture for predicting protein structure.',
        categories: 'cs.LG q-bio.BM',
      }),
      mkRecord({
        paper_id: '2401.10002',
        title: 'A study of cosmic microwave background',
        abstract: 'Observations from a new telescope array.',
        categories: 'astro-ph.CO',
      }),
    ];
    store.applyBatch(records, []);
    expect(store.countPapers()).toBe(2);

    const result = store.search({
      matchExpr: '"protein"',
      categoryGroups: [],
      limit: 10,
      offset: 0,
      sortBy: 'relevance',
      sortOrder: 'descending',
    });
    expect(result.total).toBe(1);
    expect(result.papers[0]?.id).toBe('2401.10001');
  });

  it('treats repeat upserts as idempotent (same id replaces in place)', () => {
    const r = mkRecord({ paper_id: '2401.20001' });
    store.applyBatch([r], []);
    store.applyBatch([{ ...r, title: 'Revised title' }], []);
    expect(store.countPapers()).toBe(1);
    const [row] = store.getPapersByIds(['2401.20001']);
    expect(row?.title).toBe('Revised title');
  });

  it('removes tombstoned papers from the index', () => {
    store.applyBatch([mkRecord({ paper_id: '9912.30001' })], []);
    expect(store.countPapers()).toBe(1);
    store.applyBatch([], [{ paper_id: '9912.30001' }]);
    expect(store.countPapers()).toBe(0);
    expect(store.getPapersByIds(['9912.30001'])).toEqual([]);
  });

  // Issue #37 — comment and journal_ref joined the FTS index in schema v3, so
  // the documented co: / jr: prefixes have a column to route at.
  describe('comment and journal_ref in the FTS index (#37)', () => {
    const seedAnnotated = () =>
      store.applyBatch(
        [
          mkRecord({
            paper_id: 'annotated',
            title: 'A paper with publication metadata',
            comments: 'Accepted at ICML 2021, 12 pages',
            journal_ref: 'Nature Physics 17 (2021) 123',
          }),
          mkRecord({ paper_id: 'bare', title: 'A paper with no publication metadata' }),
        ],
        [],
      );

    const idsFor = (matchExpr: string): string[] =>
      store
        .search({ matchExpr, limit: 10, offset: 0, sortBy: 'relevance', sortOrder: 'descending' })
        .papers.map((p) => p.id);

    it('matches a comment term through the comment column', () => {
      seedAnnotated();
      expect(idsFor('comment:"ICML"')).toEqual(['annotated']);
      expect(idsFor('comment:"12 pages"')).toEqual(['annotated']);
    });

    it('matches a journal reference through the journal_ref column', () => {
      seedAnnotated();
      expect(idsFor('journal_ref:"Nature"')).toEqual(['annotated']);
    });

    it('keeps the columns distinct rather than pooling every field', () => {
      seedAnnotated();
      expect(idsFor('comment:"Nature"')).toEqual([]);
      expect(idsFor('journal_ref:"ICML"')).toEqual([]);
    });

    it('reaches the new columns from an unqualified term, as arXiv does', () => {
      seedAnnotated();
      expect(idsFor('"ICML"')).toEqual(['annotated']);
    });

    it('leaves the columns empty for a paper with no comment or journal ref', () => {
      seedAnnotated();
      // No match, and no error — a NULL column is indexed as empty text.
      expect(idsFor('comment:"anything"')).toEqual([]);
    });

    // The sync triggers enumerate their columns, so a trigger that missed the
    // two new ones would leave the index frozen at the first-inserted values.
    it('keeps the index in sync when a comment changes', () => {
      seedAnnotated();
      store.applyBatch(
        [
          mkRecord({
            paper_id: 'annotated',
            title: 'A paper with publication metadata',
            comments: 'Withdrawn by the authors',
            journal_ref: 'Nature Physics 17 (2021) 123',
          }),
        ],
        [],
      );
      expect(idsFor('comment:"ICML"')).toEqual([]);
      expect(idsFor('comment:"Withdrawn"')).toEqual(['annotated']);
      expect(idsFor('journal_ref:"Nature"')).toEqual(['annotated']);
    });

    it('drops the indexed comment when the paper is tombstoned', () => {
      seedAnnotated();
      store.applyBatch([], [{ paper_id: 'annotated' }]);
      expect(idsFor('comment:"ICML"')).toEqual([]);
      expect(idsFor('journal_ref:"Nature"')).toEqual([]);
    });
  });

  // Issue #36 — a `cat:` operand in the query text and the `category` parameter
  // are independent filters that the live path AND-s together. Merging them into
  // one OR-ed set would make the same inputs widen the result set here.
  describe('category groups are AND-ed (#36)', () => {
    beforeEach(() => {
      store.applyBatch(
        [
          mkRecord({ paper_id: 'both', categories: 'cs.LG stat.ML' }),
          mkRecord({ paper_id: 'lg-only', categories: 'cs.LG' }),
          mkRecord({ paper_id: 'ml-only', categories: 'stat.ML' }),
        ],
        [],
      );
    });

    const search = (categoryGroups: string[][]) =>
      store
        .search({
          categoryGroups,
          limit: 10,
          offset: 0,
          sortBy: 'updated',
          sortOrder: 'descending',
        })
        .papers.map((p) => p.id)
        .sort();

    it('intersects two groups instead of unioning them', () => {
      expect(search([['cs.LG'], ['stat.ML']])).toEqual(['both']);
    });

    it('still ORs codes within one group', () => {
      expect(search([['cs.LG', 'stat.ML']])).toEqual(['both', 'lg-only', 'ml-only']);
    });

    it('counts the intersection, not the union', () => {
      const result = store.search({
        categoryGroups: [['cs.LG'], ['stat.ML']],
        limit: 10,
        offset: 0,
        sortBy: 'updated',
        sortOrder: 'descending',
      });
      expect(result.total).toBe(1);
    });

    it('returns nothing when the groups cannot both be satisfied', () => {
      expect(search([['cs.LG'], ['astro-ph.CO']])).toEqual([]);
    });

    it('ignores an empty group rather than filtering everything out', () => {
      expect(search([['cs.LG'], []])).toEqual(['both', 'lg-only']);
    });
  });

  it('matches category filters against primary or secondary tokens', () => {
    store.applyBatch(
      [
        mkRecord({ paper_id: '1', categories: 'cs.LG stat.ML' }),
        mkRecord({ paper_id: '2', categories: 'stat.ML cs.LG' }),
        mkRecord({ paper_id: '3', categories: 'physics.flu-dyn' }),
      ],
      [],
    );
    const result = store.search({
      categoryGroups: [['stat.ML']],
      limit: 10,
      offset: 0,
      sortBy: 'updated',
      sortOrder: 'descending',
    });
    expect(result.total).toBe(2);
    expect(result.papers.map((p) => p.id).sort()).toEqual(['1', '2']);
  });

  // Issue #27 — `published` bounds. The category-browse fast path pages straight
  // off the junction index and never touches the generic WHERE clause, so a date
  // window has to force the generic path or the filter silently does nothing.
  describe('published date bounds', () => {
    beforeEach(() => {
      store.applyBatch(
        [
          mkRecord({
            paper_id: 'early',
            categories: 'cs.LG',
            versions: [{ version: 'v1', date: '2024-03-09T23:59:59Z' }],
          }),
          mkRecord({
            paper_id: 'inside',
            categories: 'cs.LG',
            versions: [{ version: 'v1', date: '2024-03-10T12:00:00Z' }],
          }),
          mkRecord({
            paper_id: 'late',
            categories: 'cs.LG',
            versions: [{ version: 'v1', date: '2024-03-11T00:00:01Z' }],
          }),
        ],
        [],
      );
    });

    const search = (extra: Record<string, unknown>) =>
      store.search({
        limit: 10,
        offset: 0,
        sortBy: 'published',
        sortOrder: 'ascending',
        ...extra,
      });

    it('bounds rows inclusively on both ends', () => {
      const result = search({
        publishedFrom: '2024-03-10T00:00:00.000Z',
        publishedTo: '2024-03-11T00:00:00.000Z',
      });
      expect(result.total).toBe(1);
      expect(result.papers.map((p) => p.id)).toEqual(['inside']);
    });

    it('applies each bound on its own', () => {
      expect(search({ publishedFrom: '2024-03-10T00:00:00.000Z' }).total).toBe(2);
      expect(search({ publishedTo: '2024-03-10T00:00:00.000Z' }).total).toBe(1);
    });

    it('applies the window on the single-category browse shape', () => {
      // Same shape that would otherwise take the junction-index fast path:
      // one category, no FTS term, non-published sort.
      const result = store.search({
        categoryGroups: [['cs.LG']],
        publishedFrom: '2024-03-10T00:00:00.000Z',
        publishedTo: '2024-03-11T00:00:00.000Z',
        limit: 10,
        offset: 0,
        sortBy: 'updated',
        sortOrder: 'descending',
      });
      expect(result.total).toBe(1);
      expect(result.papers.map((p) => p.id)).toEqual(['inside']);
    });

    it('applies the window alongside an FTS term', () => {
      const result = store.search({
        matchExpr: '"Default"',
        publishedFrom: '2024-03-10T00:00:00.000Z',
        publishedTo: '2024-03-11T00:00:00.000Z',
        limit: 10,
        offset: 0,
        sortBy: 'published',
        sortOrder: 'ascending',
      });
      expect(result.papers.map((p) => p.id)).toEqual(['inside']);
    });
  });

  it('persists harvest state across writes', () => {
    store.writeHarvestState({
      status: 'in_progress',
      started_at: '2026-05-21T00:00:00Z',
      last_datestamp: '2024-01-22',
      resumption_token: 'tok',
    });
    const state = store.readHarvestState();
    expect(state.status).toBe('in_progress');
    expect(state.last_datestamp).toBe('2024-01-22');
    expect(state.resumption_token).toBe('tok');
  });

  it('preserves the completion marker across an in-progress refresh write (#21)', () => {
    // A completed cold harvest sets the durable markers.
    store.writeHarvestState({
      status: 'complete',
      started_at: '2024-02-21T00:00:00Z',
      completed_at: '2024-02-21T01:00:00Z',
      last_datestamp: '2024-02-20',
      total_records: 3_000_000,
    });
    // A subsequent refresh flips status to in_progress and omits the markers —
    // they must survive so readiness (which keys off completed_at) holds and the
    // mirror keeps serving the existing dataset throughout the refresh.
    store.writeHarvestState({
      status: 'in_progress',
      started_at: '2024-02-22T00:00:00Z',
      last_datestamp: '2024-02-21',
      resumption_token: 'tok',
    });
    const state = store.readHarvestState();
    expect(state.status).toBe('in_progress');
    expect(state.completed_at).toBe('2024-02-21T01:00:00Z');
    expect(state.total_records).toBe(3_000_000);
    expect(state.last_datestamp).toBe('2024-02-21');
  });

  it('preserves the completion marker across a failed refresh write (#21)', () => {
    store.writeHarvestState({
      status: 'complete',
      completed_at: '2024-02-21T01:00:00Z',
      total_records: 3_000_000,
    });
    store.writeHarvestState({
      status: 'error',
      started_at: '2024-02-22T00:00:00Z',
      error_message: 'OAI ListRecords HTTP 503',
    });
    const state = store.readHarvestState();
    expect(state.status).toBe('error');
    expect(state.error_message).toBe('OAI ListRecords HTTP 503');
    expect(state.completed_at).toBe('2024-02-21T01:00:00Z');
    expect(state.total_records).toBe(3_000_000);
  });

  it('advances the completion marker when a later harvest completes (#21)', () => {
    store.writeHarvestState({
      status: 'complete',
      completed_at: '2024-02-21T01:00:00Z',
      total_records: 3_000_000,
    });
    store.writeHarvestState({
      status: 'complete',
      completed_at: '2024-02-22T01:00:00Z',
      total_records: 3_000_100,
    });
    const state = store.readHarvestState();
    expect(state.completed_at).toBe('2024-02-22T01:00:00Z');
    expect(state.total_records).toBe(3_000_100);
  });

  it('passes PRAGMA integrity checks on a freshly migrated database', () => {
    const result = store.integrityCheck();
    expect(result.ok).toBe(true);
    expect(result.results.length).toBeGreaterThan(0);
  });

  it('runs PRAGMA integrity_check alone: quick_check is a subset of it that reads the FTS index again', () => {
    expect(preparedBy(() => store.integrityCheck())).toEqual(['PRAGMA integrity_check']);
    expect(store.integrityCheck()).toEqual({ ok: true, results: ['integrity_check: ok'] });
  });

  // Issue #108 — FTS5's rank-1 'integrity-check' is the one check that compares
  // the external-content index with the rows it indexes; PRAGMA integrity_check
  // reaches the index only through FTS5's index-only check.
  describe('the FTS index against the rows it indexes (#108)', () => {
    const runOnFile = (...statements: string[]) => {
      const db = new Database(dbPath);
      for (const sql of statements) db.run(sql);
      db.close();
    };
    /** `write` made while the sync trigger `name` is dropped, which is then recreated as the schema defines it. */
    const withoutTrigger = (name: string, write: () => void) => {
      runOnFile(`DROP TRIGGER ${name}`);
      write();
      runOnFile(ftsTrigger(name));
    };
    const seed = () =>
      store.applyBatch(
        [
          mkRecord({ paper_id: '2401.00001', title: 'Protein folding' }),
          mkRecord({ paper_id: '2401.00002', title: 'Cosmic background' }),
          mkRecord({ paper_id: '2401.00003', title: 'Graph coloring' }),
        ],
        [],
      );
    const DRIFT = [
      {
        label: 'an index entry whose rowid papers lacks',
        damage: () =>
          runOnFile(
            `INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref) VALUES (999, 'stray', 'stray', 'stray', 'stray', 'stray')`,
          ),
      },
      {
        label: 'a papers row with no index entry',
        damage: () =>
          withoutTrigger('papers_ai', () =>
            store.applyBatch([mkRecord({ paper_id: '2401.00004', title: 'Unindexed' })], []),
          ),
      },
      {
        label: 'an index entry whose tokens differ from its row',
        damage: () =>
          withoutTrigger('papers_au', () =>
            store.applyBatch([mkRecord({ paper_id: '2401.00002', title: 'Rewritten title' })], []),
          ),
      },
    ];
    /** The rewind the schema-object check gives for a broken part of the FTS index. */
    const ftsRewind = () =>
      store.checkSchemaObjects().find((o) => o.name === 'papers_fts')?.restore;

    it.each(DRIFT)(
      'leaves $label unseen by every schema object and by PRAGMA integrity_check',
      ({ damage }) => {
        seed();
        damage();
        expect(store.checkSchemaObjects().filter((o) => o.status !== 'ok')).toEqual([]);
        expect(store.integrityCheck().ok).toBe(true);
      },
    );

    it('reports a new file, and one written through inserts, a rewrite, and a tombstone, as matching', () => {
      expect(store.checkFtsContent()).toEqual({ status: 'ok' });
      seed();
      expect(store.checkFtsContent()).toEqual({ status: 'ok' });
      store.applyBatch(
        [mkRecord({ paper_id: '2401.00002', title: 'Rewritten title', authors: 'J. Tworzydło' })],
        [],
      );
      expect(store.checkFtsContent()).toEqual({ status: 'ok' });
      store.applyBatch([], [{ paper_id: '2401.00003' }]);
      expect(store.checkFtsContent()).toEqual({ status: 'ok' });
    });

    it.each(DRIFT)(
      'reports $label as differing, with the FTS rewind, which makes the next writer open rebuild the index',
      async ({ damage }) => {
        seed();
        damage();
        // The version before v9's rebuild, the last migration that rebuilds the index.
        const rewind = ['UPDATE schema_version SET version = 8'];
        expect(ftsRewind()).toEqual(rewind);
        expect(store.checkFtsContent()).toEqual({ status: 'differs', restore: rewind });

        runOnFile(...rewind);
        store.close();
        const writes = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        try {
          store = await MirrorStore.open(dbPath);
        } finally {
          writes.mockRestore();
        }
        expect(store.schemaVersion().current).toBe(MIRROR_SCHEMA_VERSION);
        expect(store.checkFtsContent()).toEqual({ status: 'ok' });
      },
    );

    it('throws a driver error that is not drift: the INSERT a query-only connection refuses with SQLITE_READONLY', async () => {
      const opened = await MirrorStore.openReader(dbPath);
      if (opened.status !== 'open') throw new Error(`expected an open store, got ${opened.status}`);
      try {
        expect(sqliteCode(() => opened.store.checkFtsContent())).toBe('SQLITE_READONLY');
      } finally {
        opened.store.close();
      }
      expect(store.checkFtsContent()).toEqual({ status: 'ok' });
    });

    it('throws the driver’s SQLITE_CORRUPT for a damaged papers page, which a rebuild cannot repair, and never reports it as drift', async () => {
      seed();
      store.applyBatch(
        [mkRecord({ paper_id: '2401.00005', doi: '10.108/damaged-page-marker' })],
        [],
      );
      store.close();
      // The 8-byte b-tree header of the papers page holding the marker row, overwritten.
      const raw = new Database(dbPath);
      raw.run('PRAGMA wal_checkpoint(TRUNCATE)');
      const { page_size: pageSize } = raw.query('PRAGMA page_size').get() as { page_size: number };
      const page =
        Math.floor(readFileSync(dbPath).indexOf('10.108/damaged-page-marker') / pageSize) + 1;
      const owner = raw.query('SELECT name FROM dbstat WHERE pageno = ?').get(page) as {
        name: string;
      } | null;
      raw.close();
      expect(owner?.name).toBe('papers');
      const fd = openSync(dbPath, 'r+');
      writeSync(fd, Buffer.alloc(8, 0xff), 0, 8, (page - 1) * pageSize);
      closeSync(fd);
      store = await MirrorStore.open(dbPath);

      const thrown = (() => {
        try {
          return { returned: store.checkFtsContent() };
        } catch (err) {
          return err;
        }
      })();
      expect(thrown).toMatchObject({ code: 'SQLITE_CORRUPT' });
      expect(isDriverError(thrown)).toBe(true);
    });
  });

  // `mirror:verify` checks each index, the fill trigger, and each part of the
  // FTS index the schema defines against the schema module: a file can record
  // its version and still lack one, and no open recreates it.
  describe('schema objects', () => {
    const SCHEMA_OBJECTS = [
      'index paper_categories_cat_published_idx',
      'index paper_categories_cat_updated_idx',
      'index papers_published_idx',
      'index papers_updated_idx',
      'index papers_revised_early_idx',
      'index paper_categories_paper_id_idx',
      'trigger paper_categories_published_fill',
      'view papers_fts_source',
      'table papers_fts',
      'trigger papers_ai',
      'trigger papers_ad',
      'trigger papers_au',
    ];
    const statuses = () =>
      store.checkSchemaObjects().map((o) => `${o.type} ${o.name}: ${o.status}`);
    const allOk = SCHEMA_OBJECTS.map((object) => `${object}: ok`);
    const runOnFile = (...statements: string[]) => {
      const db = new Database(dbPath);
      for (const sql of statements) db.run(sql);
      db.close();
    };

    it('finds each one as the schema defines it in a new file', () => {
      expect(statuses()).toEqual(allOk);
    });

    it('reports a dropped and a redefined object, no open rebuilds them, and their restore statements do', async () => {
      runOnFile(
        'DROP INDEX papers_updated_idx',
        'DROP INDEX paper_categories_cat_published_idx',
        'CREATE INDEX paper_categories_cat_published_idx ON paper_categories(category, paper_id, published)',
        'DROP TRIGGER paper_categories_published_fill',
        'CREATE TRIGGER paper_categories_published_fill AFTER INSERT ON paper_categories BEGIN SELECT 1; END',
        // The definition the harvest runner built before v5 (#50).
        'DROP INDEX paper_categories_paper_id_idx',
        'CREATE INDEX paper_categories_paper_id_idx ON paper_categories(paper_id)',
      );
      const damaged = [
        'index paper_categories_cat_published_idx: differs',
        'index paper_categories_cat_updated_idx: ok',
        'index papers_published_idx: ok',
        'index papers_updated_idx: missing',
        'index papers_revised_early_idx: ok',
        'index paper_categories_paper_id_idx: differs',
        'trigger paper_categories_published_fill: differs',
        'view papers_fts_source: ok',
        'table papers_fts: ok',
        'trigger papers_ai: ok',
        'trigger papers_ad: ok',
        'trigger papers_au: ok',
      ];
      expect(statuses()).toEqual(damaged);

      store.close();
      store = await MirrorStore.open(dbPath);
      expect(statuses()).toEqual(damaged);

      runOnFile(...store.checkSchemaObjects().flatMap((o) => (o.status === 'ok' ? [] : o.restore)));
      expect(statuses()).toEqual(allOk);
    });

    it('takes a definition that differs from the schema only in spacing or IF NOT EXISTS as the same', () => {
      runOnFile(
        'DROP INDEX papers_published_idx',
        'CREATE INDEX IF NOT EXISTS papers_published_idx\n    ON papers(published,   updated)',
      );
      expect(statuses()).toEqual(allOk);
    });
  });

  // The junction's (paper_id, category) index: the write path's lookups by
  // paper_id (#50) and a term-less search's probe into each other group (#85).
  // The schema owns it from v5, so a new file holds it from its first commit.
  describe('paper_id index', () => {
    it('is in a new file from its first commit, as the schema defines it', () => {
      const db = new Database(dbPath, { readonly: true });
      const stored = db
        .query(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
        .get('paper_categories_paper_id_idx') as { sql: string } | null;
      const columns = (
        db.query(`PRAGMA index_info(paper_categories_paper_id_idx)`).all() as { name: string }[]
      ).map((c) => c.name);
      db.close();

      expect(columns).toEqual(['paper_id', 'category']);
      expect(stored?.sql).toBe(MIRROR_PAPER_ID_INDEX[1]);
      expect(MIRROR_V5_STATEMENTS).toEqual(MIRROR_PAPER_ID_INDEX);
      expect(store.schemaVersion().current).toBe(MIRROR_SCHEMA_VERSION);
    });

    it('keeps record rewrites and tombstone cascades exact', () => {
      store.applyBatch([mkRecord({ paper_id: 'x', categories: 'cs.LG stat.ML' })], []);
      store.applyBatch([mkRecord({ paper_id: 'x', categories: 'math.AP' })], []);
      const count = (cat: string) =>
        store.search({
          categoryGroups: [[cat]],
          limit: 10,
          offset: 0,
          sortBy: 'updated',
          sortOrder: 'descending',
        }).total;
      expect([count('cs.LG'), count('stat.ML'), count('math.AP')]).toEqual([0, 0, 1]);

      store.applyBatch([], [{ paper_id: 'x' }]);
      expect(count('math.AP')).toBe(0);
    });
  });

  // Issue #64 — the mirror's SQL runs one statement at a time on both drivers,
  // so a failure stops the run and surfaces instead of being skipped.
  describe('statement execution (#64)', () => {
    it('holds one statement per entry, so no statement hides behind another', () => {
      // bun:sqlite's prepare compiles a string's first statement and drops the
      // rest silently; its text is what the statement reports back.
      const db = new Database(':memory:');
      for (const sql of [
        ...MIRROR_PRAGMA_STATEMENTS,
        ...MIRROR_SCHEMA_STATEMENTS,
        ...MIRROR_V4_STATEMENTS,
        ...MIRROR_V5_STATEMENTS,
        ...MIRROR_FTS_DROP_STATEMENTS,
        ...MIRROR_FTS_STATEMENTS,
      ]) {
        const stmt = db.prepare(sql);
        expect(stmt.toString().trim()).toBe(sql.trim());
        stmt.run();
        stmt.finalize();
      }
      db.close();
    });

    it('stops at the first schema statement that fails as it runs, and runs none after it', async () => {
      // A table holding the name of an FTS5 shadow table makes the index's
      // CREATE VIRTUAL TABLE fail when it runs, not when it compiles.
      const brokenPath = join(dir, 'broken.db');
      const raw = new Database(brokenPath);
      raw.run('CREATE TABLE papers_fts_data (id INTEGER PRIMARY KEY, block BLOB)');
      raw.close();

      // A new file runs these, in order, in its schema transaction.
      const creation = [
        ...MIRROR_SCHEMA_STATEMENTS,
        ...MIRROR_V4_STATEMENTS,
        ...MIRROR_V5_STATEMENTS,
        ...MIRROR_FTS_STATEMENTS,
      ];
      const prepared = vi.spyOn(Database.prototype, 'prepare');
      const failure = await MirrorStore.open(brokenPath).catch((err: unknown) => err);
      const ran = prepared.mock.calls
        .map(([sql]) => String(sql))
        .filter((sql) => creation.includes(sql));
      prepared.mockRestore();

      expect(failure).toBeInstanceOf(McpError);
      expect(String((failure as McpError).cause)).toMatch(/papers_fts_data/);
      // Nothing after the index ran: no sync triggers.
      const failedAt = creation.indexOf(MIRROR_FTS_STATEMENTS[1] as string);
      expect(ran).toEqual(creation.slice(0, failedAt + 1));
      // …and the schema runs in one transaction (#71), so what ran before it is
      // rolled back too: the file holds only what it held before the open.
      expect(tableNames(brokenPath)).toEqual(['papers_fts_data']);
      expect(triggerNames(brokenPath)).toEqual([]);
    });

    it('releases the file when the open fails', async () => {
      const brokenPath = join(dir, 'not-a-database.db');
      await writeFile(brokenPath, 'x'.repeat(4096));
      // The count sees a connection that holds the file.
      const live = new Database(brokenPath);
      expect(fdsOpenOn(brokenPath)).toBe(1);
      live.close();

      await expect(MirrorStore.open(brokenPath)).rejects.toMatchObject({
        code: JsonRpcErrorCode.DatabaseError,
      });

      expect(fdsOpenOn(brokenPath)).toBe(0);
    });
  });

  // Issue #49 — a search with an FTS term is driven from the FTS index: the
  // count and the page read only the matching rows, and relevance is BM25.
  describe('FTS-driven search (#49)', () => {
    const WORDS = ['protein', 'folding', 'galaxy', 'neural', 'quantum', 'graph', 'learning'];
    const AUTHORS = ['Alice Smith', 'Bob Jones', 'Carol Adams', 'Dan Smith'];
    const CATS = ['cs.LG', 'cs.AI', 'stat.ML', 'astro-ph.CO', 'math.AP', 'hep-th'];
    const pick = <T>(list: readonly T[], i: number): T => list[i % list.length] as T;

    /** 60 records whose fields, categories, and dates vary independently. */
    const seedVaried = () =>
      store.applyBatch(
        Array.from({ length: 60 }, (_, i) =>
          mkRecord({
            paper_id: `2001.${String(i).padStart(5, '0')}`,
            title: `${pick(WORDS, i)} ${pick(WORDS, i * 3 + 1)} study`,
            authors: `${pick(AUTHORS, i)}, ${pick(AUTHORS, i + 2)}`,
            abstract: `We examine ${pick(WORDS, i * 5 + 2)} with a neural network and ${pick(WORDS, i + 4)}.`,
            categories: `${pick(CATS, i)} ${pick(CATS, i * 7 + 3)}`,
            ...(i % 4 === 0 && { comments: 'Accepted at ICML, 9 pages' }),
            ...(i % 5 === 0 && { journal_ref: 'Nature Physics 17 (2021)' }),
            versions: [
              { version: 'v1', date: new Date(Date.UTC(2020, 0, 1 + i * 23)).toISOString() },
              {
                version: 'v2',
                date: new Date(Date.UTC(2024, 0, 1 + ((i * 37) % 60))).toISOString(),
              },
            ],
          }),
        ),
        [],
      );

    /** Real arXiv-syntax query shapes, run through the production translator. */
    const SHAPES: { category?: string; from?: string; q: string; to?: string }[] = [
      { q: 'ti:protein' },
      { q: 'au:smith' },
      { q: 'abs:"neural network"' },
      { q: 'co:accepted' },
      { q: 'jr:nature' },
      { q: 'all:quantum' },
      { q: 'protein AND folding' },
      { q: 'protein OR galaxy' },
      { q: 'learning ANDNOT graph' },
      { q: '(protein OR galaxy) AND cat:cs.LG' },
      { q: 'all:study AND cat:cs', category: 'math' },
      { q: 'graph', category: 'astro-ph' },
      { q: 'all:study', from: '2021-01-01T00:00:00.000Z', to: '2022-12-31T00:00:00.000Z' },
      { q: 'neural AND submittedDate:[202001010000 TO 202106300000]' },
      { q: 'au:smith OR co:icml', category: 'cs.AI', from: '2020-06-01T00:00:00.000Z' },
    ];

    const resolve = (shape: (typeof SHAPES)[number]) => {
      const t = translateQuery(shape.q);
      if (t.route === 'live') throw new Error(`${shape.q} routes live (${t.reason})`);
      const categoryGroups = [
        ...t.categoryGroups,
        shape.category ? categorySubtree(shape.category) : [],
      ].filter((g) => g.length > 0);
      const from = shape.from ?? t.published.from;
      const to = shape.to ?? t.published.to;
      return {
        matchExpr: t.matchExpr as string,
        categoryGroups,
        ...(from !== undefined && { publishedFrom: from }),
        ...(to !== undefined && { publishedTo: to }),
      };
    };

    /** The rowid-IN filter `store.search` ran before #49, kept as the reference. */
    async function legacyIds(filters: ReturnType<typeof resolve>): Promise<string[]> {
      const { Database } = await import('bun:sqlite');
      const db = new Database(dbPath, { readonly: true });
      const where = ['papers.rowid IN (SELECT rowid FROM papers_fts WHERE papers_fts MATCH ?)'];
      const params: string[] = [filters.matchExpr];
      for (const group of filters.categoryGroups) {
        where.push(
          `papers.id IN (SELECT paper_id FROM paper_categories WHERE category IN (${group.map(() => '?').join(', ')}))`,
        );
        params.push(...group);
      }
      if (filters.publishedFrom !== undefined) {
        where.push('papers.published >= ?');
        params.push(filters.publishedFrom);
      }
      if (filters.publishedTo !== undefined) {
        where.push('papers.published <= ?');
        params.push(filters.publishedTo);
      }
      const rows = db
        .prepare(`SELECT papers.id AS id FROM papers WHERE ${where.join(' AND ')}`)
        .all(...params) as { id: string }[];
      db.close();
      return rows.map((r) => r.id).sort();
    }

    it.each(SHAPES.map((s) => [s.q + (s.category ? ` [category ${s.category}]` : ''), s] as const))(
      'matches the same set and count as the rowid-IN form for %s',
      async (_label, shape) => {
        seedVaried();
        const filters = resolve(shape);
        const expected = await legacyIds(filters);
        expect(expected.length).toBeGreaterThan(0);
        for (const sortBy of ['relevance', 'published', 'updated'] as const) {
          const result = store.search({
            ...filters,
            limit: 1_000,
            offset: 0,
            sortBy,
            sortOrder: 'descending',
          });
          expect(result.total).toBe(expected.length);
          expect(result.papers.map((p) => p.id).sort()).toEqual(expected);
        }
      },
    );

    // The unfiltered shape counts from the index alone; the filtered one counts
    // inside its page query, and past the end has no page row to count from.
    const PAGED = [
      { label: 'unfiltered', shape: { q: 'all:study' }, total: 60 },
      {
        label: 'category- and date-filtered',
        shape: { q: 'all:study', category: 'cs', from: '2020-06-01T00:00:00.000Z' },
        total: 35,
      },
    ];
    it.each(
      PAGED.flatMap((p) =>
        (['relevance', 'published', 'updated'] as const).map(
          (sortBy) => [p.label, sortBy, p] as const,
        ),
      ),
    )(
      'pages a %s %s-sorted result without gaps or repeats, and past the end returns nothing',
      async (_label, sortBy, { shape, total }) => {
        seedVaried();
        const filters = resolve(shape);
        const run = (limit: number, offset: number) =>
          store.search({ ...filters, limit, offset, sortBy, sortOrder: 'ascending' });
        const full = run(1_000, 0);
        expect(full.total).toBe(total);
        expect(full.papers.map((p) => p.id).sort()).toEqual(await legacyIds(filters));

        const walked: string[] = [];
        for (let offset = 0; ; offset += 7) {
          const page = run(7, offset);
          expect(page.total).toBe(total);
          if (page.papers.length === 0) break;
          walked.push(...page.papers.map((p) => p.id));
        }
        expect(walked).toEqual(full.papers.map((p) => p.id));

        expect(run(7, total)).toEqual({ papers: [], total, totalIsLowerBound: false });
        expect(run(7, total + 50)).toEqual({ papers: [], total, totalIsLowerBound: false });
      },
    );

    it('returns an exact zero for a term nothing matches', () => {
      seedVaried();
      expect(
        store.search({
          matchExpr: '"nonexistentterm"',
          limit: 10,
          offset: 0,
          sortBy: 'relevance',
          sortOrder: 'descending',
        }),
      ).toEqual({ papers: [], total: 0, totalIsLowerBound: false });
    });

    it('orders relevance pages by BM25 score, best first, not by insertion order', async () => {
      const filler = Array.from({ length: 40 }, (_, i) => `filler${i}`).join(' ');
      store.applyBatch(
        [
          mkRecord({ paper_id: 'weak', title: 'Survey', abstract: `${filler} quantum ${filler}` }),
          mkRecord({ paper_id: 'strong', title: 'Quantum', abstract: 'quantum quantum computing' }),
          mkRecord({ paper_id: 'medium', title: 'Notes', abstract: 'quantum notes on things' }),
          mkRecord({ paper_id: 'unrelated', title: 'Galaxy', abstract: 'galaxy survey' }),
        ],
        [],
      );
      const { Database } = await import('bun:sqlite');
      const db = new Database(dbPath, { readonly: true });
      const scored = db
        .prepare(
          `SELECT papers.id AS id, bm25(papers_fts) AS score
           FROM papers_fts JOIN papers ON papers.rowid = papers_fts.rowid
           WHERE papers_fts MATCH ? ORDER BY score`,
        )
        .all('"quantum"') as { id: string; score: number }[];
      db.close();

      // The reference ranking really is BM25: negative, ascending, and not the
      // order the rows were written in.
      expect(scored.every((r) => r.score < 0)).toBe(true);
      expect(scored.map((r) => r.score)).toEqual(
        [...scored.map((r) => r.score)].sort((a, b) => a - b),
      );
      expect(scored.map((r) => r.id)).not.toEqual(['weak', 'strong', 'medium']);

      const result = store.search({
        matchExpr: '"quantum"',
        limit: 10,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      });
      expect(result.papers.map((p) => p.id)).toEqual(scored.map((r) => r.id));
      expect(result.total).toBe(3);
    });

    it('orders a category- and date-filtered relevance page by BM25 too', () => {
      const filler = Array.from({ length: 40 }, (_, i) => `filler${i}`).join(' ');
      store.applyBatch(
        [
          mkRecord({ paper_id: 'weak', title: 'Survey', abstract: `${filler} quantum ${filler}` }),
          mkRecord({ paper_id: 'strong', title: 'Quantum', abstract: 'quantum quantum computing' }),
          mkRecord({ paper_id: 'medium', title: 'Notes', abstract: 'quantum notes on things' }),
          mkRecord({
            paper_id: 'other-category',
            title: 'Quantum',
            abstract: 'quantum quantum quantum',
            categories: 'hep-th',
          }),
        ],
        [],
      );

      const result = store.search({
        matchExpr: '"quantum"',
        categoryGroups: [['cs.LG']],
        publishedFrom: '2024-01-01T00:00:00.000Z',
        limit: 10,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      });

      expect(result.total).toBe(3);
      expect(result.papers.map((p) => p.id)).toEqual(['strong', 'medium', 'weak']);
    });

    // Issue #123 — BM25 normalizes by the token count of the whole FTS row, so a
    // long abstract or author list sinks a title that is exactly the phrase.
    // Under relevance, a match whose title is made of the query's matched
    // instances ranks first; every other match keeps its BM25 place.
    describe('an exact title first under relevance (#123)', () => {
      /** Words no query here matches, so they lengthen a row and nothing else. */
      const filler = (n: number, tag = 'pad') =>
        Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ');
      const longRow = (padding: number) => ({
        authors: Array.from({ length: 12 }, (_, i) => `First${i} Last${i}`).join(', '),
        abstract: filler(padding),
      });

      /**
       * Each exact title (one per query, punctuation aside) carries a longer row
       * than every longer title holding its phrase, so BM25 alone ranks it below
       * them all. The longer titles fit under each query's bound, so the key
       * tests them and turns them down.
       */
      const RECORDS: ArxivRawRecord[] = [
        mkRecord({ paper_id: 'aiayn', title: 'Attention Is All You Need', ...longRow(200) }),
        mkRecord({
          paper_id: 'aiayn-hep',
          title: 'Attention is all you need',
          categories: 'hep-th',
          ...longRow(150),
        }),
        mkRecord({ paper_id: 'aiayn-why', title: 'Why Attention Is All You Need' }),
        mkRecord({
          paper_id: 'aiayn-graphs',
          title: 'Attention Is All You Need for Graphs',
          abstract: filler(6, 'w'),
        }),
        mkRecord({
          paper_id: 'aiayn-speech',
          title: 'Attention Is All You Need in Speech Separation',
          abstract: filler(2, 'w'),
        }),
        mkRecord({
          paper_id: 'gan-period',
          title: 'Generative Adversarial Networks.',
          ...longRow(200),
        }),
        mkRecord({
          paper_id: 'gan-quoted',
          title: '“Generative Adversarial Networks”',
          ...longRow(180),
        }),
        mkRecord({
          paper_id: 'gan-conditional',
          title: 'Conditional Generative Adversarial Networks',
          abstract: filler(4, 'w'),
        }),
        mkRecord({
          paper_id: 'gan-synthesis',
          title: 'Generative Adversarial Networks for Image Synthesis',
        }),
        mkRecord({
          paper_id: 'bert',
          title: 'BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding',
          ...longRow(200),
        }),
        mkRecord({
          paper_id: 'bert-revisited',
          title:
            'Revisiting BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding at Scale',
          abstract: filler(3, 'w'),
        }),
      ];

      /** Seeded as listed or reversed: a fixture already in the expected order hides a selection fault. */
      const ORDERS = [
        ['as listed', (records: ArxivRawRecord[]) => records],
        ['reversed', (records: ArxivRawRecord[]) => [...records].reverse()],
      ] as const;

      /** The relevance search the translator asks of the store for `q`, bound included. */
      const relevance = (q: string) => {
        const t = translateQuery(q);
        if (t.route === 'live') throw new Error(`${q} routes live (${t.reason})`);
        return {
          matchExpr: t.matchExpr as string,
          ...(t.titleLengthBound !== undefined && { titleLengthBound: t.titleLengthBound }),
          limit: 100,
          offset: 0,
          sortBy: 'relevance' as const,
          sortOrder: 'descending' as const,
        };
      };

      /** The match set in `order`, rowid breaking ties, read on its own connection: BM25 by default, as before #123. */
      const ranked = (matchExpr: string, order = 'papers_fts.rank'): string[] => {
        const db = new Database(dbPath, { readonly: true });
        try {
          return (
            db
              .prepare(
                `SELECT papers.id AS id FROM papers_fts CROSS JOIN papers ON papers.rowid = papers_fts.rowid
                 WHERE papers_fts MATCH ? ORDER BY ${order}, papers.rowid`,
              )
              .all(matchExpr) as { id: string }[]
          ).map((r) => r.id);
        } finally {
          db.close();
        }
      };

      const ids = (page: { papers: { id: string }[] }) => page.papers.map((p) => p.id);

      const CASES: [query: string, exact: string[]][] = [
        ['ti:"attention is all you need"', ['aiayn-hep', 'aiayn']],
        ['"attention is all you need"', ['aiayn-hep', 'aiayn']],
        ['all:"attention is all you need"', ['aiayn-hep', 'aiayn']],
        // A trailing period, and curly quotes around the whole title.
        ['ti:"generative adversarial networks"', ['gan-quoted', 'gan-period']],
        // A colon and a hyphen inside the phrase instance.
        [
          'ti:"BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding"',
          ['bert'],
        ],
      ];

      it.each(CASES)(
        'BM25 alone, column weights or not, ranks the exact titles for %s last',
        (query, exact) => {
          store.applyBatch(RECORDS, []);
          const { matchExpr } = relevance(query);
          const bm25 = ranked(matchExpr);
          expect(bm25.length).toBeGreaterThan(exact.length);
          expect(bm25.slice(-exact.length)).toEqual(exact);
          // Weights scale a column's instance counts, never the whole-row length
          // BM25 divides by, so no weighting lifts a title that hits once.
          for (const weights of ['10, 1, 1, 1, 1', '100, 1, 1, 1, 1', '1, 0, 0, 0, 0']) {
            expect(ranked(matchExpr, `bm25(papers_fts, ${weights})`), weights).toEqual(bm25);
          }
          // Without a bound, the store keeps that order.
          const { titleLengthBound: _, ...unbounded } = relevance(query);
          expect(ids(store.search(unbounded))).toEqual(bm25);
        },
      );

      it.each(
        ORDERS.flatMap(([label, arrange]) =>
          CASES.map(([query, exact]) => [query, label, exact, arrange] as const),
        ),
      )(
        'ranks the exact titles for %s first, the rest in BM25 order (seeded %s)',
        (query, _label, exact, arrange) => {
          store.applyBatch(arrange(RECORDS), []);
          const search = relevance(query);
          const bm25 = ranked(search.matchExpr);
          const page = store.search(search);
          expect(ids(page).slice(0, exact.length)).toEqual(exact);
          expect(ids(page)).toEqual([...exact, ...bm25.filter((id) => !exact.includes(id))]);
          expect(page.total).toBe(bm25.length);
        },
      );

      it('ranks the exact title first in the filtered statement too, and pages it without gaps', () => {
        store.applyBatch(RECORDS, []);
        const search = {
          ...relevance('ti:"attention is all you need"'),
          categoryGroups: [['cs.LG']],
          publishedFrom: '2024-01-01T00:00:00.000Z',
        };
        // The hep-th exact title is filtered out; the cs.LG one leads what is left.
        const bm25 = ranked(search.matchExpr).filter((id) => id !== 'aiayn-hep');
        const full = store.search(search);
        expect(ids(full)).toEqual(['aiayn', ...bm25.filter((id) => id !== 'aiayn')]);
        expect(full.total).toBe(4);

        for (const unfiltered of [false, true]) {
          const base = unfiltered ? relevance('ti:"attention is all you need"') : search;
          const whole = ids(store.search(base));
          const walked: string[] = [];
          for (let offset = 0; ; offset += 2) {
            const page = store.search({ ...base, limit: 2, offset });
            expect(page.total).toBe(whole.length);
            if (page.papers.length === 0) break;
            walked.push(...ids(page));
          }
          expect(walked, `unfiltered: ${unfiltered}`).toEqual(whole);
          expect(store.search({ ...base, offset: whole.length + 3 })).toEqual({
            papers: [],
            total: whole.length,
            totalIsLowerBound: false,
          });
        }
      });

      it('tests a title of exactly the bound and no longer', () => {
        store.applyBatch(
          [
            mkRecord({ paper_id: 'at-bound', title: 'Zeta....', ...longRow(200) }),
            mkRecord({ paper_id: 'past-bound', title: 'Zeta.....', ...longRow(180) }),
            mkRecord({ paper_id: 'longer', title: 'Zeta functions of graphs' }),
            mkRecord({ paper_id: 'other', title: 'Zeta values', abstract: filler(5, 'w') }),
          ],
          [],
        );
        const search = relevance('ti:zeta');
        expect(search.titleLengthBound).toBe(8);
        const bm25 = ranked(search.matchExpr);
        expect(bm25.slice(-2)).toEqual(['past-bound', 'at-bound']);
        expect(ids(store.search(search))).toEqual(['at-bound', 'longer', 'other', 'past-bound']);
      });

      it.each(ORDERS)(
        'keeps BM25 order where no title is exact, short titles under the bound included (seeded %s)',
        (_label, arrange) => {
          // Each fits the bound (8) and opens or closes on the term, never both.
          const nearMisses = [
            ['opens', 'Zeta Fun'],
            ['closes', 'Our Zeta'],
            ['inside', 'A Zeta B'],
            ['hyphen', 'Zeta-ish'],
          ] as const;
          store.applyBatch(
            arrange([
              ...nearMisses.map(([paper_id, title], i) =>
                mkRecord({ paper_id, title, abstract: filler(40 * i + 1, 'w') }),
              ),
              mkRecord({ paper_id: 'long-title', title: 'Zeta functions of graphs' }),
              mkRecord({ paper_id: 'abstract-only', title: 'Values', abstract: 'zeta' }),
            ]),
            [],
          );
          expect(nearMisses.every(([, title]) => title.length === 8)).toBe(true);
          const search = relevance('ti:zeta OR abs:zeta');
          expect(search.titleLengthBound).toBe(8);
          const bm25 = ranked(search.matchExpr);
          expect(bm25).toHaveLength(6);
          expect(ids(store.search(search))).toEqual(bm25);
          expect(ids(store.search({ ...search, categoryGroups: [['cs.LG']] })), 'filtered').toEqual(
            bm25,
          );
        },
      );

      it.each(
        SHAPES.map((s) => [s.q + (s.category ? ` [category ${s.category}]` : ''), s] as const),
      )('answers %s in the order it gave before, with the translator’s bound', (_label, shape) => {
        seedVaried();
        const filters = resolve(shape);
        const t = translateQuery(shape.q);
        if (t.route === 'live') throw new Error(`${shape.q} routes live`);
        const run = (bound: { titleLengthBound?: number }) =>
          store.search({
            ...filters,
            ...bound,
            limit: 1_000,
            offset: 0,
            sortBy: 'relevance',
            sortOrder: 'descending',
          });
        const before = run({});
        expect(before.total).toBeGreaterThan(0);
        expect(
          run(t.titleLengthBound === undefined ? {} : { titleLengthBound: t.titleLengthBound }),
        ).toEqual(before);
      });

      it('applies the bound under relevance only', () => {
        store.applyBatch(
          RECORDS.map((r, i) => ({
            ...r,
            versions: [
              { version: 'v1', date: new Date(Date.UTC(2020, 0, 1 + i * 17)).toISOString() },
            ],
          })),
          [],
        );
        const search = relevance('ti:"attention is all you need"');
        const { titleLengthBound: _, ...unbounded } = search;
        for (const sortBy of ['published', 'updated'] as const) {
          for (const categoryGroups of [[], [['cs.LG']]]) {
            const statements = preparedBy(() =>
              expect(ids(store.search({ ...search, categoryGroups, sortBy }))).toEqual(
                ids(store.search({ ...unbounded, categoryGroups, sortBy })),
              ),
            );
            expect(statements.join('\n'), sortBy).not.toMatch(/highlight\(/);
          }
        }
        // Under relevance the bound is what turns the key on.
        expect(preparedBy(() => store.search(search)).join('\n')).toMatch(/highlight\(/);
        expect(preparedBy(() => store.search(unbounded)).join('\n')).not.toMatch(/highlight\(/);
      });

      it('leaves the probe and the count as they were, and keeps the page FTS-driven', () => {
        store.applyBatch(RECORDS, []);
        const search = relevance('ti:"attention is all you need"');
        expect(search.titleLengthBound).toBe(50);

        const unfiltered = boundBy(() => {
          store.matchReachesCap(search.matchExpr);
          store.search(search);
        });
        // The probe and the count read as they did; the key's limits are read beside them.
        const sqls = unfiltered.map((s) => s.sql);
        expect(sqls[0]).toBe(
          'SELECT COUNT(*) AS n FROM (SELECT 1 FROM papers_fts WHERE papers_fts MATCH ? LIMIT ?)',
        );
        expect(sqls).toContain('SELECT COUNT(*) AS n FROM papers_fts WHERE papers_fts MATCH ?');
        // The translator's bound reaches the page statement.
        const page = unfiltered.find((s) => /highlight\(/.test(s.sql));
        expect(page?.params).toEqual(expect.arrayContaining([50, search.matchExpr]));

        const filtered = boundBy(() =>
          store.search({ ...search, categoryGroups: [['cs.LG']], offset: 50 }),
        );
        const read = unfiltered.slice(1).filter((s) => !isPageFetch(s.sql));
        for (const { sql } of [...read, ...filtered]) {
          expect(sql).not.toMatch(/rowid IN \(/);
          if (isPageFetch(sql) || /^SELECT COUNT\(\*\) AS n FROM papers_fts/.test(sql)) continue;
          const plan = planOf(dbPath, sql).join('\n');
          // The FTS index is the outer loop; `papers` is read by rowid per match, never scanned.
          expect(plan, sql).toMatch(
            /SCAN papers_fts VIRTUAL TABLE[\s\S]*SEARCH papers USING INTEGER PRIMARY KEY/,
          );
          expect(plan, sql).not.toMatch(/SCAN papers(?!_fts)/);
        }
        // Past the end the page holds no row to carry the count: the count alone, as before.
        expect(filtered.map((s) => s.sql)).toContain(
          "SELECT COUNT(*) AS n FROM papers_fts CROSS JOIN papers ON papers.rowid = papers_fts.rowid WHERE papers_fts MATCH ? AND (instr(' ' || papers.categories || ' ', ' ' || ? || ' ') > 0)",
        );
      });

      it('returns an exact zero for a term nothing matches', () => {
        store.applyBatch(RECORDS, []);
        for (const categoryGroups of [[], [['cs.LG']]]) {
          expect(
            store.search({ ...relevance('ti:"nothing matches this"'), categoryGroups }),
          ).toEqual({ papers: [], total: 0, totalIsLowerBound: false });
        }
      });

      /**
       * The key reads each title it tests through the content view, which folds
       * the paper's author list, so a search applies it only while the query's
       * text matches few enough papers and the tested titles' author lists are
       * short enough in all. Past either limit the page is BM25's alone.
       */
      describe('within the limits that bound its cost', () => {
        const AIAYN = 'ti:"attention is all you need"';
        const EXACT = ['aiayn-hep', 'aiayn'];
        /** RECORDS' phrase matches in category cs.LG: `aiayn-hep` is hep-th. */
        const CS_LG = ['aiayn', 'aiayn-why', 'aiayn-graphs', 'aiayn-speech'];
        const highlights = (fn: () => unknown) => /highlight\(/.test(preparedBy(fn).join('\n'));
        /** BM25 order of the phrase's matches, read on its own connection, kept to `keep`. */
        const bm25Of = (keep: (id: string) => boolean = () => true) =>
          ranked(relevance(AIAYN).matchExpr).filter(keep);

        /** The match limit clears #123's widest example: `ti:"generative adversarial networks"` matches 2,224 papers on arXiv, which stems as the mirror does. */
        it('pins both limits', () => {
          expect(EXACT_TITLE_MATCHES).toBe(3_000);
          expect(EXACT_TITLE_AUTHOR_CHARS).toBe(200_000);
        });

        it.each(ORDERS)(
          'ranks the exact title first at the match limit, filters aside, and BM25 alone one past it (seeded %s)',
          (_label, arrange) => {
            /** Short rows whose titles hold the phrase and fit the bound, so the key tests and turns each down. */
            const parts = (from: number, count: number) =>
              Array.from({ length: count }, (_, i) =>
                mkRecord({
                  paper_id: `part-${from + i}`,
                  title: `Attention Is All You Need, Part ${from + i}`,
                  categories: 'math.CO',
                }),
              );
            const unfiltered = relevance(AIAYN);
            const filtered = { ...unfiltered, categoryGroups: [['cs.LG']] };
            store.applyBatch(arrange([...RECORDS, ...parts(0, EXACT_TITLE_MATCHES - 5)]), []);

            const atLimit = bm25Of();
            expect(atLimit).toHaveLength(EXACT_TITLE_MATCHES);
            expect(atLimit.slice(-2)).toEqual(EXACT);
            const page = store.search(unfiltered);
            expect(ids(page)).toEqual(
              [...EXACT, ...atLimit.filter((id) => !EXACT.includes(id))].slice(0, 100),
            );
            expect(page.total).toBe(EXACT_TITLE_MATCHES);
            expect(ids(store.search(filtered))).toEqual([
              'aiayn',
              ...bm25Of((id) => CS_LG.includes(id) && id !== 'aiayn'),
            ]);
            expect(highlights(() => store.search(unfiltered))).toBe(true);
            expect(highlights(() => store.search(filtered))).toBe(true);

            // One more match, outside the filter: both statements page BM25 alone.
            store.applyBatch(parts(EXACT_TITLE_MATCHES, 1), []);
            const pastLimit = bm25Of();
            expect(pastLimit).toHaveLength(EXACT_TITLE_MATCHES + 1);
            const past = store.search(unfiltered);
            expect(ids(past)).toEqual(pastLimit.slice(0, 100));
            expect(past.total).toBe(EXACT_TITLE_MATCHES + 1);
            const pastFiltered = store.search(filtered);
            expect(ids(pastFiltered)).toEqual(bm25Of((id) => CS_LG.includes(id)));
            expect(ids(pastFiltered).at(-1)).toBe('aiayn');
            expect(pastFiltered.total).toBe(CS_LG.length);
            expect(highlights(() => store.search(unfiltered))).toBe(false);
            expect(highlights(() => store.search(filtered))).toBe(false);
          },
        );

        it.each(ORDERS)(
          'ranks the exact title first while the tested titles hold the author budget, and BM25 alone one character past it (seeded %s)',
          (_label, arrange) => {
            /**
             * An ASCII author list of exactly `length` characters that the store
             * keeps as written: single spaces, no edge whitespace.
             */
            const authorsOf = (length: number) => {
              let names = '';
              for (let i = 0; names.length < length; i++)
                names += `${names ? ', ' : ''}Member${i} Collab`;
              return `${names.slice(0, length - 1)}x`;
            };
            /** The stored author characters of `paperIds`, read on its own connection. */
            const storedAuthors = (paperIds: readonly string[]) => {
              const db = new Database(dbPath, { readonly: true });
              try {
                return (
                  db
                    .prepare(
                      `SELECT SUM(length(authors)) AS n FROM papers WHERE id IN (${paperIds.map(() => '?').join(', ')})`,
                    )
                    .get(...paperIds) as { n: number }
                ).n;
              } finally {
                db.close();
              }
            };
            /** A match whose title fits the bound (50) and so is tested, in hep-th. */
            const heavy = (length: number, title = 'Attention Is All You Need at Scale') =>
              mkRecord({
                paper_id: 'heavy',
                title,
                categories: 'hep-th',
                authors: authorsOf(length),
              });
            const tested = RECORDS.filter((r) => r.paper_id.startsWith('aiayn')).map(
              (r) => r.paper_id,
            );
            expect(tested).toHaveLength(5);
            store.applyBatch(arrange(RECORDS), []);
            const rest = EXACT_TITLE_AUTHOR_CHARS - storedAuthors(tested);
            const unfiltered = relevance(AIAYN);
            expect(unfiltered.titleLengthBound).toBe(50);
            const filtered = { ...unfiltered, categoryGroups: [['cs.LG']] };
            const keyed = () => [...EXACT, ...bm25Of((id) => !EXACT.includes(id))];

            store.applyBatch([heavy(rest)], []);
            expect(storedAuthors([...tested, 'heavy'])).toBe(EXACT_TITLE_AUTHOR_CHARS);
            expect(keyed()).not.toEqual(bm25Of());
            expect(ids(store.search(unfiltered))).toEqual(keyed());
            expect(highlights(() => store.search(unfiltered))).toBe(true);

            store.applyBatch([heavy(rest + 1)], []);
            expect(storedAuthors([...tested, 'heavy'])).toBe(EXACT_TITLE_AUTHOR_CHARS + 1);
            expect(ids(store.search(unfiltered))).toEqual(bm25Of());
            expect(highlights(() => store.search(unfiltered))).toBe(false);
            // Filtered out, the heavy paper's list is no title the key tests.
            expect(ids(store.search(filtered))).toEqual([
              'aiayn',
              ...bm25Of((id) => CS_LG.includes(id) && id !== 'aiayn'),
            ]);

            // Nor is it with a title past the bound, however long its list.
            store.applyBatch(
              [
                heavy(
                  2 * EXACT_TITLE_AUTHOR_CHARS,
                  'Attention Is All You Need at a Scale Past the Bound',
                ),
              ],
              [],
            );
            expect(ids(store.search(unfiltered))).toEqual(keyed());
          },
        );
      });
    });

    // Issue #84 — a term beside a category group tests each FTS hit against the
    // group from the hit's own `papers.categories`; no statement reads the junction.
    describe('a term beside a category group (#84)', () => {
      const TERM_GROUP_SHAPES: (typeof SHAPES)[number][] = [
        { q: 'all:study AND cat:cs' },
        { q: 'all:study AND cat:cs', category: 'math' },
        { q: '(protein OR galaxy) AND cat:cs.LG', category: 'astro-ph' },
        {
          q: 'all:study AND cat:cs',
          from: '2021-01-01T00:00:00.000Z',
          to: '2022-12-31T00:00:00.000Z',
        },
        { q: 'au:smith OR co:icml', category: 'cs', from: '2020-06-01T00:00:00.000Z' },
      ];

      /** One page as the store answered it before #84: the group read through `IN (SELECT …)`. */
      function pageBefore84(
        filters: ReturnType<typeof resolve>,
        sortBy: 'relevance' | 'published' | 'updated',
        offset: number,
      ): { ids: string[]; total: number } {
        const db = new Database(dbPath, { readonly: true });
        const where = ['papers_fts MATCH ?'];
        const params: string[] = [filters.matchExpr];
        for (const group of filters.categoryGroups) {
          where.push(
            `papers.id IN (SELECT paper_id FROM paper_categories WHERE category IN (${group.map(() => '?').join(', ')}))`,
          );
          params.push(...group);
        }
        if (filters.publishedFrom !== undefined) {
          where.push('papers.published >= ?');
          params.push(filters.publishedFrom);
        }
        if (filters.publishedTo !== undefined) {
          where.push('papers.published <= ?');
          params.push(filters.publishedTo);
        }
        const order = sortBy === 'relevance' ? 'papers_fts.rank' : `papers.${sortBy} DESC`;
        const from = `FROM papers_fts CROSS JOIN papers ON papers.rowid = papers_fts.rowid WHERE ${where.join(' AND ')}`;
        const ids = (
          db
            .prepare(
              `SELECT papers.id AS id ${from} ORDER BY ${order}, papers.rowid LIMIT 7 OFFSET ?`,
            )
            .all(...params, offset) as { id: string }[]
        ).map((r) => r.id);
        const { n } = db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...params) as { n: number };
        db.close();
        return { ids, total: n };
      }

      it.each(
        TERM_GROUP_SHAPES.map(
          (s) => [s.q + (s.category ? ` [category ${s.category}]` : ''), s] as const,
        ),
      )('answers %s with the totals, papers, and order it gave before', (_label, shape) => {
        seedVaried();
        // Matches for every shape's term that carry one shape group and not the other.
        store.applyBatch(
          ['math.AP astro-ph.CO', 'cs.LG hep-th'].map((categories, i) =>
            mkRecord({
              paper_id: `one-sided-${i}`,
              title: 'protein galaxy study',
              authors: 'Ann Smith',
              comments: 'ICML',
              categories,
              versions: [{ version: 'v1', date: '2021-06-01T00:00:00Z' }],
            }),
          ),
          [],
        );
        const filters = resolve(shape);
        // Every group drops some of the term's matches, so a group the store ignored would show.
        const { total } = pageBefore84(filters, 'relevance', 0);
        for (const group of filters.categoryGroups) {
          const without = filters.categoryGroups.filter((g) => g !== group);
          expect(
            pageBefore84({ ...filters, categoryGroups: without }, 'relevance', 0).total,
            group.join(' '),
          ).toBeGreaterThan(total);
        }
        for (const sortBy of ['relevance', 'published', 'updated'] as const) {
          for (const offset of [0, 7]) {
            const result = store.search({
              ...filters,
              limit: 7,
              offset,
              sortBy,
              sortOrder: 'descending',
            });
            const before = pageBefore84(filters, sortBy, offset);
            expect(before.total).toBeGreaterThan(0);
            expect({ ids: result.papers.map((p) => p.id), total: result.total }).toEqual(before);
            expect(result.totalIsLowerBound).toBe(false);
          }
        }
      });

      it.each(
        TERM_GROUP_SHAPES.map(
          (s) => [s.q + (s.category ? ` [category ${s.category}]` : ''), s] as const,
        ),
      )(
        'tests each match against the group without reading the junction for %s',
        (_label, shape) => {
          seedVaried();
          const filters = resolve(shape);
          for (const sortBy of ['relevance', 'published', 'updated'] as const) {
            const statements = preparedBy(() =>
              store.search({ ...filters, limit: 7, offset: 0, sortBy, sortOrder: 'descending' }),
            );
            expect(statements.length, sortBy).toBeGreaterThan(0);
            for (const sql of statements) {
              // The junction under any alias, through any of its indexes.
              expect(sql, sortBy).not.toMatch(/paper_categories/);
              expect(planOf(dbPath, sql).join('\n'), sql).not.toMatch(
                /LIST SUBQUERY|paper_categories/,
              );
            }
          }
        },
      );

      it('matches a group code only as a whole category token, wherever the paper lists it', () => {
        store.applyBatch(
          [
            mkRecord({ paper_id: 'lg', title: 'probe', categories: 'cs.LG' }),
            mkRecord({ paper_id: 'str-el', title: 'probe', categories: 'cond-mat.str-el' }),
            mkRecord({ paper_id: 'math-ph', title: 'probe', categories: 'math-ph' }),
            mkRecord({ paper_id: 'three', title: 'probe', categories: 'hep-th math.AP cs.CV' }),
          ],
          [],
        );
        const ids = (...categoryGroups: string[][]) =>
          store
            .search({
              matchExpr: '"probe"',
              categoryGroups,
              limit: 10,
              offset: 0,
              sortBy: 'relevance',
              sortOrder: 'descending',
            })
            .papers.map((p) => p.id)
            .sort();

        // A code that is a prefix, a suffix, or a hyphenated stem of a carried one.
        expect(ids(['cs.L'])).toEqual([]);
        expect(ids(['LG'])).toEqual([]);
        expect(ids(['cond-mat'])).toEqual([]);
        expect(ids(['math'])).toEqual([]);
        // A quoted `cat:` operand reaches the store verbatim: two adjacent codes are no one code.
        expect(translateQuery('probe AND cat:"hep-th math.AP"')).toMatchObject({
          route: 'mirror',
          categoryGroups: [['hep-th math.AP']],
        });
        expect(ids(['hep-th math.AP'])).toEqual([]);
        expect(ids(['math.AP cs.CV', 'cs.LG'])).toEqual(['lg']);
        // First, middle, and last of a paper's codes; OR within a group, AND across.
        expect(ids(['hep-th'])).toEqual(['three']);
        expect(ids(['math.AP'])).toEqual(['three']);
        expect(ids(['cs.CV'])).toEqual(['three']);
        expect(ids(['cs.LG', 'cond-mat.str-el'])).toEqual(['lg', 'str-el']);
        expect(ids(['math.AP'], ['cs.CV', 'cs.LG'])).toEqual(['three']);
        expect(ids(['math.AP'], ['cs.LG'])).toEqual([]);
      });
    });
  });
});

/**
 * Issue #49 — the bounded probe that decides whether a free-text search is small
 * enough for the mirror. One store holds 50,001 matches of `everyword`; the
 * marker terms sit one below, at, and above the cap.
 */
describe('MirrorStore.matchReachesCap (#49)', () => {
  let dir: string;
  let store: MirrorStore;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-mirror-cap-test-'));
    const dbPath = join(dir, 'mirror.db');
    (await MirrorStore.open(dbPath)).close();
    const { Database } = await import('bun:sqlite');
    const db = new Database(dbPath);
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50001)
      INSERT INTO papers(id, version, title, authors, abstract, primary_category,
                         categories, published, updated, latest_version)
      SELECT 'bulk.' || i, '1', 'Bulk', 'A',
             CASE WHEN i < 50000 THEN 'everyword nearcap atcap'
                  WHEN i = 50000 THEN 'everyword atcap'
                  ELSE 'everyword' END,
             'cs.LG', 'cs.LG', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z',
             '2024-01-01T00:00:00.000Z'
      FROM n;
      INSERT INTO paper_categories(category, paper_id, updated, published)
      SELECT 'cs.LG', id, updated, published FROM papers;
    `);
    db.close();
    store = await MirrorStore.open(dbPath);
  });

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('stays under the cap one match below it', () => {
    expect(store.matchReachesCap('"nearcap"')).toBe(false);
  });

  it('reaches the cap at exactly the cap and above it', () => {
    expect(store.matchReachesCap('"atcap"')).toBe(true);
    expect(store.matchReachesCap('"everyword"')).toBe(true);
  });

  it('stays under the cap for a term with no matches', () => {
    expect(store.matchReachesCap('"absent"')).toBe(false);
  });

  it('raises the FTS5 parse error for a malformed expression', () => {
    expect(() => store.matchReachesCap('title:')).toThrow(/^fts5:/);
  });

  it('counts a just-under-cap match set exactly, with and without a category group', () => {
    const run = (categoryGroups: string[][]) =>
      store.search({
        matchExpr: '"nearcap"',
        categoryGroups,
        limit: 2,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      });
    expect(run([]).total).toBe(49_999);
    expect(run([['cs.LG']]).total).toBe(49_999);
    expect(run([['cs.LG']]).papers).toHaveLength(2);
  });

  // Issue #123: an exact-title bound, here past the key's match limit, moves neither count.
  it('counts a just-under-cap match set exactly with an exact-title bound too', () => {
    const run = (categoryGroups: string[][]) =>
      store.search({
        matchExpr: '"nearcap"',
        categoryGroups,
        titleLengthBound: 14,
        limit: 2,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      });
    for (const categoryGroups of [[], [['cs.LG']]]) {
      const page = run(categoryGroups);
      expect(page.total).toBe(49_999);
      expect(page.papers.map((p) => p.id)).toEqual(['bulk.1', 'bulk.2']);
    }
  });
});

/**
 * Issue #78 — a search with no free-text term counts at most the match cap
 * (a single code excepted) and reads at most that many index entries for a
 * page. The corpus holds 60,000 papers, three per submission hour (so
 * `published` ties in threes) and each revised 0–4 days after it (so `updated`
 * ties too); IDs are a permutation of insertion order, so a tie broken on the
 * ID and one broken on the rowid come out in different orders. One more paper
 * was last revised before it was submitted, as arXiv dates a few.
 */
describe('MirrorStore.search without a free-text term (#78)', () => {
  const PAPERS = 60_000;
  /** Each code's members, by insertion index `i`. */
  const CODES: [code: string, members: string][] = [
    ['cs.LG', 'i % 2 = 0'],
    ['cs.AI', 'i % 2 = 1'],
    ['cs.CL', 'i % 3 = 0'],
    ['stat.ML', 'i % 10 != 0'],
    ['math.AP', 'i % 7 = 0'],
    ['q-fin.ST', 'i % 20 != 0'],
  ];
  const CS = categorySubtree('cs');
  /** The one paper last revised before it was submitted, in `cs.LG` and `stat.ML`. */
  const REVISED_EARLY = 'p60000';
  /** The instant `hours` after the first submission in the corpus. */
  const at = (hours: number) => new Date(Date.UTC(2020, 0, 1) + hours * 3_600_000).toISOString();

  interface Shape {
    /** Bounds on `published`, in hours after the first submission. */
    from?: number;
    groups: string[][];
    label: string;
    sortBy: 'relevance' | 'published' | 'updated';
    sortOrder?: 'ascending' | 'descending';
    to?: number;
  }

  // Match counts in the comments; the cap is 50,000.
  const SHAPES: Shape[] = [
    { label: 'a multi-code group by relevance', groups: [CS], sortBy: 'relevance' }, // 60,001
    { label: 'a multi-code group by submission', groups: [CS], sortBy: 'published' },
    {
      label: 'a multi-code group by update, ascending',
      groups: [CS],
      sortBy: 'updated',
      sortOrder: 'ascending',
    },
    {
      label: 'a multi-code group in a window by relevance',
      groups: [CS],
      from: 0,
      to: 20_000,
      sortBy: 'relevance',
    }, // 60,001
    {
      label: 'a multi-code group in a window open above, by submission ascending',
      groups: [CS],
      from: 2_000,
      sortBy: 'published',
      sortOrder: 'ascending',
    }, // 54,001
    {
      label: 'a multi-code group in a narrow window by relevance',
      groups: [CS],
      from: 1_000,
      to: 7_000,
      sortBy: 'relevance',
    }, // 18,004
    { label: 'a window alone by relevance', groups: [], from: 0, to: 20_000, sortBy: 'relevance' },
    { label: 'a window open above, by submission', groups: [], from: 0, sortBy: 'published' },
    {
      label: 'a window open above, by update ascending',
      groups: [],
      from: 1_000,
      sortBy: 'updated',
      sortOrder: 'ascending',
    }, // 57,001
    {
      label: 'a narrow window alone by relevance',
      groups: [],
      from: 5_000,
      to: 15_000,
      sortBy: 'relevance',
    }, // 30,004
    {
      label: 'a window open below, by submission ascending',
      groups: [],
      to: 9_000,
      sortBy: 'published',
      sortOrder: 'ascending',
    }, // 27,004
    { label: 'no filter at all', groups: [], sortBy: 'relevance' }, // 60,001
    { label: 'two groups by relevance', groups: [CS, ['stat.ML']], sortBy: 'relevance' }, // 54,001
    { label: 'two groups by submission', groups: [['stat.ML'], CS], sortBy: 'published' },
    {
      label: 'two groups in a window by update',
      groups: [CS, ['stat.ML']],
      from: 0,
      to: 20_000,
      sortBy: 'updated',
    },
    {
      label: 'two groups meeting under the cap',
      groups: [['cs.LG'], ['cs.CL']],
      sortBy: 'relevance',
    }, // 10,000
    {
      label: 'a small group beside a large one',
      groups: [CS, ['math.AP']],
      sortBy: 'relevance',
    }, // 8,572
    {
      label: 'two codes over the cap, the smaller listed second',
      groups: [['q-fin.ST'], ['stat.ML']],
      sortBy: 'relevance',
    }, // 54,000
    { label: 'one code by submission', groups: [['stat.ML']], sortBy: 'published' }, // 54,001
    {
      label: 'one code in a window by relevance',
      groups: [['stat.ML']],
      from: 0,
      to: 20_000,
      sortBy: 'relevance',
    },
    {
      label: 'one code in a window by update, ascending',
      groups: [['math.AP']],
      from: 2_000,
      to: 12_000,
      sortBy: 'updated',
      sortOrder: 'ascending',
    },
    { label: 'one code by relevance (the fast path)', groups: [['cs.LG']], sortBy: 'relevance' }, // 30,001
    { label: 'a code no paper carries', groups: [['q-bio.BM']], sortBy: 'relevance' },
    {
      label: 'two groups no paper carries both of',
      groups: [['cs.LG'], ['cs.AI']],
      sortBy: 'published',
    },
    {
      label: 'a multi-code group in a window open above, by update ascending',
      groups: [CS],
      from: 1_000,
      sortBy: 'updated',
      sortOrder: 'ascending',
    }, // 57,001
    {
      label: 'one code in a window open above, by update ascending',
      groups: [['stat.ML']],
      from: 1_000,
      sortBy: 'updated',
      sortOrder: 'ascending',
    }, // 51,301
  ];
  const cases = SHAPES.map((s) => [s.label, s] as const);

  let dir: string;
  let dbPath: string;
  let store: MirrorStore;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-mirror-browse-test-'));
    dbPath = join(dir, 'mirror.db');
    (await MirrorStore.open(dbPath)).close();
    const db = new Database(dbPath);
    db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO papers(id, version, title, authors, abstract, primary_category,
                          categories, published, updated, latest_version)
       SELECT printf('p%05d', i * 7919 % ?), '1', 'Paper', 'A. Author', 'Abstract', 'cs.LG',
              'cs.LG', strftime('%Y-%m-%dT%H:%M:%fZ', '2020-01-01', '+' || (i / 3) || ' hours'),
              strftime('%Y-%m-%dT%H:%M:%fZ', '2020-01-01', '+' || (i / 3 + 24 * (i % 5)) || ' hours'),
              strftime('%Y-%m-%dT%H:%M:%fZ', '2020-01-01', '+' || (i / 3 + 24 * (i % 5)) || ' hours')
       FROM n`,
    ).run(PAPERS - 1, PAPERS);
    for (const [code, members] of CODES) {
      db.prepare(
        `INSERT INTO paper_categories(category, paper_id, updated, published)
         SELECT ?, id, updated, published FROM (SELECT rowid - 1 AS i, * FROM papers) WHERE ${members}`,
      ).run(code);
    }
    // arXiv dates some revisions before their paper's first version
    // (math/0002124: submitted 2000-02-15, revised 1999-11-17). This one is
    // submitted inside every window that opens by hour 5,000 and revised before
    // any of them opens.
    db.prepare(
      `INSERT INTO papers(id, version, title, authors, abstract, primary_category,
                          categories, published, updated, latest_version)
       VALUES (?, '2', 'Paper', 'A. Author', 'Abstract', 'cs.LG', 'cs.LG stat.ML', ?, ?, ?)`,
    ).run(REVISED_EARLY, at(5_000.5), at(500.5), at(500.5));
    for (const code of ['cs.LG', 'stat.ML']) {
      db.prepare(
        `INSERT INTO paper_categories(category, paper_id, updated, published)
         SELECT ?, id, updated, published FROM papers WHERE id = ?`,
      ).run(code, REVISED_EARLY);
    }
    db.close();
    const opened = await MirrorStore.openReader(dbPath);
    if (opened.status !== 'open') throw new Error(`expected an open store, got ${opened.status}`);
    store = opened.store;
    // The reference scans are this block's slow part: run them once here, outside every timed test (#95).
    for (const shape of SHAPES) reference(shape);
  }, 60_000);

  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const optionsFor = (shape: Shape, offset: number, limit = 10) => ({
    categoryGroups: shape.groups,
    ...(shape.from !== undefined && { publishedFrom: at(shape.from) }),
    ...(shape.to !== undefined && { publishedTo: at(shape.to) }),
    limit,
    offset,
    sortBy: shape.sortBy,
    sortOrder: shape.sortOrder ?? ('descending' as const),
  });

  const references = new Map<Shape, { ids: string[]; keys: string[] }>();
  /**
   * Every match, in the order the search pages through them: by the sort key,
   * ties broken on the paper ID when a category group filters and on the rowid
   * otherwise. Read with the `IN (SELECT …)` filter the store used before #78.
   */
  function reference(shape: Shape): { ids: string[]; keys: string[] } {
    const cached = references.get(shape);
    if (cached) return cached;
    const where: string[] = [];
    const params: string[] = [];
    for (const group of shape.groups) {
      where.push(
        `id IN (SELECT paper_id FROM paper_categories WHERE category IN (${group.map(() => '?').join(', ')}))`,
      );
      params.push(...group);
    }
    if (shape.from !== undefined) {
      where.push('published >= ?');
      params.push(at(shape.from));
    }
    if (shape.to !== undefined) {
      where.push('published <= ?');
      params.push(at(shape.to));
    }
    const key = shape.sortBy === 'published' ? 'published' : 'updated';
    const dir = shape.sortBy !== 'relevance' && shape.sortOrder === 'ascending' ? 'ASC' : 'DESC';
    const tie = shape.groups.length > 0 ? 'id' : 'rowid';
    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .prepare(
        `SELECT id, ${key} AS k FROM papers ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY ${key} ${dir}, ${tie} ${dir}`,
      )
      .all(...params) as { id: string; k: string }[];
    db.close();
    const found = { ids: rows.map((r) => r.id), keys: rows.map((r) => r.k) };
    references.set(shape, found);
    return found;
  }

  const isSingleCode = (shape: Shape) => shape.groups.length === 1 && shape.groups[0]?.length === 1;

  it('seeds shapes on both sides of the cap, with ties that straddle a page boundary', () => {
    const counts = SHAPES.map((s) => reference(s).ids.length);
    expect(counts.filter((n) => n >= MIRROR_SEARCH_MATCH_CAP).length).toBeGreaterThanOrEqual(10);
    expect(
      counts.filter((n) => n > 0 && n < MIRROR_SEARCH_MATCH_CAP).length,
    ).toBeGreaterThanOrEqual(6);
    const { keys } = reference(SHAPES[7] as Shape);
    expect(keys[9]).toBe(keys[10]);
    // An update order over a window at the cap starts with the paper revised before it opened.
    for (const s of SHAPES.filter((s) => s.from === 1_000 && s.sortOrder === 'ascending')) {
      expect(reference(s).ids.length, s.label).toBeGreaterThanOrEqual(MIRROR_SEARCH_MATCH_CAP);
      expect(reference(s).ids[0], s.label).toBe(REVISED_EARLY);
    }
  });

  it.each(cases)(
    'counts %s exactly for one code, and up to the cap for any other',
    (_label, shape) => {
      const matches = reference(shape).ids.length;
      const { total, totalIsLowerBound } = store.search(optionsFor(shape, 0));
      expect({ total, totalIsLowerBound }).toEqual(
        isSingleCode(shape) || matches < MIRROR_SEARCH_MATCH_CAP
          ? { total: matches, totalIsLowerBound: false }
          : { total: MIRROR_SEARCH_MATCH_CAP, totalIsLowerBound: true },
      );
    },
  );

  it.each(cases)(
    'pages %s in sort order with ties broken on a unique key, through start 10,000',
    (_label, shape) => {
      const { ids, keys } = reference(shape);
      const sortKey = (p: { published: string; updated: string }) =>
        shape.sortBy === 'published' ? p.published : p.updated;
      for (const offset of [0, 10, 10_000]) {
        const { papers } = store.search(optionsFor(shape, offset));
        // The sort key alone is the order the store kept before #78, which left ties unordered.
        expect(papers.map(sortKey)).toEqual(keys.slice(offset, offset + 10));
        expect(papers.map((p) => p.id)).toEqual(ids.slice(offset, offset + 10));
      }
      // Pages of 7 cut tie groups of 3 at every offset: none overlaps or skips.
      const walked: string[] = [];
      for (let offset = 0; offset < 63; offset += 7) {
        walked.push(...store.search(optionsFor(shape, offset, 7)).papers.map((p) => p.id));
      }
      expect(walked).toEqual(ids.slice(0, 63));
    },
  );

  it.each(cases)(
    'plans %s with no list subquery, no full sort at the cap, and no papers row outside the page',
    (_label, shape) => {
      const atCap = reference(shape).ids.length >= MIRROR_SEARCH_MATCH_CAP;
      // One code in update order with no window keeps its #19 plan: the page
      // joins `papers` by ID as it walks the junction index.
      const fastPath =
        isSingleCode(shape) &&
        shape.from === undefined &&
        shape.to === undefined &&
        shape.sortBy !== 'published';
      for (const offset of atCap ? [0, 10_000] : [0]) {
        const statements = preparedBy(() => store.search(optionsFor(shape, offset)));
        expect(statements.length).toBeGreaterThan(0);
        for (const sql of statements) {
          const plan = planOf(dbPath, sql);
          expect(plan.join('\n'), sql).not.toMatch(/LIST SUBQUERY/);
          if (isPageFetch(sql)) continue;
          if (atCap) expect(plan.join('\n'), sql).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
          // Any read of a `papers` row: by table name, through one of its indexes, or by rowid.
          const readsPapers = (l: string) =>
            /\b(SCAN|SEARCH) papers\b|sqlite_autoindex_papers_1|\bpapers_\w+_idx\b|INTEGER PRIMARY KEY/.test(
              l,
            );
          for (const line of plan.filter(readsPapers)) {
            expect(line, sql).toMatch(
              fastPath && !/COUNT\(\*\)/.test(sql)
                ? /COVERING INDEX|sqlite_autoindex_papers_1 \(id=\?\)/
                : /COVERING INDEX/,
            );
          }
        }
      }
    },
  );

  it.each([
    ['ascending', 'ascending'],
    ['descending', 'descending'],
  ] as const)(
    'browses one code by update, %s, straight off the index with no sort',
    (_label, sortOrder) => {
      const shape: Shape = {
        label: 'the fast path',
        groups: [['cs.LG']],
        sortBy: 'updated',
        sortOrder,
      };
      const { ids } = reference(shape);
      for (const offset of [0, 10_000]) {
        let page: string[] = [];
        const statements = preparedBy(() => {
          page = store.search(optionsFor(shape, offset)).papers.map((p) => p.id);
        });
        expect(page).toEqual(ids.slice(offset, offset + 10));
        const browse = statements.filter((s) => !/COUNT\(\*\)/.test(s) && !isPageFetch(s));
        expect(browse.length).toBeGreaterThan(0);
        for (const sql of browse) {
          expect(planOf(dbPath, sql).join('\n'), sql).not.toMatch(/USE TEMP B-TREE/);
        }
      }
    },
  );

  describe('the group that drives two or more', () => {
    const shape = (label: string) => {
      const found = SHAPES.find((s) => s.label === label);
      if (!found) throw new Error(`no shape '${label}'`);
      return found;
    };
    /** The codes bound to the first `IN` list of the count that probes the other groups. */
    function driverOf(s: Shape): string[] {
      const count = boundBy(() => store.search(optionsFor(s, 0))).find(
        ({ sql }) => /COUNT\(\*\)/.test(sql) && /EXISTS/.test(sql),
      );
      if (!count) throw new Error('no count probed a second group');
      const slots = /IN \(([?, ]+)\)/.exec(count.sql)?.[1]?.split(',').length ?? 0;
      return count.params.slice(0, slots) as string[];
    }

    it('is the code with fewer junction rows when both pass the cap', () => {
      // q-fin.ST holds 57,000 rows, stat.ML 54,001.
      expect(driverOf(shape('two codes over the cap, the smaller listed second'))).toEqual([
        'stat.ML',
      ]);
    });

    it('stays the group under the cap when two others tie there', () => {
      const three: Shape = {
        label: 'three groups',
        groups: [['q-fin.ST'], ['stat.ML'], ['math.AP']],
        sortBy: 'relevance',
      };
      expect(driverOf(three)).toEqual(['math.AP']);
      // Every other group is still tested on each candidate.
      const { ids } = reference(three);
      for (const offset of [0, 10]) {
        const page = store.search(optionsFor(three, offset));
        expect({ ids: page.papers.map((p) => p.id), total: page.total }).toEqual({
          ids: ids.slice(offset, offset + 10),
          total: ids.length,
        });
      }
    });

    it('is the group with fewer junction rows beside a whole archive, in either operand order (#85)', () => {
      // Both pass the cap; stat.ML holds 54,001 rows and cs 80,001 across its
      // codes. Each stat.ML candidate costs one seek into cs however many codes
      // cs holds, so the code count no longer decides.
      expect(driverOf(shape('two groups by submission'))).toEqual(['stat.ML']);
      expect(driverOf(shape('two groups by relevance'))).toEqual(['stat.ML']);
    });

    it('is the same group whichever order the operands come in (#85)', () => {
      for (const groups of [
        [['q-fin.ST'], ['stat.ML']],
        [['stat.ML'], ['q-fin.ST']],
      ]) {
        expect(driverOf({ label: 'swapped', groups, sortBy: 'relevance' })).toEqual(['stat.ML']);
      }
    });

    // Issue #85 — a group with no row in the window ends the search at 0
    // before any group is counted.
    it.each([
      [[['cs.LG'], ['q-bio.BM']]],
      [[['q-bio.BM'], ['cs.LG']]],
      [[CS, ['stat.ML'], ['q-bio.BM']]],
    ])('answers %j with 0, counting no other group’s rows', (groups) => {
      const s: Shape = { label: 'empty', groups, sortBy: 'relevance' };
      let page: ReturnType<MirrorStore['search']> | undefined;
      const runs = boundBy(() => {
        page = store.search(optionsFor(s, 0));
      });
      expect(page).toEqual({ papers: [], total: 0, totalIsLowerBound: false });
      expect(runs.length).toBeGreaterThan(0);
      expect(runs.filter(({ sql }) => /COUNT\(\*\)/.test(sql))).toEqual([]);
    });

    it.each([
      'two codes over the cap, the smaller listed second',
      'two groups meeting under the cap',
    ])('takes no DISTINCT pass when it holds one code: %s', (label) => {
      const s = shape(label);
      expect(driverOf(s)).toHaveLength(1);
      const atCap = reference(s).ids.length >= MIRROR_SEARCH_MATCH_CAP;
      for (const offset of atCap ? [0, 10_000] : [0]) {
        for (const sql of preparedBy(() => store.search(optionsFor(s, offset)))) {
          expect(planOf(dbPath, sql).join('\n'), sql).not.toMatch(/TEMP B-TREE FOR DISTINCT/);
        }
      }
    });
  });

  // Issue #85 — every other group costs one covering seek per candidate: its
  // primary-key entry for one code, else the paper's entries in
  // paper_categories_paper_id_idx (paper_id, category), never one seek per code.
  describe('the probe into each other group', () => {
    // SQLite plans an EXISTS probe as `SEARCH pc EXISTS …` where it folds the
    // probe into the outer loop and as a correlated subquery's `SEARCH pc …`
    // elsewhere: the same one seek either way, so both read as one.
    const seekOf = (line: string) => line.replace(/^SEARCH pc EXISTS /, 'SEARCH pc ');
    const PK_SEEK =
      'SEARCH pc USING COVERING INDEX sqlite_autoindex_paper_categories_1 (category=? AND paper_id=?)';
    const PAPER_SEEK = 'SEARCH pc USING COVERING INDEX paper_categories_paper_id_idx (paper_id=?)';
    const PROBED: Shape[] = [
      { label: 'cs beside stat.ML, at the cap', groups: [CS, ['stat.ML']], sortBy: 'updated' },
      {
        label: 'cs beside stat.ML in a window, by submission',
        groups: [['stat.ML'], CS],
        from: 0,
        to: 20_000,
        sortBy: 'published',
      },
      {
        label: 'cs and stat.ML beside math.AP, under the cap',
        groups: [CS, ['stat.ML'], ['math.AP']],
        sortBy: 'relevance',
      },
    ];

    it.each(PROBED.map((s) => [s.label, s] as const))(
      'seeks a several-code group once per candidate, by paper, in every count and page: %s',
      (_label, s) => {
        const { ids } = reference(s);
        const atCap = ids.length >= MIRROR_SEARCH_MATCH_CAP;
        const oneCodeOthers = s.groups.filter((g) => g.length === 1).length - 1;
        for (const offset of atCap ? [0, 10_000] : [0, 10]) {
          let page: string[] = [];
          const probing = preparedBy(() => {
            page = store.search(optionsFor(s, offset)).papers.map((p) => p.id);
          }).filter((sql) => /paper_categories pc\b/.test(sql));
          expect(page).toEqual(ids.slice(offset, offset + 10));
          // The capped count and the page.
          expect(probing.length).toBeGreaterThanOrEqual(2);
          for (const sql of probing) {
            const plan = planOf(dbPath, sql);
            // One read of the driver per arm: the count and an under-cap page
            // read it once, a page at the cap once per driver code.
            const arms = plan.filter((l) => /^SEARCH d USING /.test(l)).length;
            expect(arms, plan.join('\n')).toBeGreaterThan(0);
            // Each arm probes cs with one seek by paper, and each one-code group
            // with one seek on its primary-key entry: nothing else.
            expect(
              plan
                .filter((l) => /^SEARCH pc /.test(l))
                .map(seekOf)
                .sort(),
              plan.join('\n'),
            ).toEqual(
              [
                ...Array(arms).fill(PAPER_SEEK),
                ...Array(arms * oneCodeOthers).fill(PK_SEEK),
              ].sort(),
            );
          }
        }
      },
    );

    it('reads an under-cap page in update order with no window from the index holding updated', () => {
      const s = SHAPES.find((x) => x.label === 'two groups meeting under the cap') as Shape;
      const { ids } = reference(s);
      expect(ids.length).toBeLessThan(MIRROR_SEARCH_MATCH_CAP);
      let papers: string[] = [];
      const pageSql = preparedBy(() => {
        papers = store.search(optionsFor(s, 10)).papers.map((p) => p.id);
      }).find((sql) => /ORDER BY/.test(sql) && !isPageFetch(sql));
      expect(papers).toEqual(ids.slice(10, 20));
      expect(planOf(dbPath, pageSql ?? '')).toContain(
        'SEARCH d USING COVERING INDEX paper_categories_cat_updated_idx (category=?)',
      );
    });
  });
});

// Issue #55 — the server's connection is query-only: it never creates,
// seeds, or migrates the file, and a file it cannot serve reads as not ready.
describe('MirrorStore.openReader (#55)', () => {
  let dir: string;
  let dbPath: string;

  /** A current-schema mirror holding one paper and a completed harvest. */
  async function seedCurrent(): Promise<void> {
    const writer = await MirrorStore.open(dbPath);
    writer.applyBatch([mkRecord({ paper_id: '2401.00001', title: 'Protein folding' })], []);
    writer.writeHarvestState({
      status: 'complete',
      completed_at: '2024-02-01T00:00:00.000Z',
      total_records: 1,
    });
    writer.close();
  }

  const searchIds = (store: MirrorStore): string[] =>
    store
      .search({
        matchExpr: '"protein"',
        limit: 10,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      })
      .papers.map((p) => p.id);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-mirror-reader-test-'));
    dbPath = join(dir, 'mirror.db');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves a current-schema file at once while another connection holds the write lock', async () => {
    await seedCurrent();
    const lock = holdWriteLock(dbPath);
    try {
      const started = performance.now();
      const opened = await MirrorStore.openReader(dbPath);
      const elapsedMs = performance.now() - started;

      expect(opened.status).toBe('open');
      if (opened.status !== 'open') return;
      expect(searchIds(opened.store)).toEqual(['2401.00001']);
      expect(opened.store.readHarvestState().completed_at).toBe('2024-02-01T00:00:00.000Z');
      expect(elapsedMs).toBeLessThan(1_000);
      opened.store.close();
    } finally {
      lock.release();
    }
  });

  it('refuses every write on its connection with SQLITE_READONLY', async () => {
    await seedCurrent();
    const opened = await MirrorStore.openReader(dbPath);
    if (opened.status !== 'open') throw new Error(`expected an open store, got ${opened.status}`);
    const { store } = opened;

    expect(sqliteCode(() => store.writeHarvestState({ status: 'error' }))).toBe('SQLITE_READONLY');
    expect(sqliteCode(() => store.applyBatch([mkRecord({ paper_id: '2401.00002' })], []))).toBe(
      'SQLITE_READONLY',
    );
    expect(store.readHarvestState().status).toBe('complete');
    expect(store.countPapers()).toBe(1);
    store.close();
  });

  it('re-reads the recorded version on every schemaNotReady call through one statement, compiled on the first', async () => {
    await seedCurrent();
    const opened = await MirrorStore.openReader(dbPath);
    if (opened.status !== 'open') throw new Error(`expected an open store, got ${opened.status}`);
    const { store } = opened;
    const versionRead = 'SELECT version FROM schema_version ORDER BY version DESC LIMIT 1';
    const answers: ReturnType<MirrorStore['schemaNotReady']>[] = [];
    const ask = () => answers.push(store.schemaNotReady());
    try {
      expect(preparedBy(ask)).toEqual([versionRead]);
      expect(preparedBy(ask)).toEqual([]);
      // A writer rewinds the version under the open store: the kept statement reads it anew.
      const raw = new Database(dbPath);
      raw.run('UPDATE schema_version SET version = 7');
      raw.close();
      expect(preparedBy(ask)).not.toContain(versionRead);
      expect(answers).toEqual([undefined, undefined, { status: 'older_schema', version: 7 }]);
    } finally {
      store.close();
    }
  });

  it('leaves a missing harvest_state row missing rather than seeding it', async () => {
    await seedCurrent();
    const raw = new Database(dbPath);
    raw.run('DELETE FROM harvest_state');
    raw.close();

    const opened = await MirrorStore.openReader(dbPath);
    if (opened.status !== 'open') throw new Error(`expected an open store, got ${opened.status}`);
    expect(opened.store.readHarvestState()).toEqual({ status: 'pending' });
    opened.store.close();

    const check = new Database(dbPath, { readonly: true });
    expect(check.query('SELECT COUNT(*) AS n FROM harvest_state').get()).toEqual({ n: 0 });
    check.close();
  });

  it('reads a missing file as not ready and creates neither it nor its directory', async () => {
    const absentPath = join(dir, 'absent', 'mirror.db');

    expect(await MirrorStore.openReader(absentPath)).toEqual({ status: 'missing_file' });
    expect(existsSync(join(dir, 'absent'))).toBe(false);
  });

  it('reads a file with no mirror schema as not ready and leaves it untouched', async () => {
    await writeFile(dbPath, '');
    expect(await MirrorStore.openReader(dbPath)).toEqual({ status: 'missing_schema' });
    expect(statSync(dbPath).size).toBe(0);

    // A writer creating the file records its version last: no row yet is no schema yet.
    const raw = new Database(dbPath);
    raw.run('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    raw.close();
    expect(await MirrorStore.openReader(dbPath)).toEqual({ status: 'missing_schema' });
    expect(tableNames(dbPath)).toEqual(['schema_version']);
  });

  it('releases the file on a not-ready open and on a failed one', async () => {
    await writeFile(dbPath, '');
    expect(await MirrorStore.openReader(dbPath)).toEqual({ status: 'missing_schema' });
    expect(fdsOpenOn(dbPath)).toBe(0);

    const brokenPath = join(dir, 'not-a-database.db');
    await writeFile(brokenPath, 'x'.repeat(4096));
    await expect(MirrorStore.openReader(brokenPath)).rejects.toMatchObject({
      code: JsonRpcErrorCode.DatabaseError,
    });
    expect(fdsOpenOn(brokenPath)).toBe(0);
  });
});

describe('isDriverError (#76)', () => {
  const raised = (() => {
    const db = new Database(':memory:');
    try {
      db.query('SELECT * FROM missing_table').all();
    } catch (err) {
      return err;
    } finally {
      db.close();
    }
    throw new Error('the driver accepted a query on a missing table');
  })();

  it('takes an error bun:sqlite raised, here or rebuilt from the reader worker’s reply', () => {
    expect(isDriverError(raised)).toBe(true);
    expect(isDriverError(fromWireError(structuredClone(toWireError(raised))))).toBe(true);
  });

  it('keys on the driver’s error class, never on the wording', () => {
    expect(isDriverError(new Error('database disk image is malformed'))).toBe(false);
    expect(isDriverError(new McpError(JsonRpcErrorCode.DatabaseError, 'SQLiteError'))).toBe(false);
    expect(isDriverError('SQLiteError: no such table: missing_table')).toBe(false);
    // The reader worker's reply, before `fromWireError` rebuilds it, carries the name but is no error.
    expect(isDriverError(structuredClone(toWireError(raised)))).toBe(false);
  });
});

// Issue #100 — the index folds the letters arXiv's author search spells in ASCII
// (ł, ø, ß, …) in `authors` alone, through a view FTS5 reads as its content.
describe('MirrorStore — author names folded to ASCII (#100)', () => {
  let dir: string;
  let dbPath: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-mirror-fold-'));
    dbPath = join(dir, 'mirror.db');
    store = await MirrorStore.open(dbPath);
  });

  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** The ids `query` returns through the translator, sorted; fails the test when it goes live. */
  const idsFor = (query: string): string[] => {
    const translated = translateQuery(query);
    if (translated.route === 'live') throw new Error(`${query} routes live (${translated.reason})`);
    return store
      .search({
        ...(translated.matchExpr !== undefined && { matchExpr: translated.matchExpr }),
        categoryGroups: translated.categoryGroups,
        limit: 50,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      })
      .papers.map((p) => p.id)
      .sort();
  };

  /** Papers whose index row matches `matchExpr` as written, with no fold applied to it. */
  const indexed = (matchExpr: string): number => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return (
        db
          .query('SELECT COUNT(*) AS n FROM papers_fts WHERE papers_fts MATCH ?')
          .get(matchExpr) as {
          n: number;
        }
      ).n;
    } finally {
      db.close();
    }
  };

  /** FTS5's check of the index against what its external content holds, or the error it raises. */
  const contentCheck = (): string => {
    const db = new Database(dbPath);
    try {
      db.run(`INSERT INTO papers_fts(papers_fts, rank) VALUES ('integrity-check', 1)`);
      return 'ok';
    } catch (err) {
      return (err as Error).message;
    } finally {
      db.close();
    }
  };

  it('matches either spelling of the names in the papers the issue names', () => {
    const fixtures = fileURLToPath(new URL('../../../fixtures/arxiv-metadata/', import.meta.url));
    const captured = parseListRecords(
      gunzipSync(readFileSync(join(fixtures, 'oai-arxivraw.xml.gz'))).toString('utf8'),
    ).records.filter((r) => ['2605.22701', '2607.23034', '2610.24554'].includes(r.paper_id));
    expect(captured).toHaveLength(3);
    store.applyBatch(
      [
        ...captured,
        mkRecord({
          paper_id: '2610.24165',
          title: 'On condensations of $C_p(X)$ spaces onto Banach spaces with the weak topology',
          authors: 'Mikołaj Krupski, Witold Marciszewski',
          categories: 'math.FA math.GN',
        }),
      ],
      [],
    );
    // Each row keeps its own spelling; only the index folds it.
    expect(store.getPapersByIds(['2605.22701', '2610.24554']).map((p) => p.authors)).toEqual([
      'J. Sánchez Fernán, J. Tworzydło, and C. W. J. Beenakker',
      'Yiğit C. Atılgan, Aleyna Demirci, Nazım Aksaker, Ammar Abbas Elmas, Mehmet Sarıgül, and Aysun Akyüz',
    ]);

    expect(idsFor('au:Tworzydlo')).toEqual(['2605.22701']);
    expect(idsFor('au:Tworzydło')).toEqual(['2605.22701']);
    expect(idsFor('au:Atilgan')).toEqual(['2610.24554']);
    expect(idsFor('au:Atılgan')).toEqual(['2610.24554']);
    expect(idsFor('au:Mikolaj AND au:Krupski')).toEqual(['2607.23034', '2610.24165']);
    expect(idsFor('au:Mikołaj AND au:Krupski')).toEqual(['2607.23034', '2610.24165']);
    expect(idsFor('Tworzydlo')).toEqual(['2605.22701']);
    expect(idsFor('all:Tworzydło')).toEqual(['2605.22701']);
    expect(contentCheck()).toBe('ok');
  });

  it('keeps the index folded through inserts, rewrites, and tombstones', () => {
    const paper = (authors: string, abstract = 'Monitored transport.') =>
      mkRecord({ paper_id: '2605.22701', title: 'On Łojasiewicz gradients', authors, abstract });

    store.applyBatch([paper('J. Tworzydło')], []);
    expect([indexed('authors:"Tworzydło"'), indexed(`authors:"${shielded('tworzydlo')}"`)]).toEqual(
      [0, 1],
    );
    // The title keeps its letter, as arXiv's title search does.
    expect([indexed('title:"Łojasiewicz"'), indexed('title:"Lojasiewicz"')]).toEqual([1, 0]);
    expect(contentCheck()).toBe('ok');

    // A rewrite that leaves the authors as they were, then one that changes them.
    store.applyBatch([paper('J. Tworzydło', 'Revised abstract.')], []);
    expect(contentCheck()).toBe('ok');
    store.applyBatch([paper('J. Tworzydło, Y. C. Atılgan', 'Revised abstract.')], []);
    expect([indexed('authors:"Tworzydło"'), indexed('authors:"Atılgan"')]).toEqual([0, 0]);
    expect([
      indexed(`authors:"${shielded('tworzydlo')}"`),
      indexed(`authors:"${shielded('atilgan')}"`),
    ]).toEqual([1, 1]);
    expect(contentCheck()).toBe('ok');
    store.applyBatch([paper('A. Other')], []);
    expect([
      indexed(`authors:"${shielded('tworzydlo')}"`),
      indexed(`authors:"${shielded('other')}"`),
    ]).toEqual([0, 1]);
    expect(contentCheck()).toBe('ok');

    store.applyBatch([], [{ paper_id: '2605.22701' }]);
    expect([indexed(`authors:"${shielded('other')}"`), indexed('title:"Łojasiewicz"')]).toEqual([
      0, 0,
    ]);
    expect(contentCheck()).toBe('ok');
    expect(store.integrityCheck().ok).toBe(true);
    expect(store.checkFtsContent()).toEqual({ status: 'ok' });
  });

  it('keeps the fold when FTS5 rebuilds the index from its content', () => {
    store.applyBatch(
      [
        mkRecord({ paper_id: '2605.22701', authors: 'J. Tworzydło' }),
        mkRecord({ paper_id: '2602.00002', authors: 'Jens K. Nørskov' }),
      ],
      [],
    );
    const db = new Database(dbPath);
    db.run(`INSERT INTO papers_fts(papers_fts) VALUES ('rebuild')`);
    db.close();

    expect([
      indexed(`authors:"${shielded('tworzydlo')}"`),
      indexed(`authors:"${shielded('norskov')}"`),
    ]).toEqual([1, 1]);
    expect([indexed('authors:"Tworzydło"'), indexed('authors:"Nørskov"')]).toEqual([0, 0]);
    expect(contentCheck()).toBe('ok');
  });

  it('reports an unfolded or missing sync trigger, no open repairs the index, and the version rewind its restore records does', async () => {
    const ftsObjects = new Set([
      'papers_fts_source',
      'papers_fts',
      'papers_ai',
      'papers_ad',
      'papers_au',
    ]);
    const ftsStatuses = () =>
      store
        .checkSchemaObjects()
        .filter((o) => ftsObjects.has(o.name))
        .map((o) => `${o.type} ${o.name}: ${o.status}`);
    const raw = new Database(dbPath);
    raw.run('DROP TRIGGER papers_au');
    // The update trigger as v3 through v6 define it: `authors` indexed as written.
    raw.run(`CREATE TRIGGER papers_au AFTER UPDATE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors, abstract, comment, journal_ref)
  VALUES ('delete', old.rowid, old.title, old.authors, old.abstract, old.comment, old.journal_ref);
  INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  VALUES (new.rowid, new.title, new.authors, new.abstract, new.comment, new.journal_ref);
END`);
    raw.run('DROP TRIGGER papers_ad');
    raw.close();
    store.applyBatch([mkRecord({ paper_id: '2605.22701', authors: 'A. Author' })], []);
    store.applyBatch([mkRecord({ paper_id: '2605.22701', authors: 'J. Tworzydło' })], []);

    const damaged = [
      'view papers_fts_source: ok',
      'table papers_fts: ok',
      'trigger papers_ai: ok',
      'trigger papers_ad: missing',
      'trigger papers_au: differs',
    ];
    expect(ftsStatuses()).toEqual(damaged);
    // The rewrite indexed the unfolded name, so the index no longer matches its content.
    expect([indexed('authors:"Tworzydło"'), indexed(`authors:"${shielded('tworzydlo')}"`)]).toEqual(
      [1, 0],
    );
    expect(contentCheck()).not.toBe('ok');

    store.close();
    store = await MirrorStore.open(dbPath);
    expect(ftsStatuses()).toEqual(damaged);
    expect(indexed('authors:"Tworzydło"')).toBe(1);

    const restore = [
      ...new Set(store.checkSchemaObjects().flatMap((o) => (o.status === 'ok' ? [] : o.restore))),
    ];
    // The version before v9's rebuild, the last migration that rebuilds the index.
    expect(restore).toEqual(['UPDATE schema_version SET version = 8']);
    const rewind = new Database(dbPath);
    for (const sql of restore) rewind.run(sql);
    rewind.close();
    store.close();
    const writes = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let printed: string[];
    try {
      store = await MirrorStore.open(dbPath);
      printed = writes.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith('mirror migration'));
    } finally {
      writes.mockRestore();
    }

    expect(printed).toEqual(['mirror migration v8→v9 (fts rebuild): 1/1 rows\n']);
    expect(ftsStatuses()).toEqual(damaged.map((s) => s.replace(/: \w+$/, ': ok')));
    expect([indexed('authors:"Tworzydło"'), indexed(`authors:"${shielded('tworzydlo')}"`)]).toEqual(
      [0, 1],
    );
    expect(contentCheck()).toBe('ok');
    expect(store.schemaVersion()).toEqual({ current: 9, expected: 9 });
  });
});

/**
 * Papers for the hyphen (#106) and author-spelling (#107) cases: the two the
 * issue names under `ti:polytopic AND ti:Sobolev`, a `Reed-Muller` title as
 * arXiv serves it, and constructed papers that each hold one spelling.
 */
const SPELLING_RECORDS: ArxivRawRecord[] = [
  mkRecord({
    paper_id: '2611.06646',
    title:
      'Sobolev--Poincaré inequalities for piecewise $W^{2,p}$ functions over general polytopic meshes',
    authors: 'Michele Botti, Lorenzo Mascotto',
    categories: 'math.NA',
  }),
  mkRecord({
    paper_id: '2504.03449',
    title:
      'Sobolev-Poincaré inequalities for piecewise $W^{1,p}$ functions over general polytopic meshes',
    authors: 'Michele Botti, Lorenzo Mascotto',
    categories: 'math.NA',
  }),
  mkRecord({
    paper_id: '2611.03145',
    title: 'Reed-Muller Codes are Optimal Binary Linear 3-Query LCCs',
    authors: 'Oliver Janzer, Peter Manohar',
    categories: 'cs.IT',
  }),
  mkRecord({ paper_id: '2612.00001', title: 'Sobolev and Poincaré, apart in one title' }),
  mkRecord({ paper_id: '2612.00002', title: 'Weighted Sobolev, Poincaré and Hardy inequalities' }),
  mkRecord({ paper_id: '2612.00003', title: 'Transverse momentum $k_t$ factorization' }),
  mkRecord({ paper_id: '2612.00004', title: 'A k t pair kept apart' }),
  mkRecord({ paper_id: '2612.00005', journal_ref: 'Phys. Rev. D 1-10 (2020)' }),
  mkRecord({ paper_id: '2612.00006', journal_ref: 'Some Journal 1 10 (2021)' }),
  mkRecord({ paper_id: '2612.00007', abstract: 'We study x-ray spectra.' }),
  mkRecord({ paper_id: '2612.00008', comments: 'camera-ready version' }),
  mkRecord({ paper_id: '2612.00009', authors: 'Pablo Jarillo-Herrero, A. B. Other' }),
  mkRecord({ paper_id: '2612.00010', authors: 'Javier Jarillo' }),
  mkRecord({ paper_id: '2612.00011', authors: 'Hans Müller' }),
  mkRecord({ paper_id: '2612.00012', authors: 'Karl Mueller' }),
  mkRecord({ paper_id: '2612.00013', authors: 'Eva Muller' }),
  mkRecord({ paper_id: '2612.00014', authors: 'Morten Kjærgaard' }),
  mkRecord({ paper_id: '2612.00015', authors: 'Morten Kjaergaard' }),
  mkRecord({ paper_id: '2612.00016', authors: 'L. Kjargaard' }),
  mkRecord({ paper_id: '2612.00017', authors: 'S. Kjargard' }),
  mkRecord({ paper_id: '2612.00018', authors: 'Jens K. Nørskov' }),
  mkRecord({ paper_id: '2612.00019', authors: 'J. Noerskov' }),
  mkRecord({ paper_id: '2612.00020', authors: 'João Silva' }),
  mkRecord({ paper_id: '2612.00021', authors: 'Joao Pereira' }),
  mkRecord({ paper_id: '2612.00022', authors: 'Wei Yue' }),
  mkRecord({ paper_id: '2612.00023', authors: 'Wei Yu' }),
  mkRecord({ paper_id: '2612.00024', authors: 'A. Bauer' }),
  mkRecord({ paper_id: '2612.00025', authors: 'B. Baur' }),
  mkRecord({ paper_id: '2612.00026', title: 'Mueller matrix polarimetry' }),
  mkRecord({ paper_id: '2612.00027', title: 'Muller C-elements' }),
  mkRecord({ paper_id: '2612.00028', title: 'More is different' }),
  mkRecord({ paper_id: '2612.00029', title: 'Moore graphs' }),
  mkRecord({ paper_id: '2612.00030', abstract: 'We use the Muller method.' }),
  // One part of `Sobolev-Poincaré` in the title, the other in the abstract.
  mkRecord({
    paper_id: '2612.00031',
    title: 'Sobolev embeddings on metric spaces',
    abstract: 'We prove a Poincaré inequality.',
  }),
  // `ễ` (U+1EC5) and `ộ` (U+1ED9) carry two marks each and sit outside the author
  // fold's U+00C0–U+017F range: only the tokenizer's `remove_diacritics 2` strips them.
  mkRecord({ paper_id: '2612.00032', authors: 'Nguyễn Văn Hộ' }),
];

const SOBOLEV_POINCARE = ['2504.03449', '2611.06646', '2612.00001', '2612.00002'];
const MULLER = ['2612.00011', '2612.00012', '2612.00013'];
const KJARGARD = ['2612.00014', '2612.00015', '2612.00016', '2612.00017'];

/** Each query and the papers of {@link SPELLING_RECORDS} arXiv's search returns for it. */
const SPELLING_CASES: readonly (readonly [query: string, ids: readonly string[]])[] = [
  // #106: a word matches inside a hyphenated compound in titles, abstracts, comments, and journal refs.
  ['ti:polytopic AND ti:Sobolev', ['2504.03449', '2611.06646']],
  ['ti:Muller', ['2611.03145', '2612.00027']],
  // The parts are AND-ed: a title holding one of them does not match.
  ['ti:Sobolev-Poincaré', SOBOLEV_POINCARE],
  ['ti:Poincaré', SOBOLEV_POINCARE],
  // `all:` ANDs the parts within each column, so two columns holding one each do not match (#113).
  ['all:Sobolev-Poincaré', SOBOLEV_POINCARE],
  ['ti:"Sobolev-Poincaré"', ['2504.03449', '2611.06646', '2612.00002']],
  ['ti:k_t', ['2612.00003']],
  ['abs:ray', ['2612.00007']],
  ['abs:x-ray', ['2612.00007']],
  ['co:ready', ['2612.00008']],
  ['jr:"1-10"', ['2612.00005', '2612.00006']],
  // A hyphenated author name stays one word.
  ['au:jarillo', ['2612.00010']],
  ['au:jarillo-herrero', ['2612.00009']],
  ['all:jarillo-herrero', ['2612.00009']],
  ['jarillo-herrero', ['2612.00009']],
  // #107: arXiv's author search reads these spellings as one name.
  ['au:Mueller', MULLER],
  ['au:Müller', MULLER],
  ['au:Muller', MULLER],
  ['au:Kjargaard', KJARGARD],
  ['au:Kjærgaard', KJARGARD],
  ['au:Norskov', ['2612.00018', '2612.00019']],
  ['au:Nørskov', ['2612.00018', '2612.00019']],
  ['au:Joa', ['2612.00020', '2612.00021']],
  ['au:João', ['2612.00020', '2612.00021']],
  ['au:Nguyen', ['2612.00032']],
  ['au:Ho', ['2612.00032']],
  ['Mueller', [...MULLER, '2612.00026']],
  // And keeps these apart.
  ['au:Yue', ['2612.00022']],
  ['au:Yu', ['2612.00023']],
  ['au:Bauer', ['2612.00024']],
  ['au:Baur', ['2612.00025']],
  // Titles and abstracts match every spelling as written.
  ['ti:Mueller', ['2612.00026']],
  ['ti:Moore', ['2612.00029']],
  ['ti:More', ['2612.00028']],
  ['abs:Mueller', []],
];

// Issues #106 and #107 — the tokenizer splits every column at a hyphen, and the
// index folds `authors` as arXiv's author search does, the hyphen kept inside
// one word.
describe('MirrorStore — hyphenated words and arXiv’s author spellings (#106, #107)', () => {
  let dir: string;
  let dbPath: string;
  let store: MirrorStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-mirror-spelling-'));
    dbPath = join(dir, 'mirror.db');
    store = await MirrorStore.open(dbPath);
  });

  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** The ids `query` returns through the translator, sorted; fails the test when it goes live. */
  const idsFor = (query: string): string[] => {
    const translated = translateQuery(query);
    if (translated.route === 'live') throw new Error(`${query} routes live (${translated.reason})`);
    return store
      .search({
        ...(translated.matchExpr !== undefined && { matchExpr: translated.matchExpr }),
        categoryGroups: translated.categoryGroups,
        limit: 50,
        offset: 0,
        sortBy: 'relevance',
        sortOrder: 'descending',
      })
      .papers.map((p) => p.id)
      .sort();
  };

  /** Papers whose index row matches `matchExpr` as written, with no fold applied to it. */
  const indexed = (matchExpr: string): number => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return (
        db
          .query('SELECT COUNT(*) AS n FROM papers_fts WHERE papers_fts MATCH ?')
          .get(matchExpr) as {
          n: number;
        }
      ).n;
    } finally {
      db.close();
    }
  };

  /** SQLite's `integrity_check` and FTS5's rank-1 check of the index against its content view. */
  const checks = (): [string, string] => {
    const db = new Database(dbPath);
    try {
      const integrity = (db.query('PRAGMA integrity_check').get() as { integrity_check: string })
        .integrity_check;
      try {
        db.run(`INSERT INTO papers_fts(papers_fts, rank) VALUES ('integrity-check', 1)`);
        return [integrity, 'ok'];
      } catch (err) {
        return [integrity, (err as Error).message];
      }
    } finally {
      db.close();
    }
  };

  it.each(SPELLING_CASES)('answers %j with the papers arXiv returns', (query, ids) => {
    store.applyBatch(SPELLING_RECORDS, []);
    expect(idsFor(query)).toEqual(ids);
    expect(checks()).toEqual(['ok', 'ok']);
  });

  it('indexes a hyphenated title as its words and a hyphenated author name as one word', () => {
    store.applyBatch(SPELLING_RECORDS, []);
    expect([indexed('title:"Muller"'), indexed('title:"Reed-Muller"')]).toEqual([2, 1]);
    expect([
      indexed(`authors:"${shielded('jarillo')}"`),
      indexed(`authors:"${shielded('herrero')}"`),
    ]).toEqual([1, 0]);
    expect(indexed(`authors:"${shielded(`jarillo${PUA_HYPHEN}herrero`)}"`)).toBe(1);
    expect([
      indexed(`authors:"${shielded('muller')}"`),
      indexed(`authors:"${shielded('mueller')}"`),
    ]).toEqual([3, 0]);
  });

  it('keeps the index folded through inserts, rewrites, and tombstones', () => {
    const paper = (authors: string) =>
      mkRecord({ paper_id: '2612.00011', title: 'Reed-Muller decoding', authors });

    store.applyBatch([paper('Karl Mueller')], []);
    expect([indexed(`authors:"${shielded('muller')}"`), indexed('title:"Muller"')]).toEqual([1, 1]);
    expect(checks()).toEqual(['ok', 'ok']);

    store.applyBatch([paper('Karl Mueller-Lüdenscheidt')], []);
    expect(indexed(`authors:"${shielded('muller')}"`)).toBe(0);
    expect(indexed(`authors:"${shielded(`muller${PUA_HYPHEN}ludenscheidt`)}"`)).toBe(1);
    expect(checks()).toEqual(['ok', 'ok']);

    store.applyBatch([], [{ paper_id: '2612.00011' }]);
    expect([
      indexed(`authors:"${shielded(`muller${PUA_HYPHEN}ludenscheidt`)}"`),
      indexed('title:"Muller"'),
    ]).toEqual([0, 0]);
    expect(checks()).toEqual(['ok', 'ok']);
  });

  it('keeps the fold and the split when FTS5 rebuilds the index from its content', () => {
    store.applyBatch(SPELLING_RECORDS, []);
    const db = new Database(dbPath);
    db.run(`INSERT INTO papers_fts(papers_fts) VALUES ('rebuild')`);
    db.close();

    expect(idsFor('au:Mueller')).toEqual(MULLER);
    expect(idsFor('ti:Muller')).toEqual(['2611.03145', '2612.00027']);
    expect(idsFor('au:jarillo-herrero')).toEqual(['2612.00009']);
    expect(checks()).toEqual(['ok', 'ok']);
  });

  it('rebuilds the index once for a file recording v3 through v8, writing no papers row', async () => {
    store.applyBatch(SPELLING_RECORDS, []);
    const dump = () => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return JSON.stringify([
          db.query('SELECT rowid, * FROM papers ORDER BY rowid').all(),
          db.query('SELECT rowid, * FROM paper_categories ORDER BY rowid').all(),
        ]);
      } finally {
        db.close();
      }
    };
    const rows = dump();
    for (const recorded of [8, 7, 5, 3]) {
      store.close();
      const rewind = new Database(dbPath);
      rewind.run(`UPDATE schema_version SET version = ${recorded}`);
      rewind.close();
      const writes = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      let rebuilt: string[];
      try {
        store = await MirrorStore.open(dbPath);
        rebuilt = writes.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.includes('fts rebuild'));
      } finally {
        writes.mockRestore();
      }
      expect(rebuilt, `from v${recorded}`).toEqual([
        `mirror migration v8→v9 (fts rebuild): ${SPELLING_RECORDS.length}/${SPELLING_RECORDS.length} rows\n`,
      ]);
      expect(store.schemaVersion().current).toBe(9);
      expect(dump()).toBe(rows);
      expect(idsFor('ti:polytopic AND ti:Sobolev')).toEqual(['2504.03449', '2611.06646']);
      expect(idsFor('au:Kjargaard')).toEqual(KJARGARD);
      expect(checks()).toEqual(['ok', 'ok']);
    }
  });
});

// The suite runs on Bun, so the store's better-sqlite3 driver, the one a server
// started with `node` uses, runs only here: the store bundled for Node and
// driven by a `node` child, which reports what each open did.
describe('MirrorStore under Node (better-sqlite3)', () => {
  const STORE_SOURCE = fileURLToPath(
    new URL('../../../../src/services/arxiv/mirror/store.ts', import.meta.url),
  );
  // Inside the project's node_modules, so the bundle's package imports resolve.
  const CACHE_ROOT = fileURLToPath(new URL('../../../../node_modules/.cache/', import.meta.url));

  /**
   * The first `node` on PATH that is Node.js. `bun run` puts a `node` that runs
   * Bun first on the PATH of the scripts it starts, this suite included, and
   * that shim is shared by every Bun install of the same revision, so it can
   * point at a Bun other than the one running this suite: each candidate is
   * asked which runtime it is.
   */
  function realNode(): string {
    for (const entry of (process.env.PATH ?? '').split(delimiter)) {
      const candidate = join(entry, 'node');
      if (!existsSync(candidate)) continue;
      const probe = spawnSync(candidate, ['-p', 'process.versions.bun ?? process.release.name'], {
        encoding: 'utf8',
      });
      if (probe.status === 0 && probe.stdout.trim() === 'node') return candidate;
    }
    throw new Error('No Node.js on PATH: the better-sqlite3 tests need a `node` binary');
  }

  /** What the FTS index holds, read on a separate connection. */
  interface IndexState {
    /** FTS5's rank-1 `'integrity-check'` against the content view: `ok`, or the error it raised. */
    content: string;
    integrity: string;
    /** Index rows holding the unfolded token `tworzydło` in `authors`. */
    unfolded: number;
  }

  /** A store call's result, or the error it threw as the `node` child saw it. */
  type Attempt<T> = T | { code?: string; threw: string };

  /** What the store's checks report on one file of the #108 scenario. */
  interface ContentState {
    content: Attempt<ReturnType<MirrorStore['checkFtsContent']>>;
    failedObjects: string[];
    integrity: ReturnType<MirrorStore['integrityCheck']>;
  }

  /** Each scenario's outcome, as the `node` child reports it. */
  interface NodeReport {
    contentCheck: {
      ftsRewind: readonly string[];
      readOnly: Attempt<ReturnType<MirrorStore['checkFtsContent']>>;
      stray: ContentState;
      tokens: ContentState;
      unindexed: ContentState;
      written: ContentState;
    };
    created: { exists: boolean; version: number };
    failedOpens: {
      afterReader: number;
      afterWriter: number;
      control: number;
      reader: { cause?: string; code: number } | null;
      writer: { cause?: string; code: number } | null;
    };
    folded: IndexState & {
      afterRebuild: IndexState & { tworzydlo: string[] };
      atilgan: string[];
      lojasiewicz: [string[], string[]];
      tworzydlo: string[];
    };
    locked: {
      completedAt?: string;
      ids?: string[];
      status: string;
      write?: string | null;
    };
    migrated: IndexState & {
      atilgan: number;
      before: { atilgan: number; unfolded: number };
      lines: string[];
      rowsKept: boolean;
      tworzydlo: number;
      version: number;
    };
    migratedV7: {
      before: V7FileState;
      interrupted: V7FileState & {
        failure: { code: number; holderPid?: number; reason?: string } | null;
        lines: string[];
      };
      resumed: V7FileState &
        Pick<ContentState, 'integrity'> & {
          content: ReturnType<MirrorStore['checkFtsContent']>;
          lines: string[];
          rowsKept: boolean;
        };
    };
    migratedV8: {
      before: V8FileState;
      interrupted: V8FileState & {
        failure: { code: number; holderPid?: number; reason?: string } | null;
        lines: string[];
      };
      resumed: V8FileState &
        Pick<ContentState, 'integrity'> & {
          /** Papers each query of {@link STEMMING_MATCHES} reaches through the store. */
          answers: Record<string, number>;
          content: ReturnType<MirrorStore['checkFtsContent']>;
          lines: string[];
          rowsKept: boolean;
        };
    };
    overwrittenPage: {
      byCategory: DriverFailure | null;
      byId: DriverFailure | null;
      byTerm: DriverFailure | null;
      opened: string;
      owner: string | null;
    };
    runtime: string;
    spellings: {
      afterWrites: IndexState & { muller: string[] };
      ids: Record<string, string[]>;
    };
  }

  /** A store call's error as the `node` child saw it, and whether {@link isDriverError} takes it as the driver's. */
  interface DriverFailure {
    classified: boolean;
    code: string;
    name: string;
  }

  /**
   * The v7 file of the #107 scenario, read on a separate connection: its
   * recorded version and lease, the rows the index held at each lease renewal,
   * and index rows matching each probe as written.
   */
  interface V7FileState {
    /** `authors:"Kjargard"` shielded: v9's spelling of `Kjærgaard`. */
    kjargard: number;
    leases: string[];
    /** `authors:"Mueller"`, as v7 indexes `Mueller`. */
    mueller: number;
    /** `authors:"Muller"` shielded: v9's spelling of `Mueller`. */
    muller: number;
    renewals: number[];
    /** `title:"Muller"`: a word of `Reed-Muller` once v8 splits it. */
    titleMuller: number;
    version: number;
  }

  /**
   * The v8 file of the #112 scenario, read on a separate connection: its
   * recorded version and lease, the rows the index held at each lease renewal,
   * and index rows matching each probe as written.
   */
  interface V8FileState {
    leases: string[];
    renewals: number[];
    /** `title:twisting`: the `twisted` titles once v9's tokenizer stems both sides. */
    twisting: number;
    /** `authors:"williams"`, as v8 indexes `Williams`. */
    unshielded: number;
    version: number;
    /** `authors:"William"` shielded: v9's spelling of `William`, which `Williams` does not share. */
    william: number;
    /** `authors:"Williams"` shielded: v9's spelling of `Williams`. */
    williams: number;
  }

  /** The schema through v5, then `fts`: a file's schema as a writer of the version `fts` comes from left it. */
  const fixtureStatements = (fts: readonly string[]) => [
    ...MIRROR_PRAGMA_STATEMENTS,
    ...MIRROR_SCHEMA_STATEMENTS,
    ...MIRROR_V4_STATEMENTS,
    ...MIRROR_V5_STATEMENTS,
    ...fts,
  ];
  /** A v6 file's schema as a pre-v7 writer left it: the FTS index holds `authors` as stored. */
  const V6_FIXTURE_STATEMENTS = fixtureStatements(PRE_V7_FTS_STATEMENTS);
  /** A v7 file's schema as release 1.8.2 left it: `authors` folded for #100's letters, `-` kept inside a token. */
  const V7_FIXTURE_STATEMENTS = fixtureStatements(V7_FTS_STATEMENTS);
  /** A v8 file's schema as release 1.8.3 left it: no stemmer, `authors` folded but not shielded. */
  const V8_FIXTURE_STATEMENTS = fixtureStatements(V8_FTS_STATEMENTS);

  /** Each query and the FTS expression the translator emits for it. */
  const matchExprs = (queries: readonly string[]) =>
    queries.map((query) => {
      const translated = translateQuery(query);
      if (translated.route === 'live')
        throw new Error(`${query} routes live (${translated.reason})`);
      return [query, translated.matchExpr];
    });
  /** Each case of {@link SPELLING_CASES} and the FTS expression the translator emits for it. */
  const SPELLING_MATCHES = matchExprs(SPELLING_CASES.map(([query]) => query));
  /** The #112 queries a migrated v8 file answers: a stemmed title word, and two authors Porter would conflate. */
  const STEMMING_MATCHES = matchExprs(['ti:twisting', 'au:Williams', 'au:William']);

  /** `authors:"<value>"` as v9 indexes `value`, already folded: the stem shield after each letter Porter strips. */
  const shieldedAuthor = (folded: string) => JSON.stringify(`authors:"${shielded(folded)}"`);

  /** The insert and update sync triggers as the schema defines them, by name. */
  const FTS_SYNC_TRIGGERS = Object.fromEntries(
    ['papers_ai', 'papers_au'].map((name) => [name, ftsTrigger(name)]),
  );

  const SCRIPT = `
    import { createRequire } from 'node:module';
    import {
      closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, statSync, writeFileSync,
      writeSync,
    } from 'node:fs';
    import { join } from 'node:path';
    const { isDriverError, MirrorStore } = await import(process.env.STORE_BUNDLE);
    const Database = createRequire(process.env.STORE_BUNDLE)('better-sqlite3');
    const dir = process.env.WORK_DIR;
    const fdsOpenOn = (path) => {
      const { dev, ino } = statSync(path);
      let open = 0;
      for (const entry of readdirSync('/dev/fd')) {
        try {
          const fd = fstatSync(Number(entry));
          if (fd.dev === dev && fd.ino === ino) open += 1;
        } catch {}
      }
      return open;
    };
    const codeOf = (fn) => { try { fn(); return null; } catch (err) { return err.code; } };
    const failure = (promise) =>
      promise.then(() => null, (err) => ({ code: err.code, cause: err.cause?.code }));
    const report = { runtime: process.versions.bun ? 'bun' : process.release.name };

    const path = join(dir, 'new', 'mirror.db');
    const writer = await MirrorStore.open(path);
    writer.applyBatch([{
      paper_id: '2401.00001', identifier: 'oai:arXiv.org:2401.00001', datestamp: '2024-01-22',
      title: 'Protein folding', authors: 'A. Author', abstract: 'X', categories: 'cs.LG',
      versions: [{ version: 'v1', date: '2024-01-22T00:00:00Z' }],
    }], []);
    writer.writeHarvestState({
      status: 'complete', completed_at: '2024-02-01T00:00:00.000Z', total_records: 1,
    });
    report.created = { exists: existsSync(path), version: writer.schemaVersion().current };
    writer.close();

    const holder = new Database(path);
    holder.prepare('BEGIN IMMEDIATE').run();
    const opened = await MirrorStore.openReader(path).catch((err) => ({
      status: 'failed', code: err.code, cause: err.cause?.code,
    }));
    if (opened.status === 'open') {
      const { store } = opened;
      report.locked = {
        status: 'open',
        ids: store.search({
          matchExpr: '"protein"', limit: 10, offset: 0, sortBy: 'relevance', sortOrder: 'descending',
        }).papers.map((p) => p.id),
        completedAt: store.readHarvestState().completed_at,
        write: codeOf(() => store.writeHarvestState({ status: 'error' })),
      };
      store.close();
    } else {
      report.locked = opened;
    }
    holder.prepare('COMMIT').run();
    holder.close();

    const broken = join(dir, 'not-a-database.db');
    writeFileSync(broken, 'x'.repeat(4096));
    const live = new Database(broken);
    const control = fdsOpenOn(broken);
    live.close();
    const writerFailure = await failure(MirrorStore.open(broken));
    const afterWriter = fdsOpenOn(broken);
    const readerFailure = await failure(MirrorStore.openReader(broken));
    report.failedOpens = {
      control, writer: writerFailure, afterWriter, reader: readerFailure,
      afterReader: fdsOpenOn(broken),
    };

    // 16 pages of 0xFF from the papers page holding the marker row, as in #76.
    const overwritten = join(dir, 'overwritten-page.db');
    const seeding = await MirrorStore.open(overwritten);
    const record = (paper_id, abstract, categories, doi) => ({
      paper_id, identifier: 'oai:arXiv.org:' + paper_id, datestamp: '2024-02-15', title: 'Paper',
      authors: 'A. Author', abstract, categories, doi,
      versions: [{ version: 'v1', date: '2024-02-15T00:00:00Z' }],
    });
    seeding.applyBatch([
      ...Array.from({ length: 2000 }, (_, i) =>
        record('2301.' + String(i).padStart(5, '0'), 'filler', 'cs.LG')),
      record('2402.99999', 'zymurgy', 'q-fin.TR', '10.76/overwritten-page-marker'),
    ], []);
    seeding.writeHarvestState({ status: 'complete', completed_at: '2024-02-16T00:00:00.000Z' });
    seeding.close();
    const raw = new Database(overwritten);
    raw.pragma('wal_checkpoint(TRUNCATE)');
    const pageSize = raw.pragma('page_size', { simple: true });
    const bytes = readFileSync(overwritten);
    const page = Math.floor(bytes.indexOf('10.76/overwritten-page-marker') / pageSize) + 1;
    const owner = raw.prepare('SELECT name FROM dbstat WHERE pageno = ?').get(page)?.name ?? null;
    raw.close();
    const offset = (page - 1) * pageSize;
    const length = Math.min(16 * pageSize, bytes.length - offset);
    const fd = openSync(overwritten, 'r+');
    writeSync(fd, Buffer.alloc(length, 0xff), 0, length, offset);
    closeSync(fd);
    const driverFailure = (fn) => {
      try { fn(); return null; } catch (err) {
        return { name: err.name, code: err.code, classified: isDriverError(err) };
      }
    };
    const reading = await MirrorStore.openReader(overwritten);
    const page1 = { limit: 2, offset: 0, sortBy: 'relevance', sortOrder: 'descending' };
    report.overwrittenPage = {
      owner,
      opened: reading.status,
      byId: driverFailure(() => reading.store.getPapersByIds(['2402.99999'])),
      byTerm: driverFailure(() => reading.store.search({ ...page1, matchExpr: '"zymurgy"' })),
      byCategory: driverFailure(() => reading.store.search({ ...page1, categoryGroups: [['q-fin.TR']] })),
    };
    reading.store.close();

    // #100: the index folds author names on every write path, and FTS5's own
    // 'rebuild' and rank-1 'integrity-check' agree with it.
    const idsFor = (store, matchExpr) => store.search({
      matchExpr, limit: 10, offset: 0, sortBy: 'published', sortOrder: 'ascending',
    }).papers.map((p) => p.id).sort();
    const tokens = (db, matchExpr) =>
      db.prepare('SELECT COUNT(*) AS n FROM papers_fts WHERE papers_fts MATCH ?').get(matchExpr).n;
    const indexState = (path) => {
      const db = new Database(path);
      let content = 'ok';
      try {
        db.prepare("INSERT INTO papers_fts(papers_fts, rank) VALUES ('integrity-check', 1)").run();
      } catch (err) { content = err.message; }
      const state = {
        content,
        integrity: db.prepare('PRAGMA integrity_check').get().integrity_check,
        unfolded: tokens(db, 'authors:"Tworzydło"'),
      };
      db.close();
      return state;
    };
    const folded = join(dir, 'folded.db');
    const folding = await MirrorStore.open(folded);
    const paper = (paper_id, authors, title = 'Paper') => ({
      paper_id, identifier: 'oai:arXiv.org:' + paper_id, datestamp: '2024-03-01', title, authors,
      abstract: 'X', categories: 'cs.LG', versions: [{ version: 'v1', date: '2024-03-01T00:00:00Z' }],
    });
    folding.applyBatch([
      paper('2605.22701', 'A. Author', 'On Łojasiewicz gradients'),
      paper('2605.22702', 'J. Tworzydlo'),
      paper('2610.24554', 'Yiğit C. Atılgan'),
      paper('2605.99999', 'J. Tworzydło'),
    ], []);
    // A rewrite and a tombstone, through the update and delete triggers.
    folding.applyBatch(
      [paper('2605.22701', 'J. Tworzydło', 'On Łojasiewicz gradients')], [{ paper_id: '2605.99999' }],
    );
    report.folded = {
      tworzydlo: idsFor(folding, ${shieldedAuthor('tworzydlo')}),
      atilgan: idsFor(folding, ${shieldedAuthor('atilgan')}),
      lojasiewicz: [idsFor(folding, 'title:"Łojasiewicz"'), idsFor(folding, 'title:"Lojasiewicz"')],
      ...indexState(folded),
    };
    folding.close();
    const rebuilding = new Database(folded);
    rebuilding.prepare("INSERT INTO papers_fts(papers_fts) VALUES ('rebuild')").run();
    rebuilding.close();
    const rebuilt = await MirrorStore.open(folded);
    report.folded.afterRebuild = {
      tworzydlo: idsFor(rebuilt, ${shieldedAuthor('tworzydlo')}), ...indexState(folded),
    };
    rebuilt.close();

    // #100: a v6 file as a pre-v7 writer left it, migrated by this driver.
    const v6 = join(dir, 'v6.db');
    const building = new Database(v6);
    for (const sql of ${JSON.stringify(V6_FIXTURE_STATEMENTS)}) building.prepare(sql).run();
    building.prepare("INSERT INTO schema_version(version, applied_at) VALUES (6, '2026-11-01T00:00:00.000Z')").run();
    building.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000) INSERT INTO papers(id, version, title, authors, abstract, primary_category, categories, published, updated, latest_version) SELECT printf('2401.%05d', i), '1', 'Paper ' || i, CASE i % 4 WHEN 0 THEN 'J. Tworzydło and Y. C. Atılgan' WHEN 1 THEN 'J. Tworzydlo' ELSE 'A. Author' END, 'Abstract ' || i, 'cs.LG', 'cs.LG', '2024-01-01T00:00:00.000Z', '2024-01-02T00:00:00.000Z', '2024-01-02T00:00:00.000Z' FROM n").run();
    building.prepare("INSERT INTO paper_categories(category, paper_id, updated, published) SELECT 'cs.LG', id, updated, published FROM papers").run();
    const dump = (db) => JSON.stringify([
      db.prepare('SELECT rowid, * FROM papers ORDER BY rowid').all(),
      db.prepare('SELECT rowid, * FROM paper_categories ORDER BY rowid').all(),
    ]);
    const rowsBefore = dump(building);
    const before = {
      unfolded: tokens(building, 'authors:"Tworzydło"'), atilgan: tokens(building, 'authors:"Atilgan"'),
    };
    building.close();
    // What fn returns, and the FTS rebuild's progress lines it writes to stdout.
    const rebuildLines = async (fn) => {
      const stdoutWrite = process.stdout.write;
      const lines = [];
      process.stdout.write = (chunk, ...rest) => {
        if (!String(chunk).includes('fts rebuild')) return stdoutWrite.call(process.stdout, chunk, ...rest);
        lines.push(String(chunk));
        return true;
      };
      try {
        return { result: await fn(), lines };
      } finally {
        process.stdout.write = stdoutWrite;
      }
    };
    const { result: migrating, lines } = await rebuildLines(() => MirrorStore.open(v6));
    const total = (matchExpr) => migrating.search({
      matchExpr, limit: 1, offset: 0, sortBy: 'published', sortOrder: 'ascending',
    }).total;
    report.migrated = {
      before, lines, version: migrating.schemaVersion().current,
      tworzydlo: total(${shieldedAuthor('tworzydlo')}), atilgan: total(${shieldedAuthor('atilgan')}),
    };
    migrating.close();
    const reading6 = new Database(v6, { readonly: true });
    report.migrated.rowsKept = dump(reading6) === rowsBefore;
    reading6.close();
    Object.assign(report.migrated, indexState(v6));

    // #106, #107: hyphenated words and arXiv's author spellings, through this driver.
    const spelled = join(dir, 'spelled.db');
    const spelling = await MirrorStore.open(spelled);
    spelling.applyBatch(${JSON.stringify(SPELLING_RECORDS)}, []);
    report.spellings = {
      ids: Object.fromEntries(
        ${JSON.stringify(SPELLING_MATCHES)}.map(([query, matchExpr]) => [query, idsFor(spelling, matchExpr)]),
      ),
    };
    // A rewrite to a hyphenated name and a tombstone, through the update and delete triggers.
    spelling.applyBatch([{
      paper_id: '2612.00011', identifier: 'oai:arXiv.org:2612.00011', datestamp: '2024-01-22',
      title: 'Default title', authors: 'Hans Müller-Lüdenscheidt', abstract: 'Default abstract.',
      categories: 'cs.LG', versions: [{ version: 'v1', date: '2024-01-22T00:00:00Z' }],
    }], [{ paper_id: '2612.00012' }]);
    report.spellings.afterWrites = {
      muller: idsFor(spelling, ${shieldedAuthor('muller')}), ...indexState(spelled),
    };
    spelling.close();

    // #108: the index checked against the rows it indexes, on files whose
    // schema objects and integrity_check all pass, and on a query-only
    // connection, which refuses the check's INSERT with SQLITE_READONLY.
    const attempt = (fn) => {
      try { return fn(); } catch (err) { return { threw: err.name, code: err.code }; }
    };
    const runOn = (path, ...statements) => {
      const db = new Database(path);
      for (const sql of statements) db.prepare(sql).run();
      db.close();
    };
    const FTS_SYNC_TRIGGERS = ${JSON.stringify(FTS_SYNC_TRIGGERS)};
    const withoutTrigger = (path, name, write) => {
      runOn(path, 'DROP TRIGGER ' + name);
      write();
      runOn(path, FTS_SYNC_TRIGGERS[name]);
    };
    const contentFile = async (name, damage) => {
      const path = join(dir, 'content-' + name + '.db');
      const store = await MirrorStore.open(path);
      store.applyBatch([
        paper('2401.00001', 'A. Author', 'Protein folding'),
        paper('2401.00002', 'B. Author', 'Cosmic background'),
        paper('2401.00003', 'C. Author', 'Graph coloring'),
      ], []);
      damage(path, store);
      const state = {
        failedObjects: store.checkSchemaObjects().filter((o) => o.status !== 'ok').map((o) => o.name),
        integrity: store.integrityCheck(),
        content: attempt(() => store.checkFtsContent()),
      };
      store.close();
      return state;
    };
    const intactPath = join(dir, 'content-intact.db');
    const intact = await MirrorStore.open(intactPath);
    report.contentCheck = {
      ftsRewind: intact.checkSchemaObjects().find((o) => o.name === 'papers_fts').restore,
      written: await contentFile('written', (path, store) =>
        store.applyBatch(
          [paper('2401.00002', 'J. Tworzydło', 'Rewritten title')], [{ paper_id: '2401.00003' }],
        )),
      stray: await contentFile('stray', (path) => runOn(path,
        "INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref) VALUES (999, 'stray', 'stray', 'stray', 'stray', 'stray')")),
      unindexed: await contentFile('unindexed', (path, store) => withoutTrigger(path, 'papers_ai',
        () => store.applyBatch([paper('2401.00004', 'D. Author', 'Unindexed')], []))),
      tokens: await contentFile('tokens', (path, store) => withoutTrigger(path, 'papers_au',
        () => store.applyBatch([paper('2401.00002', 'B. Author', 'Rewritten title')], []))),
    };
    const queryOnly = await MirrorStore.openReader(intactPath);
    report.contentCheck.readOnly = attempt(() => queryOnly.store.checkFtsContent());
    queryOnly.store.close();
    intact.close();

    // #107: a v7 file as release 1.8.2 left it, migrated by this driver. Every
    // lease renewal records how many rows the index holds as it commits; in the
    // first open the second renewal hands the lease to another writer, and the
    // next open, that lease lapsed, refills the index from the top.
    const v7 = join(dir, 'v7.db');
    const building7 = new Database(v7);
    for (const sql of ${JSON.stringify(V7_FIXTURE_STATEMENTS)}) building7.prepare(sql).run();
    building7.prepare("INSERT INTO schema_version(version, applied_at) VALUES (7, '2026-11-20T00:00:00.000Z')").run();
    building7.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000) INSERT INTO papers(id, version, title, authors, abstract, primary_category, categories, published, updated, latest_version) SELECT printf('2401.%05d', i), '1', 'Paper ' || i || CASE WHEN i % 6 = 3 THEN ' on Reed-Muller codes' ELSE '' END, CASE i % 2 WHEN 0 THEN 'Hans Mueller and Morten Kjærgaard' ELSE 'J. Tworzydło' END, 'Abstract ' || i, 'cs.LG', 'cs.LG', '2024-01-01T00:00:00.000Z', '2024-01-02T00:00:00.000Z', '2024-01-02T00:00:00.000Z' FROM n").run();
    building7.prepare("INSERT INTO paper_categories(category, paper_id, updated, published) SELECT 'cs.LG', id, updated, published FROM papers").run();
    const rows7 = dump(building7);
    building7.close();
    const recordRenewals = (path, stealAt) => runOn(path,
      'DROP TRIGGER IF EXISTS record_renewal',
      'DROP TABLE IF EXISTS renewals',
      'CREATE TABLE renewals (indexed INTEGER NOT NULL)',
      "CREATE TRIGGER record_renewal AFTER UPDATE OF renewed_at ON migration_lease BEGIN INSERT INTO renewals(indexed) SELECT COUNT(*) FROM papers_fts_docsize; UPDATE migration_lease SET holder = 'another-writer', pid = 4242 WHERE id = 1 AND (SELECT COUNT(*) FROM renewals) = " + stealAt + '; END');
    const v7State = () => {
      const db = new Database(v7, { readonly: true });
      const state = {
        version: db.prepare('SELECT version FROM schema_version').get().version,
        leases: db.prepare('SELECT holder FROM migration_lease').all().map((r) => r.holder),
        renewals: db.prepare('SELECT indexed FROM renewals ORDER BY rowid').all().map((r) => r.indexed),
        mueller: tokens(db, 'authors:"Mueller"'),
        muller: tokens(db, ${shieldedAuthor('muller')}),
        kjargard: tokens(db, ${shieldedAuthor('kjargard')}),
        titleMuller: tokens(db, 'title:"Muller"'),
      };
      db.close();
      return state;
    };
    recordRenewals(v7, 2);
    report.migratedV7 = { before: v7State() };
    const interrupted = await rebuildLines(() => MirrorStore.open(v7).then(
      (store) => { store.close(); return null; },
      (err) => ({ code: err.code, reason: err.data?.reason, holderPid: err.data?.holderPid }),
    ));
    report.migratedV7.interrupted = {
      failure: interrupted.result, lines: interrupted.lines, ...v7State(),
    };
    runOn(v7, "UPDATE migration_lease SET renewed_at = '2000-01-01T00:00:00.000Z'");
    recordRenewals(v7, 0);
    const resumed = await rebuildLines(async () => {
      const store = await MirrorStore.open(v7);
      try {
        return { integrity: store.integrityCheck(), content: store.checkFtsContent() };
      } finally {
        store.close();
      }
    });
    const reading7 = new Database(v7, { readonly: true });
    const rowsKept7 = dump(reading7) === rows7;
    reading7.close();
    report.migratedV7.resumed = {
      ...resumed.result, lines: resumed.lines, rowsKept: rowsKept7, ...v7State(),
    };

    // #112: a v8 file as release 1.8.3 left it, migrated by this driver, under
    // the same lease handover and lapse as the v7 file.
    const v8 = join(dir, 'v8.db');
    const building8 = new Database(v8);
    for (const sql of ${JSON.stringify(V8_FIXTURE_STATEMENTS)}) building8.prepare(sql).run();
    building8.prepare("INSERT INTO schema_version(version, applied_at) VALUES (8, '2026-11-28T00:00:00.000Z')").run();
    building8.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000) INSERT INTO papers(id, version, title, authors, abstract, primary_category, categories, published, updated, latest_version) SELECT printf('2401.%05d', i), '1', 'Paper ' || i || CASE WHEN i % 6 = 3 THEN ' on twisted bilayers' ELSE '' END, CASE i % 2 WHEN 0 THEN 'R. Williams' ELSE 'A. William' END, 'Abstract ' || i, 'cs.LG', 'cs.LG', '2024-01-01T00:00:00.000Z', '2024-01-02T00:00:00.000Z', '2024-01-02T00:00:00.000Z' FROM n").run();
    building8.prepare("INSERT INTO paper_categories(category, paper_id, updated, published) SELECT 'cs.LG', id, updated, published FROM papers").run();
    const rows8 = dump(building8);
    building8.close();
    const v8State = () => {
      const db = new Database(v8, { readonly: true });
      const state = {
        version: db.prepare('SELECT version FROM schema_version').get().version,
        leases: db.prepare('SELECT holder FROM migration_lease').all().map((r) => r.holder),
        renewals: db.prepare('SELECT indexed FROM renewals ORDER BY rowid').all().map((r) => r.indexed),
        twisting: tokens(db, 'title:twisting'),
        unshielded: tokens(db, 'authors:"williams"'),
        williams: tokens(db, ${shieldedAuthor('williams')}),
        william: tokens(db, ${shieldedAuthor('william')}),
      };
      db.close();
      return state;
    };
    recordRenewals(v8, 2);
    report.migratedV8 = { before: v8State() };
    const interrupted8 = await rebuildLines(() => MirrorStore.open(v8).then(
      (store) => { store.close(); return null; },
      (err) => ({ code: err.code, reason: err.data?.reason, holderPid: err.data?.holderPid }),
    ));
    report.migratedV8.interrupted = {
      failure: interrupted8.result, lines: interrupted8.lines, ...v8State(),
    };
    runOn(v8, "UPDATE migration_lease SET renewed_at = '2000-01-01T00:00:00.000Z'");
    recordRenewals(v8, 0);
    const resumed8 = await rebuildLines(async () => {
      const store = await MirrorStore.open(v8);
      try {
        const reached = (matchExpr) => store.search({
          matchExpr, limit: 1, offset: 0, sortBy: 'published', sortOrder: 'ascending',
        }).total;
        return {
          integrity: store.integrityCheck(),
          content: store.checkFtsContent(),
          answers: Object.fromEntries(
            ${JSON.stringify(STEMMING_MATCHES)}.map(([query, matchExpr]) => [query, reached(matchExpr)]),
          ),
        };
      } finally {
        store.close();
      }
    });
    const reading8 = new Database(v8, { readonly: true });
    const rowsKept8 = dump(reading8) === rows8;
    reading8.close();
    report.migratedV8.resumed = {
      ...resumed8.result, lines: resumed8.lines, rowsKept: rowsKept8, ...v8State(),
    };

    console.log(JSON.stringify(report));
  `;

  let bundleDir: string;
  let workDir: string;
  let report: NodeReport;

  beforeAll(async () => {
    await mkdir(CACHE_ROOT, { recursive: true });
    bundleDir = await mkdtemp(join(CACHE_ROOT, 'arxiv-store-node-'));
    workDir = await mkdtemp(join(tmpdir(), 'arxiv-mirror-node-test-'));
    const built = await Bun.build({
      entrypoints: [STORE_SOURCE],
      outdir: bundleDir,
      target: 'node',
      format: 'esm',
      packages: 'external',
    });
    if (!built.success) throw new AggregateError(built.logs, 'Bundling the store for Node failed');

    const child = spawn(realNode(), ['--input-type=module', '-e', SCRIPT], {
      env: { ...process.env, STORE_BUNDLE: join(bundleDir, 'store.js'), WORK_DIR: workDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const line = stdout.trim().split('\n').at(-1);
    if (code !== 0 || !line) throw new Error(`node exited ${code}: ${stderr}`);
    report = JSON.parse(line) as NodeReport;
    if (report.runtime !== 'node') throw new Error(`the store ran on ${report.runtime}, not Node`);
  }, 30_000);

  afterAll(async () => {
    await rm(bundleDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  it('creates a missing file, and its directory, at the current schema', () => {
    expect(report.created).toEqual({ exists: true, version: MIRROR_SCHEMA_VERSION });
  });

  it('serves a current file while another connection holds the write lock, refusing every write', () => {
    expect(report.locked).toEqual({
      status: 'open',
      ids: ['2401.00001'],
      completedAt: '2024-02-01T00:00:00.000Z',
      write: 'SQLITE_READONLY',
    });
  });

  it('releases the file after a failed writer open and a failed reader open', () => {
    expect(report.failedOpens).toEqual({
      control: 1,
      writer: { code: JsonRpcErrorCode.DatabaseError, cause: 'SQLITE_NOTADB' },
      afterWriter: 0,
      reader: { code: JsonRpcErrorCode.DatabaseError, cause: 'SQLITE_NOTADB' },
      afterReader: 0,
    });
  });

  it('raises an overwritten page at query time as an error isDriverError takes as the driver’s (#76)', () => {
    const corrupt = { name: 'SqliteError', code: 'SQLITE_CORRUPT', classified: true };
    expect(report.overwrittenPage).toEqual({
      owner: 'papers',
      opened: 'open',
      byId: corrupt,
      byTerm: corrupt,
      byCategory: corrupt,
    });
  });

  it('checks the FTS index against the rows it indexes, reading only SQLITE_CORRUPT_VTAB as drift (#108)', () => {
    const { ftsRewind, ...files } = report.contentCheck;
    // The version before v9's rebuild, the last migration that rebuilds the index.
    expect(ftsRewind).toEqual(['UPDATE schema_version SET version = 8']);
    const intact = { failedObjects: [], integrity: { ok: true, results: ['integrity_check: ok'] } };
    const differs = { status: 'differs', restore: ftsRewind };
    expect(files).toEqual({
      written: { ...intact, content: { status: 'ok' } },
      stray: { ...intact, content: differs },
      unindexed: { ...intact, content: differs },
      tokens: { ...intact, content: differs },
      readOnly: { threw: 'SqliteError', code: 'SQLITE_READONLY' },
    });
  });

  it('keeps author names folded through inserts, a rewrite, a tombstone, and an FTS5 rebuild (#100)', () => {
    const intact = { content: 'ok', integrity: 'ok', unfolded: 0 };
    expect(report.folded).toEqual({
      tworzydlo: ['2605.22701', '2605.22702'],
      atilgan: ['2610.24554'],
      // Titles keep their letters, as arXiv's title search does.
      lojasiewicz: [['2605.22701'], []],
      ...intact,
      afterRebuild: { tworzydlo: ['2605.22701', '2605.22702'], ...intact },
    });
  });

  it('migrates a v6 file to v9 in one rebuild of 5,000-row batches, every row as it was and the index folded (#100)', () => {
    expect(report.migrated).toEqual({
      before: { unfolded: 1_500, atilgan: 0 },
      lines: [
        'mirror migration v8→v9 (fts rebuild): 5000/6000 rows\n',
        'mirror migration v8→v9 (fts rebuild): 6000/6000 rows\n',
      ],
      version: MIRROR_SCHEMA_VERSION,
      rowsKept: true,
      tworzydlo: 3_000,
      atilgan: 1_500,
      content: 'ok',
      integrity: 'ok',
      unfolded: 0,
    });
  });

  it('migrates a v7 file to v9 under the migration lease, a renewal per 5,000-row window, and restarts the refill from the top after an interruption (#107)', () => {
    const { before, interrupted, resumed } = report.migratedV7;
    // The fixture as v7 indexes it: `Mueller` as written, `Reed-Muller` one word.
    expect(before).toEqual({
      version: 7,
      leases: [],
      renewals: [],
      mueller: 3_000,
      muller: 0,
      kjargard: 0,
      titleMuller: 0,
    });
    expect(interrupted).toEqual({
      failure: { code: JsonRpcErrorCode.Conflict, reason: 'migration_lease_lost', holderPid: 4242 },
      lines: ['mirror migration v8→v9 (fts rebuild): 5000/6000 rows\n'],
      version: 7,
      leases: ['another-writer'],
      renewals: [0, 5_000],
      // Half an index, as v9 defines it: the first window's papers only.
      mueller: 0,
      muller: 2_500,
      kjargard: 2_500,
      titleMuller: 833,
    });
    expect(resumed).toEqual({
      lines: [
        'mirror migration v8→v9 (fts rebuild): 5000/6000 rows\n',
        'mirror migration v8→v9 (fts rebuild): 6000/6000 rows\n',
      ],
      // The drop and recreate, then each window, commit under the lease: a renewal apiece.
      renewals: [0, 5_000, 6_000],
      version: 9,
      leases: [],
      integrity: { ok: true, results: ['integrity_check: ok'] },
      content: { status: 'ok' },
      rowsKept: true,
      mueller: 0,
      muller: 3_000,
      kjargard: 3_000,
      titleMuller: 1_000,
    });
  });

  it('migrates a v8 file to v9 under the migration lease, a renewal per 5,000-row window, and restarts the refill from the top after an interruption (#112)', () => {
    const { before, interrupted, resumed } = report.migratedV8;
    // The fixture as v8 indexes it: every word as written, `Williams` unshielded.
    expect(before).toEqual({
      version: 8,
      leases: [],
      renewals: [],
      twisting: 0,
      unshielded: 3_000,
      williams: 0,
      william: 0,
    });
    expect(interrupted).toEqual({
      failure: { code: JsonRpcErrorCode.Conflict, reason: 'migration_lease_lost', holderPid: 4242 },
      lines: ['mirror migration v8→v9 (fts rebuild): 5000/6000 rows\n'],
      version: 8,
      leases: ['another-writer'],
      renewals: [0, 5_000],
      // Half an index, as v9 defines it: the first window's papers only.
      twisting: 833,
      unshielded: 0,
      williams: 2_500,
      william: 2_500,
    });
    expect(resumed).toEqual({
      lines: [
        'mirror migration v8→v9 (fts rebuild): 5000/6000 rows\n',
        'mirror migration v8→v9 (fts rebuild): 6000/6000 rows\n',
      ],
      // The drop and recreate, then each window, commit under the lease: a renewal apiece.
      renewals: [0, 5_000, 6_000],
      version: 9,
      leases: [],
      integrity: { ok: true, results: ['integrity_check: ok'] },
      content: { status: 'ok' },
      rowsKept: true,
      twisting: 1_000,
      unshielded: 0,
      williams: 3_000,
      william: 3_000,
      // Titles stemmed as arXiv stems them; author names kept apart as arXiv keeps them.
      answers: { 'ti:twisting': 1_000, 'au:Williams': 3_000, 'au:William': 3_000 },
    });
  });

  it('answers the hyphen and author-spelling cases as arXiv does, through every write path (#106, #107)', () => {
    expect(report.spellings).toEqual({
      ids: Object.fromEntries(SPELLING_CASES),
      afterWrites: { muller: ['2612.00013'], content: 'ok', integrity: 'ok', unfolded: 0 },
    });
  });
});

describe('rawToRow', () => {
  it('uses the latest version date as updated and the earliest as published', () => {
    const row = rawToRow(
      mkRecord({
        versions: [
          { version: 'v1', date: '2024-01-22T00:00:00Z' },
          { version: 'v3', date: '2024-04-10T00:00:00Z' },
          { version: 'v2', date: '2024-02-01T00:00:00Z' },
        ],
      }),
    );
    // normalizeDateToIso always uses toISOString() which includes milliseconds.
    expect(row.published).toBe('2024-01-22T00:00:00.000Z');
    expect(row.updated).toBe('2024-04-10T00:00:00.000Z');
    expect(row.version).toBe('3');
  });

  it('picks the first category token as primary', () => {
    const row = rawToRow(mkRecord({ categories: 'physics.optics cs.LG' }));
    expect(row.primary_category).toBe('physics.optics');
    expect(row.categories).toBe('physics.optics cs.LG');
  });

  // Issue #89 — the row holds the text the arXiv API serves, not arXivRaw's TeX.
  it('converts TeX in the five text columns after collapsing their whitespace, and leaves the DOI', () => {
    const row = rawToRow(
      mkRecord({
        title: 'From Sm{\\o}r-re-br{\\o}d\n  to Subwords',
        authors: "O. Barrag\\'an and\n  A. Petralia",
        abstract:
          'Optical (3300-9700 \\AA) spectra\nof [$\\alpha$/Fe] stars at $\\ell_\\phi$, $\\varphi$.',
        comments: '\\copyright 2026 IEEE;  {\\dag} equal',
        journal_ref: "Proc. Vald\\'es 3 (1999)",
        doi: "10.1/a\\'b",
      }),
    );
    expect(row).toMatchObject({
      title: 'From Smør-re-brød to Subwords',
      authors: 'O. Barragán and A. Petralia',
      abstract: 'Optical (3300-9700 Å) spectra of [$α$/Fe] stars at $\\ell_φ$, $\\varphi$.',
      comment: '©2026 IEEE; † equal',
      journal_ref: 'Proc. Valdés 3 (1999)',
      doi: "10.1/a\\'b",
    });
  });

  it('keeps the space a name-ending macro would take from the and after it', () => {
    expect(rawToRow(mkRecord({ authors: 'K. Gr\\o and \\ss & B. Lee' })).authors).toBe(
      'K. Grø and ß & B. Lee',
    );
  });

  it('indexes the converted text, so a search meets either spelling of an accented name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arxiv-store-tex-'));
    const store = await MirrorStore.open(join(dir, 'mirror.db'));
    try {
      store.applyBatch(
        [
          mkRecord({
            paper_id: '2504.01540',
            title: 'From Sm{\\o}r-re-br{\\o}d to Subwords',
            authors: "O. Barrag\\'an and A. Petralia",
          }),
        ],
        [],
      );
      const ids = (matchExpr: string) =>
        store
          .search({ matchExpr, limit: 10, offset: 0, sortBy: 'relevance', sortOrder: 'descending' })
          .papers.map((paper) => paper.id);
      /** The papers `au:<value>` reaches, its value folded as the translator folds it. */
      const byAuthor = (value: string) => {
        const translated = translateQuery(`au:${value}`);
        if (translated.route === 'live' || translated.matchExpr === undefined) {
          throw new Error(`au:${value} reaches no FTS expression`);
        }
        return ids(translated.matchExpr);
      };
      expect(byAuthor('barragan')).toEqual(['2504.01540']);
      expect(byAuthor('Barragán')).toEqual(['2504.01540']);
      expect(ids('title:"Smør-re-brød"')).toEqual(['2504.01540']);
      // arXiv's own search matches no TeX spelling; neither does the index now.
      expect(ids(`authors:"${shielded('barrag an')}"`)).toEqual([]);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
