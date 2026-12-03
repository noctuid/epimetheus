/**
 * Durable per-block prepared-body sidecar for main-agent-live.
 *
 * The exact prepared provider body captured at settlement is written to a
 * private JSON file beside the block's immutable descriptor/source artifacts. It
 * lets a queued or failed block replay the exact request-time prefix after a
 * reload or when source reconstruction would be degraded, instead of rebuilding
 * a newer prefix from the session file.
 *
 * Security and durability:
 * - The sidecar lives under the run's `blocks/<block-id>/` directory, derived only
 *   from validated session/run/block coordinates; no caller-supplied path or
 *   opaque ref is accepted.
 * - Directory mode `0700`, file mode `0600`, written atomically via a
 *   same-directory temp file and rename.
 * - The body is the provider payload, which can contain expanded media and
 *   injected context. Transport metadata (API keys, authorization, cookie and
 *   header maps, the raw routing header) is rejected at the top level before a
 *   write; conversation/tool JSON is never recursively scanned for such keys.
 * - Errors are content-free. A missing sidecar is an expected absence and reads
 *   quietly; a malformed or unreadable one reports a content-free warning, and
 *   both fall back to source reconstruction.
 *
 * This sidecar is an input only. It never advances coverage, adoption, or
 * pending markers, and it never substitutes for the authoritative source
 * retention/method/bank/project/identity guards.
 */

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  type ExtractionClaim,
  isSafePathSegment,
  isValidExtractionId,
  readActiveClaim,
} from "../extraction/store";
import { type LiveBlockDescriptor, validateLiveBlockDescriptor } from "./descriptor";
import type { LivePreparedPrefixSnapshot } from "./prepared-capture";
import {
  getLiveBlockDir,
  getLiveBlocksDir,
  type LiveQueueBlock,
  loadLiveQueue,
  resolveLiveExtractionId,
} from "./store";

/** File name of the per-block prepared-body sidecar. */
export const PREPARED_SNAPSHOT_FILENAME = "prepared-body.json";

/** Committed blocks whose capture survives expiry: the redo grace window. */
const RETAINED_COMMITTED_BLOCKS = 2;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Typed, content-free failure from the prepared-body sidecar. */
export class LivePreparedSnapshotError extends Error {
  constructor(message: string) {
    super(`live prepared snapshot: ${message}`);
    this.name = "LivePreparedSnapshotError";
  }
}

/** Result of validating a prepared snapshot against its descriptor. */
export interface LivePreparedSnapshotValidation {
  ok: boolean;
  /** Content-free explanation; never includes payload or message bodies. */
  reason?: string;
}

/**
 * Top-level transport fields that must never be persisted. Matching is
 * case-insensitive and ignores `_`/`-`. Only the top level of the snapshot and
 * of the provider payload is inspected, so legitimate `apikey`-named JSON
 * inside conversation or tool content is never rejected.
 */
const TRANSPORT_KEYS: ReadonlySet<string> = new Set([
  "apikey",
  "authorization",
  "headers",
  "header",
  "cookie",
  "setcookie",
  "token",
  "authtoken",
  "bearertoken",
  "accesstoken",
  "refreshtoken",
  "secret",
  "clientsecret",
  "password",
  "credential",
  "credentials",
  "routingheader",
  "xnwconversationid",
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function transportKeysAtTopLevel(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const found: string[] = [];
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (TRANSPORT_KEYS.has(normalizeKey(key))) found.push(key);
  }
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isModel(value: unknown): value is { provider: string; id: string; api: string } {
  return (
    isRecord(value) &&
    isNonEmptyString(value.provider) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.api)
  );
}

/** A replayable provider body: a `messages` or Responses `input` array. */
function isReplayablePayload(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Array.isArray(value.messages) || Array.isArray(value.input);
}

function isWellFormedAssistant(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.role === "assistant" && Array.isArray(value.content);
}

function scopeMatches(scope: unknown, descriptor: LiveBlockDescriptor): boolean {
  if (!isRecord(scope)) return false;
  if (scope.sessionId !== descriptor.session_id) return false;
  if (scope.startEntryId !== descriptor.start_entry_id) return false;
  if (scope.endEntryId !== descriptor.end_entry_id) return false;
  const ids = scope.nativeEntryIds;
  if (!Array.isArray(ids)) return false;
  if (ids.length !== descriptor.native_entry_ids.length) return false;
  return ids.every((id, index) => id === descriptor.native_entry_ids[index]);
}

/**
 * Validate a prepared snapshot against the descriptor it was captured for:
 * version, source session identity, physical model, replayable payload shape, a
 * well-formed final assistant, the exact settled scope, a well-formed paired
 * conversation id, and no top-level transport metadata. Pure; performs no I/O
 * and never throws.
 */
export function validateLivePreparedSnapshot(
  snapshot: unknown,
  descriptor: LiveBlockDescriptor
): LivePreparedSnapshotValidation {
  if (!isRecord(snapshot)) return { ok: false, reason: "snapshot is not an object" };
  if (snapshot.version !== 1) return { ok: false, reason: "snapshot version mismatch" };
  if (!isModel(snapshot.model)) return { ok: false, reason: "snapshot model malformed" };
  const model = snapshot.model;
  const request = descriptor.request;
  if (
    model.provider !== request.provider ||
    model.id !== request.model ||
    (request.api !== undefined && model.api !== request.api)
  ) {
    return { ok: false, reason: "physical model mismatch" };
  }
  if (snapshot.sourceSessionId !== descriptor.session_id) {
    return { ok: false, reason: "source session mismatch" };
  }
  if (
    snapshot.conversationId !== undefined &&
    (typeof snapshot.conversationId !== "string" || snapshot.conversationId.length === 0)
  ) {
    return { ok: false, reason: "conversation id malformed" };
  }
  if (!isReplayablePayload(snapshot.payload)) {
    return { ok: false, reason: "unsupported provider payload" };
  }
  if (!isWellFormedAssistant(snapshot.finalAssistant)) {
    return { ok: false, reason: "final assistant malformed" };
  }
  if (!scopeMatches(snapshot.scope, descriptor)) {
    return { ok: false, reason: "settled scope mismatch" };
  }
  const transport = [
    ...transportKeysAtTopLevel(snapshot),
    ...transportKeysAtTopLevel(snapshot.payload),
  ];
  if (transport.length > 0) {
    return { ok: false, reason: "snapshot contains transport metadata" };
  }
  return { ok: true };
}

/**
 * Absolute path of an block's prepared-body sidecar. Only validated session/run/
 * block coordinates are accepted, and the resolved path must stay inside the
 * run's `blocks/` directory.
 */
export function livePreparedSnapshotPath(
  sessionId: string,
  extractionId: string,
  blockId: string
): string {
  if (!isSafePathSegment(sessionId)) {
    throw new LivePreparedSnapshotError("invalid session id");
  }
  if (!isSafePathSegment(blockId)) {
    throw new LivePreparedSnapshotError("invalid block id");
  }
  if (!isValidExtractionId(extractionId)) {
    throw new LivePreparedSnapshotError("invalid extraction id");
  }
  const path = resolve(join(getLiveBlockDir(sessionId, blockId), PREPARED_SNAPSHOT_FILENAME));
  const blocksRoot = resolve(getLiveBlocksDir(sessionId));
  if (!path.startsWith(`${blocksRoot}${sep}`)) {
    throw new LivePreparedSnapshotError("invalid snapshot path");
  }
  return path;
}

/**
 * Durably write a validated prepared-body sidecar. The caller must set
 * `descriptor.prepared_snapshot` only after this returns successfully. Throws a
 * content-free {@link LivePreparedSnapshotError} on any failure.
 */
export function writeLivePreparedSnapshot(
  descriptor: LiveBlockDescriptor,
  snapshot: LivePreparedPrefixSnapshot
): void {
  const descriptorErrors = validateLiveBlockDescriptor(descriptor);
  if (descriptorErrors.length > 0) {
    throw new LivePreparedSnapshotError("descriptor is invalid");
  }
  const validation = validateLivePreparedSnapshot(snapshot, descriptor);
  if (!validation.ok) {
    throw new LivePreparedSnapshotError(validation.reason ?? "snapshot is invalid");
  }
  let path: string;
  try {
    path = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
  } catch {
    throw new LivePreparedSnapshotError("invalid snapshot path");
  }
  let text: string;
  try {
    // Preserve the captured provider payload's key order exactly: it is opaque
    // wire data, and reordering it changes the replay digest.
    text = `${JSON.stringify(snapshot)}\n`;
  } catch {
    throw new LivePreparedSnapshotError("snapshot is not serializable");
  }
  const dir = dirname(path);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    // `mode` only applies on creation; enforce owner-only access for existing dirs.
    chmodSync(dir, DIR_MODE);
    writeFileSync(temp, text, { encoding: "utf8", mode: FILE_MODE });
    renameSync(temp, path);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort temp cleanup only.
    }
    throw new LivePreparedSnapshotError("could not write snapshot");
  }
}

/**
 * Read and validate an block's prepared-body sidecar. Returns `undefined` when
 * the descriptor did not expect one, the file is missing, or it no longer
 * validates against the descriptor.
 */
/** Result of reading a prepared-body sidecar. */
export interface LivePreparedSnapshotRead {
  snapshot?: LivePreparedPrefixSnapshot;
  /** Content-free reason the sidecar was unusable; absent when it is simply gone. */
  warning?: string;
}

/**
 * Read an block's prepared-body sidecar. A missing sidecar is an expected
 * absence (never written, or retention already expired it) and reads quietly;
 * a malformed or unreadable sidecar is a real fault and reports a content-free
 * warning so the caller can surface the reconstruction fallback.
 */
export function readLivePreparedSnapshot(
  descriptor: LiveBlockDescriptor
): LivePreparedSnapshotRead {
  if (descriptor.prepared_snapshot !== true) return {};
  let path: string;
  try {
    path = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
  } catch {
    return { warning: "sidecar path is unusable" };
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return { warning: "sidecar is unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { warning: "sidecar is malformed" };
  }
  const validation = validateLivePreparedSnapshot(parsed, descriptor);
  if (!validation.ok) return { warning: validation.reason ?? "sidecar failed validation" };
  return { snapshot: parsed as LivePreparedPrefixSnapshot };
}

/**
 * Remove an block's prepared-body sidecar. Idempotent and best-effort: the
 * committed snapshot is authoritative, so cleanup failure must not break a
 * successful commit.
 */
export function removeLivePreparedSnapshot(descriptor: LiveBlockDescriptor): void {
  let path: string;
  try {
    path = livePreparedSnapshotPath(
      descriptor.session_id,
      descriptor.extraction_id,
      descriptor.block_id
    );
  } catch {
    return;
  }
  try {
    rmSync(path, { force: true });
  } catch {
    // Best-effort cleanup only.
  }
}

/**
 * Remove prepared-body sidecars whose block is no longer present in the run's
 * queue. Only the current claim owner may reconcile; without a matching active
 * claim nothing is deleted, so another process's snapshots are never touched.
 */
export function reconcileLivePreparedSnapshots(
  sessionId: string,
  options: { extractionId?: string; claim?: ExtractionClaim } = {}
): void {
  if (!isSafePathSegment(sessionId)) return;
  const active = readActiveClaim(sessionId);
  if (!options.claim || !active || active.claimId !== options.claim.claimId) return;
  let extractionId: string | null;
  try {
    extractionId = resolveLiveExtractionId(sessionId, options.extractionId);
  } catch {
    return;
  }
  if (!extractionId) return;
  let blocks: LiveQueueBlock[];
  try {
    blocks = loadLiveQueue(sessionId, extractionId).blocks;
  } catch {
    return;
  }
  const blocksById = new Map(blocks.map((block) => [block.block_id, block.status]));
  let blocksRoot: string;
  try {
    blocksRoot = getLiveBlocksDir(sessionId);
  } catch {
    return;
  }
  let names: string[];
  try {
    names = readdirSync(blocksRoot);
  } catch {
    return;
  }
  // Expiry is silent: only the on-disk capture is deleted, and no queue or
  // session state is written. A later replay reads a missing sidecar as an
  // expected absence and reconstructs from source.
  const expired = new Set<string>();
  for (const name of names) {
    // Only sidecars whose block is no longer in the queue are orphans.
    if (!blocksById.has(name)) expired.add(name);
  }
  // Retention: a committed block keeps its capture through the redo grace
  // window — the newest blocks may still be redone faithfully, and a replay
  // right after coverage still runs the exact prepared request. Older
  // committed blocks are never redone, so their captures expire.
  const committed = blocks.filter((block) => block.committed !== undefined);
  const grace = committed.slice(-RETAINED_COMMITTED_BLOCKS);
  for (const block of committed) {
    if (block.redo_pending !== undefined) continue; // owes a redo; keep it
    if (grace.includes(block)) continue;
    expired.add(block.block_id);
  }
  for (const name of expired) {
    try {
      rmSync(join(blocksRoot, name, PREPARED_SNAPSHOT_FILENAME), { force: true });
    } catch {
      // Best-effort expiry only.
    }
  }
}
