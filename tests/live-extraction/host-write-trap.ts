/**
 * Write/delete trap for the host's output files.
 *
 * Pi's codemode executor saves temp files through `writeFile` from
 * `node:fs/promises` and `createWriteStream` from `node:fs` (both used in
 * `dist/utils/output-files.js`), so replacing those exports observes the
 * creation *call* itself - not just the directory afterwards, which would also
 * pass after a create-then-delete. `unlink` is trapped for the same reason on the
 * deletion side: a test can prove a path was never removed.
 *
 * Import this module before the first script runs: the extraction executor
 * imports Pi's codemode module lazily, and a module's import bindings are fixed
 * when that module is evaluated.
 */

import { mock } from "bun:test";
import * as realFs from "node:fs";
import * as realFsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename } from "node:path";

const realWriteFile = realFsPromises.writeFile;
const realCreateWriteStream = realFs.createWriteStream;
const realUnlink = realFsPromises.unlink;
const fsExports = { ...realFs };
const promisesExports = { ...realFsPromises };

const writes: string[] = [];
const unlinks: string[] = [];

type AnyFn = (...args: never[]) => unknown;

mock.module("node:fs/promises", () => ({
  ...promisesExports,
  writeFile: (path: string, ...rest: unknown[]) => {
    writes.push(String(path));
    return (realWriteFile as AnyFn)(path as never, ...(rest as never[]));
  },
  unlink: (path: string) => {
    unlinks.push(String(path));
    return (realUnlink as AnyFn)(path as never);
  },
}));

mock.module("node:fs", () => ({
  ...fsExports,
  createWriteStream: (path: string, ...rest: unknown[]) => {
    writes.push(String(path));
    return (realCreateWriteStream as AnyFn)(path as never, ...(rest as never[]));
  },
}));

/** Paths the host asked to create since the last {@link resetTrap}. */
export function takenWrites(): readonly string[] {
  return writes;
}

/** Paths something in this process asked to delete since the last {@link resetTrap}. */
export function takenUnlinks(): readonly string[] {
  return unlinks;
}

/**
 * Whether `path` is one of the host's own codemode output files: the executor names
 * temp files `<tmpdir>/pi-codemode-<random hex><extension>` in one place
 * (`createOutputFilePath` in Pi's `dist/utils/output-files.js`).
 *
 * Tests assert on this subset, not on every write in the process: the trap replaces
 * shared fs entry points, so an unrelated writer (other extension code, a pending
 * background write) would otherwise fail an assertion that is about the host's
 * spill/image paths.
 */
export function isHostOutputFile(path: string): boolean {
  return path.startsWith(tmpdir()) && basename(path).startsWith("pi-codemode-");
}

/** Start a new observation window. */
export function resetTrap(): void {
  writes.length = 0;
  unlinks.length = 0;
}

/** The real fs functions, for test setup and cleanup that must not look trapped. */
export const real = {
  writeFile: realWriteFile,
  readFile: realFsPromises.readFile,
  unlink: realUnlink,
  mkdtemp: realFsPromises.mkdtemp,
  rm: realFsPromises.rm,
};
