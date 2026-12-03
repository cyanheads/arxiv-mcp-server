/**
 * @fileoverview Verify the mirror SQLite file: its schema version (opening it
 * runs any migration it still needs, so this upgrades an older file first),
 * each object a migration redefines — the date and paper_id indexes, the fill
 * trigger, and the FTS index with its content view and sync triggers — against
 * the schema module's definition, then PRAGMA integrity_check, then the FTS
 * index against the `papers` rows it indexes (FTS5's rank-1 integrity-check).
 * Exits non-zero on any failure so cron / health-check jobs can surface it
 * immediately. A missing or redefined object is reported with the statements
 * that restore it, each printed once; no open restores one, this script's
 * included. For an index or the fill trigger they are its drop and its create.
 * For a part of the FTS index, and for an index that disagrees with `papers`,
 * the statement rewinds the recorded schema version to the one before the
 * last migration that rebuilds the index, so the next writer open, this
 * script's included, rebuilds it under the migration lease: only a rebuild
 * repairs an index that has drifted from `papers`. A file integrity_check finds
 * damaged fails there, before the content check runs, with no rewind: a
 * rebuild repairs drift, not damaged pages.
 *
 * The content check runs as an `INSERT`, so it holds the database write lock
 * until it finishes, for a time linear in the rows indexed (about three
 * minutes on a full-size mirror: it re-folds every author list and re-stems
 * every column). A refresh, harvest, or second verify that opens the
 * file or commits a page meanwhile fails on SQLITE_BUSY after the writer's 5 s
 * busy timeout (a harvest's next run resumes from its last committed
 * checkpoint); the server's query-only reads never wait. Run verify outside a
 * refresh.
 *
 * Usage:
 *   bun run mirror:verify
 *
 * Exit status:
 *   0   the file is on the current schema, holds every object a migration
 *       redefines as the schema defines it, passes integrity_check, and its
 *       FTS index matches `papers`
 *   1   a check or the schema migration failed, or a check could not run
 *       (another writer held the lock past the busy timeout)
 *   75  another writer is migrating the mirror file's schema; nothing changed,
 *       verify again once it finishes (the message names its pid)
 *
 * @module scripts/arxiv-mirror-verify
 */

import { getServerConfig } from '@/config/server-config.js';
import { openStore } from '@/services/arxiv/mirror/index.js';
import { exitIfMirrorBusy } from './_mirror-context.js';

async function main(): Promise<void> {
  const config = getServerConfig();
  console.log(`Verifying mirror at ${config.mirrorPath}`);
  try {
    // Opening the store applies any pending schema migration, so the version
    // reported below is the one this run left behind.
    const store = await openStore(config.mirrorPath);
    const state = store.readHarvestState();
    console.log(
      `Harvest status: ${state.status} (records=${state.total_records ?? '?'} lastDatestamp=${state.last_datestamp ?? '?'})`,
    );
    const schema = store.schemaVersion();
    console.log(`Schema version: ${schema.current} (expected ${schema.expected})`);
    if (schema.current !== schema.expected) {
      console.error(`Schema migration to v${schema.expected} did not complete`);
      process.exit(1);
    }
    const objects = store.checkSchemaObjects();
    const described = (o: (typeof objects)[number]) =>
      o.status === 'differs' ? `differs from schema v${schema.expected}` : o.status;
    console.log('Schema objects:');
    for (const o of objects) console.log(`  ${o.type} ${o.name}: ${described(o)}`);
    const broken = objects.filter((o) => o.status !== 'ok');
    if (broken.length > 0) {
      const named = broken.map(
        (o) => `${o.type} ${o.name} ${o.status === 'missing' ? 'is missing' : described(o)}`,
      );
      console.error(
        `Schema objects FAILED: ${named.join('; ')}. Opening the file does not rebuild them; run these statements against it, then verify again:`,
      );
      for (const sql of new Set(broken.flatMap((o) => o.restore))) console.error(`${sql};`);
      process.exit(1);
    }
    const result = store.integrityCheck();
    for (const line of result.results) console.log(`  ${line}`);
    if (!result.ok) {
      console.error('Integrity check FAILED');
      process.exit(1);
    }
    const content = store.checkFtsContent();
    console.log(`  papers_fts against papers: ${content.status}`);
    if (content.status === 'differs') {
      console.error(
        'Full-text index FAILED: papers_fts disagrees with the papers rows it indexes. Opening the file does not rebuild it; run this statement against it, then verify again:',
      );
      for (const sql of content.restore) console.error(`${sql};`);
      process.exit(1);
    }
    console.log('Mirror OK');
  } catch (err) {
    exitIfMirrorBusy('Verify', err);
    console.error('Verify failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

void main();
