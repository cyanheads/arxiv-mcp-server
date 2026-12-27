/**
 * @fileoverview Saves a new PDF file into a folder the operator chose: the names
 * accepted, the folder check, and a write that never replaces or deletes a file
 * it did not make. Every failure is typed (`invalid_filename`, `file_exists`,
 * `folder_unusable`) and names the path it concerns, which only a caller on the
 * same machine can use. See issue #162.
 * @module services/arxiv/save-file
 */

import { randomUUID } from 'node:crypto';
import {
  access,
  constants,
  copyFile,
  link,
  lstat,
  mkdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ContextLogger } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  conflict,
  type McpError,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';

/** Path separators, and characters Windows cannot store. */
const UNSTORABLE = /[/\\:*?"<>|]/g;

/** Characters that make the name shown differ from the name stored: controls, unpaired surrogates, text direction. */
const UNSEEN = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu;

/** A name Windows opens as a device, whatever extension follows it. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *\./i;

/** The longest file name Linux filesystems store, in UTF-8 bytes. */
const MAX_NAME_BYTES = 255;

const list = new Intl.ListFormat('en');

/**
 * `name` as the file is stored: `.pdf` added when missing, in no other way
 * changed. The rules are the same on every OS, so a folder can move between them.
 *
 * @throws `invalid_filename` for a name that breaks one, naming every problem and its fix.
 */
export function pdfFileName(name: string): string {
  const file = /\.pdf$/i.test(name) ? name : `${name}.pdf`;
  const unstorable = [...new Set(file.match(UNSTORABLE))];
  const unseen = [...new Set(file.match(UNSEEN))];
  const bytes = Buffer.byteLength(file);
  const problems = [
    unstorable.length > 0 &&
      `It holds ${list.format(unstorable.map((char) => `'${char}'`))}, which a file name cannot hold on every system: write ' - ' for a colon and '-' for a slash, and leave out the others.`,
    unseen.length > 0 &&
      `It holds control, text-direction, or broken characters (${list.format(unseen.map(codePoint))}): leave them out.`,
    file.startsWith('.') &&
      'It starts with a dot, which hides the file: start it with another character.',
    WINDOWS_DEVICE.test(file) &&
      `Windows reserves '${file.slice(0, file.indexOf('.')).trim()}' for a device: add a word to it.`,
    bytes > MAX_NAME_BYTES &&
      `It is ${bytes} UTF-8 bytes long with .pdf, and the most is ${MAX_NAME_BYTES}: shorten it.`,
  ].filter(Boolean);
  if (problems.length > 0) {
    throw validationError(`The filename cannot be used. ${problems.join(' ')}`, {
      reason: 'invalid_filename',
    });
  }
  return file;
}

/** `char` as `U+202E`, for a character a message cannot show. */
function codePoint(char: string): string {
  return `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * Check that files can be saved in `folder`, creating it when it is missing. Its
 * parent is never created: a missing one is usually a drive that is not mounted,
 * and creating it would save to the disk under the mount point.
 *
 * @throws `folder_unusable`
 */
export async function prepareFolder(folder: string): Promise<void> {
  try {
    await mkdir(folder);
  } catch (err) {
    // Any failure is fine when the folder is there. mkdir runs first, so two
    // first saves cannot both find it missing.
    const found = await stat(folder).catch(() => undefined);
    if (!found) throw folderUnusable(folder, err);
    if (!found.isDirectory()) {
      throw configurationError(`Cannot save to '${folder}': it is a file, not a folder.`, {
        path: folder,
        reason: 'folder_unusable',
      });
    }
  }
  try {
    await access(folder, constants.W_OK | constants.X_OK);
  } catch (err) {
    throw folderUnusable(folder, err);
  }
}

/**
 * Check that nothing holds the name `path`, a dangling link included, so that a
 * taken name costs no download. {@link writeNewFile} still decides.
 *
 * @throws `file_exists`
 */
export async function assertNameFree(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return;
    throw saveFailure(path, err);
  }
  throw fileExists(path);
}

/**
 * Write `bytes` to a new file at `path`. They go to a hidden file beside it
 * first, and that file is then hard-linked to its name: a link fails when the
 * name is taken, in whatever way the volume compares names, where a rename would
 * replace the file there. The hidden file is removed however the save ends.
 *
 * @throws `file_exists`, `folder_unusable`, or `invalid_filename` for a name the
 *   volume itself refuses; the signal's own reason once it aborts, up to the link.
 */
export async function writeNewFile(
  path: string,
  bytes: Uint8Array,
  signal: AbortSignal,
  log: ContextLogger,
): Promise<void> {
  const temporary = join(dirname(path), `.${randomUUID()}.part`);
  try {
    await writeFile(temporary, bytes, { flag: 'wx', signal });
    signal.throwIfAborted();
    try {
      await link(temporary, path);
    } catch (err) {
      if (errorCode(err) === 'EEXIST') throw err;
      // A volume without hard links (exFAT, FAT32) refuses with a code that
      // differs by OS, so every other failure is left to the copy to report. It
      // is exclusive too, and the runtime removes what a failed one wrote.
      await copyFile(temporary, path, constants.COPYFILE_EXCL);
    }
  } catch (err) {
    signal.throwIfAborted();
    throw saveFailure(path, err);
  } finally {
    await rm(temporary, { force: true }).catch((err: unknown) => {
      // The save's own outcome stands: the file is in place, or its failure is on its way.
      log.warning('A temporary file could not be removed from the save folder', {
        path: temporary,
        code: errorCode(err),
      });
    });
  }
}

/** The system's code for a failed file operation, such as `EACCES`. */
function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

function fileExists(path: string, cause?: unknown): McpError {
  return conflict(
    `'${path}' already exists, and a save never replaces a file.`,
    { path, reason: 'file_exists' },
    { cause },
  );
}

/** What a file operation that failed on the file at `path` means for the save. */
function saveFailure(path: string, err: unknown): McpError {
  const code = errorCode(err);
  if (code === 'EEXIST') return fileExists(path, err);
  const fix = VOLUME_NAME_FIXES.get(code);
  if (fix === undefined) return folderUnusable(dirname(path), err);
  return validationError(
    `The filename cannot be used. '${dirname(path)}' cannot store '${basename(path)}': ${fix}.`,
    { reason: 'invalid_filename' },
    { cause: err },
  );
}

/**
 * How to mend a name `pdfFileName` accepts and a stricter volume refuses, by the
 * code it refuses with: an encrypted Linux home folder allows 143 bytes, and
 * macOS stores no code point Unicode has not assigned.
 */
const VOLUME_NAME_FIXES: ReadonlyMap<string | undefined, string> = new Map([
  ['EILSEQ', 'leave out unusual characters'],
  ['ENAMETOOLONG', 'shorten it'],
]);

/** Why a folder cannot be saved to, by the code of the operation that failed. */
const FOLDER_PROBLEMS: ReadonlyMap<string | undefined, string> = new Map([
  ['EACCES', 'this server has no permission to write there'],
  ['EEXIST', 'it is a link to a folder that does not exist'],
  ['ENOENT', 'it or its parent folder is missing, or the drive it is on is not mounted'],
  ['ENOSPC', 'its volume is full'],
  ['ENOTDIR', 'part of its path is a file, not a folder'],
  ['EPERM', 'this server has no permission to write there'],
  ['EROFS', 'its volume is read-only'],
]);

function folderUnusable(folder: string, err: unknown): McpError {
  const code = errorCode(err);
  return configurationError(
    `Cannot save to '${folder}': ${FOLDER_PROBLEMS.get(code) ?? `the system answered ${code}`}.`,
    { path: folder, reason: 'folder_unusable' },
    { cause: err },
  );
}
