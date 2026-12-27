/**
 * @fileoverview Tests for the save-file seam: the names accepted and refused,
 * the folder check, and the write that never replaces a file, run against real
 * temporary folders. `node:fs/promises` is the real one, with hooks: a test can
 * make hard links fail, as a volume without them does, make removals fail, and
 * act right after the temporary write or right after the file has its name.
 * @module services/arxiv/save-file.test
 */

import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertNameFree,
  pdfFileName,
  prepareFolder,
  writeNewFile,
} from '@/services/arxiv/save-file.js';

const hooks = vi.hoisted(() => ({
  /** Runs once a link or a copy gives the file its name, before the save returns. */
  afterName: undefined as (() => void) | undefined,
  /** Runs once a temporary file is written, before the link. */
  afterWrite: undefined as (() => void) | undefined,
  /** The code every hard link fails with, as on a volume that has none. */
  linkCode: undefined as string | undefined,
  /** The code every removal fails with. */
  rmCode: undefined as string | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const failing = (code: string) => Object.assign(new Error(`${code}: refused`), { code });
  return {
    ...fs,
    copyFile: async (...args: Parameters<typeof fs.copyFile>) => {
      await fs.copyFile(...args);
      hooks.afterName?.();
    },
    link: async (...args: Parameters<typeof fs.link>) => {
      if (hooks.linkCode) throw failing(hooks.linkCode);
      await fs.link(...args);
      hooks.afterName?.();
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      if (hooks.rmCode) throw failing(hooks.rmCode);
      await fs.rm(...args);
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args);
      hooks.afterWrite?.();
    },
  };
});

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'arxiv-save-file-test-'));
});

afterEach(async () => {
  hooks.afterName = undefined;
  hooks.afterWrite = undefined;
  hooks.linkCode = undefined;
  hooks.rmCode = undefined;
  await rm(folder, { recursive: true, force: true });
});

const text = (value: string) => new TextEncoder().encode(value);

/** Run `save`, and return what it threw. */
async function failureOf(save: () => unknown): Promise<McpError> {
  try {
    await save();
  } catch (err) {
    return err as McpError;
  }
  throw new Error('Expected a failure');
}

/** Save `body` under `name` in the test folder, with no caller to cancel it. */
const save = (name: string, body: string, signal = new AbortController().signal) =>
  writeNewFile(join(folder, name), text(body), signal, createMockContext().log);

describe('pdfFileName', () => {
  it.each([
    [
      'Attention Is All You Need [1706.03762v7].pdf',
      'Attention Is All You Need [1706.03762v7].pdf',
    ],
    ['Attention', 'Attention.pdf'],
    ['Paper.PDF', 'Paper.PDF'],
    ['2401.12345v2', '2401.12345v2.pdf'],
    ['Wait..', 'Wait...pdf'],
    // Accents, CJK, an emoji built with a joiner, and TeX without its backslash.
    [
      'Poincaré 流形 \u{1f469}\u{200d}\u{1f52c} $alpha$ 100%',
      'Poincaré 流形 \u{1f469}\u{200d}\u{1f52c} $alpha$ 100%.pdf',
    ],
    // Near misses of the device names.
    ['Con 2', 'Con 2.pdf'],
    ['Console', 'Console.pdf'],
    ['COM10', 'COM10.pdf'],
    ['My CON.pdf', 'My CON.pdf'],
  ])('stores %j as %j', (name, stored) => {
    expect(pdfFileName(name)).toBe(stored);
  });

  it.each([
    ['a colon', 'Title: Subtitle', "':'"],
    ['a slash', 'papers/one', "'/'"],
    ['a backslash', 'papers\\one', "'\\'"],
    ['an asterisk', 'A*', "'*'"],
    ['a question mark', 'Why?', "'?'"],
    ['a double quote', '"Quoted"', "'\"'"],
    ['a less-than sign', 'a<b', "'<'"],
    ['a greater-than sign', 'a>b', "'>'"],
    ['a pipe', 'a|b', "'|'"],
    ['a line break', 'one\ntwo', 'U+000A'],
    ['a null byte', 'one\u{0}two', 'U+0000'],
    ['a C1 control', 'one\u{85}two', 'U+0085'],
    ['a direction override', 'one\u{202e}fdp.two', 'U+202E'],
    ['a direction mark', 'one\u{200f}two', 'U+200F'],
    ['an unpaired surrogate', `one${String.fromCharCode(0xd83d)}two`, 'U+D83D'],
    ['a leading dot', '.hidden', 'starts with a dot'],
    ['a parent folder', '..', 'starts with a dot'],
    ['an extension alone', '.pdf', 'starts with a dot'],
    ['a device name', 'NUL', "Windows reserves 'NUL'"],
    ['a device name with an extension', 'con.pdf', "Windows reserves 'con'"],
    ['a device name with two extensions', 'aux.v2.pdf', "Windows reserves 'aux'"],
    ['a device name padded with spaces', 'PRN  .pdf', "Windows reserves 'PRN'"],
    ['a numbered device name', 'COM1', "Windows reserves 'COM1'"],
    ['a superscript device name', 'lpt²', "Windows reserves 'lpt²'"],
  ])('refuses %s', async (_label, name, named) => {
    const failure = await failureOf(() => pdfFileName(name));
    expect(failure).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_filename' },
    });
    expect(failure.message).toContain(named);
  });

  it('takes a name of exactly 255 UTF-8 bytes with .pdf, and refuses one of 256', async () => {
    const longest = `${'é'.repeat(125)}a`;
    expect(Buffer.byteLength(`${longest}.pdf`)).toBe(255);
    expect(pdfFileName(longest)).toBe(`${longest}.pdf`);
    expect(pdfFileName(`${longest}.pdf`)).toBe(`${longest}.pdf`);

    const failure = await failureOf(() => pdfFileName('é'.repeat(126)));
    expect(failure.data).toEqual({ reason: 'invalid_filename' });
    expect(failure.message).toBe(
      'The filename cannot be used. It is 256 UTF-8 bytes long with .pdf, and the most is 255: shorten it.',
    );
  });

  it('names every problem and its fix at once', async () => {
    const failure = await failureOf(() => pdfFileName('.Why: a/b?\u{202e}'));
    expect(failure.message).toBe(
      "The filename cannot be used. It holds ':', '/', and '?', which a file name cannot hold on every system: write ' - ' for a colon and '-' for a slash, and leave out the others. It holds control, text-direction, or broken characters (U+202E): leave them out. It starts with a dot, which hides the file: start it with another character.",
    );
  });
});

describe('prepareFolder', () => {
  it('creates a missing folder, and leaves one already there as it is', async () => {
    const missing = join(folder, 'Papers');
    await prepareFolder(missing);
    expect((await stat(missing)).isDirectory()).toBe(true);

    await writeFile(join(missing, 'kept.txt'), 'kept');
    await prepareFolder(missing);
    expect(await readdir(missing)).toEqual(['kept.txt']);
  });

  it('is one folder for two first saves at once', async () => {
    const missing = join(folder, 'Papers');
    await Promise.all([prepareFolder(missing), prepareFolder(missing)]);
    expect((await stat(missing)).isDirectory()).toBe(true);
  });

  it('follows a link to a folder', async () => {
    await mkdir(join(folder, 'real'));
    await symlink(join(folder, 'real'), join(folder, 'linked'));
    await expect(prepareFolder(join(folder, 'linked'))).resolves.toBeUndefined();
  });

  it.each<[string, string, (path: string) => Promise<void>, string]>([
    [
      'a folder whose parent is missing',
      'unmounted/Papers',
      async () => {},
      'it or its parent folder is missing, or the drive it is on is not mounted',
    ],
    ['a file', 'Papers', (path) => writeFile(path, 'a file'), 'it is a file, not a folder'],
    [
      'a link to nothing',
      'Papers',
      (path) => symlink(`${path}-gone`, path),
      'it is a link to a folder that does not exist',
    ],
    [
      'a folder it may not write to',
      'Papers',
      (path) => mkdir(path, { mode: 0o555 }).then(() => {}),
      'this server has no permission to write there',
    ],
  ])('refuses %s, naming it and why', async (_label, name, arrange, why) => {
    const path = join(folder, name);
    await arrange(path);
    const before = await readdir(folder);

    const failure = await failureOf(() => prepareFolder(path));

    expect(failure).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: `Cannot save to '${path}': ${why}.`,
      data: { reason: 'folder_unusable', path },
    });
    // Nothing was created on the way.
    expect(await readdir(folder)).toEqual(before);
  });
});

describe('assertNameFree', () => {
  it('passes a free name, and refuses one a file, a folder, or a dangling link holds', async () => {
    await expect(assertNameFree(join(folder, 'free.pdf'))).resolves.toBeUndefined();

    await writeFile(join(folder, 'file.pdf'), 'a file');
    await mkdir(join(folder, 'folder.pdf'));
    await symlink(join(folder, 'nowhere'), join(folder, 'dangling.pdf'));
    for (const name of ['file.pdf', 'folder.pdf', 'dangling.pdf']) {
      const path = join(folder, name);
      expect(await failureOf(() => assertNameFree(path)), name).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        message: `'${path}' already exists, and a save never replaces a file.`,
        data: { reason: 'file_exists', path },
      });
    }
  });

  it('refuses a name too long for the volume as a filename to shorten', async () => {
    const failure = await failureOf(() => assertNameFree(join(folder, `${'a'.repeat(2000)}.pdf`)));
    expect(failure).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/a\.pdf': shorten it\.$/),
      data: { reason: 'invalid_filename' },
    });
  });
});

describe.each([
  ['with hard links', undefined],
  ['without hard links', 'ENOTSUP'],
])('writeNewFile on a volume %s', (_label, linkCode) => {
  beforeEach(() => {
    hooks.linkCode = linkCode;
  });

  it('writes the bytes under the name and leaves nothing else', async () => {
    await save('one.pdf', '%PDF-one');
    expect(await readdir(folder)).toEqual(['one.pdf']);
    expect(await readFile(join(folder, 'one.pdf'), 'utf8')).toBe('%PDF-one');
  });

  it('stores a name of 255 bytes', async () => {
    const name = `${'é'.repeat(125)}a.pdf`;
    await save(name, '%PDF-long');
    expect(await readFile(join(folder, name), 'utf8')).toBe('%PDF-long');
  });

  it('refuses a taken name, leaving the file there as it was', async () => {
    await writeFile(join(folder, 'one.pdf'), 'the first');
    const failure = await failureOf(() => save('one.pdf', '%PDF-second'));

    expect(failure).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: { reason: 'file_exists', path: join(folder, 'one.pdf') },
    });
    expect(await readdir(folder)).toEqual(['one.pdf']);
    expect(await readFile(join(folder, 'one.pdf'), 'utf8')).toBe('the first');
  });

  it('refuses a name a dangling link holds, writing nothing through it', async () => {
    await symlink(join(folder, 'target.pdf'), join(folder, 'one.pdf'));
    const failure = await failureOf(() => save('one.pdf', '%PDF-one'));

    expect(failure.data).toMatchObject({ reason: 'file_exists' });
    expect(await readdir(folder)).toEqual(['one.pdf']);
  });

  it('keeps one whole file of twelve saved to one name at once', async () => {
    const bodies = Array.from({ length: 12 }, (_, i) => `%PDF-${String(i).repeat(50_000)}`);
    const outcomes = await Promise.allSettled(bodies.map((body) => save('one.pdf', body)));

    const winners = outcomes.flatMap((outcome, i) => (outcome.status === 'fulfilled' ? [i] : []));
    expect(winners).toHaveLength(1);
    expect(await readFile(join(folder, 'one.pdf'), 'utf8')).toBe(bodies[winners[0] ?? -1]);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toMatchObject({ data: { reason: 'file_exists' } });
      }
    }
    expect(await readdir(folder)).toEqual(['one.pdf']);
  });

  it('leaves no file when the call is cancelled between the write and the name', async () => {
    const caller = new AbortController();
    const reason = new Error('the caller left');
    hooks.afterWrite = () => caller.abort(reason);
    const failure = await failureOf(() => save('one.pdf', '%PDF-one', caller.signal));

    expect(failure).toBe(reason);
    expect(await readdir(folder)).toEqual([]);
  });

  it('succeeds, and keeps the file, when the call is cancelled once the file has its name', async () => {
    const caller = new AbortController();
    hooks.afterName = () => caller.abort(new Error('the caller left'));
    await save('one.pdf', '%PDF-one', caller.signal);

    expect(caller.signal.aborted).toBe(true);
    expect(await readdir(folder)).toEqual(['one.pdf']);
  });
});

describe('writeNewFile', () => {
  it('writes to a hidden file of an unpredictable name in the same folder first', async () => {
    const seen: string[] = [];
    const { readdirSync } = await import('node:fs');
    hooks.afterWrite = () => seen.push(...readdirSync(folder));
    await save('one.pdf', '%PDF-one');
    await rm(join(folder, 'one.pdf'));
    await save('one.pdf', '%PDF-one');

    expect(seen).toHaveLength(2);
    for (const name of seen) expect(name).toMatch(/^\.[0-9a-f-]{36}\.part$/);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('writes nothing for a call already cancelled', async () => {
    const reason = new Error('the caller left');
    const failure = await failureOf(() => save('one.pdf', '%PDF-one', AbortSignal.abort(reason)));
    expect(failure).toBe(reason);
    expect(await readdir(folder)).toEqual([]);
  });

  it('reports a folder that stopped taking files, and leaves none', async () => {
    await chmod(folder, 0o555);
    const failure = await failureOf(() => save('one.pdf', '%PDF-one'));
    await chmod(folder, 0o755);

    expect(failure).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      data: { reason: 'folder_unusable', path: folder },
    });
    expect(await readdir(folder)).toEqual([]);
  });

  it('takes a name that differs only in case as taken where the volume does', async () => {
    await save('Paper.pdf', '%PDF-first');
    const sameName = await stat(join(folder, 'paper.pdf')).then(
      () => true,
      () => false,
    );
    const outcome = await save('paper.pdf', '%PDF-second').then(
      () => 'saved',
      (err: McpError) => err.data?.reason,
    );
    expect(outcome).toBe(sameName ? 'file_exists' : 'saved');
    expect(await readFile(join(folder, 'Paper.pdf'), 'utf8')).toBe('%PDF-first');
  });

  // macOS stores no code point Unicode has not assigned; Linux stores any.
  it.runIf(process.platform === 'darwin')(
    'refuses a name only the volume refuses as a filename to change, and leaves no file',
    async () => {
      const failure = await failureOf(() => save('one\u{378}.pdf', '%PDF-one'));
      expect(failure).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `The filename cannot be used. '${folder}' cannot store 'one\u{378}.pdf': leave out unusual characters.`,
        data: { reason: 'invalid_filename' },
      });
      expect(await readdir(folder)).toEqual([]);
    },
  );

  it('keeps the save when the temporary file cannot be removed, and logs where it is', async () => {
    const { log } = createMockContext();
    const warning = vi.spyOn(log, 'warning');
    hooks.rmCode = 'EBUSY';
    await writeNewFile(
      join(folder, 'one.pdf'),
      text('%PDF-one'),
      new AbortController().signal,
      log,
    );
    hooks.rmCode = undefined;

    expect(await readFile(join(folder, 'one.pdf'), 'utf8')).toBe('%PDF-one');
    expect(warning).toHaveBeenCalledWith(
      'A temporary file could not be removed from the save folder',
      { path: expect.stringMatching(/\.part$/), code: 'EBUSY' },
    );
  });

  it('reports the copy’s failure, not the link’s, when a volume takes neither', async () => {
    hooks.linkCode = 'ENOTSUP';
    // Another process removes the folder’s temporary file: the copy finds nothing to read.
    const { readdirSync, unlinkSync } = await import('node:fs');
    hooks.afterWrite = () => {
      for (const name of readdirSync(folder)) unlinkSync(join(folder, name));
    };
    const failure = await failureOf(() => save('one.pdf', '%PDF-one'));
    expect(failure).toMatchObject({
      data: { reason: 'folder_unusable', path: folder },
      cause: { code: 'ENOENT' },
    });
    expect(await readdir(folder)).toEqual([]);
  });
});
