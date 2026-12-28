/**
 * @fileoverview Tests for the mirror harvest runner — where a run starts
 * (saved resumption token vs. `from=last_datestamp`), what it persists as it
 * goes, the write-path index its lookups by paper_id use (#50, #85), the
 * deadline that stops it after a whole page (#39), which writes keep the token
 * for a later run (#62), the stalled token recovery that fails a run (#59), the
 * outage wait only `init` runs (#61), the run on a file another writer is
 * migrating (#71), `mirror:verify` on a file missing an index or trigger or
 * whose FTS index disagrees with `papers` (#108), and the mirror scripts run
 * from an installed package (#75).
 * Drives the real `MirrorStore` on a temp file; only `fetch` (the OAI endpoint)
 * is stubbed, except in the real-process blocks, which run the mirror scripts
 * against a loopback OAI endpoint or, for the installed package, against stub
 * server modules.
 * @module services/arxiv/mirror/runner.test
 */

import { Database } from 'bun:sqlite';
import { type ChildProcess, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { worstCasePageFetchMs } from '@/services/arxiv/mirror/harvester.js';
import { runHarvest } from '@/services/arxiv/mirror/runner.js';
import { MIRROR_FTS_STATEMENTS, MIRROR_SCHEMA_VERSION } from '@/services/arxiv/mirror/schema.js';
import { MirrorStore, openStore, resetStore } from '@/services/arxiv/mirror/store.js';
import { shielded } from '../../../helpers/author-shield.js';
import { V7_FTS_STATEMENTS } from '../../../helpers/v7-fts-statements.js';
import { V8_FTS_STATEMENTS } from '../../../helpers/v8-fts-statements.js';

const config = {
  apiTimeoutMs: 15_000,
  mirrorPath: '',
  mirrorOaiBaseUrl: 'https://oai.test/oai',
  mirrorOaiAuthorization: undefined as string | undefined,
  mirrorOaiRequestDelayMs: 0,
};

vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => config }));

/** Rejects any call a test has not stubbed; each `mockReset` restores this. */
const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
  throw new Error(`unmocked fetch: ${url}`);
});
vi.stubGlobal('fetch', mockFetch);

/** A request's URL when it goes to the stubbed OAI host; a request to any other host throws. */
function oaiUrl(url: string): URL {
  const parsed = new URL(url);
  if (parsed.hostname !== 'oai.test') throw new Error(`unmocked fetch: ${url}`);
  return parsed;
}

// ---------------------------------------------------------------------------
// OAI response builders
// ---------------------------------------------------------------------------

const record = (id: string, datestamp: string): string => `
  <record>
    <header><identifier>oai:arXiv.org:${id}</identifier><datestamp>${datestamp}</datestamp></header>
    <metadata><arXivRaw>
      <id>${id}</id><title>Paper ${id}</title><authors>A. Author</authors>
      <categories>cs.LG math.AP</categories><abstract>Abstract of ${id}.</abstract>
      <version version="v1"><date>Mon, 1 Jun 2026 00:00:00 GMT</date></version>
    </arXivRaw></metadata>
  </record>`;

const listRecords = (records: string[], token?: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/"><ListRecords>${records.join('')}${
    token ? `<resumptionToken expirationDate="2026-06-05T00:00:00Z">${token}</resumptionToken>` : ''
  }</ListRecords></OAI-PMH>`;

const BAD_TOKEN = `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/"><error code="badResumptionToken">expired</error></OAI-PMH>`;

/** Requested URLs, in order. */
let requests: URL[];

/** Answer each fetch with the next queued body (status 200 unless given). */
function serve(...bodies: (string | { body: string; status: number })[]): void {
  mockFetch.mockImplementation(async (url, init) => {
    init?.signal?.throwIfAborted();
    requests.push(oaiUrl(url));
    const next = bodies.shift();
    if (next === undefined) throw new Error(`unexpected fetch: ${url}`);
    const { body, status } = typeof next === 'string' ? { body: next, status: 200 } : next;
    return new Response(body, { status, headers: { 'content-type': 'text/xml' } });
  });
}

const tokenOf = (u: URL | undefined) => u?.searchParams.get('resumptionToken') ?? null;
const fromOf = (u: URL | undefined) => u?.searchParams.get('from') ?? null;
/** Each request as its token, or its `from` when it sent none. */
const startOf = (u: URL) => tokenOf(u) ?? fromOf(u);

/**
 * An OAI endpoint with arXiv's own `ListRecords` logic (arXiv/oaipmh
 * `processors/db.py`, `fetch_list.py`, `resume.py`): the list for `from=D` is
 * every record modified on or after D, ordered by (modtime, paper_id) and
 * recomputed on every request, and a token is the request's `from` plus an
 * offset `skip`. When a page spans days, the token's `from` moves to the page's
 * last day and `skip` counts that day's records already shown. `modtimes` maps
 * paper IDs to ISO instants. `touch` re-modifies a record, which moves it to
 * the end of the list. `intercept` sees each request first: a Response it
 * returns answers instead, and a signal it aborts fails the fetch.
 */
function serveArxivList(modtimes: Record<string, string>, pageSize = 3) {
  const modified = new Map(Object.entries(modtimes));
  const dayOf = (instant: string) => instant.slice(0, 10);
  const endpoint = {
    intercept: (_url: URL): Response | undefined => undefined,
    touch: (id: string, instant: string) => void modified.set(id, instant),
    /** The IDs of `modtimes` the mirror does not hold. */
    missing: (store: MirrorStore) => {
      const held = new Set(store.getPapersByIds([...modified.keys()]).map((p) => p.id));
      return [...modified.keys()].filter((id) => !held.has(id));
    },
  };
  mockFetch.mockImplementation(async (url, init) => {
    const u = oaiUrl(url);
    requests.push(u);
    const answer = endpoint.intercept(u);
    init?.signal?.throwIfAborted();
    if (answer) return answer;
    const token = new URLSearchParams(tokenOf(u) ?? '');
    const from = tokenOf(u) ? token.get('from') : fromOf(u);
    const skip = Number(token.get('skip') ?? 0);
    const list = [...modified]
      .filter(([, at]) => !from || dayOf(at) >= from)
      .sort(([a, atA], [b, atB]) => atA.localeCompare(atB) || a.localeCompare(b));
    const window = list.slice(skip, skip + pageSize + 1);
    const over = window[pageSize];
    let next: string | undefined;
    if (over) {
      const lastDay = dayOf(over[1]);
      const sameDay = window.filter(([, at]) => dayOf(at) === lastDay).length;
      next = new URLSearchParams(
        sameDay === window.length
          ? { ...(from && { from }), skip: String(skip + pageSize) }
          : { from: lastDay, skip: String(sameDay - 1) },
      ).toString();
    }
    const page = window.slice(0, pageSize).map(([id, at]) => record(id, dayOf(at)));
    return new Response(listRecords(page, next), { headers: { 'content-type': 'text/xml' } });
  });
  return endpoint;
}

/** `count` records modified on `day`, a second apart, numbered from `first` (`2606.000NN`). */
const modifiedOn = (day: string, first: number, count: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `2606.${String(first + i).padStart(5, '0')}`,
      `${day}T01:00:${String(i).padStart(2, '0')}Z`,
    ]),
  );

const makeCtx = (signal = new AbortController().signal) => ({
  log: { debug: vi.fn(), info: vi.fn(), notice: vi.fn(), warning: vi.fn(), error: vi.fn() },
  signal,
});

/** Query plans for the two lookups a record write and a tombstone cascade make by paper_id. */
function writePathPlans(path: string): string[] {
  const db = new Database(path, { readonly: true });
  const plans = [
    `EXPLAIN QUERY PLAN DELETE FROM paper_categories WHERE paper_id = ?`,
    `EXPLAIN QUERY PLAN SELECT 1 FROM paper_categories WHERE paper_id = ?`,
  ].map((sql) =>
    (db.prepare(sql).all('2606.00001') as { detail: string }[]).map((r) => r.detail).join(' | '),
  );
  db.close();
  return plans;
}

const INDEXED_LOOKUP =
  /^SEARCH paper_categories USING (COVERING )?INDEX paper_categories_paper_id_idx \(paper_id=\?\)$/;

describe('runHarvest', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arxiv-runner-test-'));
    config.mirrorPath = join(dir, 'mirror.db');
    requests = [];
    mockFetch.mockReset();
  });

  afterEach(async () => {
    resetStore();
    await rm(dir, { recursive: true, force: true });
  });

  /** Seed papers plus a harvest_state row through the shared store handle. */
  async function seed(
    state: Parameters<MirrorStore['writeHarvestState']>[0],
  ): Promise<MirrorStore> {
    const store = await openStore(config.mirrorPath);
    store.writeHarvestState(state);
    return store;
  }

  // -------------------------------------------------------------------------
  // Where a run starts
  // -------------------------------------------------------------------------

  describe('start position', () => {
    it('starts a refresh after a completed run from last_datestamp (inclusive)', async () => {
      await seed({ status: 'complete', last_datestamp: '2026-06-03', completed_at: 'c' });
      serve(listRecords([record('2606.00001', '2026-06-03')]));

      await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(requests).toHaveLength(1);
      expect(tokenOf(requests[0])).toBeNull();
      expect(fromOf(requests[0])).toBe('2026-06-03');
    });

    it('sends the authorization the endpoint’s base URL carried, and none without one', async () => {
      const authorizations = async () => {
        mockFetch.mockClear();
        serve(listRecords([record('2606.00001', '2026-06-03')]));
        await runHarvest(makeCtx(), { mode: 'refresh' });
        return mockFetch.mock.calls.map(([, init]) =>
          new Headers(init?.headers).get('authorization'),
        );
      };
      expect(await authorizations()).toEqual([null]);
      config.mirrorOaiAuthorization = 'Basic b3A6c2VjcmV0';
      try {
        expect(await authorizations()).toEqual(['Basic b3A6c2VjcmV0']);
      } finally {
        config.mirrorOaiAuthorization = undefined;
      }
    });

    it('resumes a refresh that stopped before draining from its saved token (#50)', async () => {
      await seed({
        status: 'in_progress',
        last_datestamp: '2026-06-04',
        resumption_token: 'saved-tok',
      });
      serve(listRecords([record('2606.00002', '2026-06-04')]));

      await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(tokenOf(requests[0])).toBe('saved-tok');
      expect(fromOf(requests[0])).toBeNull();
    });

    it('resumes from the saved token after a run that ended in error (#50)', async () => {
      await seed({ status: 'error', last_datestamp: '2026-06-04', resumption_token: 'saved-tok' });
      serve(listRecords([record('2606.00002', '2026-06-04')]));

      await runHarvest(makeCtx(), { mode: 'init' });

      expect(tokenOf(requests[0])).toBe('saved-tok');
    });

    it('falls back to from=last_datestamp when the saved token is rejected (#50)', async () => {
      await seed({
        status: 'in_progress',
        last_datestamp: '2026-06-04',
        resumption_token: 'stale-tok',
      });
      serve(BAD_TOKEN, listRecords([record('2606.00003', '2026-06-04')]));

      const result = await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(requests.map((u) => [tokenOf(u), fromOf(u)])).toEqual([
        ['stale-tok', null],
        [null, '2026-06-04'],
      ]);
      expect(result.drained).toBe(true);
    });

    it('keeps the saved token through the start-of-run write (#50)', async () => {
      // A run that fails before its first page must leave the token it started
      // from, or the next run loses its place inside the datestamp.
      await seed({
        status: 'in_progress',
        last_datestamp: '2026-06-04',
        resumption_token: 'saved-tok',
      });
      const store = await openStore(config.mirrorPath);
      let tokenDuringFirstFetch: string | undefined;
      mockFetch.mockImplementation(async (url) => {
        requests.push(new URL(url));
        // A run killed here never reaches its catch: this is the state it leaves.
        tokenDuringFirstFetch = store.readHarvestState().resumption_token;
        return new Response('Bad request', { status: 400 });
      });

      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toThrow(/HTTP 400/);

      expect(tokenDuringFirstFetch).toBe('saved-tok');
      const state = (await openStore(config.mirrorPath)).readHarvestState();
      expect(state.status).toBe('error');
      expect(state.resumption_token).toBe('saved-tok');
      expect(state.last_datestamp).toBe('2026-06-04');
    });

    it('writes complete and clears the token once the list drains', async () => {
      const store = await seed({
        status: 'in_progress',
        last_datestamp: '2026-06-04',
        resumption_token: 'saved-tok',
      });
      serve(listRecords([record('2606.00004', '2026-06-05')], 'next-tok'), listRecords([]));

      const result = await runHarvest(makeCtx(), { mode: 'refresh' });

      const state = store.readHarvestState();
      expect(state.status).toBe('complete');
      expect(state.resumption_token).toBeUndefined();
      expect(state.completed_at).toBeDefined();
      expect(state.last_datestamp).toBe('2026-06-05');
      expect(tokenOf(requests[1])).toBe('next-tok');
      expect(result).toMatchObject({
        drained: true,
        pagesFetched: 2,
        recordsApplied: 1,
        lastDatestamp: '2026-06-05',
        totalRecords: 1,
      });
    });

    it("checkpoints this run's start time, not the previous run's", async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-03',
        started_at: '2020-01-01T00:00:00.000Z',
        completed_at: '2020-01-01T01:00:00.000Z',
      });
      serve(listRecords([record('2606.00001', '2026-06-03')], 'tok-1'), listRecords([]));
      const seen: (string | undefined)[] = [];

      const before = new Date().toISOString();
      await runHarvest(makeCtx(), {
        mode: 'refresh',
        onProgress: () => seen.push(store.readHarvestState().started_at),
      });
      const after = new Date().toISOString();

      // Every checkpoint, and the completed state, carry one start time taken
      // during this run.
      const [startedAt] = seen;
      expect(startedAt! >= before && startedAt! <= after, String(startedAt)).toBe(true);
      expect(seen).toEqual([startedAt, startedAt]);
      expect(store.readHarvestState().started_at).toBe(startedAt);
    });
  });

  // -------------------------------------------------------------------------
  // Write-path index (#50)
  // -------------------------------------------------------------------------

  describe('write-path index on paper_categories(paper_id)', () => {
    it('serves every lookup by paper_id in a file MirrorStore.open created (#85)', async () => {
      const store = await MirrorStore.open(config.mirrorPath);
      expect(store.schemaVersion().current).toBe(MIRROR_SCHEMA_VERSION);
      store.close();

      for (const plan of writePathPlans(config.mirrorPath)) expect(plan).toMatch(INDEXED_LOOKUP);
    });

    it('is the schema’s, so a run changes no schema object before its first page (#85)', async () => {
      (await MirrorStore.open(config.mirrorPath)).close();
      // SQLite's schema cookie, which every CREATE or DROP advances.
      const cookie = () => {
        const db = new Database(config.mirrorPath, { readonly: true });
        const { schema_version } = db.query('PRAGMA schema_version').get() as {
          schema_version: number;
        };
        db.close();
        return schema_version;
      };
      const before = cookie();
      // The first fetch fails, so everything the run did came before its first page.
      serve({ body: 'Bad request', status: 400 });

      await expect(runHarvest(makeCtx(), { mode: 'init' })).rejects.toThrow(/HTTP 400/);

      expect(cookie()).toBe(before);
      for (const plan of writePathPlans(config.mirrorPath)) expect(plan).toMatch(INDEXED_LOOKUP);
    });
  });

  // -------------------------------------------------------------------------
  // Deadline (#39)
  // -------------------------------------------------------------------------

  describe('deadline', () => {
    /** Pages p1..pN, each with one record stamped `2026-06-0<n>`, the last one terminal. */
    const pages = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        listRecords(
          [record(`2606.0000${i + 1}`, `2026-06-0${i + 1}`)],
          i < n - 1 ? `tok-${i + 1}` : undefined,
        ),
      );

    it('stops after a whole page once no further page cycle fits, leaving a datestamp checkpoint with no token past the start datestamp (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-05-31',
        completed_at: '2026-06-01T00:00:00.000Z',
        total_records: 0,
      });
      serve(...pages(3));

      const result = await runHarvest(makeCtx(), { mode: 'refresh', deadline: Date.now() });

      expect(requests).toHaveLength(1);
      expect(result).toMatchObject({
        drained: false,
        pagesFetched: 1,
        recordsApplied: 1,
        lastDatestamp: '2026-06-01',
      });
      const state = store.readHarvestState();
      expect(state.status).toBe('in_progress');
      expect(state.resumption_token).toBeUndefined();
      expect(state.last_datestamp).toBe('2026-06-01');
      expect(state.completed_at).toBe('2026-06-01T00:00:00.000Z');
      expect(store.countPapers()).toBe(1);
    });

    it('lets the next run restart at the datestamp checkpoint the stopped run left (#62)', async () => {
      await seed({ status: 'complete', last_datestamp: '2026-05-31', completed_at: 'c' });
      serve(...pages(3));
      await runHarvest(makeCtx(), { mode: 'refresh', deadline: Date.now() });

      const result = await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(requests.map(startOf)).toEqual(['2026-05-31', '2026-06-01', 'tok-2']);
      expect(result.drained).toBe(true);
      expect((await openStore(config.mirrorPath)).countPapers()).toBe(3);
    });

    it('reserves one worst-case page fetch before the deadline, not just the time left', async () => {
      // At these settings a page fetch can take ~105 s (three attempts at the
      // 15 s timeout plus two 30 s backoffs), so 100 s is not enough room.
      expect(worstCasePageFetchMs(harvestOptions())).toBe(105_000);
      expect(worstCasePageFetchMs({ ...harvestOptions(), requestDelayMs: 3000 })).toBe(108_000);
      await seed({ status: 'complete', last_datestamp: '2026-05-31', completed_at: 'c' });
      serve(...pages(3));

      const result = await runHarvest(makeCtx(), {
        mode: 'refresh',
        deadline: Date.now() + 100_000,
      });

      expect(result.drained).toBe(false);
      expect(requests).toHaveLength(1);
    });

    it('drains when its last page lands past the deadline', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-05-31',
        completed_at: 'c',
      });
      serve(...pages(1));

      const result = await runHarvest(makeCtx(), { mode: 'refresh', deadline: Date.now() });

      expect(result.drained).toBe(true);
      expect(store.readHarvestState().status).toBe('complete');
    });

    it('reserves the slowest page apply seen so far, not only the fetch', async () => {
      await seed({ status: 'complete', last_datestamp: '2026-05-31', completed_at: 'c' });
      serve(...pages(3));
      const apply = MirrorStore.prototype.applyBatch;
      const slowApply = vi.spyOn(MirrorStore.prototype, 'applyBatch').mockImplementation(function (
        this: MirrorStore,
        ...args
      ) {
        const until = performance.now() + 400;
        while (performance.now() < until) {
          // a 400 ms page apply
        }
        return apply.apply(this, args);
      });
      try {
        // Room for one worst-case fetch plus 600 ms: a second page fits without
        // the 400 ms apply reserved, and not with it.
        const result = await runHarvest(makeCtx(), {
          mode: 'refresh',
          deadline: Date.now() + worstCasePageFetchMs(harvestOptions()) + 600,
        });
        expect(result.drained).toBe(false);
        expect(requests).toHaveLength(1);
      } finally {
        slowApply.mockRestore();
      }
    });

    it('drains when every page cycle fits, and advances completed_at', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-05-31',
        completed_at: '2026-06-01T00:00:00.000Z',
      });
      serve(...pages(3));

      const result = await runHarvest(makeCtx(), {
        mode: 'refresh',
        deadline: Date.now() + 3_600_000,
      });

      expect(result).toMatchObject({ drained: true, pagesFetched: 3, lastDatestamp: '2026-06-03' });
      expect(store.readHarvestState().status).toBe('complete');
      expect(store.readHarvestState().completed_at).not.toBe('2026-06-01T00:00:00.000Z');
    });

    it('reports a cancellation as a failure, never as a deadline stop, and saves no token (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-05-31',
        completed_at: 'c',
      });
      const controller = new AbortController();
      const [first] = pages(3);
      mockFetch.mockImplementation(async (url, init) => {
        init?.signal?.throwIfAborted();
        requests.push(new URL(url));
        // Cancelled while the page is in hand — the abort lands during apply.
        controller.abort(new Error('Aborted by SIGTERM'));
        return new Response(first, { status: 200 });
      });

      await expect(
        runHarvest(makeCtx(controller.signal), { mode: 'refresh', deadline: Date.now() }),
      ).rejects.toThrow('Aborted by SIGTERM');

      const state = store.readHarvestState();
      expect(state.status).toBe('error');
      expect(state.resumption_token).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Which writes keep the token (#62)
  // -------------------------------------------------------------------------

  describe('token kept across runs (#62)', () => {
    /** Nine records modified on 2026-06-04: three pages of three. */
    const busyDay = modifiedOn('2026-06-04', 1, 9);

    it('saves no token at a deadline stop past the start datestamp, so the next run restarts at the checkpoint and skips nothing (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-03',
        completed_at: 'c',
      });
      const oai = serveArxivList(busyDay);

      const first = await runHarvest(makeCtx(), { mode: 'refresh', deadline: Date.now() });

      expect(first).toMatchObject({ drained: false, pagesFetched: 1, lastDatestamp: '2026-06-04' });
      expect(store.readHarvestState()).toMatchObject({
        status: 'in_progress',
        last_datestamp: '2026-06-04',
      });
      expect(store.readHarvestState()).not.toHaveProperty('resumption_token');

      // arXiv re-modifies a record the stopped run already read: it moves to the
      // end of the list, and every record after it one place earlier.
      oai.touch('2606.00002', '2026-06-05T00:00:00Z');
      requests = [];
      const next = await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(requests.map(startOf)).toEqual([
        '2026-06-04',
        'from=2026-06-04&skip=3',
        'from=2026-06-04&skip=6',
      ]);
      expect(next.drained).toBe(true);
      expect(oai.missing(store)).toEqual([]);
    });

    it('stores no token on the per-page writes of a run that has not stopped, so a killed run restarts at the checkpoint (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-04',
        completed_at: 'c',
      });
      serveArxivList(busyDay);
      const saved: (string | undefined)[] = [];

      await runHarvest(makeCtx(), {
        mode: 'refresh',
        onProgress: () => saved.push(store.readHarvestState().resumption_token),
      });

      // Pages one and two returned a token; neither write kept it.
      expect(saved).toEqual([undefined, undefined, undefined]);
    });

    it('keeps the token at a deadline stop on the start datestamp, and the next run resumes it (#50, #62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-04',
        completed_at: 'c',
      });
      const oai = serveArxivList(busyDay);

      await runHarvest(makeCtx(), { mode: 'refresh', deadline: Date.now() });

      expect(store.readHarvestState()).toMatchObject({
        status: 'in_progress',
        last_datestamp: '2026-06-04',
        resumption_token: 'from=2026-06-04&skip=3',
      });

      requests = [];
      const next = await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(requests.map(startOf)).toEqual(['from=2026-06-04&skip=3', 'from=2026-06-04&skip=6']);
      expect(next).toMatchObject({ drained: true, pagesFetched: 2 });
      expect(oai.missing(store)).toEqual([]);
    });

    it('saves no token when a page fails on the start datestamp, and the next init restarts there (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-04',
        completed_at: 'c',
      });
      const oai = serveArxivList(busyDay);
      oai.intercept = (u) =>
        tokenOf(u) === 'from=2026-06-04&skip=3'
          ? new Response('Bad request', { status: 400 })
          : undefined;

      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toThrow(/HTTP 400/);

      expect(requests.map(startOf)).toEqual(['2026-06-04', 'from=2026-06-04&skip=3']);
      expect(store.readHarvestState()).toMatchObject({
        status: 'error',
        last_datestamp: '2026-06-04',
      });
      expect(store.readHarvestState()).not.toHaveProperty('resumption_token');

      oai.intercept = () => undefined;
      oai.touch('2606.00002', '2026-06-05T00:00:00Z');
      requests = [];
      const next = await runHarvest(makeCtx(), { mode: 'init' });

      expect(requests.map(startOf)[0]).toBe('2026-06-04');
      expect(next.drained).toBe(true);
      expect(oai.missing(store)).toEqual([]);
    });

    it('saves no token when a run on the start datestamp is cancelled (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-04',
        completed_at: 'c',
      });
      const oai = serveArxivList(busyDay);
      const controller = new AbortController();
      // Cancelled once the second page's request is in flight.
      oai.intercept = (u) => {
        if (tokenOf(u)) controller.abort(new Error('Aborted by SIGTERM'));
        return;
      };

      await expect(runHarvest(makeCtx(controller.signal), { mode: 'refresh' })).rejects.toThrow(
        'Aborted by SIGTERM',
      );

      const state = store.readHarvestState();
      expect(state).toMatchObject({
        status: 'error',
        last_datestamp: '2026-06-04',
        error_message: 'Aborted by SIGTERM',
      });
      expect(state).not.toHaveProperty('resumption_token');

      oai.intercept = () => undefined;
      requests = [];
      await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(requests.map(startOf)[0]).toBe('2026-06-04');
      expect(oai.missing(store)).toEqual([]);
    });

    it('keeps a resumed token while the checkpoint stays on the start datestamp, and drops it once the checkpoint moves (#62)', async () => {
      // Three pages on 2026-06-04, then two on 2026-06-05.
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-04',
        completed_at: 'c',
      });
      const oai = serveArxivList({ ...busyDay, ...modifiedOn('2026-06-05', 10, 6) });
      const failOn = (token: string) => {
        oai.intercept = (u) =>
          tokenOf(u) === token ? new Response('Bad request', { status: 400 }) : undefined;
      };
      const tokenNow = () => store.readHarvestState().resumption_token;

      // Run 1 stops at its deadline inside the start datestamp: the token stays.
      await runHarvest(makeCtx(), { mode: 'refresh', deadline: Date.now() });
      expect(tokenNow()).toBe('from=2026-06-04&skip=3');

      // Run 2 resumed it and fails still inside that datestamp: the newer token stays.
      requests = [];
      failOn('from=2026-06-04&skip=6');
      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toThrow(/HTTP 400/);
      expect(requests.map(startOf)).toEqual(['from=2026-06-04&skip=3', 'from=2026-06-04&skip=6']);
      expect(store.readHarvestState()).toMatchObject({
        status: 'error',
        last_datestamp: '2026-06-04',
        resumption_token: 'from=2026-06-04&skip=6',
      });

      // Run 3 resumed that one and fails once its checkpoint moved to 2026-06-05: none stays.
      requests = [];
      failOn('from=2026-06-05&skip=3');
      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toThrow(/HTTP 400/);
      expect(requests.map(startOf)).toEqual([
        'from=2026-06-04&skip=6',
        'from=2026-06-05&skip=0',
        'from=2026-06-05&skip=3',
      ]);
      expect(store.readHarvestState()).toMatchObject({
        status: 'error',
        last_datestamp: '2026-06-05',
      });
      expect(tokenNow()).toBeUndefined();

      // Run 4 restarts at the checkpoint, past a record re-modified since run 3 read it.
      oai.intercept = () => undefined;
      oai.touch('2606.00011', '2026-06-06T00:00:00Z');
      requests = [];
      const last = await runHarvest(makeCtx(), { mode: 'refresh' });

      expect(requests.map(startOf)).toEqual(['2026-06-05', 'from=2026-06-05&skip=3']);
      expect(last).toMatchObject({ drained: true, lastDatestamp: '2026-06-06' });
      expect(store.readHarvestState()).toMatchObject({ status: 'complete' });
      expect(tokenNow()).toBeUndefined();
      expect(oai.missing(store)).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Token-recovery guard (#59)
  // -------------------------------------------------------------------------

  describe('token-recovery guard (#59)', () => {
    it('fails a refresh whose token recovery makes no progress, leaving an error checkpoint', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-06-04',
        completed_at: 'c',
      });
      // Every token is rejected; every from= page stays on 2026-06-04. A 400
      // past eight requests ends a harvest that keeps looping.
      let issued = 0;
      mockFetch.mockImplementation(async (url) => {
        const u = oaiUrl(url);
        requests.push(u);
        if (requests.length > 8) return new Response('stop', { status: 400 });
        if (tokenOf(u)) return new Response(BAD_TOKEN, { status: 200 });
        issued += 1;
        return new Response(listRecords([record('2606.00001', '2026-06-04')], `t${issued}`));
      });

      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toMatchObject({
        data: { reason: 'token_recovery_stalled', resumptionToken: 't2', from: '2026-06-04' },
      });

      expect(requests.map((u) => tokenOf(u) ?? fromOf(u))).toEqual([
        '2026-06-04',
        't1',
        '2026-06-04',
        't2',
      ]);
      const state = store.readHarvestState();
      expect(state.status).toBe('error');
      expect(state.last_datestamp).toBe('2026-06-04');
      expect(state.error_message).toMatch(/'t2'.*2026-06-04/);
    });
  });

  // -------------------------------------------------------------------------
  // Init outage wait (#61)
  // -------------------------------------------------------------------------

  describe('init outage wait (#61)', () => {
    const WAIT_MSG = 'arXiv OAI-PMH unavailable; waiting, then re-sending the same request';

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Page 1 carries `tok-1`; `tok-1` answers 503 `failures` times, then a terminal page. */
    function outageAfterFirstPage(failures: number, retryAfter?: string): void {
      let calls = 0;
      mockFetch.mockImplementation(async (url, init) => {
        init?.signal?.throwIfAborted();
        const u = oaiUrl(url);
        requests.push(u);
        if (!tokenOf(u)) {
          return new Response(listRecords([record('2606.00001', '2026-06-01')], 'tok-1'));
        }
        calls += 1;
        if (calls <= failures) {
          return new Response('down', {
            status: 503,
            ...(retryAfter && { headers: { 'retry-after': retryAfter } }),
          });
        }
        return new Response(listRecords([record('2606.00002', '2026-06-02')]));
      });
    }

    it('waits out an outage in init, re-sends the same token, drains, and writes complete', async () => {
      // Opened before the clock is faked, so the run's open resolves at once.
      const store = await openStore(config.mirrorPath);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      outageAfterFirstPage(3);
      const ctx = makeCtx();

      const run = runHarvest(ctx, { mode: 'init' });
      await vi.advanceTimersByTimeAsync(3_600_000);
      const result = await run;

      expect(requests.map(tokenOf)).toEqual([null, 'tok-1', 'tok-1', 'tok-1', 'tok-1']);
      expect(result).toMatchObject({ drained: true, pagesFetched: 2, lastDatestamp: '2026-06-02' });
      expect(store.readHarvestState()).toMatchObject({ status: 'complete', total_records: 2 });
      expect(ctx.log.warning).toHaveBeenCalledWith(WAIT_MSG, {
        error: expect.stringMatching(/HTTP 503.*\(failed after 3 attempts\)$/),
        request: { resumptionToken: 'tok-1' },
        waitMs: 60_000,
      });
    });

    it('still fails a refresh after the page retries, with no wait and no token saved past the start datestamp (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-05-31',
        completed_at: 'c',
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      outageAfterFirstPage(3);
      const ctx = makeCtx();

      const run = runHarvest(ctx, { mode: 'refresh' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(await run).toMatchObject({
        message: expect.stringMatching(/HTTP 503.*\(failed after 3 attempts\)$/),
      });
      expect(requests.map(tokenOf)).toEqual([null, 'tok-1', 'tok-1', 'tok-1']);
      expect(store.readHarvestState()).toMatchObject({
        status: 'error',
        last_datestamp: '2026-06-01',
      });
      expect(store.readHarvestState()).not.toHaveProperty('resumption_token');
      expect(ctx.log.warning).not.toHaveBeenCalled();
    });

    it('writes the transport cause and host into error_message when a refresh fails, and no token past the start datestamp (#62)', async () => {
      const store = await seed({
        status: 'complete',
        last_datestamp: '2026-05-31',
        completed_at: 'c',
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      // The token request fails to resolve the host, as Node's fetch reports it.
      mockFetch.mockImplementation(async (url) => {
        const u = oaiUrl(url);
        requests.push(u);
        if (!tokenOf(u)) {
          return new Response(listRecords([record('2606.00001', '2026-06-01')], 'tok-1'));
        }
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('getaddrinfo ENOTFOUND oai.test'), { code: 'ENOTFOUND' }),
        });
      });

      const run = runHarvest(makeCtx(), { mode: 'refresh' }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(3_600_000);
      await run;

      expect(store.readHarvestState()).toMatchObject({
        status: 'error',
        error_message:
          'arXiv OAI-PMH network error reaching oai.test: getaddrinfo ENOTFOUND oai.test (failed after 3 attempts)',
      });
      expect(store.readHarvestState()).not.toHaveProperty('resumption_token');
    });

    it('ends a wait at once on a cancelled signal, leaving the datestamp checkpoint the next init restarts at (#62)', async () => {
      // Opened before the clock is faked, so the run's open resolves at once.
      const store = await openStore(config.mirrorPath);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      // One 503 asking for 120 s: the run is in a 120 s wait when the signal fires.
      outageAfterFirstPage(1, '120');
      const controller = new AbortController();
      const ctx = makeCtx(controller.signal);

      const run = runHarvest(ctx, { mode: 'init' }).catch((e: unknown) => e);
      await vi.waitFor(() =>
        expect(ctx.log.warning).toHaveBeenCalledWith(
          WAIT_MSG,
          expect.objectContaining({ waitMs: 120_000 }),
        ),
      );
      const clock = Date.now();
      controller.abort(new Error('Aborted by SIGINT'));

      // Settles with no further advance of the clock.
      expect(await run).toMatchObject({ message: 'Aborted by SIGINT' });
      expect(Date.now()).toBe(clock);
      expect(requests.map(tokenOf)).toEqual([null, 'tok-1']);
      expect(store.readHarvestState()).toMatchObject({
        status: 'error',
        last_datestamp: '2026-06-01',
        error_message: 'Aborted by SIGINT',
      });
      expect(store.readHarvestState()).not.toHaveProperty('resumption_token');

      vi.useRealTimers();
      requests = [];
      serve(listRecords([record('2606.00002', '2026-06-02')]));
      const next = await runHarvest(makeCtx(), { mode: 'init' });

      expect(requests.map(startOf)).toEqual(['2026-06-01']);
      expect(next.drained).toBe(true);
      expect(store.readHarvestState().status).toBe('complete');
    });
  });

  // -------------------------------------------------------------------------
  // mirror:init as a real process (#61)
  // -------------------------------------------------------------------------

  describe('mirror:init script (real process)', () => {
    const SCRIPT = fileURLToPath(
      new URL('../../../../scripts/arxiv-mirror-init.ts', import.meta.url),
    );
    let server: Server;
    let baseUrl: string;
    let served: URL[];
    /** How the endpoint answers each request. */
    let respond: (url: URL, res: ServerResponse) => void;
    /** Children started in the current test, with a promise for each one's `close`. */
    let started: { child: ChildProcess; closed: Promise<void> }[];

    beforeEach(async () => {
      served = [];
      started = [];
      server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        served.push(url);
        respond(url, res);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oai`;
    });

    afterEach(async () => {
      for (const { child } of started) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await Promise.all(started.map((s) => s.closed));
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });

    /** Run the init script; `onStderr` sees each stderr chunk with the child's handle. */
    function runInit(onStderr?: (text: string, child: ChildProcess) => void) {
      return new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve) => {
        const child = spawn(process.execPath, [SCRIPT], {
          env: {
            ...process.env,
            ARXIV_MIRROR_PATH: config.mirrorPath,
            ARXIV_MIRROR_OAI_BASE_URL: baseUrl,
            ARXIV_MIRROR_OAI_REQUEST_DELAY_MS: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        started.push({ child, closed: new Promise((r) => child.once('close', () => r())) });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
          onStderr?.(stderr, child);
        });
        child.on('close', (code) => resolve({ code, stderr, stdout }));
      });
    }

    it('exits 1 at once on SIGTERM during an outage wait, and the next run restarts at the datestamp checkpoint (#62)', async () => {
      const firstPage = listRecords([record('2606.00001', '2026-06-01')], 'tok-1');
      respond = (url, res) => {
        if (!url.searchParams.has('resumptionToken')) {
          res.end(firstPage);
          return;
        }
        res.writeHead(503, { 'retry-after': '120' });
        res.end('down');
      };
      let signalledAt = 0;

      const first = await runInit((stderr, child) => {
        if (!signalledAt && stderr.includes('arXiv OAI-PMH unavailable; waiting')) {
          signalledAt = performance.now();
          child.kill('SIGTERM');
        }
      });

      expect(signalledAt).toBeGreaterThan(0);
      expect(performance.now() - signalledAt).toBeLessThan(5000);
      expect(first.code).toBe(1);
      expect(first.stderr).toContain('"waitMs":120000');
      expect(first.stderr).toContain('Received SIGTERM; aborting harvest');
      expect(first.stderr).toContain('Harvest failed: Aborted by SIGTERM');
      expect(served.map((u) => u.searchParams.get('resumptionToken'))).toEqual([null, 'tok-1']);
      const state = (await openStore(config.mirrorPath)).readHarvestState();
      expect(state).toMatchObject({
        status: 'error',
        last_datestamp: '2026-06-01',
      });
      expect(state).not.toHaveProperty('resumption_token');
      resetStore();

      const resumeAt = served.length;
      respond = (_url, res) => res.end(listRecords([record('2606.00002', '2026-06-02')]));
      const second = await runInit();

      expect(second.code).toBe(0);
      expect(second.stdout).toContain('Harvest complete');
      expect(served[resumeAt]?.searchParams.get('resumptionToken')).toBeNull();
      expect(served[resumeAt]?.searchParams.get('from')).toBe('2026-06-01');
      expect((await openStore(config.mirrorPath)).readHarvestState().status).toBe('complete');
    }, 30_000);
  });

  // -------------------------------------------------------------------------
  // A file another writer is migrating (#71)
  // -------------------------------------------------------------------------

  describe('a file another writer is migrating (#71)', () => {
    /** Leave the mirror on schema v2, a completed harvest, and another writer's live migration lease. */
    async function migratingElsewhere(): Promise<void> {
      const store = await MirrorStore.open(config.mirrorPath);
      store.writeHarvestState({
        status: 'complete',
        last_datestamp: '2026-06-03',
        completed_at: '2026-06-04T00:00:00.000Z',
      });
      store.close();
      const now = new Date().toISOString();
      const db = new Database(config.mirrorPath);
      db.run('DELETE FROM schema_version');
      db.run(
        `INSERT INTO schema_version(version, applied_at) VALUES (2, '2025-06-01T00:00:00.000Z')`,
      );
      db.run(
        `INSERT INTO migration_lease(id, holder, pid, started_at, renewed_at)
         VALUES (1, 'another-writer', 4242, ?, ?)`,
        [now, now],
      );
      db.close();
    }

    function fileState() {
      const db = new Database(config.mirrorPath, { readonly: true });
      const state = db
        .query('SELECT status, last_datestamp, resumption_token FROM harvest_state')
        .get();
      const version = db.query('SELECT version FROM schema_version').get();
      const leases = db.query('SELECT holder FROM migration_lease').all();
      db.close();
      return { state, version, leases };
    }

    const UNCHANGED = {
      state: { status: 'complete', last_datestamp: '2026-06-03', resumption_token: null },
      version: { version: 2 },
      leases: [{ holder: 'another-writer' }],
    };

    it('fails the run before any request, leaving the checkpoint as it was', async () => {
      await migratingElsewhere();
      serve();

      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'migration_in_progress', holderPid: 4242 },
      });
      expect(requests).toEqual([]);
      expect(fileState()).toEqual(UNCHANGED);
    });

    describe('mirror scripts (real process)', () => {
      let server: Server;
      let served: URL[];

      beforeEach(async () => {
        served = [];
        server = createServer((req, res) => {
          served.push(new URL(req.url ?? '/', 'http://127.0.0.1'));
          res.statusCode = 500;
          res.end();
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      });

      afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      });

      function runScript(name: string) {
        const script = fileURLToPath(new URL(`../../../../scripts/${name}`, import.meta.url));
        return new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [script], {
            env: {
              ...process.env,
              ARXIV_MIRROR_PATH: config.mirrorPath,
              ARXIV_MIRROR_OAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/oai`,
              ARXIV_MIRROR_OAI_REQUEST_DELAY_MS: '0',
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          let stderr = '';
          child.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on('close', (code) => resolve({ code, stderr }));
        });
      }

      it.each([
        ['arxiv-mirror-init.ts', 'Harvest'],
        ['arxiv-mirror-refresh.ts', 'Refresh'],
        ['arxiv-mirror-verify.ts', 'Verify'],
      ])(
        '%s exits 75 naming the migrating writer, and changes nothing',
        async (name, label) => {
          await migratingElsewhere();

          const { code, stderr } = await runScript(name);

          expect(code).toBe(75);
          expect(stderr).toContain(
            `${label} did not run: Mirror file ${config.mirrorPath} is being migrated from schema v2 to v${MIRROR_SCHEMA_VERSION} by another writer (pid 4242,`,
          );
          expect(stderr).toContain('Run it again once that migration finishes.');
          expect(served).toEqual([]);
          expect(fileState()).toEqual(UNCHANGED);
        },
        30_000,
      );
    });
  });

  // -------------------------------------------------------------------------
  // One harvest at a time (#111)
  // -------------------------------------------------------------------------

  describe('one harvest at a time (#111)', () => {
    const TTL_MS = 5 * 60_000;
    const RENEW_MS = 60_000;
    const WAIT_MSG = 'arXiv OAI-PMH unavailable; waiting, then re-sending the same request';

    afterEach(() => {
      vi.useRealTimers();
    });

    interface LeaseRow {
      holder: string;
      pid: number;
      renewed_at: string;
      started_at: string;
    }

    /** The `harvest_lease` row, read through a connection of its own; `null` for none. */
    function leaseRow(): LeaseRow | null {
      const db = new Database(config.mirrorPath, { readonly: true });
      const row = db
        .query('SELECT holder, pid, started_at, renewed_at FROM harvest_lease WHERE id = 1')
        .get() as LeaseRow | null;
      db.close();
      return row;
    }

    /** Leave another writer's lease on the file, last renewed `ageMs` before now. */
    function plantLease(ageMs: number): void {
      const db = new Database(config.mirrorPath);
      db.run(
        `INSERT OR REPLACE INTO harvest_lease(id, holder, pid, started_at, renewed_at)
         VALUES (1, 'another-harvester', 4242, '2026-06-05T00:00:00.000Z', ?)`,
        [new Date(Date.now() - ageMs).toISOString()],
      );
      db.close();
    }

    /** Another writer takes the lease over and checkpoints, as a run that found it lapsed would. */
    function takeOver(): void {
      const db = new Database(config.mirrorPath);
      db.run(
        `UPDATE harvest_lease SET holder = 'another-harvester', pid = 4242, renewed_at = ? WHERE id = 1`,
        [new Date().toISOString()],
      );
      db.run(
        `UPDATE harvest_state SET status = 'in_progress', last_datestamp = '2026-07-01',
           resumption_token = NULL, error_message = NULL WHERE id = 1`,
      );
      db.close();
    }

    /** Every row a run writes: the checkpoint, the papers, and the lease. */
    function fileRows() {
      const db = new Database(config.mirrorPath, { readonly: true });
      const rows = {
        state: db.query('SELECT * FROM harvest_state').get(),
        papers: db.query('SELECT id FROM papers ORDER BY id').all(),
        lease: db.query('SELECT * FROM harvest_lease').all(),
      };
      db.close();
      return rows;
    }

    /** What another writer's takeover leaves, which a run that lost its lease must not touch. */
    const TAKEN_OVER = {
      state: {
        status: 'in_progress',
        last_datestamp: '2026-07-01',
        resumption_token: null,
        error_message: null,
      },
      lease: [{ holder: 'another-harvester', pid: 4242 }],
    };

    it('fails a second run before any request while another run harvests, changing no row, and the first drains with its own checkpoint', async () => {
      let reachedPage2!: () => void;
      const atPage2 = new Promise<void>((r) => {
        reachedPage2 = r;
      });
      let answerPage2!: (res: Response) => void;
      mockFetch.mockImplementation(async (url) => {
        const u = oaiUrl(url);
        requests.push(u);
        if (tokenOf(u) === 'tok-1') {
          reachedPage2();
          return new Promise<Response>((r) => {
            answerPage2 = r;
          });
        }
        // The first run's first page; a run starting from a checkpoint gets one of its own.
        return new Response(
          fromOf(u)
            ? listRecords([record('2607.00001', '2026-07-01')])
            : listRecords([record('2606.00001', '2026-06-01')], 'tok-1'),
        );
      });

      const first = runHarvest(makeCtx(), { mode: 'init' });
      await atPage2;
      const before = fileRows();

      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'harvest_in_progress', holderPid: process.pid },
      });
      expect(requests.map(startOf)).toEqual([null, 'tok-1']);
      expect(fileRows()).toEqual(before);

      answerPage2(new Response(listRecords([record('2606.00002', '2026-06-02')])));
      await expect(first).resolves.toMatchObject({ drained: true, lastDatestamp: '2026-06-02' });
      expect(requests.map(startOf)).toEqual([null, 'tok-1']);
      expect(fileRows()).toMatchObject({
        state: { status: 'complete', last_datestamp: '2026-06-02' },
        papers: [{ id: '2606.00001' }, { id: '2606.00002' }],
        lease: [],
      });
    });

    it('names the holder, its start, and when its claim lapses in the conflict', async () => {
      await seed({ status: 'complete', last_datestamp: '2026-06-03', completed_at: 'c' });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-05T12:00:00.000Z'));
      plantLease(60_000);
      serve();

      const err = await runHarvest(makeCtx(), { mode: 'refresh' }).catch((e: unknown) => e);

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        message: `Mirror file ${config.mirrorPath} is being harvested by another writer (pid 4242, started 2026-06-05T00:00:00.000Z); this run changed nothing. Run it again once that harvest finishes, or send pid 4242 SIGTERM to stop it at a checkpoint. If pid 4242 is no longer running, its claim lapses at 2026-06-05T12:04:00.000Z.`,
        data: {
          reason: 'harvest_in_progress',
          path: config.mirrorPath,
          holderPid: 4242,
          startedAt: '2026-06-05T00:00:00.000Z',
          renewedAt: '2026-06-05T11:59:00.000Z',
          lapsesAt: '2026-06-05T12:04:00.000Z',
        },
      });
      expect(requests).toEqual([]);
    });

    it.each([
      ['refuses a lease renewed 1 ms inside the 5 min', TTL_MS - 1, true],
      [
        'takes over a lease unrenewed for 5 min, resuming from the stored checkpoint',
        TTL_MS,
        false,
      ],
    ])('%s', async (_label, ageMs, live) => {
      await seed({ status: 'in_progress', last_datestamp: '2026-06-04' });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-05T12:00:00.000Z'));
      plantLease(ageMs);
      let holderPid: number | undefined;
      mockFetch.mockImplementation(async (url) => {
        requests.push(oaiUrl(url));
        holderPid = leaseRow()?.pid;
        return new Response(listRecords([record('2606.00005', '2026-06-05')]));
      });

      const run = runHarvest(makeCtx(), { mode: 'refresh' });

      if (live) {
        await expect(run).rejects.toMatchObject({ data: { reason: 'harvest_in_progress' } });
        expect(requests).toEqual([]);
        expect(leaseRow()).toMatchObject({ holder: 'another-harvester', pid: 4242 });
        return;
      }
      await expect(run).resolves.toMatchObject({ drained: true, lastDatestamp: '2026-06-05' });
      expect(requests.map(startOf)).toEqual(['2026-06-04']);
      expect(holderPid).toBe(process.pid);
      expect(leaseRow()).toBeNull();
    });

    it('stops before its next page write once another writer took the lease over, leaving harvest_state as that writer left it', async () => {
      await seed({ status: 'complete', last_datestamp: '2026-06-01', completed_at: 'c' });
      mockFetch.mockImplementation(async (url) => {
        const u = oaiUrl(url);
        requests.push(u);
        if (!tokenOf(u)) {
          return new Response(listRecords([record('2606.00001', '2026-06-01')], 'tok-1'));
        }
        // Taken over while this page is in flight.
        takeOver();
        return new Response(listRecords([record('2606.00002', '2026-06-02')]));
      });

      await expect(runHarvest(makeCtx(), { mode: 'refresh' })).rejects.toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        message: expect.stringContaining('Another writer (pid 4242) took over the harvest'),
        data: { reason: 'harvest_lease_lost', holderPid: 4242 },
      });
      expect(requests.map(startOf)).toEqual(['2026-06-01', 'tok-1']);
      expect(fileRows()).toMatchObject({ ...TAKEN_OVER, papers: [{ id: '2606.00001' }] });
    });

    it('stops at the next renewal once its lease is taken over during an outage wait, sending nothing more', async () => {
      // Opened before the clock is faked, so the run's open resolves at once.
      await openStore(config.mirrorPath);
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      mockFetch.mockImplementation(async (url, init) => {
        init?.signal?.throwIfAborted();
        const u = oaiUrl(url);
        requests.push(u);
        if (!tokenOf(u)) {
          return new Response(listRecords([record('2606.00001', '2026-06-01')], 'tok-1'));
        }
        return new Response('down', { status: 503, headers: { 'retry-after': '600' } });
      });
      const ctx = makeCtx();

      const run = runHarvest(ctx, { mode: 'init' }).catch((e: unknown) => e);
      await vi.waitFor(() =>
        expect(ctx.log.warning).toHaveBeenCalledWith(
          WAIT_MSG,
          expect.objectContaining({ waitMs: 600_000 }),
        ),
      );
      const clock = Date.now();
      takeOver();
      await vi.advanceTimersByTimeAsync(RENEW_MS);

      expect(await run).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'harvest_lease_lost', holderPid: 4242 },
      });
      expect(Date.now() - clock).toBeLessThanOrEqual(RENEW_MS);
      expect(requests.map(startOf)).toEqual([null, 'tok-1']);
      expect(fileRows()).toMatchObject({ ...TAKEN_OVER, papers: [{ id: '2606.00001' }] });
    });

    it('holds a live lease at every point of an init outage wait, the 15 min waits included, and drops it once the list drains', async () => {
      // Opened before the clock is faked, so the run's open resolves at once.
      await openStore(config.mirrorPath);
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      // `tok-1` fails six page fetches: waits of 1, 2, 4, 8, 15, and 15 min.
      let failures = 0;
      mockFetch.mockImplementation(async (url) => {
        const u = oaiUrl(url);
        requests.push(u);
        if (!tokenOf(u)) {
          return new Response(listRecords([record('2606.00001', '2026-06-01')], 'tok-1'));
        }
        if (failures < 6 * 3) {
          failures += 1;
          return new Response('down', { status: 503 });
        }
        return new Response(listRecords([record('2606.00002', '2026-06-02')]));
      });
      const ctx = makeCtx();

      let settled = false;
      const run = runHarvest(ctx, { mode: 'init' }).finally(() => {
        settled = true;
      });
      const ages: number[] = [];
      const holders = new Set<string>();
      while (!settled) {
        await vi.advanceTimersByTimeAsync(10_000);
        const lease = leaseRow();
        if (!lease) break;
        holders.add(`${lease.pid} ${lease.holder}`);
        ages.push(Date.now() - Date.parse(lease.renewed_at));
      }

      await expect(run).resolves.toMatchObject({ drained: true, lastDatestamp: '2026-06-02' });
      expect(
        ctx.log.warning.mock.calls.filter(([m]) => m === WAIT_MSG).map(([, meta]) => meta.waitMs),
      ).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
      expect(ages.length).toBeGreaterThan(45 * 6);
      expect(Math.max(...ages)).toBeLessThanOrEqual(RENEW_MS);
      expect([...holders]).toHaveLength(1);
      expect([...holders][0]).toMatch(new RegExp(`^${process.pid} `));
      expect(leaseRow()).toBeNull();
    });

    it('logs a renewal that fails and renews at the next tick', async () => {
      await openStore(config.mirrorPath);
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      mockFetch.mockImplementation(async (url) => {
        const u = oaiUrl(url);
        requests.push(u);
        if (!tokenOf(u)) {
          return new Response(listRecords([record('2606.00001', '2026-06-01')], 'tok-1'));
        }
        return new Response('down', { status: 503, headers: { 'retry-after': '600' } });
      });
      const ctx = makeCtx();
      const controller = new AbortController();
      const run = runHarvest({ ...ctx, signal: controller.signal }, { mode: 'init' }).catch(
        (e: unknown) => e,
      );
      await vi.waitFor(() =>
        expect(ctx.log.warning).toHaveBeenCalledWith(WAIT_MSG, expect.anything()),
      );
      // Every write to the lease fails until the trigger is dropped.
      const db = new Database(config.mirrorPath);
      db.run(`CREATE TRIGGER refuse_renewal BEFORE UPDATE ON harvest_lease BEGIN
        SELECT RAISE(ABORT, 'renewal refused');
      END`);
      const renewedBefore = leaseRow()!.renewed_at;

      await vi.advanceTimersByTimeAsync(RENEW_MS);
      expect(ctx.log.warning).toHaveBeenCalledWith(
        'Mirror harvest lease renewal failed; retrying at the next renewal',
        { error: expect.stringContaining('renewal refused') },
      );
      expect(leaseRow()!.renewed_at).toBe(renewedBefore);

      db.run('DROP TRIGGER refuse_renewal');
      db.close();
      await vi.advanceTimersByTimeAsync(RENEW_MS);
      const renewed = Date.parse(leaseRow()!.renewed_at);
      expect(renewed).toBeGreaterThan(Date.parse(renewedBefore));
      expect(Date.now() - renewed).toBeLessThan(RENEW_MS);

      controller.abort(new Error('Aborted by SIGINT'));
      expect(await run).toMatchObject({ message: 'Aborted by SIGINT' });
      expect(leaseRow()).toBeNull();
    });

    describe('releases its lease however the run ends', () => {
      /** The holder pid the lease names while the run's first request is in flight. */
      let heldBy: number | undefined;

      it('drained', async () => {
        mockFetch.mockImplementation(async (url) => {
          requests.push(oaiUrl(url));
          heldBy = leaseRow()?.pid;
          return new Response(listRecords([record('2606.00001', '2026-06-01')]));
        });
        await expect(runHarvest(makeCtx(), { mode: 'init' })).resolves.toMatchObject({
          drained: true,
        });
        expect(heldBy).toBe(process.pid);
        expect(leaseRow()).toBeNull();
      });

      it('partial, stopped at its deadline', async () => {
        mockFetch.mockImplementation(async (url) => {
          requests.push(oaiUrl(url));
          heldBy = leaseRow()?.pid;
          return new Response(listRecords([record('2606.00001', '2026-06-01')], 'tok-1'));
        });
        await expect(
          runHarvest(makeCtx(), { mode: 'init', deadline: Date.now() }),
        ).resolves.toMatchObject({ drained: false });
        expect(heldBy).toBe(process.pid);
        expect(leaseRow()).toBeNull();
      });

      it('failed', async () => {
        mockFetch.mockImplementation(async (url) => {
          requests.push(oaiUrl(url));
          heldBy = leaseRow()?.pid;
          return new Response('Bad request', { status: 400 });
        });
        await expect(runHarvest(makeCtx(), { mode: 'init' })).rejects.toThrow(/HTTP 400/);
        expect(heldBy).toBe(process.pid);
        expect(leaseRow()).toBeNull();
        expect(fileRows().state).toMatchObject({ status: 'error' });
      });

      it('cancelled', async () => {
        const controller = new AbortController();
        mockFetch.mockImplementation(async (url, init) => {
          requests.push(oaiUrl(url));
          heldBy = leaseRow()?.pid;
          // Cancelled once the request is in flight.
          controller.abort(new Error('Aborted by SIGTERM'));
          init?.signal?.throwIfAborted();
          return new Response(listRecords([record('2606.00001', '2026-06-01')]));
        });
        await expect(runHarvest(makeCtx(controller.signal), { mode: 'init' })).rejects.toThrow(
          'Aborted by SIGTERM',
        );
        expect(heldBy).toBe(process.pid);
        expect(leaseRow()).toBeNull();
        expect(fileRows().state).toMatchObject({ status: 'error' });
      });
    });

    describe('mirror scripts (real process)', () => {
      let server: Server;
      let served: URL[];
      /** How the endpoint answers each request. */
      let respond: (url: URL, res: ServerResponse) => void;
      /** Children started in the current test, with a promise for each one's `close`. */
      let started: { child: ChildProcess; closed: Promise<void> }[];

      beforeEach(async () => {
        served = [];
        started = [];
        server = createServer((req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          served.push(url);
          respond(url, res);
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      });

      afterEach(async () => {
        for (const { child } of started) {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        await Promise.all(started.map((s) => s.closed));
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      });

      /** Start a mirror script; `done` settles with its exit code and output. */
      function start(name: string) {
        const script = fileURLToPath(new URL(`../../../../scripts/${name}`, import.meta.url));
        const child = spawn(process.execPath, [script], {
          env: {
            ...process.env,
            ARXIV_MIRROR_PATH: config.mirrorPath,
            ARXIV_MIRROR_OAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/oai`,
            ARXIV_MIRROR_OAI_REQUEST_DELAY_MS: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        started.push({ child, closed: new Promise((r) => child.once('close', () => r())) });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        const done = new Promise<{ code: number | null; stderr: string; stdout: string }>(
          (resolve) => child.on('close', (code) => resolve({ code, stderr, stdout })),
        );
        return { child, done };
      }

      /** The response to `tok-1`, held open until the test answers it; `reached` settles once it arrives. */
      function holdTok1() {
        const held: { reached: Promise<void>; res?: ServerResponse } = {
          reached: Promise.resolve(),
        };
        held.reached = new Promise<void>((r) => {
          const prior = respond;
          respond = (url, res) => {
            if (url.searchParams.get('resumptionToken') !== 'tok-1') {
              prior(url, res);
              return;
            }
            held.res = res;
            r();
          };
        });
        return held;
      }

      it('mirror:refresh exits 75 naming the running mirror:init, sending no request and changing no row; the init then drains', async () => {
        respond = (url, res) =>
          res.end(
            url.searchParams.has('from')
              ? listRecords([record('2607.00001', '2026-07-01')])
              : listRecords([record('2606.00001', '2026-06-01')], 'tok-1'),
          );
        const held = holdTok1();

        const init = start('arxiv-mirror-init.ts');
        await held.reached;
        const before = fileRows();
        const requestsBefore = served.length;
        const refresh = await start('arxiv-mirror-refresh.ts').done;

        expect(refresh.code).toBe(75);
        expect(refresh.stderr).toContain(
          `Refresh did not run: Mirror file ${config.mirrorPath} is being harvested by another writer (pid ${init.child.pid}, started `,
        );
        expect(served).toHaveLength(requestsBefore);
        expect(fileRows()).toEqual(before);

        held.res!.end(listRecords([record('2606.00002', '2026-06-02')]));
        const { code } = await init.done;
        expect(code).toBe(0);
        expect(fileRows()).toMatchObject({
          state: { status: 'complete', last_datestamp: '2026-06-02' },
          papers: [{ id: '2606.00001' }, { id: '2606.00002' }],
          lease: [],
        });
      }, 30_000);

      it('mirror:init exits 75 naming the running mirror:refresh, sending no request and changing no row', async () => {
        const store = await MirrorStore.open(config.mirrorPath);
        store.writeHarvestState({
          status: 'complete',
          last_datestamp: '2026-06-01',
          completed_at: '2026-06-02T00:00:00.000Z',
        });
        store.close();
        // The refresh's first page carries `tok-1`; any later run that asks from a checkpoint drains at once.
        let fromRequests = 0;
        respond = (_url, res) => {
          fromRequests += 1;
          res.end(
            fromRequests === 1
              ? listRecords([record('2606.00001', '2026-06-01')], 'tok-1')
              : listRecords([record('2607.00001', '2026-07-01')]),
          );
        };
        const held = holdTok1();

        const refresh = start('arxiv-mirror-refresh.ts');
        await held.reached;
        const before = fileRows();
        const requestsBefore = served.length;
        const init = await start('arxiv-mirror-init.ts').done;

        expect(init.code).toBe(75);
        expect(init.stderr).toContain(
          `Harvest did not run: Mirror file ${config.mirrorPath} is being harvested by another writer (pid ${refresh.child.pid}, started `,
        );
        expect(served).toHaveLength(requestsBefore);
        expect(fileRows()).toEqual(before);

        held.res!.end(listRecords([record('2606.00002', '2026-06-02')]));
        expect((await refresh.done).code).toBe(0);
        expect(fileRows()).toMatchObject({
          state: { status: 'complete', last_datestamp: '2026-06-02' },
          lease: [],
        });
      }, 30_000);
    });
  });

  // -------------------------------------------------------------------------
  // mirror:verify against the schema's indexes, fill trigger, and FTS index (#78, #85, #100, #107, #108)
  // -------------------------------------------------------------------------

  describe('mirror:verify script (real process)', () => {
    const SCRIPT = fileURLToPath(
      new URL('../../../../scripts/arxiv-mirror-verify.ts', import.meta.url),
    );

    /** Every schema object verify lists, as `<type> <name>`. */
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

    /** A paper record as the harvester yields it. */
    const paperRecord = (paperId: string, title: string, authors = 'A. Author') => ({
      paper_id: paperId,
      identifier: `oai:arXiv.org:${paperId}`,
      datestamp: '2026-05-21',
      title,
      authors,
      abstract: 'X',
      categories: 'cs.LG',
      versions: [{ version: 'v1', date: '2026-05-21T00:00:00Z' }],
    });

    /** Apply one batch to the mirror file through a writer open of its own. */
    async function writeBatch(
      records: ReturnType<typeof paperRecord>[],
      tombstones: { paper_id: string }[] = [],
    ): Promise<void> {
      const writer = await MirrorStore.open(config.mirrorPath);
      writer.applyBatch(records, tombstones);
      writer.close();
    }

    /** Run `statements` against the mirror file on a separate connection. */
    function runOnFile(...statements: string[]): void {
      const db = new Database(config.mirrorPath);
      for (const sql of statements) db.run(sql);
      db.close();
    }

    /** The `CREATE TRIGGER` statement the schema defines for the FTS sync trigger `name`. */
    function ftsTrigger(name: string): string {
      const create = MIRROR_FTS_STATEMENTS.find((sql) => sql.startsWith(`CREATE TRIGGER ${name} `));
      if (create === undefined) throw new Error(`MIRROR_FTS_STATEMENTS defines no trigger ${name}`);
      return create;
    }

    /** The rewind the schema-object check gives for a broken part of the FTS index. */
    async function ftsRewind(): Promise<readonly string[]> {
      const store = await MirrorStore.open(config.mirrorPath);
      try {
        const fts = store.checkSchemaObjects().find((o) => o.name === 'papers_fts');
        if (fts === undefined) throw new Error('checkSchemaObjects lists no papers_fts');
        return fts.restore;
      } finally {
        store.close();
      }
    }

    function runVerify() {
      return new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve) => {
        const child = spawn(process.execPath, [SCRIPT], {
          env: { ...process.env, ARXIV_MIRROR_PATH: config.mirrorPath },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on('close', (code) => resolve({ code, stderr, stdout }));
      });
    }

    /** A current mirror file, then `statements` run against it on a separate connection. */
    async function currentFileAfter(...statements: string[]): Promise<void> {
      (await MirrorStore.open(config.mirrorPath)).close();
      runOnFile(...statements);
    }

    /** The SQL the file stores for the schema object `name`, or `null` when it has none. */
    function storedSql(name: string): string | null {
      const db = new Database(config.mirrorPath, { readonly: true });
      const row = db.query('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as {
        sql: string;
      } | null;
      db.close();
      return row?.sql ?? null;
    }

    it('passes a current file, listing each index, the fill trigger, and each part of the FTS index as ok', async () => {
      await currentFileAfter();

      const { code, stderr, stdout } = await runVerify();

      expect(code, stderr).toBe(0);
      for (const object of SCHEMA_OBJECTS) expect(stdout).toContain(`  ${object}: ok\n`);
      expect(stdout).toContain('Mirror OK');
    }, 30_000);

    it('passes a new file, and one written through inserts, a rewrite, and a tombstone, reporting integrity_check and the FTS index against papers as ok (#108)', async () => {
      await currentFileAfter();
      const fresh = await runVerify();
      await writeBatch([
        paperRecord('2605.22701', 'Monitored transport'),
        paperRecord('2605.22702', 'Quantum dots'),
        paperRecord('2605.22703', 'Graph coloring'),
      ]);
      await writeBatch(
        [paperRecord('2605.22702', 'Quantum dots, revised', 'J. Tworzydło')],
        [{ paper_id: '2605.22703' }],
      );
      const written = await runVerify();

      for (const { code, stderr, stdout } of [fresh, written]) {
        expect(code, stderr).toBe(0);
        expect(stdout).toContain('  integrity_check: ok\n  papers_fts against papers: ok\n');
        expect(stdout).not.toContain('quick_check');
        expect(stdout).toContain('Mirror OK');
      }
    }, 30_000);

    it.each([
      {
        label: 'an index entry whose rowid papers lacks',
        damage: async () =>
          runOnFile(
            `INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref) VALUES (999, 'stray', 'stray', 'stray', 'stray', 'stray')`,
          ),
      },
      {
        label: 'a papers row with no index entry',
        damage: async () => {
          runOnFile('DROP TRIGGER papers_ai');
          await writeBatch([paperRecord('2605.22704', 'Unindexed')]);
          runOnFile(ftsTrigger('papers_ai'));
        },
      },
      {
        label: 'an index entry whose tokens differ from its row',
        damage: async () => {
          runOnFile('DROP TRIGGER papers_au');
          await writeBatch([paperRecord('2605.22702', 'Rewritten title')]);
          runOnFile(ftsTrigger('papers_au'));
        },
      },
    ])(
      'exits 1 on $label with every schema object ok, printing the FTS rewind once, which makes the next verify rebuild the index (#108)',
      async ({ damage }) => {
        await currentFileAfter();
        await writeBatch([
          paperRecord('2605.22701', 'Monitored transport'),
          paperRecord('2605.22702', 'Quantum dots'),
        ]);
        await damage();
        const rewind = await ftsRewind();
        expect(rewind).toEqual([
          expect.stringMatching(/^UPDATE schema_version SET version = \d+$/),
        ]);

        const failed = await runVerify();

        expect(failed.code, failed.stdout).toBe(1);
        for (const object of SCHEMA_OBJECTS) expect(failed.stdout).toContain(`  ${object}: ok\n`);
        expect(failed.stdout).toContain(
          '  integrity_check: ok\n  papers_fts against papers: differs\n',
        );
        expect(failed.stdout).not.toContain('Mirror OK');
        expect(failed.stderr).toContain(
          'Full-text index FAILED: papers_fts disagrees with the papers rows it indexes.',
        );
        const printed = failed.stderr.split('\n').filter((line) => line.endsWith(';'));
        expect(printed).toEqual(rewind.map((sql) => `${sql};`));

        runOnFile(...printed);
        const repaired = await runVerify();

        expect(repaired.code, repaired.stderr).toBe(0);
        expect(repaired.stdout).toContain('  papers_fts against papers: ok\n');
        expect(repaired.stdout).toContain('Mirror OK');
      },
      30_000,
    );

    it('fails on integrity_check before the FTS index is checked against papers, printing no rewind, though the index disagrees with papers too', async () => {
      await currentFileAfter();
      await writeBatch([1, 2, 3].map((i) => paperRecord(`2605.2270${i}`, `Title ${i}`)));
      runOnFile(
        // An index outside the schema, so every schema object stays ok.
        'CREATE INDEX extra_idx ON papers(title)',
        `INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref) VALUES (999, 'stray', 'stray', 'stray', 'stray', 'stray')`,
      );
      // Rewrite one key in extra_idx's page so the index no longer matches its table.
      const db = new Database(config.mirrorPath);
      const { rootpage } = db
        .query(`SELECT rootpage FROM sqlite_master WHERE name = 'extra_idx'`)
        .get() as { rootpage: number };
      const { page_size: pageSize } = db.query('PRAGMA page_size').get() as { page_size: number };
      db.run('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
      const bytes = await readFile(config.mirrorPath);
      const page = bytes.subarray((rootpage - 1) * pageSize, rootpage * pageSize);
      const key = page.indexOf('Title 2');
      if (key < 0) throw new Error('extra_idx root page holds no key "Title 2"');
      page[key + 'Title '.length] = '9'.charCodeAt(0);
      await writeFile(config.mirrorPath, bytes);

      const { code, stderr, stdout } = await runVerify();

      expect(code, stdout).toBe(1);
      for (const object of SCHEMA_OBJECTS) expect(stdout).toContain(`  ${object}: ok\n`);
      expect(stdout).toMatch(/ {2}integrity_check: .*extra_idx\n/);
      expect(stderr).toContain('Integrity check FAILED');
      expect(stdout).not.toContain('papers_fts against papers');
      expect(stderr.split('\n').filter((line) => line.endsWith(';'))).toEqual([]);
      expect(stdout).not.toContain('Mirror OK');
    }, 30_000);

    it.each([
      {
        label: 'a dropped index',
        damage: ['DROP INDEX papers_published_idx'],
        name: 'papers_published_idx',
        listed: 'index papers_published_idx: missing',
        failure: 'index papers_published_idx is missing',
        restore: [
          'DROP INDEX IF EXISTS papers_published_idx;',
          'CREATE INDEX papers_published_idx ON papers(published, updated);',
        ],
      },
      {
        label: 'an index with its v3 definition',
        damage: [
          'DROP INDEX paper_categories_cat_updated_idx',
          'CREATE INDEX paper_categories_cat_updated_idx ON paper_categories(category, updated)',
        ],
        name: 'paper_categories_cat_updated_idx',
        listed: `index paper_categories_cat_updated_idx: differs from schema v${MIRROR_SCHEMA_VERSION}`,
        failure: `index paper_categories_cat_updated_idx differs from schema v${MIRROR_SCHEMA_VERSION}`,
        restore: [
          'DROP INDEX IF EXISTS paper_categories_cat_updated_idx;',
          'CREATE INDEX paper_categories_cat_updated_idx ON paper_categories(category, updated, paper_id, published);',
        ],
      },
      {
        label: 'a partial index that lost its WHERE clause',
        damage: [
          'DROP INDEX papers_revised_early_idx',
          'CREATE INDEX papers_revised_early_idx ON papers(published, updated)',
        ],
        name: 'papers_revised_early_idx',
        listed: `index papers_revised_early_idx: differs from schema v${MIRROR_SCHEMA_VERSION}`,
        failure: `index papers_revised_early_idx differs from schema v${MIRROR_SCHEMA_VERSION}`,
        restore: [
          'DROP INDEX IF EXISTS papers_revised_early_idx;',
          'CREATE INDEX papers_revised_early_idx ON papers(published, updated) WHERE updated < published;',
        ],
      },
      {
        label: 'the paper_id index as the harvest runner built it before v5',
        damage: [
          'DROP INDEX paper_categories_paper_id_idx',
          'CREATE INDEX paper_categories_paper_id_idx ON paper_categories(paper_id)',
        ],
        name: 'paper_categories_paper_id_idx',
        listed: `index paper_categories_paper_id_idx: differs from schema v${MIRROR_SCHEMA_VERSION}`,
        failure: `index paper_categories_paper_id_idx differs from schema v${MIRROR_SCHEMA_VERSION}`,
        restore: [
          'DROP INDEX IF EXISTS paper_categories_paper_id_idx;',
          'CREATE INDEX paper_categories_paper_id_idx ON paper_categories(paper_id, category);',
        ],
      },
      {
        label: 'a dropped fill trigger',
        damage: ['DROP TRIGGER paper_categories_published_fill'],
        name: 'paper_categories_published_fill',
        listed: 'trigger paper_categories_published_fill: missing',
        failure: 'trigger paper_categories_published_fill is missing',
        restore: [
          'DROP TRIGGER IF EXISTS paper_categories_published_fill;',
          'CREATE TRIGGER IF NOT EXISTS paper_categories_published_fill\nAFTER INSERT ON paper_categories',
        ],
      },
    ])(
      'exits 1 on $label, naming it and the statements that restore it, and leaves the file as it was',
      async ({ damage, name, listed, failure, restore }) => {
        await currentFileAfter(...damage);
        const before = storedSql(name);

        const { code, stderr, stdout } = await runVerify();

        expect(code, stdout).toBe(1);
        expect(stdout).toContain(`  ${listed}\n`);
        expect(stdout).not.toContain('Mirror OK');
        expect(stderr).toContain(`Schema objects FAILED: ${failure}.`);
        for (const statement of restore) expect(stderr).toContain(statement);
        // The writer open verify makes rebuilds nothing.
        expect(storedSql(name)).toBe(before);
      },
      30_000,
    );

    it('exits 1 on an unfolded and a missing FTS sync trigger, printing the version rewind once, which makes the next verify rebuild the index (#100)', async () => {
      await currentFileAfter(
        'DROP TRIGGER papers_ad',
        'DROP TRIGGER papers_au',
        // The update trigger as v3 through v6 define it: `authors` indexed as written.
        `CREATE TRIGGER papers_au AFTER UPDATE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors, abstract, comment, journal_ref)
  VALUES ('delete', old.rowid, old.title, old.authors, old.abstract, old.comment, old.journal_ref);
  INSERT INTO papers_fts(rowid, title, authors, abstract, comment, journal_ref)
  VALUES (new.rowid, new.title, new.authors, new.abstract, new.comment, new.journal_ref);
END`,
      );
      const paper = (authors: string) => ({
        paper_id: '2605.22701',
        identifier: 'oai:arXiv.org:2605.22701',
        datestamp: '2026-05-21',
        title: 'Monitored transport',
        authors,
        abstract: 'X',
        categories: 'cond-mat.mes-hall',
        versions: [{ version: 'v1', date: '2026-05-21T00:00:00Z' }],
      });
      const writer = await MirrorStore.open(config.mirrorPath);
      writer.applyBatch([paper('A. Author')], []);
      writer.applyBatch([paper('J. Tworzydło')], []);
      writer.close();
      const before = storedSql('papers_au');
      const indexed = (matchExpr: string) => {
        const db = new Database(config.mirrorPath, { readonly: true });
        const { n } = db
          .query('SELECT COUNT(*) AS n FROM papers_fts WHERE papers_fts MATCH ?')
          .get(matchExpr) as { n: number };
        db.close();
        return n;
      };
      expect([
        indexed('authors:"Tworzydło"'),
        indexed(`authors:"${shielded('tworzydlo')}"`),
      ]).toEqual([1, 0]);

      const failed = await runVerify();

      expect(failed.code, failed.stdout).toBe(1);
      expect(failed.stdout).toContain('  trigger papers_ad: missing\n');
      expect(failed.stdout).toContain(
        `  trigger papers_au: differs from schema v${MIRROR_SCHEMA_VERSION}\n`,
      );
      expect(failed.stderr).toContain(
        `Schema objects FAILED: trigger papers_ad is missing; trigger papers_au differs from schema v${MIRROR_SCHEMA_VERSION}.`,
      );
      // Both parts restore through the same rewind, printed once: the version before v9's rebuild.
      const printed = failed.stderr.split('\n').filter((line) => line.endsWith(';'));
      expect(printed).toEqual(['UPDATE schema_version SET version = 8;']);
      expect(storedSql('papers_au')).toBe(before);

      const db = new Database(config.mirrorPath);
      for (const statement of printed) db.run(statement);
      db.close();
      const repaired = await runVerify();

      expect(repaired.code, repaired.stderr).toBe(0);
      expect(repaired.stdout).toContain('mirror migration v8→v9 (fts rebuild): 1/1 rows\n');
      expect(repaired.stdout).toContain('  trigger papers_ad: ok\n');
      expect(repaired.stdout).toContain('  trigger papers_au: ok\n');
      expect(repaired.stdout).toContain(
        `Schema version: ${MIRROR_SCHEMA_VERSION} (expected ${MIRROR_SCHEMA_VERSION})`,
      );
      expect(repaired.stdout).toContain('Mirror OK');
      expect([
        indexed('authors:"Tworzydło"'),
        indexed(`authors:"${shielded('tworzydlo')}"`),
      ]).toEqual([0, 1]);
    }, 30_000);

    it.each([
      {
        version: 7,
        // The index, its content view, and its triggers as release 1.8.2 left them.
        statements: V7_FTS_STATEMENTS,
        // v7 keeps `Reed-Muller` one word and `Mueller` as written.
        probes: { 'title:"Muller"': 0, 'authors:"Mueller"': 1 },
      },
      {
        version: 8,
        // The index, its content view, and its triggers as release 1.8.3 left them.
        statements: V8_FTS_STATEMENTS,
        // v8 stems no word and leaves `muller` unshielded.
        probes: { 'title:decode': 0, 'authors:"Muller"': 1 },
      },
    ])(
      'exits 1 on the FTS index as v$version defines it, every part listed as differing, printing the rewind to v8 once, which makes the next verify rebuild it as v9 (#107, #112)',
      async ({ statements, probes }) => {
        const FTS_OBJECTS = SCHEMA_OBJECTS.slice(-5);
        await currentFileAfter();
        await writeBatch([paperRecord('2605.22701', 'Reed-Muller decoding', 'Karl Mueller')]);
        runOnFile(...statements);
        const indexed = (matchExpr: string) => {
          const db = new Database(config.mirrorPath, { readonly: true });
          const { n } = db
            .query('SELECT COUNT(*) AS n FROM papers_fts WHERE papers_fts MATCH ?')
            .get(matchExpr) as { n: number };
          db.close();
          return n;
        };
        const probed = (exprs: readonly string[]) =>
          Object.fromEntries(exprs.map((expr) => [expr, indexed(expr)]));
        expect(probed(Object.keys(probes))).toEqual(probes);
        const before = FTS_OBJECTS.map((object) => storedSql(object.split(' ')[1] ?? ''));

        const failed = await runVerify();

        expect(failed.code, failed.stdout).toBe(1);
        for (const object of SCHEMA_OBJECTS.slice(0, -5)) {
          expect(failed.stdout).toContain(`  ${object}: ok\n`);
        }
        for (const object of FTS_OBJECTS) {
          expect(failed.stdout).toContain(`  ${object}: differs from schema v9\n`);
        }
        expect(failed.stderr).toContain(
          `Schema objects FAILED: ${FTS_OBJECTS.map((o) => `${o} differs from schema v9`).join('; ')}.`,
        );
        const printed = failed.stderr.split('\n').filter((line) => line.endsWith(';'));
        expect(printed).toEqual(['UPDATE schema_version SET version = 8;']);
        expect(failed.stdout).not.toContain('Mirror OK');
        // The writer open verify makes rebuilds nothing.
        expect(FTS_OBJECTS.map((object) => storedSql(object.split(' ')[1] ?? ''))).toEqual(before);

        runOnFile(...printed);
        const repaired = await runVerify();

        expect(repaired.code, repaired.stderr).toBe(0);
        expect(repaired.stdout).toContain('mirror migration v8→v9 (fts rebuild): 1/1 rows\n');
        for (const object of SCHEMA_OBJECTS) expect(repaired.stdout).toContain(`  ${object}: ok\n`);
        expect(repaired.stdout).toContain('Schema version: 9 (expected 9)');
        expect(repaired.stdout).toContain('  papers_fts against papers: ok\n');
        expect(repaired.stdout).toContain('Mirror OK');
        // v9 splits `Reed-Muller`, stems `decoding`, and shields `muller`.
        const muller = `authors:"${shielded('muller')}"`;
        expect(probed(['title:"Muller"', 'title:decode', muller])).toEqual({
          'title:"Muller"': 1,
          'title:decode': 1,
          [muller]: 1,
        });
      },
      30_000,
    );
  });

  // -------------------------------------------------------------------------
  // The mirror scripts as the npm package ships them (#75)
  // -------------------------------------------------------------------------

  describe('mirror scripts installed from the package (real process, #75)', () => {
    const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

    /**
     * Server modules that report the tree they were loaded from as the mirror
     * path; `checkFtsContent` is the source of the stub store's method.
     */
    const serverStubs = (
      tree: string,
      checkFtsContent = `() => ({ status: 'ok' })`,
    ): Record<string, string> => ({
      'config/server-config': `export const getServerConfig = () => ({ mirrorPath: '${tree}' });`,
      'services/arxiv/mirror/index': `export const isWriterConflict = () => false;
export const openStore = async () => ({
  readHarvestState: () => ({ status: 'pending' }),
  schemaVersion: () => ({ current: 3, expected: 3 }),
  checkSchemaObjects: () => [],
  integrityCheck: () => ({ ok: true, results: ['ok'] }),
  checkFtsContent: ${checkFtsContent},
});`,
    });

    /**
     * The package under another project's `node_modules`: the `scripts/` entries
     * `package.json` `files` lists, a `dist/` of stub modules standing in for the
     * build, and a `src/` beside it only when `withSrc` (a checkout). The project
     * root carries its own `tsconfig.json` mapping `@/*` elsewhere.
     */
    async function installPackage(withSrc: boolean, checkFtsContent?: string): Promise<string> {
      const pkg = join(dir, 'node_modules', '@cyanheads', 'arxiv-mcp-server');
      const { files } = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as {
        files: string[];
      };
      await mkdir(join(pkg, 'scripts'), { recursive: true });
      for (const entry of files.filter((f) => f.startsWith('scripts/'))) {
        await copyFile(join(ROOT, entry), join(pkg, entry));
      }
      const trees: [string, string][] = withSrc
        ? [
            ['dist', '.js'],
            ['src', '.ts'],
          ]
        : [['dist', '.js']];
      for (const [tree, ext] of trees) {
        for (const [module, body] of Object.entries(serverStubs(tree, checkFtsContent))) {
          const file = join(pkg, tree, `${module}${ext}`);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, body);
        }
      }
      await writeFile(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
      );
      return pkg;
    }

    function runVerify(pkg: string, cwd: string) {
      return new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve) => {
        const child = spawn(process.execPath, [join(pkg, 'scripts', 'arxiv-mirror-verify.ts')], {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on('close', (code) => resolve({ code, stderr, stdout }));
      });
    }

    it('resolves their @/ imports to dist/ with no src/, from the package directory and from the project root (#75)', async () => {
      const pkg = await installPackage(false);

      for (const cwd of [pkg, dir]) {
        const { code, stderr, stdout } = await runVerify(pkg, cwd);

        expect(code, stderr).toBe(0);
        expect(stdout).toContain('Verifying mirror at dist');
        expect(stdout).toContain('Mirror OK');
      }
    }, 30_000);

    it('resolves them to src/ first when a checkout also holds a built dist/ (#75)', async () => {
      const pkg = await installPackage(true);

      const { code, stderr, stdout } = await runVerify(pkg, pkg);

      expect(code, stderr).toBe(0);
      expect(stdout).toContain('Verifying mirror at src');
    }, 30_000);

    it('fails verify on a content-check error that is not drift, with the error and no rewind (#108)', async () => {
      const pkg = await installPackage(
        false,
        `() => { throw Object.assign(new Error('database is locked'), { name: 'SQLiteError', code: 'SQLITE_BUSY' }); }`,
      );

      const { code, stderr, stdout } = await runVerify(pkg, pkg);

      expect(code, stdout).toBe(1);
      expect(stderr).toContain('Verify failed: database is locked');
      expect(stderr.split('\n').filter((line) => line.endsWith(';'))).toEqual([]);
      expect(stdout).not.toContain('Mirror OK');
    }, 30_000);
  });
});

/** Harvester options as `runHarvest` derives them from {@link config}. */
function harvestOptions() {
  return {
    baseUrl: config.mirrorOaiBaseUrl,
    requestDelayMs: config.mirrorOaiRequestDelayMs,
    requestTimeoutMs: config.apiTimeoutMs,
  };
}
