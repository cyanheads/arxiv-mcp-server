/**
 * @fileoverview Tests for arxiv_save_paper (#162): the tool over the real
 * service, config, and file system, with `fetch` stubbed and a temporary folder
 * as `ARXIV_SAVE_DIR`. How each PDF status is classified is tabled at the service
 * seam (`arxiv-service.test.ts`), and the names and the write at theirs
 * (`save-file.test.ts`).
 * @module mcp-server/tools/definitions/arxiv-save-paper.test
 */

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { arxivSavePaper } from '@/mcp-server/tools/definitions/arxiv-save-paper.tool.js';
import { initArxivService } from '@/services/arxiv/arxiv-service.js';
import { MirrorStore, resetStore } from '@/services/arxiv/mirror/store.js';
import { COMMONMARK_PRESETS, readCommonMarkText } from '../../../helpers/commonmark-text.js';
import { makePdfBytes } from '../../../helpers/pdf-fixture.js';

const hooks = vi.hoisted(() => ({
  /** Runs once the temporary file is written, before it is linked to its name. */
  afterWrite: undefined as (() => void) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args);
      hooks.afterWrite?.();
    },
  };
});

const mockFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', mockFetch);

const PDF = makePdfBytes('Attention');

/** The parent of the save folder, which the first save creates. */
let root: string;
let folder: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'arxiv-save-paper-test-'));
  folder = join(root, 'Papers');
  vi.stubEnv('ARXIV_SAVE_DIR', folder);
  vi.stubEnv('ARXIV_REQUEST_DELAY_MS', '0');
  vi.stubEnv('ARXIV_MIRROR_ENABLED', 'false');
  resetServerConfig();
  mockFetch.mockReset();
  // A request no test mocked is refused rather than answered.
  mockFetch.mockImplementation(async (url) => {
    throw new Error(`Unmocked request: ${url}`);
  });
  initArxivService();
});

afterEach(async () => {
  hooks.afterWrite = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetServerConfig();
  resetStore();
  await rm(root, { recursive: true, force: true });
});

const captured = (name: string) =>
  readFileSync(new URL(`../../../fixtures/arxiv-api/${name}.xml`, import.meta.url), 'utf8');

/** A feed holding `entries`, as arXiv's API answers an ID lookup. */
const feedOf = (entries: string, total: number) =>
  `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom"><opensearch:totalResults>${total}</opensearch:totalResults><opensearch:startIndex>0</opensearch:startIndex>${entries}</feed>`;

const EMPTY_FEED = feedOf('', 0);

/** The feed for one paper version. */
const feedFor = (id: string, title: string) =>
  feedOf(
    `<entry><id>http://arxiv.org/abs/${id}</id><title>${title}</title><summary>x</summary><author><name>X</name></author><published>2020-01-01T00:00:00Z</published><updated>2020-01-01T00:00:00Z</updated><link href="https://arxiv.org/abs/${id}" rel="alternate" type="text/html"/><link href="https://arxiv.org/pdf/${id}" rel="related" type="application/pdf" title="pdf"/></entry>`,
    1,
  );

const atom = (xml: string, status = 200) =>
  new Response(xml, { status, headers: { 'content-type': 'application/atom+xml; charset=UTF-8' } });

const pdf = () => new Response(PDF.slice(), { headers: { 'content-type': 'application/pdf' } });

/** Answer ID lookups with `lookup` and PDF requests with `file`. */
function serve(
  lookup: (ids: string) => Response,
  file: (url: string, init?: RequestInit) => Response | Promise<Response> = pdf,
): void {
  mockFetch.mockImplementation(async (url, init) =>
    url.startsWith('https://export.arxiv.org/api/')
      ? lookup(new URL(url).searchParams.get('id_list') ?? '')
      : file(url, init),
  );
}

/** What was requested, in order: each lookup's IDs, and each PDF's URL. */
const requests = () =>
  mockFetch.mock.calls.map(([url]) =>
    url.startsWith('https://export.arxiv.org/api/')
      ? `lookup ${new URL(url).searchParams.get('id_list')}`
      : url,
  );

type Input = Parameters<typeof arxivSavePaper.handler>[0];

const save = (input: Input, signal?: AbortSignal) =>
  runToolContract(arxivSavePaper, input, { ...(signal && { context: { signal } }) });

type Result = Awaited<ReturnType<typeof save>>;

const textOf = (result: Result) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

interface Failure {
  code: number;
  data: Record<string, unknown>;
  message: string;
}

const errorOf = (result: Result) => {
  const error = (result.structuredContent as { error?: Failure } | undefined)?.error;
  expect(error, JSON.stringify(result)).toBeDefined();
  return error as Failure;
};

/** Everything in the save folder, hidden files included; none when there is no folder. */
const saved = () => readdir(folder).catch(() => []);

/** Let real work (file operations, streams) run until `condition` holds, with no clock involved. */
async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; !condition(); turn++) {
    if (turn === 1_000_000) throw new Error('The condition never held');
    await new Promise<void>((done) => setImmediate(done));
  }
}

describe('arxivSavePaper', () => {
  it('saves the latest version under its versioned ID, and reports it on both surfaces', async () => {
    serve(() => atom(feedFor('2401.12345v2', 'On $\\mathbb{Z}_2$ and `code`')));

    const result = await save({ paper_id: '2401.12345' });

    const path = join(folder, '2401.12345v2.pdf');
    expect(result.structuredContent).toEqual({
      paper_id: '2401.12345v2',
      title: 'On $\\mathbb{Z}_2$ and `code`',
      path,
      filename: '2401.12345v2.pdf',
      size_bytes: PDF.length,
      abstract_url: 'https://arxiv.org/abs/2401.12345v2',
      metadata_source: 'arxiv_api',
    });
    expect(textOf(result)).toContain(`\nPath: \`${path}\`\n`);
    for (const preset of COMMONMARK_PRESETS) {
      expect(readCommonMarkText(textOf(result), preset)).toBe(
        [
          '⟨heading_open⟩',
          '⟨code_inline:On $\\mathbb{Z}_2$ and `code`⟩',
          '⟨heading_close⟩',
          [
            `arXiv:2401.12345v2 | Saved: ${PDF.length} bytes`,
            `Path: ⟨code_inline:${path}⟩`,
            'File name: ⟨code_inline:2401.12345v2.pdf⟩',
            'Abstract: ⟨a href=https://arxiv.org/abs/2401.12345v2⟩https://arxiv.org/abs/2401.12345v2⟨/a⟩',
            'Metadata source (not the PDF): arxiv_api',
          ].join('\n'),
        ].join('\n\n'),
      );
    }
    expect(await saved()).toEqual(['2401.12345v2.pdf']);
    expect(new Uint8Array(await readFile(path))).toEqual(PDF);
    expect(requests()).toEqual(['lookup 2401.12345', 'https://arxiv.org/pdf/2401.12345v2']);
  });

  it.each([
    ['a name with no extension', 'Attention Is All You Need', 'Attention Is All You Need.pdf'],
    ['an extension in capitals', 'Paper.PDF', 'Paper.PDF'],
    ['a name padded with spaces', '  Attention.pdf\n', 'Attention.pdf'],
    ['an empty name', '', '1706.03762v1.pdf'],
    ['a name of spaces', '   ', '1706.03762v1.pdf'],
    ['no name', undefined, '1706.03762v1.pdf'],
  ])('given %s, names the file %j → %s', async (_label, filename, name) => {
    serve(() => atom(captured('1706.03762v1')));
    const result = await save({ paper_id: '1706.03762v1', filename });

    expect(result.structuredContent).toMatchObject({ filename: name, path: join(folder, name) });
    expect(await saved()).toEqual([name]);
  });

  it.each([
    ['arxiv_id', '1706.03762v1'],
    ['id', 'https://arxiv.org/pdf/1706.03762v1.pdf'],
    ['paper_id', 'arXiv:1706.03762v1 [cs.CL] 12 Jun 2017'],
  ])('reads %s: %s as arxiv_read_paper does', async (key, value) => {
    serve(() => atom(captured('1706.03762v1')));
    const result = await save({ [key]: value } as never);
    expect(result.structuredContent).toMatchObject({ paper_id: '1706.03762v1' });
  });

  it('refuses a second save of a paper before its download, naming the file already there', async () => {
    serve(() => atom(captured('1706.03762v1')));
    await save({ paper_id: '1706.03762v1' });
    mockFetch.mockClear();

    const again = await save({ paper_id: '1706.03762v1' });

    const path = join(folder, '1706.03762v1.pdf');
    expect(errorOf(again)).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: `'${path}' already exists, and a save never replaces a file.`,
      data: { reason: 'file_exists', path },
    });
    expect(textOf(again)).toContain(path);
    expect(requests()).toEqual(['lookup 1706.03762v1']);
    expect(new Uint8Array(await readFile(path))).toEqual(PDF);
  });

  it('checks the ID, then the name, the folder, and the taken name, all before any request', async () => {
    const paper_id = '1706.03762v1';
    const reasonOf = async (input: Input) => errorOf(await save(input)).data.reason;

    // Everything is wrong at once; each step mends the first thing reported.
    await writeFile(folder, 'a file in the folder’s place');
    expect(await reasonOf({ paper_id: 'attention', filename: 'a:b' })).toBe('invalid_id');
    expect(await reasonOf({ paper_id, filename: 'a:b' })).toBe('invalid_filename');
    expect(await reasonOf({ paper_id, filename: 'taken' })).toBe('folder_unusable');
    await rm(folder);
    await mkdir(folder);
    await symlink(join(root, 'nowhere'), join(folder, 'taken.pdf'));
    expect(await reasonOf({ paper_id, filename: 'taken' })).toBe('file_exists');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('creates no folder for a call it refuses first', async () => {
    await save({ paper_id: 'attention' });
    await save({ paper_id: '1706.03762v1', filename: '../a' });
    expect(await readdir(root)).toEqual([]);
  });

  it('says on both surfaces what is wrong with a name and what to write instead', async () => {
    const result = await save({ paper_id: '1706.03762v1', filename: 'BERT: Pre-training' });
    const message =
      "The filename cannot be used. It holds ':', which a file name cannot hold on every system: write ' - ' for a colon and '-' for a slash, and leave out the others.";
    expect(errorOf(result)).toMatchObject({ code: JsonRpcErrorCode.ValidationError, message });
    expect(textOf(result)).toContain(message);
    expect(textOf(result)).toContain(
      'Recovery: Send filename again with the changes the message lists, or leave it out to name the file by its arXiv ID.',
    );
  });

  it('names the folder when its parent is missing, and creates neither', async () => {
    const unmounted = join(root, 'Volume', 'Papers');
    vi.stubEnv('ARXIV_SAVE_DIR', unmounted);
    resetServerConfig();
    const result = await save({ paper_id: '1706.03762v1' });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      data: { reason: 'folder_unusable', path: unmounted },
    });
    expect(textOf(result)).toContain(unmounted);
    expect(await readdir(root)).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps one whole file of two saves of one paper at once, and refuses the other', async () => {
    // Both have passed the check for a taken name before either writes.
    let downloads = 0;
    const both = Promise.withResolvers<void>();
    serve(
      () => atom(feedFor('2401.12345v2', 'Twice')),
      async () => {
        downloads += 1;
        if (downloads === 2) both.resolve();
        await both.promise;
        return pdf();
      },
    );

    const results = await Promise.all([
      save({ paper_id: '2401.12345' }),
      save({ paper_id: '2401.12345v2' }),
    ]);

    const [refused, ...others] = results.filter((result) => result.isError);
    expect(others).toEqual([]);
    expect(errorOf(refused as Result).data).toMatchObject({
      reason: 'file_exists',
      path: join(folder, '2401.12345v2.pdf'),
    });
    expect(downloads).toBe(2);
    expect(await saved()).toEqual(['2401.12345v2.pdf']);
    expect(new Uint8Array(await readFile(join(folder, '2401.12345v2.pdf')))).toEqual(PDF);
  });

  it('asks for no PDF when arXiv has no such version', async () => {
    serve(() => atom(EMPTY_FEED));
    const result = await save({ paper_id: '1706.03762v99' });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match', paperId: '1706.03762v99' },
    });
    expect(requests()).toEqual(['lookup 1706.03762v99']);
    expect(await saved()).toEqual([]);
  });

  it('reports a withdrawn version as having no PDF', async () => {
    serve(
      () => atom(feedFor('1011.2730v24', 'Withdrawn')),
      () => new Response('<title>Paper 1011.2730v24 withdrawn</title>', { status: 404 }),
    );
    const result = await save({ paper_id: '1011.2730v24' });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message:
        "arXiv serves no PDF for version '1011.2730v24' at https://arxiv.org/pdf/1011.2730v24; nothing was saved.",
      data: { reason: 'content_unavailable', pdfUrl: 'https://arxiv.org/pdf/1011.2730v24' },
    });
    expect(textOf(result)).toContain('call arxiv_get_metadata with include_versions');
    expect(await saved()).toEqual([]);
  });

  it('saves a superseded pre-2007 version arXiv’s API answers 500 for, without a title', async () => {
    serve((ids) =>
      ids === 'hep-th/9901001v1'
        ? atom(captured('http-500'), 500)
        : atom(captured('hep-th_9901001')),
    );
    const result = await save({ paper_id: 'hep-th/9901001v1' });

    expect(result.structuredContent).toEqual({
      paper_id: 'hep-th/9901001v1',
      path: join(folder, 'hep-th_9901001v1.pdf'),
      filename: 'hep-th_9901001v1.pdf',
      size_bytes: PDF.length,
      abstract_url: 'https://arxiv.org/abs/hep-th/9901001v1',
      metadata_source: 'arxiv_api',
    });
    expect(readCommonMarkText(textOf(result))).toMatch(/^arXiv:hep-th\/9901001v1 \| Saved: /);
    expect(requests()).toEqual([
      'lookup hep-th/9901001v1',
      'lookup hep-th/9901001',
      'https://arxiv.org/pdf/hep-th/9901001v1',
    ]);
  });

  describe('ending early', () => {
    /** Answers the PDF request with a body that sends its header, then nothing until it is aborted. */
    function stallThePdf(): void {
      serve(
        () => atom(captured('1706.03762v1')),
        (_url, init) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(PDF.slice(0, 9));
                init?.signal?.addEventListener('abort', () =>
                  controller.error(init.signal?.reason),
                );
              },
            }),
            { headers: { 'content-type': 'application/pdf' } },
          ),
      );
    }

    /**
     * Put the call's deadline, the first timeout it starts, under the test's
     * control; every other timeout never fires.
     */
    function holdTheDeadline(): () => void {
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, 'timeout')
        .mockImplementation(() => new AbortController().signal)
        .mockImplementationOnce(() => deadline.signal);
      return () => deadline.abort(new DOMException('The operation timed out', 'TimeoutError'));
    }

    it('leaves no file when the caller cancels during the download', async () => {
      stallThePdf();
      const caller = new AbortController();
      const saving = save({ paper_id: '1706.03762v1' }, caller.signal);
      await until(() => requests().length === 2);
      caller.abort();

      expect(errorOf(await saving).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(await saved()).toEqual([]);
      // Never replayed.
      expect(requests()).toHaveLength(2);
    });

    it('leaves no file when the caller cancels before the file has its name', async () => {
      serve(() => atom(captured('1706.03762v1')));
      const caller = new AbortController();
      hooks.afterWrite = () => caller.abort();
      const result = await save({ paper_id: '1706.03762v1' }, caller.signal);

      expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(await saved()).toEqual([]);
    });

    it('fails with Timeout and leaves no file when the download outlasts the deadline', async () => {
      const passTheDeadline = holdTheDeadline();
      stallThePdf();
      const saving = save({ paper_id: '1706.03762v1' });
      await until(() => requests().length === 2);
      passTheDeadline();

      expect(errorOf(await saving)).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message:
          "Saving arXiv paper '1706.03762v1' timed out after 50000ms; the request to arXiv PDF was still open.",
      });
      expect(await saved()).toEqual([]);
      expect(requests()).toHaveLength(2);
    });

    it('fails with Timeout and leaves no file when the deadline passes before the file has its name', async () => {
      hooks.afterWrite = holdTheDeadline();
      serve(() => atom(captured('1706.03762v1')));
      const result = await save({ paper_id: '1706.03762v1' });

      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message:
          "Saving arXiv paper '1706.03762v1' timed out after 50000ms; its PDF had arrived but was not saved.",
      });
      expect(await saved()).toEqual([]);
    });

    it('gives a slow download the whole deadline, past the timeout of one content request', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const timer = new AbortController();
        setTimeout(() => timer.abort(new DOMException('timed out', 'TimeoutError')), ms);
        return timer.signal;
      });
      try {
        const arrived = Promise.withResolvers<Response>();
        serve(
          () => atom(captured('1706.03762v1')),
          (_url, init) => {
            init?.signal?.addEventListener('abort', () => arrived.reject(init.signal?.reason));
            return arrived.promise;
          },
        );
        const saving = save({ paper_id: '1706.03762v1' });
        await until(() => requests().length === 2);
        // ARXIV_CONTENT_TIMEOUT_MS is 30 s, ARXIV_READ_TIMEOUT_MS 50 s.
        await vi.advanceTimersByTimeAsync(45_000);
        arrived.resolve(pdf());

        expect((await saving).isError).not.toBe(true);
        expect(await saved()).toEqual(['1706.03762v1.pdf']);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('with the mirror on', () => {
    beforeEach(async () => {
      const mirrorPath = join(root, 'mirror.db');
      vi.stubEnv('ARXIV_MIRROR_ENABLED', 'true');
      vi.stubEnv('ARXIV_MIRROR_PATH', mirrorPath);
      resetServerConfig();
      const store = await MirrorStore.open(mirrorPath);
      store.applyBatch(
        [
          {
            paper_id: '2401.10002',
            identifier: 'oai:arXiv.org:2401.10002',
            datestamp: '2024-02-20',
            title: 'Mirror Paper',
            authors: 'Carol Adams',
            abstract: 'Observations.',
            categories: 'astro-ph.CO',
            versions: [
              { version: 'v1', date: '2024-01-15T00:00:00Z' },
              { version: 'v3', date: '2024-02-20T00:00:00Z' },
            ],
          },
        ],
        [],
      );
      store.writeHarvestState({
        status: 'complete',
        started_at: '2024-02-21T00:00:00Z',
        completed_at: '2024-02-21T01:00:00Z',
        last_datestamp: '2024-02-20',
        total_records: 1,
      });
      store.close();
    });

    const throttled = () => new Response('Rate exceeded.', { status: 429 });

    it('says on both surfaces when a stale row answered for a failed lookup', async () => {
      serve(throttled);
      const result = await save({ paper_id: '2401.10002' });

      expect(result.structuredContent).toEqual({
        paper_id: '2401.10002v3',
        title: 'Mirror Paper',
        path: join(folder, '2401.10002v3.pdf'),
        filename: '2401.10002v3.pdf',
        size_bytes: PDF.length,
        abstract_url: 'https://arxiv.org/abs/2401.10002v3',
        metadata_source: 'mirror',
        mirror_harvested_at: '2024-02-21T01:00:00Z',
        mirror_fallback: true,
      });
      expect(readCommonMarkText(textOf(result))).toContain(
        'Metadata source (not the PDF): mirror, whose last harvest completed 2024-02-21T01:00:00Z; used as a fallback because the live arXiv lookup failed or was too slow, so this may not be the latest version',
      );
    });

    it('saves a pinned version the mirror holds with no lookup, and as no fallback', async () => {
      serve(throttled);
      const result = await save({ paper_id: '2401.10002v3' });

      expect(result.structuredContent).toMatchObject({ metadata_source: 'mirror' });
      expect(result.structuredContent).not.toHaveProperty('mirror_fallback');
      expect(requests()).toEqual(['https://arxiv.org/pdf/2401.10002v3']);
    });

    it('never saves another version than the one pinned', async () => {
      serve(throttled);
      const result = await save({ paper_id: '2401.10002v2' });

      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'version_unavailable', mirrorVersion: '3' },
      });
      expect(await saved()).toEqual([]);
    });
  });

  it('declares a write that destroys nothing and adds nothing when repeated', () => {
    expect(arxivSavePaper.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
  });
});

describe('where arxiv_save_paper is listed', () => {
  /** The marker `disabledTool()` leaves on a definition, which the framework's registry skips. */
  async function disabledIn(transport: string | undefined, saveDir: string | undefined) {
    vi.stubEnv('MCP_TRANSPORT_TYPE', transport);
    vi.stubEnv('ARXIV_SAVE_DIR', saveDir);
    vi.resetModules();
    const fresh = await import('@/mcp-server/tools/definitions/arxiv-save-paper.tool.js');
    return (fresh.arxivSavePaper as { __mcpDisabled?: unknown }).__mcpDisabled;
  }

  it('is on over stdio with a folder set', async () => {
    expect(await disabledIn('stdio', '/papers')).toBeUndefined();
  });

  it.each([
    ['stdio', undefined],
    ['http', '/papers'],
    ['http', undefined],
    // A value `setup()` stops startup for.
    ['stdio', 'papers'],
  ])('is off over %s with the folder %s, with the reason', async (transport, saveDir) => {
    expect(await disabledIn(transport, saveDir)).toEqual({
      reason:
        'Saves a file on the machine the server runs on, so it is offered only over stdio, with a save folder set.',
      hint: 'Run the server over stdio with ARXIV_SAVE_DIR set to a folder.',
    });
  });
});
