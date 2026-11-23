/**
 * Shared filesystem store for extraction.
 *
 * Layout under `getDataDir()/extractions/<session-id>/`:
 *
 *   active/.claim.json
 *   retired-claims/<claim-id>/.claim.json
 *   live/  or  historical/            (one subtree per method)
 *
 * This module owns the shared namespace, atomic/immutable writes, and the
 * single-owner directory claim. Method-specific files are owned by each
 * extraction method.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { getDataDir } from "../data-dir";
import { canonicalJson } from "./chunking";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ExtractionStoreErrorCode =
  | "invalid-argument"
  | "already-exists"
  | "not-found"
  | "corrupt"
  | "hash-mismatch"
  | "claim-busy"
  | "claim-blocked"
  | "not-owner";

/** Typed failure from the run store. Missing/corrupt artifacts fail closed. */
export class ExtractionStoreError extends Error {
  readonly code: ExtractionStoreErrorCode;
  readonly path?: string;

  constructor(code: ExtractionStoreErrorCode, message: string, path?: string) {
    super(path ? `${message} (${path})` : message);
    this.name = "ExtractionStoreError";
    this.code = code;
    this.path = path;
  }
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
// Path-safe local (or legacy UTC, `Z`) ISO stamp plus a unique suffix.
const EXTRACTION_ID_RE =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}\.[0-9]{3}Z?-[A-Za-z0-9._-]+$/;

/** True for a single path-safe identifier (no separators, not `.`/`..`). */
export function isSafePathSegment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    SAFE_SEGMENT_RE.test(value)
  );
}

/** True for a timestamp-prefixed, chronologically sortable extraction id. */
export function isValidExtractionId(value: unknown): value is string {
  return typeof value === "string" && EXTRACTION_ID_RE.test(value);
}

function assertSafeSegment(what: string, value: unknown): asserts value is string {
  if (!isSafePathSegment(value)) {
    throw new ExtractionStoreError(
      "invalid-argument",
      `${what} must be a non-empty path-safe identifier`
    );
  }
}

function assertValidExtractionId(extractionId: unknown): asserts extractionId is string {
  if (!isValidExtractionId(extractionId)) {
    throw new ExtractionStoreError(
      "invalid-argument",
      `extraction id must start with a creation time, e.g. 2026-09-02T01-05-00.123-<unique>`
    );
  }
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function getExtractionsDir(): string {
  return join(getDataDir(), "extractions");
}

export function getSessionExtractionDir(sessionId: string): string {
  assertSafeSegment("session id", sessionId);
  return join(getExtractionsDir(), sessionId);
}

export function getActiveClaimDir(sessionId: string): string {
  return join(getSessionExtractionDir(sessionId), "active");
}

export function getActiveClaimPath(sessionId: string): string {
  return join(getActiveClaimDir(sessionId), ".claim.json");
}

export function getRetiredClaimsDir(sessionId: string): string {
  return join(getSessionExtractionDir(sessionId), "retired-claims");
}

export function getRetiredClaimDir(sessionId: string, claimId: string): string {
  assertSafeSegment("claim id", claimId);
  return join(getRetiredClaimsDir(sessionId), claimId);
}

// ---------------------------------------------------------------------------
// Atomic/immutable writes
// ---------------------------------------------------------------------------

/** Write a file atomically via a same-directory temp file + rename. */
export function atomicWriteFileSync(filePath: string, content: string): void {
  ensureDir(dirname(filePath));
  const tmpPath = join(dirname(filePath), `.tmp-${randomUUID()}`);
  try {
    appendFileSync(tmpPath, content);
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}

/** Atomically write deterministic JSON. */
export function atomicWriteJsonSync(filePath: string, value: unknown): void {
  atomicWriteFileSync(filePath, `${canonicalJson(value)}\n`);
}

/**
 * Write immutable content: a missing file is created, an identical file is a
 * no-op, and different existing content fails closed instead of overwriting.
 */
export function writeImmutableFileSync(filePath: string, content: string): void {
  if (existsSync(filePath)) {
    if (readFileSync(filePath, "utf8") === content) return;
    throw new ExtractionStoreError(
      "already-exists",
      "refusing to overwrite immutable artifact",
      filePath
    );
  }
  atomicWriteFileSync(filePath, content);
}

// ---------------------------------------------------------------------------
// Single-owner claim
// ---------------------------------------------------------------------------

export interface ExtractionClaim {
  claimId: string;
  pid: number;
  hostname: string;
  extractionId: string;
  startedAt: string;
}

export type ClaimOwnership = "live" | "dead" | "cross-host" | "invalid";

export type ClaimAcquireResult =
  | { status: "acquired"; claim: ExtractionClaim; claimPath: string }
  | { status: "busy"; message: string; claimPath: string; claim: ExtractionClaim }
  | { status: "blocked"; message: string; claimPath: string; claim: ExtractionClaim | null };

const CURRENT_HOSTNAME = hostname();

/** Classify an active claim without touching it. */
export function inspectClaim(claim: ExtractionClaim | null | undefined): ClaimOwnership {
  if (!claim || typeof claim !== "object") return "invalid";
  if (
    !isSafePathSegment(claim.claimId) ||
    !Number.isInteger(claim.pid) ||
    claim.pid <= 0 ||
    typeof claim.hostname !== "string" ||
    claim.hostname.length === 0 ||
    !isValidExtractionId(claim.extractionId)
  ) {
    return "invalid";
  }
  if (claim.hostname !== CURRENT_HOSTNAME) return "cross-host";
  try {
    process.kill(claim.pid, 0);
    return "live";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return "live";
    if (code === "ESRCH") return "dead";
    return "invalid";
  }
}

/** Read the active claim metadata, or null when absent/malformed. */
export function readActiveClaim(sessionId: string): ExtractionClaim | null {
  const path = getActiveClaimPath(sessionId);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ExtractionClaim;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function tryCreateClaimDir(activeDir: string, claim: ExtractionClaim): boolean {
  try {
    mkdirSync(activeDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    atomicWriteJsonSync(join(activeDir, ".claim.json"), claim);
  } catch (error) {
    try {
      rmSync(activeDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; the incomplete claim will fail closed if left.
    }
    throw error;
  }
  return true;
}

function retireDeadClaim(sessionId: string, claim: ExtractionClaim): boolean {
  if (!isSafePathSegment(claim.claimId)) return false;
  const destination = getRetiredClaimDir(sessionId, claim.claimId);
  if (existsSync(destination)) return false;
  ensureDir(getRetiredClaimsDir(sessionId));
  try {
    renameSync(getActiveClaimDir(sessionId), destination);
    return true;
  } catch {
    return false;
  }
}

function blockedResult(
  claim: ExtractionClaim | null,
  ownership: ClaimOwnership,
  claimPath: string
): ClaimAcquireResult {
  const detail =
    ownership === "cross-host"
      ? "claim is owned by another host"
      : "claim is incomplete or unverifiable";
  return {
    status: "blocked",
    message: `${detail}; refusing to adopt it. Inspect and remove ${claimPath} manually if safe.`,
    claimPath,
    claim,
  };
}

/**
 * Acquire the single-owner extraction claim for a session.
 *
 * Uses non-recursive `mkdir` of `active/` as the exclusive primitive. A live
 * PID (even an old one) is never displaced; only a confirmed-dead same-host
 * owner is retired, by atomically moving its non-empty claim directory to
 * `retired-claims/<claim-id>/`. Cross-host, incomplete, or malformed claims
 * fail closed.
 */
export function acquireClaim(
  sessionId: string,
  extractionId: string,
  now: Date = new Date()
): ClaimAcquireResult {
  assertSafeSegment("session id", sessionId);
  assertValidExtractionId(extractionId);
  const activeDir = getActiveClaimDir(sessionId);
  const claimPath = getActiveClaimPath(sessionId);
  ensureDir(getSessionExtractionDir(sessionId));

  const claim: ExtractionClaim = {
    claimId: `claim-${randomUUID()}`,
    pid: process.pid,
    hostname: CURRENT_HOSTNAME,
    extractionId,
    startedAt: now.toISOString(),
  };

  if (tryCreateClaimDir(activeDir, claim)) {
    return { status: "acquired", claim, claimPath };
  }

  const existing = readActiveClaim(sessionId);
  const ownership = inspectClaim(existing);
  if (ownership === "live" && existing) {
    return {
      status: "busy",
      message: `Extraction already running for session ${sessionId}`,
      claimPath,
      claim: existing,
    };
  }
  if (ownership === "dead" && existing) {
    const retired = retireDeadClaim(sessionId, existing);
    if (retired && tryCreateClaimDir(activeDir, claim)) {
      return { status: "acquired", claim, claimPath };
    }
    // A competing recoverer may have won the race and installed a new owner.
    const recheck = readActiveClaim(sessionId);
    const recheckOwnership = inspectClaim(recheck);
    if (recheckOwnership === "live" && recheck) {
      return {
        status: "busy",
        message: `Extraction already running for session ${sessionId}`,
        claimPath,
        claim: recheck,
      };
    }
    return blockedResult(recheck, recheckOwnership, claimPath);
  }
  return blockedResult(existing, ownership, claimPath);
}

/** Release a claim, but only when the caller still owns it. */
export function releaseClaim(sessionId: string, claim: ExtractionClaim): void {
  const activeDir = getActiveClaimDir(sessionId);
  if (!existsSync(activeDir)) return;
  const active = readActiveClaim(sessionId);
  if (!active || active.claimId !== claim.claimId) {
    throw new ExtractionStoreError(
      "not-owner",
      "refusing to release a claim this process does not own",
      getActiveClaimPath(sessionId)
    );
  }
  rmSync(activeDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/**
 * Path-safe local wall-clock stamp for directory names, e.g.
 * `2026-06-10T21-20-41.594`. The exact instant stays in the JSON fields
 * (`created_at` and friends, ISO-8601 UTC); names carry no offset because
 * `+` is not path-safe.
 */
export function localTimestamp(now: Date = new Date()): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}` +
    `.${pad(now.getMilliseconds(), 3)}`
  );
}

/** Build a chronologically sortable id: `<local timestamp>-<unique suffix>`. */
export function createExtractionId(now: Date = new Date(), unique: string = randomUUID()): string {
  return `${localTimestamp(now)}-${unique.slice(0, 8)}`;
}
