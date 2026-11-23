/**
 * Local-disk display-record store: read/write/cache only.
 *
 * Records saved here hydrate the UI when a native entry cannot anchor them. The
 * merge/dedupe/precedence rules live in `display-types`; this module only reads
 * and writes the files, normalizing on read and delegating the persistence
 * merge so the saved copy matches the native entry.
 *
 * Invariants:
 * - Writes are best-effort and never throw; the durable extraction store owns
 *   the real work.
 * - An absent file or directory is absent history; an I/O failure is reported
 *   as a `problem` so callers disclose unknown/partial history instead of
 *   reading it as none.
 * - A saved record that cannot be read is not an absent one: writes skip it
 *   rather than replacing the only copy of the displayed body.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  atomicWriteJsonSync,
  getSessionExtractionDir,
  isSafePathSegment,
} from "../extraction/store";
import {
  type LiveDisplayRecord,
  mergeLiveDisplayRecord,
  normalizeLiveDisplayRecord,
} from "./display-types";
import { logLiveExtraction } from "./store";

const DISPLAY_DIR = "display-records";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayRecordsDir(sessionId: string): string {
  return join(getSessionExtractionDir(sessionId), DISPLAY_DIR);
}

/**
 * Persist a display record for hydration when it cannot be appended natively,
 * and return the record to publish. The saved copy and the native entry must be
 * the same merged record: a running or failed reroll keeps the last committed
 * memories instead of erasing them, and no bodyless copy is left behind to win
 * a later hydration tie-break.
 */
export function writeLiveDisplayRecord(
  sessionId: string,
  record: LiveDisplayRecord
): LiveDisplayRecord {
  if (!isSafePathSegment(sessionId)) return record;
  const dir = displayRecordsDir(sessionId);
  const path = join(dir, `${record.block_id}.json`);
  const existing = readLiveDisplayRecordFile(path);
  if (existing.status === "unreadable") {
    // An existing copy that cannot be read is not an absent one. Skipping the
    // write preserves the only saved body instead of replacing it.
    discloseDisplayReadProblem(sessionId, path, existing.error);
    return record;
  }
  try {
    mkdirSync(dir, { recursive: true });
    const merged = mergeLiveDisplayRecord(
      record,
      existing.status === "record" ? existing.record : undefined
    );
    atomicWriteJsonSync(path, merged);
    return merged;
  } catch {
    // Display persistence is best-effort; the store retains the real work.
    return record;
  }
}

/**
 * Outcome of reading one saved record. `absent` is normal absence (not-found or
 * corrupt derived JSON); `unreadable` is an I/O failure that leaves an existing
 * copy in place.
 */
type DisplayRecordRead =
  | { status: "record"; record: LiveDisplayRecord }
  | { status: "absent" }
  | { status: "unreadable"; error: unknown };

/** Best-effort read of one saved display record; corrupt files read as absent. */
function readLiveDisplayRecordFile(path: string): DisplayRecordRead {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ENOENT/ENOTDIR mean the file cannot exist. Every other failure (EACCES,
    // EIO, …) leaves a copy that may hold data and must not read as absent.
    return code === "ENOENT" || code === "ENOTDIR"
      ? { status: "absent" }
      : { status: "unreadable", error };
  }
  try {
    const record = normalizeLiveDisplayRecord(JSON.parse(raw));
    return record ? { status: "record", record } : { status: "absent" };
  } catch {
    // Ignore corrupt display artifacts; a parse failure is not an I/O failure.
    return { status: "absent" };
  }
}

/**
 * Local display records plus any I/O problem. A `problem` means the saved
 * history could not be fully read, so callers must disclose unknown/partial
 * history rather than treating the missing records as absent.
 */
export interface LiveDisplayRecordLoad {
  records: LiveDisplayRecord[];
  problem?: string;
}

/** Read saved display records; unreadable local history never throws. */
export function readLiveDisplayRecords(sessionId: string): LiveDisplayRecordLoad {
  if (!isSafePathSegment(sessionId)) return { records: [] };
  const dir = displayRecordsDir(sessionId);
  if (!existsSync(dir)) return { records: [] };
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return { records: [], problem: discloseDisplayReadProblem(sessionId, dir, error) };
  }
  const records: LiveDisplayRecord[] = [];
  let problem: string | undefined;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let raw: string;
    try {
      raw = readFileSync(join(dir, name), "utf8");
    } catch (error) {
      problem ??= discloseDisplayReadProblem(sessionId, join(dir, name), error);
      continue;
    }
    try {
      const normalized = normalizeLiveDisplayRecord(JSON.parse(raw));
      if (normalized) records.push(normalized);
    } catch {
      // Ignore corrupt display artifacts; a parse failure is not an I/O failure.
    }
  }
  return problem === undefined ? { records } : { records, problem };
}

/** Load local-disk display records for hydration; unreadable history is logged. */
export function loadLiveDisplayRecords(sessionId: string): LiveDisplayRecord[] {
  return readLiveDisplayRecords(sessionId).records;
}

/**
 * Log one unreadable display source and describe it for disclosure. Logging is
 * best-effort: it must not break status rendering or renderer hydration.
 */
function discloseDisplayReadProblem(sessionId: string, path: string, error: unknown): string {
  try {
    logLiveExtraction(sessionId, "WARN", `Display records unreadable: ${errorText(error)}`);
  } catch {
    // The diagnostic is optional; the disclosure below is not.
  }
  const code = (error as { code?: unknown } | null)?.code;
  return `${path} (${typeof code === "string" ? code : errorText(error)})`;
}

/** Read the local-disk display records for a renderer's current session. */
export function liveDisplayRecordsLoader(ctx: ExtensionContext): readonly LiveDisplayRecord[] {
  const sessionId = ctx.sessionManager.getSessionId();
  if (!sessionId) return [];
  return loadLiveDisplayRecords(sessionId);
}
