import type { HindsightConfig } from "../config";
import { parseSessionFile } from "../document";
import { getRecordedExtractionMethodResult } from "../extraction/method";
import { getHindsightMeta, shouldSessionBeRetained } from "../meta";
import { resolveProjectName } from "../project-config";
import { isStartupReady } from "../runtime-state";
import { loadLiveQueue, readLiveDescriptor } from "./store";

export type LiveGuardReason =
  | "aborted"
  | "disabled"
  | "not-ready"
  | "source-unavailable"
  | "identity-changed"
  | "retention-disabled"
  | "method-changed"
  | "bank-changed"
  | "bank-mismatch"
  | "project-invalid";

/** A recoverable source-session blocker; saved live work is never discarded. */
export class LiveGuardError extends Error {
  constructor(
    readonly reason: LiveGuardReason,
    message: string
  ) {
    super(message);
    this.name = "LiveGuardError";
  }
}

/**
 * Recheck authoritative source guards before every model request and adoption.
 * `frozenBankId` is the target bank recorded on the saved work (not the
 * current config value) so a bank switch blocks that work instead of
 * re-targeting it. `sessionBankId`, when given, is the bank frozen by the
 * session's first settled block: work whose own bank disagrees with it would
 * otherwise import two banks' memories into one document.
 */
export function assertLiveSourceReady(options: {
  sessionPath: string;
  sessionId: string;
  frozenBankId: string;
  sessionBankId?: string;
  config: HindsightConfig;
  signal?: AbortSignal;
}) {
  const { sessionPath, sessionId, frozenBankId, sessionBankId, config, signal } = options;
  if (signal?.aborted) throw new LiveGuardError("aborted", "Live extraction was interrupted");
  if (!config.enabled) throw new LiveGuardError("disabled", "Hindsight is disabled");
  if (!isStartupReady()) {
    throw new LiveGuardError("not-ready", "Startup readiness has not completed");
  }
  if (config.bankId !== frozenBankId) {
    throw new LiveGuardError(
      "bank-changed",
      `The target bank changed from ${frozenBankId} to ${config.bankId}; saved live work is blocked`
    );
  }
  if (sessionBankId !== undefined && sessionBankId !== frozenBankId) {
    throw new LiveGuardError(
      "bank-mismatch",
      `This work belongs to bank ${frozenBankId} but the session's live document is bank ${sessionBankId}; saved live work is blocked`
    );
  }
  let parsed: ReturnType<typeof parseSessionFile>;
  try {
    parsed = parseSessionFile(sessionPath);
  } catch (error) {
    throw new LiveGuardError(
      "source-unavailable",
      `Cannot read saved live source: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (parsed.header.id !== sessionId) {
    throw new LiveGuardError(
      "identity-changed",
      `Session identity changed: expected ${sessionId}, found ${parsed.header.id}`
    );
  }
  if (!shouldSessionBeRetained(parsed.entries, config)) {
    throw new LiveGuardError("retention-disabled", "Session does not allow retention");
  }
  const selected = getRecordedExtractionMethodResult(parsed.entries);
  if (selected.status !== "valid" || selected.method !== "main-agent-live") {
    throw new LiveGuardError(
      "method-changed",
      "The source session no longer selects main-agent-live"
    );
  }
  const meta = getHindsightMeta(parsed.entries);
  const project = resolveProjectName(parsed.header.cwd, meta?.usesProjectConfig);
  if (!project.ok) throw new LiveGuardError("project-invalid", project.error);
  // Extra context is optional for live extraction, unlike Retain.
  return { ...parsed, meta, project: project.projectName };
}

/**
 * The bank this session's live document lives in: the bank frozen by the
 * session's first settled run. Null when that bank is unknown (no saved work
 * has recorded one, or a referenced descriptor is unreadable, or the readable
 * ones disagree), in which case callers must not infer one.
 */
export function sessionLiveBankId(sessionId: string): string | null {
  const identity = liveBankIdentity(sessionId);
  return identity.state === "known" ? identity.bankId : null;
}

/** Why a session's saved bank is known, unknown, or absent. */
type LiveBankIdentityState = "empty" | "known" | "unknown" | "conflict";

/**
 * Bank identity of this session's saved live work, used by both the guard path
 * and the import gate so they agree.
 *
 * `empty` means no queue block references a descriptor, so no bank has been
 * recorded and the configured bank is safe. `known` means every referenced
 * descriptor is readable and they all record one bank. `unknown` (a referenced
 * descriptor is missing or corrupt) and `conflict` (readable descriptors
 * disagree) are never resolved by guessing: they refuse the import instead of
 * re-targeting one bank's memories into another.
 */
export function liveBankIdentity(sessionId: string): {
  state: LiveBankIdentityState;
  bankId: string | null;
} {
  let queue: ReturnType<typeof loadLiveQueue>;
  try {
    queue = loadLiveQueue(sessionId);
  } catch {
    // Unreadable queue state records no trustworthy bank.
    return { state: "unknown", bankId: null };
  }
  if (queue.blocks.length === 0) return { state: "empty", bankId: null };
  const banks = new Set<string>();
  let unreadable = false;
  for (const block of queue.blocks) {
    try {
      banks.add(readLiveDescriptor(sessionId, block.block_id).bank_id);
    } catch {
      // A referenced descriptor that cannot be read leaves the bank unknown;
      // skipping it and trusting the rest would let saved work change banks.
      unreadable = true;
    }
  }
  if (unreadable || banks.size === 0) return { state: "unknown", bankId: null };
  if (banks.size > 1) return { state: "conflict", bankId: null };
  return { state: "known", bankId: [...banks][0] as string };
}
