/**
 * Live-extraction memory tools.
 *
 * The extraction model operates on a staged view of one source session's
 * committed memories. New memories are created in the current turn chunk; a
 * memory may be updated or removed by its stable `{chunk_id, memory_id}`
 * reference. Cross-turn `caused_by` targets are allowed. Nothing is adopted
 * until `hindsight_finalize_turn` validates the complete graph; a natural stop
 * without finalization commits nothing.
 *
 * The domain handlers below are shared by the two in-attempt routes: the
 * extraction loop's direct tool-call dispatch and the codemode script bridge.
 * Both reach them only through this attempt's capability
 * ({@link executeMemoryOperation}); every other caller is denied before any
 * staged state is read. Read-only tools never mutate staged state, and no
 * mutation is accepted after finalization.
 *
 * Ordinary memory fields, citations, and temporal expressions are validated by
 * the shared `validateMemory`; entity labels are validated only for new/edited
 * memories so unchanged finalized label names survive vocabulary changes.
 */

import { createHash } from "node:crypto";
import { Type } from "typebox";
import { type EntityLabelGroup, validateLabelNames } from "../extraction/labels";
import { validateMemory } from "../extraction/records";
import type { ExtractedMemory, SourceRef } from "../extraction/types";
import {
  isMemoryAttemptCapability,
  issueMemoryAttemptCapability,
  type MemoryAttemptCapability,
} from "./memory-authority";
import { formatLiveRef, liveRefKey, liveRefsEqual, orderLiveMemories } from "./memory-model";
import type {
  LiveCommittedBlock,
  LiveMemory,
  LiveMemoryChanges,
  LiveMemoryRef,
  LiveMemoryRemoval,
  LiveSourceChunk,
  LiveToolResult,
} from "./types";

/** Rejected or malformed tool call; the message is safe to show the model. */
export class LiveToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveToolError";
  }
}

/** One dispatcher tool schema, matching the shared extraction-tool shape. */
export interface LiveToolSchemaInfo {
  name: string;
  description: string;
  parameters: unknown;
}

/**
 * Exact tool schemas as text for the request tail. Structured mid-convo tool
 * declarations are provider-specific and can be dropped entirely (the prepared
 * replay also preserves the captured body's tool list unchanged), and system
 * deltas render their text but never their `toolsAdded` — so this text is the
 * one channel that always reaches the model. Without it the model guesses
 * argument names and types and burns provider rounds.
 */
export function renderLiveToolSchemaText(tools: readonly LiveToolSchemaInfo[]): string {
  const schemas = tools.map((tool) =>
    JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })
  );
  return (
    "Tool schemas (call these names exactly; argument keys must match exactly and " +
    "unexpected fields are rejected):\n\n" +
    "~~~json\n" +
    schemas.join("\n") +
    "\n~~~"
  );
}

/** Model-facing result of a single tool call. */
export interface LiveToolTextResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  terminate?: boolean;
}

/** Current staged state; `memories` is the complete active set. */
export interface LiveToolSnapshot {
  memories: LiveMemory[];
  changes: LiveMemoryChanges;
  finalized: boolean;
}

/** Exact cited-source excerpt returned by `hindsight_read_memories`. */
export interface LiveMemoryCitation {
  chunk_id: string;
  content_index: number;
  entry_id: string | null;
  timestamp: string | null;
  excerpt: string;
}

/** One normalized record plus the context needed to repair causal links. */
export interface LiveMemoryRead {
  ref: LiveMemoryRef;
  memory: LiveMemory;
  citations: LiveMemoryCitation[];
  dependents: LiveMemoryRef[];
}

/** One search/list summary returned by `hindsight_find_memories`. */
export interface LiveMemorySummary {
  ref: LiveMemoryRef;
  what: string;
  fact_type: "world" | "experience";
  context: string;
  entities: string[];
  labels: string[];
}

/**
 * One actually executed memory operation. Recorded by the domain itself, so the
 * audit reflects real work rather than script output or a sandbox's call list
 * (a `catch`ed script error leaves no trace there).
 */
export interface LiveMemoryOperationAudit {
  /** Execution order within the attempt, 1-based. */
  seq: number;
  tool: string;
  /** `ok` only when the domain accepted the operation. */
  status: "ok" | "error";
  /** Stable digest of the arguments the domain was asked to validate. */
  arg_digest: string;
  /** Bounded one-line argument preview; never the only record of the call. */
  arg_summary: string;
  /** Whether this operation closed the turn. */
  finalized: boolean;
  /**
   * Set when the codemode bridge refused the call before the domain ran. The
   * rejection still counts against this response's failure barrier when the
   * operation is mutating.
   */
  rejected?: "mutating" | "read-only";
  /**
   * Real refs/counts this operation returned, even when the caller ignored them
   * (a scripted upsert followed by a throw). Absent for reads and failures.
   */
  mutations?: LiveMemoryMutationAudit;
  error?: string;
}

/** Host-observed effect of one mutating operation. */
export interface LiveMemoryMutationAudit {
  /** Refs the handler assigned or affected, in handler order, capped. */
  refs: LiveMemoryRef[];
  /** Real number of affected refs, even when `refs` is capped. */
  ref_count: number;
  created?: number;
  updated?: number;
  removed?: number;
  memory_count?: number;
}

/** One mutation's evidence in the attempt's rolling checkout, with its operation identity. */
export interface LiveMemoryMutationEvidence extends LiveMemoryMutationAudit {
  seq: number;
  tool: string;
}

/** Dispatcher surface used by the live backend and the codemode bridge. */
export interface LiveMemoryToolsDispatcher {
  readonly tools: readonly LiveToolSchemaInfo[];
  readonly finalized: boolean;
  /** This attempt's authorization; the only key the shared handlers accept. */
  readonly capability: MemoryAttemptCapability;
  execute(name: string, args: unknown): LiveToolTextResult;
  /** Reset the response-scoped failure ledger when a provider response opens. */
  beginResponse(): void;
  /** Poison the ledger for a call the domain never saw, e.g. an unknown name. */
  noteResponseFailure(): void;
  /** Real operations executed so far, in order (bounded). */
  audit(): readonly LiveMemoryOperationAudit[];
  /** Mutation evidence in its own bounded store, never evicted by read/rejection rows. */
  mutations(): readonly LiveMemoryMutationEvidence[];
  /**
   * Record a bridge-level rejection before the domain runs. A non-read-only
   * rejection poisons the same response-scoped barrier as a domain failure.
   */
  reject(name: string, args: unknown, reason: string): void;
  /** Complete validated output; `undefined` until a successful finalize. */
  getResult(): LiveToolResult | undefined;
  snapshot(): LiveToolSnapshot;
}

export interface CreateLiveMemoryToolsOptions {
  /** Complete committed active memories before this operation. */
  priorMemories: readonly LiveMemory[];
  /** All known source chunks in source order (committed chunks + current). */
  sourceChunks: readonly LiveSourceChunk[];
  /** The current turn's eligible chunk; required for new evidence. */
  currentChunk: LiveSourceChunk;
  /** Successful committed blocks with their change histories, in source order. */
  committedBlocks: readonly LiveCommittedBlock[];
  /** Current bank label definitions; applied only to new/edited memories. */
  currentBankLabelGroups: readonly EntityLabelGroup[];
  /**
   * The block output a reroll supersedes. The adopted set keeps these only when
   * the attempt re-asserts them, so finalize must validate that exact set.
   */
  supersededMemories?: readonly LiveMemory[];
  /** Maximum candidate records considered by a search; defaults to 500. */
  findLimit?: number;
  /** Search page size; defaults to 20. */
  pageSize?: number;
}

/* ------------------------------------------------------------------ */
/* schemas                                                             */
/* ------------------------------------------------------------------ */

const LIVE_MEMORY_REF_SCHEMA = Type.Object(
  {
    chunk_id: Type.String({ description: "Stable source chunk id (sha256:...)." }),
    memory_id: Type.Integer({
      minimum: 1,
      description: "Positive local memory id within its chunk.",
    }),
  },
  { additionalProperties: false }
);

const LIVE_SOURCE_REF_SCHEMA = Type.Object(
  {
    content_index: Type.Integer({
      minimum: 0,
      description: "Zero-based labeled item/fragment in the cited chunk.",
    }),
    chunk_id: Type.Optional(
      Type.String({ description: "Required only to cite a retained earlier chunk." })
    ),
  },
  { additionalProperties: false }
);

const LIVE_MEMORY_INPUT_SCHEMA = Type.Object(
  {
    ref: Type.Optional(LIVE_MEMORY_REF_SCHEMA),
    what: Type.String({
      description: "Core fact: atomic, standalone, source-supported, 1-2 sentences max.",
    }),
    start: Type.Optional(
      Type.Union([Type.Null(), Type.String()], {
        description:
          "When the fact's timing starts at the finest form the source supports (i.e. prefer earliest possible format in the list): " +
          "an exact timestamp (2026-04-04T15:20:07 — copy message " +
          "timestamps exactly when the source gives them, or write 00 seconds when unknown" +
          "), an hour (2026-04-04T15), a day " +
          "(2026-04-04), a month (2026-04), a year (2026), any of these under a " +
          'prefix-only qualifier ("evening of 2026-04-04", "early 2026"), or free text ' +
          '("in my childhood"). Local wall-clock time, as ' +
          "the source map shows; any offset is ignored and derived. Null when no " +
          "timing is known.",
      })
    ),
    end: Type.Optional(
      Type.Union([Type.Null(), Type.String()], {
        description:
          "The finest form the source supports for when the fact's timing ends, in " +
          "the same forms as start. Null when unknown or still ongoing.",
      })
    ),
    where: Type.Optional(
      Type.Union([Type.Null(), Type.String()], {
        description:
          "Where this happened: the place or file the event happened in " +
          '("a rooftop garden", "src/document.ts"). A path the fact is merely about ' +
          "stays in `what`. When a fact spans many files, name the project or " +
          "directory instead of listing paths. null when none.",
      })
    ),
    significance: Type.Optional(
      Type.Union([Type.Null(), Type.String()], {
        description:
          "One short clause: *why this matters* in the user's (for `world` memories) or " +
          "assistant's (for `experience` memories) own take, as the source states or " +
          "plainly implies. A third party's reason or feeling is `what` content. Never why " +
          "it happened or an explanation for it (a cause), why it was saved, an inference, " +
          "a prediction, a restatement (even partially) of the `what`, or a take on the opposite type of " +
          "memory (the assistant's take on a `world` memory is a separate `experience` " +
          "memory; the user's take on an `experience` memory a separate `world` memory). " +
          "null when not stated or clearly implied.",
      })
    ),
    supporting_items: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Concrete anchors: a URL, an absolute path, or a home-relative `~/…` path " +
          "(e.g. the file a tool call wrote). ",
      })
    ),
    fact_type: Type.Union([Type.Literal("world"), Type.Literal("experience")], {
      description:
        "world: objective/external facts, including the user's preferences, rules, " +
        "corrections, constraints, plans, and traits (even when stated during an " +
        "interaction). experience: what the assistant/agent actually did, observed, or experienced",
    }),
    context: Type.String({
      description:
        'Short topic or framing for THIS memory, e.g. "discussion of the fiction book Dune." Should make sense standalone apart from the conversation. Context in which the memory happened, not the memory restated or expanded.',
    }),
    source_refs: Type.Array(LIVE_SOURCE_REF_SCHEMA, { minItems: 1 }),
    entities: Type.Array(Type.String(), {
      description:
        "Free-form entity names: people, organizations, places, key objects (e.g. coffee maker), abstract concepts (e.g. friendship, career growth, loss), etc.; never checked against the label vocabulary.",
    }),
    labels: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Canonical configured label names only, in the bank's configured format: an enum value like `group:value`, a free-text value like `group:my text`, or a map path like `group:field:value`. Distinct from free-form entities; an invalid name fails the call.",
      })
    ),
    causal_relations: Type.Array(
      Type.Object({ target_memory_ref: LIVE_MEMORY_REF_SCHEMA }, { additionalProperties: false }),
      {
        description:
          "This fact was caused by another memory in this session (often earlier, but the " +
          "conversation may mention the cause later than its effect). Empty when causality is " +
          "unsupported.",
      }
    ),
  },
  { additionalProperties: false }
);

const LIVE_TOOL_SCHEMAS: readonly LiveToolSchemaInfo[] = [
  {
    name: "hindsight_find_memories",
    description:
      "List one run's (or a run window's) active memories with pagination. Scoped to " +
      "this session's own memories and generally meant for RECENT runs — there is NO query." +
      "from_run is REQUIRED on every call (including cursor pages), and this tool never " +
      "lists all memories. Primarily for finding a memory to edit or correct. When in " +
      'doubt whether a fact is already recorded, check from_run "last" first (what the ' +
      "previous run created or updated); a negative offset with window covers the last " +
      "few runs in one call. Never hunt history for duplicates: a fact stated again " +
      "later is new evidence and must be recorded.",
    parameters: Type.Object(
      {
        order: Type.Optional(
          Type.Union([Type.Literal("recent"), Type.Literal("oldest")], {
            description:
              "recent: source turn that last created or changed the record, newest first " +
              "(default). oldest: reversed.",
          })
        ),
        from_run: Type.Union([Type.String(), Type.Integer()], {
          description:
            "Required; this tool never lists all memories. Selects committed runs. " +
            '-1 is the previous successful run (same as "last"), -2 the run before it, ' +
            "and so on; there is no forward offset because the current run is still " +
            "being extracted. A run id previously supplied in tool results or the " +
            "extraction suffix selects that exact run (run ids are not guessable).",
        }),
        window: Type.Optional(
          Type.Boolean({
            description:
              "Only with a negative from_run offset: false (default) returns just that " +
              "run's memories; true returns that run through -1 (the last N runs) for " +
              'one combined lookup. Rejected with "last", a run id, or no from_run.',
          })
        ),
        cursor: Type.Optional(
          Type.String({ description: "Opaque continuation token from a previous page." })
        ),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "hindsight_read_memories",
    description:
      "Read exact normalized records, their cited source excerpts, and dependent " +
      "memories for causal repair.",
    parameters: Type.Object(
      { refs: Type.Array(LIVE_MEMORY_REF_SCHEMA, { minItems: 1 }) },
      { additionalProperties: false }
    ),
  },
  {
    name: "hindsight_upsert_memories",
    description:
      "Create memories from the current turn or update an existing record by its stable ref. " +
      "The controller assigns new refs.",
    parameters: Type.Object(
      {
        memories: Type.Array(LIVE_MEMORY_INPUT_SCHEMA, { minItems: 1 }),
        finalize: Type.Optional(
          Type.Boolean({
            description:
              "Set true on the turn's last upsert to also validate the staged set and " +
              "close the turn in this same call — one request instead of two. Use the " +
              "standalone hindsight_finalize_turn only when nothing is upserted (no " +
              "memories at all, or removals only).",
          })
        ),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "hindsight_remove_memories",
    description:
      "Remove unsupported records from active output using current-turn evidence. " +
      "Returns any memory that lists a removed one as its cause (a dependent), with the " +
      "causal links that now dangle. Before finalizing, upsert each dependent without " +
      "that link (or repoint to a real cause, or remove it) — never leave a " +
      "dangling link or repoint it by position.",
    parameters: Type.Object(
      {
        refs: Type.Array(LIVE_MEMORY_REF_SCHEMA, { minItems: 1 }),
        evidence_refs: Type.Array(LIVE_SOURCE_REF_SCHEMA, { minItems: 1 }),
        reason: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false }
    ),
  },
  {
    name: "hindsight_finalize_turn",
    description:
      "Validate the complete staged memory set and end the block. Required even when no memories are produced.",
    parameters: Type.Object({}, { additionalProperties: false }),
  },
];

const LIVE_TOOL_NAMES = LIVE_TOOL_SCHEMAS.map((schema) => schema.name);
const LIVE_TOOL_PARAMETERS = new Map(
  LIVE_TOOL_SCHEMAS.map((schema) => [schema.name, schema.parameters])
);

const MUTATING_TOOLS = new Set([
  "hindsight_upsert_memories",
  "hindsight_remove_memories",
  "hindsight_finalize_turn",
]);

/**
 * Tools whose failure cannot have staged a mutation. A failure here only costs
 * the model a retry, so it does not block finalizing later in the response.
 */
const READ_ONLY_TOOLS = new Set(["hindsight_find_memories", "hindsight_read_memories"]);

/** Whether a memory tool mutates staged state. */
export function isMutatingLiveTool(name: string): boolean {
  return MUTATING_TOOLS.has(name);
}

/** Whether a memory tool is read-only. */
export function isReadOnlyLiveTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name);
}

/** Audit entries retained per attempt; older entries are counted, not kept. */
const MAX_AUDIT_ENTRIES = 128;
/** Mutation evidence entries retained; read/rejection rows cannot evict them. */
const MAX_MUTATION_EVIDENCE_ENTRIES = 128;
/** Refs kept per audit entry; the entry's `ref_count` keeps the real total. */
const MAX_MUTATION_REFS_PER_ENTRY = 16;
/** Characters kept of one argument preview. */
const MAX_ARG_SUMMARY_CHARS = 240;
/** Characters kept of one recorded error message. */
const MAX_AUDIT_ERROR_CHARS = 240;

const MEMORY_INPUT_KEYS = new Set([
  "ref",
  "what",
  "start",
  "end",
  "where",
  "significance",
  "supporting_items",
  "fact_type",
  "context",
  "source_refs",
  "entities",
  "labels",
  "causal_relations",
]);

const SOURCE_REF_KEYS = new Set(["content_index", "chunk_id"]);
const MEMORY_REF_KEYS = new Set(["chunk_id", "memory_id"]);
const CAUSAL_INPUT_KEYS = new Set(["target_memory_ref"]);
const FIND_KEYS = new Set(["order", "from_run", "window", "cursor"]);
const READ_KEYS = new Set(["refs"]);
const UPSERT_KEYS = new Set(["memories", "finalize"]);
const REMOVE_KEYS = new Set(["refs", "evidence_refs", "reason"]);

/** Dummy positive id used only to satisfy `validateMemory`'s shape checks. */
const DUMMY_ID = 1;
const EXCERPT_LIMIT = 400;

/** Tool schemas for prompt packing and model-facing declarations. */
export function liveMemoryToolSchemas(): LiveToolSchemaInfo[] {
  return LIVE_TOOL_SCHEMAS.map((schema) => ({ ...schema }));
}

/** Exact allowlisted tool names; everything else is rejected by the dispatcher. */
export function liveMemoryToolNames(): string[] {
  return [...LIVE_TOOL_NAMES];
}

/* ------------------------------------------------------------------ */
/* lenient argument coercion                                           */
/* ------------------------------------------------------------------ */

/**
 * Tool calls often arrive with every value spelled as a string. Coerce the
 * obvious spellings to the declared types before the strict checks — `"true"`
 * for booleans, numeric strings for numbers, JSON-encoded arrays/objects — so
 * a model that cannot emit real types still gets its call executed. Anything
 * else stays as-is and still fails strictly.
 */
function coerceToSchema(schema: unknown, value: unknown): unknown {
  const shape = schema as
    | { type?: string; properties?: Record<string, unknown>; items?: unknown }
    | undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (shape?.type === "boolean") {
      if (/^true$/i.test(trimmed)) return true;
      if (/^false$/i.test(trimmed)) return false;
      return value;
    }
    if (shape?.type === "integer" || shape?.type === "number") {
      if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
      return value;
    }
    if (shape?.type === "array" || shape?.type === "object") {
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        try {
          return coerceToSchema(shape, JSON.parse(trimmed));
        } catch {
          return value;
        }
      }
    }
    return value;
  }
  if (Array.isArray(value) && shape?.type === "array") {
    return value.map((entry) => coerceToSchema(shape.items, entry));
  }
  if (value !== null && typeof value === "object" && shape?.type === "object") {
    const properties = shape.properties as Record<string, unknown> | undefined;
    if (!properties) return value;
    // A null prototype keeps a JSON `__proto__` key an own key, so the
    // exact-key guard rejects it instead of it becoming the prototype.
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
      result[key] = coerceToSchema(property, entry);
    }
    return result;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* strict parsing helpers                                              */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new LiveToolError(`${path} must be an object`);
  return value;
}

function assertExactKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new LiveToolError(`${path} has unexpected field "${key}"`);
    }
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseMemoryRef(value: unknown, path: string): LiveMemoryRef {
  const ref = asRecord(value, path);
  assertExactKeys(ref, MEMORY_REF_KEYS, path);
  const chunkId = ref.chunk_id;
  if (typeof chunkId !== "string" || chunkId.length === 0) {
    throw new LiveToolError(`${path}.chunk_id must be a non-empty string`);
  }
  if (!isPositiveSafeInteger(ref.memory_id)) {
    throw new LiveToolError(`${path}.memory_id must be a positive safe integer`);
  }
  return { chunk_id: chunkId, memory_id: ref.memory_id };
}

function parseSourceRef(
  value: unknown,
  path: string,
  currentChunk: LiveSourceChunk
): SourceRef & { chunk_id: string } {
  const ref = asRecord(value, path);
  assertExactKeys(ref, SOURCE_REF_KEYS, path);
  if (!isNonNegativeSafeInteger(ref.content_index)) {
    throw new LiveToolError(`${path}.content_index must be a non-negative safe integer`);
  }
  const chunkId = ref.chunk_id;
  if (chunkId !== undefined) {
    if (typeof chunkId !== "string" || chunkId.length === 0) {
      throw new LiveToolError(`${path}.chunk_id must be a non-empty string`);
    }
    if (chunkId !== currentChunk.chunk_id) {
      throw new LiveToolError(
        `${path}: evidence must cite the current turn chunk ${currentChunk.chunk_id}`
      );
    }
  }
  if (ref.content_index >= currentChunk.content.length) {
    throw new LiveToolError(
      `${path}.content_index ${ref.content_index} is out of range for chunk ${currentChunk.chunk_id}`
    );
  }
  const entry = currentChunk.content[ref.content_index];
  if (
    entry !== null &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    (entry as Record<string, unknown>).kind === "thinking"
  ) {
    throw new LiveToolError(
      `${path}.content_index ${ref.content_index} is thinking content, which is never citable`
    );
  }
  return { content_index: ref.content_index, chunk_id: currentChunk.chunk_id };
}

function requireArray(record: Record<string, unknown>, field: string, path: string): unknown[] {
  const value = record[field];
  if (!Array.isArray(value)) throw new LiveToolError(`${path}.${field} must be an array`);
  return value;
}

function requireString(record: Record<string, unknown>, field: string, path: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new LiveToolError(`${path}.${field} must be a non-empty string`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function textResult(
  text: string,
  details: Record<string, unknown>,
  terminate = false
): LiveToolTextResult {
  const result: LiveToolTextResult = {
    content: [{ type: "text", text }],
    details,
  };
  if (terminate) result.terminate = true;
  return result;
}

export function errorResult(tool: string, message: string): LiveToolTextResult {
  return textResult(`Error (${tool}): ${message}`, { ok: false, tool, error: message });
}

function excerptOf(entry: unknown): string {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return "";
  const record = entry as { kind?: unknown; text?: unknown };
  const kind = typeof record.kind === "string" ? record.kind : "unknown";
  const text = typeof record.text === "string" ? record.text : "";
  const rendered = `${kind}: ${text}`;
  return rendered.length > EXCERPT_LIMIT ? `${rendered.slice(0, EXCERPT_LIMIT)}...` : rendered;
}

function cloneMemory(memory: LiveMemory): LiveMemory {
  return {
    ref: { ...memory.ref },
    what: memory.what,
    when: memory.when,
    where: memory.where,
    significance: memory.significance,
    hindsight_text: memory.hindsight_text,
    supporting_items: [...memory.supporting_items],
    fact_type: memory.fact_type,
    context: memory.context,
    source_refs: memory.source_refs.map((ref) => ({ ...ref })),
    occurred_start: memory.occurred_start,
    occurred_end: memory.occurred_end,
    possible_earliest: memory.possible_earliest,
    start: memory.start,
    end: memory.end,
    possible_latest: memory.possible_latest,
    entities: [...memory.entities],
    labels: [...memory.labels],
    causal_relations: memory.causal_relations.map((relation) => ({
      target_memory_ref: { ...relation.target_memory_ref },
    })),
  };
}

function toLiveMemory(
  validated: ExtractedMemory,
  ref: LiveMemoryRef,
  targets: readonly LiveMemoryRef[],
  localChunkId: string
): LiveMemory {
  return {
    ref,
    what: validated.what,
    when: validated.when,
    where: validated.where,
    significance: validated.significance,
    hindsight_text: validated.hindsight_text,
    supporting_items: validated.supporting_items,
    fact_type: validated.fact_type,
    context: validated.context,
    source_refs: validated.source_refs.map((sourceRef) => ({
      content_index: sourceRef.content_index,
      chunk_id: sourceRef.chunk_id ?? localChunkId,
    })),
    start: validated.start,
    end: validated.end,
    occurred_start: validated.occurred_start,
    occurred_end: validated.occurred_end,
    possible_earliest: validated.possible_earliest,
    possible_latest: validated.possible_latest,
    entities: validated.entities,
    labels: validated.labels,
    causal_relations: targets.map((target_memory_ref) => ({ target_memory_ref })),
  };
}

function pushUnique(list: string[], key: string): void {
  if (!list.includes(key)) list.push(key);
}

function removeKey(list: string[], key: string): void {
  const index = list.indexOf(key);
  if (index !== -1) list.splice(index, 1);
}

/* ------------------------------------------------------------------ */
/* dispatcher state                                                    */
/* ------------------------------------------------------------------ */

interface LiveMemoryToolsState {
  readonly priorKeys: Set<string>;
  readonly chunks: LiveSourceChunk[];
  readonly chunkIndexByChunkId: Map<string, number>;
  readonly currentChunk: LiveSourceChunk;
  readonly currentChunkIndex: number;
  readonly allowedOldRefs: SourceRef[];
  readonly committedBlocks: readonly LiveCommittedBlock[];
  readonly labelGroups: readonly EntityLabelGroup[];
  readonly findLimit: number;
  readonly pageSize: number;
  readonly supersededKeys: ReadonlySet<string>;
  staged: Map<string, LiveMemory>;
  usedIds: Set<number>;
  nextMemoryId: number;
  createdOrder: string[];
  updatedOrder: string[];
  removedOrder: LiveMemoryRef[];
  removalDetails: LiveMemoryRemoval[];
  changeOrder: string[];
  finalized: boolean;
  result: LiveToolResult | null;
  /** This attempt's capability; the shared handlers accept nothing else. */
  readonly capability: MemoryAttemptCapability;
  /**
   * Response-scoped failure ledger: set by a failed non-read-only operation in
   * this provider response, cleared when the next response opens. Native calls
   * and every script of one response share it; it never outlives the response,
   * so a corrected retry is never permanently wedged.
   */
  responseFailure: boolean;
  /** Real operations, in execution order, bounded to {@link MAX_AUDIT_ENTRIES}. */
  audit: LiveMemoryOperationAudit[];
  /** Mutation evidence, bounded separately so rolling audit noise cannot evict it. */
  mutationEvidence: LiveMemoryMutationEvidence[];
  /** Operations too old to keep an entry for. */
  auditDropped: number;
  opSeq: number;
}

function activeInSourceOrder(state: LiveMemoryToolsState): LiveMemory[] {
  const ordered: LiveMemory[] = [];
  for (const chunk of state.chunks) {
    const inChunk: LiveMemory[] = [];
    for (const memory of state.staged.values()) {
      if (memory.ref.chunk_id === chunk.chunk_id) inChunk.push(memory);
    }
    inChunk.sort((a, b) => a.ref.memory_id - b.ref.memory_id);
    for (const memory of inChunk) ordered.push(memory);
  }
  return ordered;
}

function activeInRecentOrder(state: LiveMemoryToolsState): LiveMemory[] {
  const result: LiveMemory[] = [];
  const seen = new Set<string>();
  for (const key of [...state.changeOrder].reverse()) {
    if (seen.has(key)) continue;
    const memory = state.staged.get(key);
    if (!memory) continue;
    seen.add(key);
    result.push(memory);
  }
  for (let index = state.committedBlocks.length - 1; index >= 0; index -= 1) {
    const block = state.committedBlocks[index];
    if (!block) continue;
    for (const ref of [...block.changes.created, ...block.changes.updated]) {
      const key = liveRefKey(ref);
      if (seen.has(key)) continue;
      const memory = state.staged.get(key);
      if (!memory) continue;
      seen.add(key);
      result.push(memory);
    }
  }
  for (const memory of activeInSourceOrder(state)) {
    const key = liveRefKey(memory.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(memory);
  }
  return result;
}

function computeChanges(state: LiveMemoryToolsState): LiveMemoryChanges {
  const refOf = (key: string): LiveMemoryRef | undefined => state.staged.get(key)?.ref;
  const created: LiveMemoryRef[] = [];
  for (const key of state.createdOrder) {
    const ref = refOf(key);
    if (ref) created.push(ref);
  }
  const updated: LiveMemoryRef[] = [];
  for (const key of state.updatedOrder) {
    const ref = refOf(key);
    if (ref) updated.push(ref);
  }
  const changes: LiveMemoryChanges = {
    created,
    updated,
    removed: state.removedOrder.map((ref) => ({ ...ref })),
  };
  if (state.removalDetails.length > 0) {
    changes.removals = state.removalDetails.map((removal) => ({
      refs: removal.refs.map((ref) => ({ ...ref })),
      reason: removal.reason,
      evidence_refs: removal.evidence_refs.map((ref) => ({ ...ref })),
    }));
  }
  return changes;
}

function finalizeState(state: LiveMemoryToolsState): LiveToolResult {
  const memories = activeInSourceOrder(state).map(cloneMemory);
  const changes = computeChanges(state);
  if (state.supersededKeys.size > 0) {
    // A reroll replaces its block: the adopted set keeps a superseded memory
    // only when this attempt re-asserts it. Validate that exact set here, so a
    // cause the replacement would drop is correctable instead of becoming a
    // dangling link in the durable state.
    const asserted = new Set(
      [...changes.created, ...changes.updated].map((ref) => liveRefKey(ref))
    );
    const adoptedKeys = new Set(
      memories
        .filter((memory) => !state.supersededKeys.has(liveRefKey(memory.ref)))
        .map((memory) => liveRefKey(memory.ref))
        .concat([...asserted])
    );
    for (const memory of memories) {
      const key = liveRefKey(memory.ref);
      if (state.supersededKeys.has(key) && !asserted.has(key)) continue;
      for (const relation of memory.causal_relations) {
        const target = liveRefKey(relation.target_memory_ref);
        if (adoptedKeys.has(target)) continue;
        throw new LiveToolError(
          `finalize: ${formatLiveRef(memory.ref)} cites cause ${formatLiveRef(relation.target_memory_ref)}, ` +
            "which this replacement drops. Upsert the cause again to re-assert it, or remove the link before finalizing."
        );
      }
    }
  }
  return { memories, changes };
}

/* ------------------------------------------------------------------ */
/* upsert                                                              */
/* ------------------------------------------------------------------ */

interface PreparedMemory {
  ref: LiveMemoryRef;
  isCreate: boolean;
  memory: LiveMemory;
}

function parseCausalTargets(
  value: unknown,
  ownRef: LiveMemoryRef,
  state: LiveMemoryToolsState,
  path: string
): LiveMemoryRef[] {
  if (!Array.isArray(value)) throw new LiveToolError(`${path} must be an array`);
  return value.map((relation, index) => {
    const relationPath = `${path}[${index}]`;
    const record = asRecord(relation, relationPath);
    assertExactKeys(record, CAUSAL_INPUT_KEYS, relationPath);
    const target = parseMemoryRef(record.target_memory_ref, `${relationPath}.target_memory_ref`);
    if (liveRefsEqual(target, ownRef)) {
      throw new LiveToolError(`${relationPath}: a memory cannot cause itself`);
    }
    if (!state.chunkIndexByChunkId.has(target.chunk_id)) {
      throw new LiveToolError(
        `${relationPath}: target chunk ${target.chunk_id} is not in this session`
      );
    }
    if (!state.staged.has(liveRefKey(target))) {
      throw new LiveToolError(
        `${relationPath}: target ${formatLiveRef(target)} is unknown or removed`
      );
    }
    // Mention order is not causal order: a cause may be recorded after what it
    // caused. Only the finalize-time graph rejects an impossible ordering, and
    // only when the links form a cycle.
    return target;
  });
}

function prepareMemoryRecord(
  record: Record<string, unknown>,
  index: number,
  state: LiveMemoryToolsState,
  usedIds: Set<number>,
  nextMemoryIdRef: { value: number },
  batchKeys: Set<string>
): PreparedMemory {
  const path = `memories[${index}]`;
  assertExactKeys(record, MEMORY_INPUT_KEYS, path);

  let ref: LiveMemoryRef;
  let isCreate: boolean;
  if (record.ref === undefined) {
    while (usedIds.has(nextMemoryIdRef.value)) nextMemoryIdRef.value += 1;
    ref = { chunk_id: state.currentChunk.chunk_id, memory_id: nextMemoryIdRef.value };
    usedIds.add(ref.memory_id);
    nextMemoryIdRef.value += 1;
    isCreate = true;
  } else {
    ref = parseMemoryRef(record.ref, `${path}.ref`);
    isCreate = false;
    if (!state.staged.has(liveRefKey(ref))) {
      throw new LiveToolError(`${path}.ref: ${formatLiveRef(ref)} is unknown or removed`);
    }
  }
  const key = liveRefKey(ref);
  if (batchKeys.has(key)) {
    throw new LiveToolError(`${path}: duplicate memory ref ${formatLiveRef(ref)} in one batch`);
  }
  batchKeys.add(key);

  const raw = {
    id: DUMMY_ID,
    what: record.what,
    start: record.start,
    end: record.end,
    where: record.where,
    significance: record.significance,
    supporting_items: record.supporting_items,
    fact_type: record.fact_type,
    context: record.context,
    source_refs: record.source_refs,
    entities: record.entities,
    labels: record.labels,
    causal_relations: [],
  };
  let validated: ExtractedMemory;
  try {
    validated = validateMemory(raw, state.chunks, state.currentChunkIndex, state.allowedOldRefs);
  } catch (error) {
    throw new LiveToolError(`${path}: ${errorMessage(error)}`);
  }

  const citesCurrent = validated.source_refs.some(
    (sourceRef) =>
      sourceRef.chunk_id === undefined || sourceRef.chunk_id === state.currentChunk.chunk_id
  );
  if (!citesCurrent) {
    throw new LiveToolError(
      `${path}: new and edited memories require evidence from the current turn chunk ` +
        `${state.currentChunk.chunk_id}`
    );
  }

  const labels = validateLabelNames(validated.labels, state.labelGroups);
  if (labels.invalid.length > 0) {
    const detail = labels.invalid
      .map((entry) =>
        entry.group
          ? `${entry.name} (${entry.group}: ${entry.reason})`
          : `${entry.name}: ${entry.reason}`
      )
      .join("; ");
    throw new LiveToolError(`${path}.labels: invalid configured label(s): ${detail}`);
  }

  const targets = parseCausalTargets(
    record.causal_relations,
    ref,
    state,
    `${path}.causal_relations`
  );
  return {
    ref,
    isCreate,
    memory: toLiveMemory(validated, ref, targets, state.currentChunk.chunk_id),
  };
}

/** Apply prepared records to a copy of the mutable state, leaving `state` untouched. */
function stagePrepared(
  state: LiveMemoryToolsState,
  prepared: readonly PreparedMemory[],
  usedIds: Set<number>,
  nextMemoryId: number
): LiveMemoryToolsState {
  const staged = new Map(state.staged);
  const createdOrder = [...state.createdOrder];
  const updatedOrder = [...state.updatedOrder];
  const changeOrder = [...state.changeOrder];
  for (const entry of prepared) {
    const key = liveRefKey(entry.ref);
    staged.set(key, entry.memory);
    if (entry.isCreate) {
      pushUnique(createdOrder, key);
    } else if (state.priorKeys.has(key)) {
      pushUnique(updatedOrder, key);
    }
    pushUnique(changeOrder, key);
  }
  return { ...state, staged, usedIds, nextMemoryId, createdOrder, updatedOrder, changeOrder };
}

/** Adopt a staged trial state after its call succeeded. */
function adoptState(state: LiveMemoryToolsState, trial: LiveMemoryToolsState): void {
  state.staged = trial.staged;
  state.usedIds = trial.usedIds;
  state.nextMemoryId = trial.nextMemoryId;
  state.createdOrder = trial.createdOrder;
  state.updatedOrder = trial.updatedOrder;
  state.removedOrder = trial.removedOrder;
  state.removalDetails = trial.removalDetails;
  state.changeOrder = trial.changeOrder;
  state.finalized = trial.finalized;
  state.result = trial.result;
}

function handleUpsert(
  state: LiveMemoryToolsState,
  args: Record<string, unknown>
): LiveToolTextResult {
  assertExactKeys(args, UPSERT_KEYS, "arguments");
  // Some serving stacks quote JSON scalars and arrays on the wire; accept the
  // obvious serialization slips instead of burning a provider round.
  if (typeof args.memories === "string") {
    try {
      args.memories = JSON.parse(args.memories);
    } catch {
      throw new LiveToolError("arguments.memories must be an array (unparseable JSON text)");
    }
  }
  const finalizeRaw = args.finalize;
  if (
    finalizeRaw !== undefined &&
    typeof finalizeRaw !== "boolean" &&
    finalizeRaw !== "true" &&
    finalizeRaw !== "false"
  ) {
    throw new LiveToolError('arguments.finalize must be a boolean or "true"/"false"');
  }
  const finalize = finalizeRaw === true || finalizeRaw === "true";
  const memories = requireArray(args, "memories", "arguments");
  if (memories.length === 0) throw new LiveToolError("arguments.memories must not be empty");

  const usedIds = new Set(state.usedIds);
  const nextMemoryIdRef = { value: state.nextMemoryId };
  const batchKeys = new Set<string>();
  const prepared: PreparedMemory[] = [];
  for (let index = 0; index < memories.length; index += 1) {
    const record = asRecord(memories[index], `memories[${index}]`);
    prepared.push(prepareMemoryRecord(record, index, state, usedIds, nextMemoryIdRef, batchKeys));
  }

  // Atomic per call: only adopt the trial state after every record validated
  // and, when finalizing, after the complete graph validated. A failed
  // finalization otherwise left undisclosed staged creates behind.
  const trial = stagePrepared(state, prepared, usedIds, nextMemoryIdRef.value);
  const lines = prepared.map((entry) =>
    entry.isCreate ? `created ${formatLiveRef(entry.ref)}` : `updated ${formatLiveRef(entry.ref)}`
  );
  const refs = prepared.map((entry) => ({ ...entry.ref }));
  const staged = `Staged ${prepared.length} memory operation(s): ${lines.join(", ")}.`;
  if (!finalize) {
    adoptState(state, trial);
    return textResult(staged, {
      ok: true,
      tool: "hindsight_upsert_memories",
      refs,
    });
  }
  const { memories: active, changes } = commitFinalization(trial);
  adoptState(state, trial);
  return textResult(
    `${staged} Finalized turn with ${active.length} active memory record(s) ` +
      `(${changes.created.length} created, ${changes.updated.length} updated, ` +
      `${changes.removed.length} removed).`,
    {
      ok: true,
      tool: "hindsight_upsert_memories",
      refs,
      finalized: true,
      memory_count: active.length,
      changes,
    },
    true
  );
}

/* ------------------------------------------------------------------ */
/* remove                                                              */
/* ------------------------------------------------------------------ */

function handleRemove(
  state: LiveMemoryToolsState,
  args: Record<string, unknown>
): LiveToolTextResult {
  assertExactKeys(args, REMOVE_KEYS, "arguments");
  const refs = requireArray(args, "refs", "arguments");
  const evidenceRefs = requireArray(args, "evidence_refs", "arguments");
  const reason = requireString(args, "reason", "arguments");
  if (refs.length === 0) throw new LiveToolError("arguments.refs must not be empty");
  if (evidenceRefs.length === 0) {
    throw new LiveToolError("arguments.evidence_refs must not be empty");
  }
  const parsedEvidence = evidenceRefs.map((value, index) =>
    parseSourceRef(value, `arguments.evidence_refs[${index}]`, state.currentChunk)
  );

  const parsed: LiveMemoryRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < refs.length; index += 1) {
    const ref = parseMemoryRef(refs[index], `arguments.refs[${index}]`);
    const key = liveRefKey(ref);
    if (seen.has(key)) {
      throw new LiveToolError(`arguments.refs[${index}]: duplicate ref ${formatLiveRef(ref)}`);
    }
    seen.add(key);
    if (!state.staged.has(key)) {
      throw new LiveToolError(
        `arguments.refs[${index}]: ${formatLiveRef(ref)} is unknown or already removed`
      );
    }
    parsed.push(ref);
  }

  for (const ref of parsed) {
    const key = liveRefKey(ref);
    state.staged.delete(key);
    state.usedIds.add(ref.memory_id);
    removeKey(state.createdOrder, key);
    removeKey(state.updatedOrder, key);
    removeKey(state.changeOrder, key);
    if (state.priorKeys.has(key)) {
      if (!state.removedOrder.some((existing) => liveRefsEqual(existing, ref))) {
        state.removedOrder.push({ ...ref });
      }
    }
  }

  const removedPrior = parsed.filter((ref) => state.priorKeys.has(liveRefKey(ref)));
  if (removedPrior.length > 0) {
    state.removalDetails.push({
      refs: removedPrior.map((ref) => ({ ...ref })),
      reason,
      evidence_refs: parsedEvidence.map((ref) => ({ ...ref })),
    });
  }

  const dependents: Array<{
    ref: LiveMemoryRef;
    causal_relations: Array<{ target_memory_ref: LiveMemoryRef }>;
  }> = [];
  for (const memory of state.staged.values()) {
    const dangling = memory.causal_relations.filter((relation) =>
      parsed.some((ref) => liveRefsEqual(relation.target_memory_ref, ref))
    );
    if (dangling.length > 0) {
      dependents.push({
        ref: { ...memory.ref },
        // The links that now dangle; rewrite these dependents without them.
        causal_relations: dangling.map((relation) => ({
          target_memory_ref: { ...relation.target_memory_ref },
        })),
      });
    }
  }

  const dependentNote =
    dependents.length > 0
      ? ` Repair dependents before finalizing: ${dependents
          .map((dependent) => formatLiveRef(dependent.ref))
          .join(
            ", "
          )}. Each lists the causal links that now dangle — upsert it without that link (or repoint to a real cause, or remove it).`
      : "";
  return textResult(
    `Staged removal of ${parsed.length} memory record(s): ${parsed
      .map((ref) => formatLiveRef(ref))
      .join(", ")}. Reason: ${reason}.${dependentNote}`,
    {
      ok: true,
      tool: "hindsight_remove_memories",
      refs: parsed.map((ref) => ({ ...ref })),
      reason,
      evidence_refs: parsedEvidence.map((ref) => ({ ...ref })),
      dependents,
    }
  );
}

/* ------------------------------------------------------------------ */
/* read                                                                */
/* ------------------------------------------------------------------ */

function buildRead(state: LiveMemoryToolsState, memory: LiveMemory): LiveMemoryRead {
  const citations: LiveMemoryCitation[] = memory.source_refs.map((sourceRef) => {
    const chunkIndex = state.chunkIndexByChunkId.get(sourceRef.chunk_id);
    const chunk = chunkIndex === undefined ? undefined : state.chunks[chunkIndex];
    const entry = chunk?.content[sourceRef.content_index];
    return {
      chunk_id: sourceRef.chunk_id,
      content_index: sourceRef.content_index,
      entry_id: chunk?.entry_ids[sourceRef.content_index] ?? null,
      timestamp: chunk?.timestamps[sourceRef.content_index] ?? null,
      excerpt: entry === undefined ? "" : excerptOf(entry),
    };
  });
  const dependents: LiveMemoryRef[] = [];
  for (const candidate of state.staged.values()) {
    if (
      candidate.causal_relations.some((relation) =>
        liveRefsEqual(relation.target_memory_ref, memory.ref)
      )
    ) {
      dependents.push({ ...candidate.ref });
    }
  }
  return { ref: { ...memory.ref }, memory: cloneMemory(memory), citations, dependents };
}

function handleRead(
  state: LiveMemoryToolsState,
  args: Record<string, unknown>
): LiveToolTextResult {
  assertExactKeys(args, READ_KEYS, "arguments");
  const refs = requireArray(args, "refs", "arguments");
  if (refs.length === 0) throw new LiveToolError("arguments.refs must not be empty");
  const reads = refs.map((value, index) => {
    const ref = parseMemoryRef(value, `arguments.refs[${index}]`);
    const memory = state.staged.get(liveRefKey(ref));
    if (!memory) {
      throw new LiveToolError(
        `arguments.refs[${index}]: ${formatLiveRef(ref)} is unknown or removed`
      );
    }
    return buildRead(state, memory);
  });

  const lines = reads.map((read) => {
    const memory = read.memory;
    const causal = memory.causal_relations
      .map((relation) => formatLiveRef(relation.target_memory_ref))
      .join(", ");
    const parts = [
      `${formatLiveRef(read.ref)} [${memory.fact_type}] ${memory.what}`,
      `  hindsight_text: ${memory.hindsight_text}`,
      `  context: ${memory.context}`,
    ];
    if (memory.when) parts.push(`  when: ${memory.when}`);
    if (memory.where) parts.push(`  where: ${memory.where}`);
    if (memory.significance) parts.push(`  significance: ${memory.significance}`);
    if (memory.occurred_start && memory.occurred_end) {
      parts.push(`  occurred: ${memory.occurred_start} .. ${memory.occurred_end}`);
    }
    if (memory.possible_earliest && memory.possible_latest) {
      parts.push(`  possible: ${memory.possible_earliest} .. ${memory.possible_latest}`);
    }
    if (memory.entities.length > 0) parts.push(`  entities: ${memory.entities.join(", ")}`);
    if (memory.labels.length > 0) parts.push(`  labels: ${memory.labels.join(", ")}`);
    if (memory.supporting_items.length > 0) {
      parts.push(`  supporting_items: ${memory.supporting_items.join(", ")}`);
    }
    parts.push(
      `  citations: ${read.citations
        .map((citation) => `${citation.chunk_id}#${citation.content_index}`)
        .join(", ")}`
    );
    if (causal) parts.push(`  caused_by: ${causal}`);
    if (read.dependents.length > 0) {
      parts.push(`  dependents: ${read.dependents.map(formatLiveRef).join(", ")}`);
    }
    return parts.join("\n");
  });
  return textResult(lines.join("\n"), {
    ok: true,
    tool: "hindsight_read_memories",
    reads,
  });
}

/* ------------------------------------------------------------------ */
/* find                                                                */
/* ------------------------------------------------------------------ */

/** Parsed `from_run`: an explicit run id, or a negative offset back from the newest run. */
type FromRunSelection = { kind: "id"; id: string } | { kind: "offset"; offset: number };

function parseFromRun(value: unknown): FromRunSelection | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new LiveToolError("arguments.from_run: an offset must be a whole number");
    }
    if (value >= 0) {
      throw new LiveToolError(
        `arguments.from_run: ${value} is not a usable offset; use -1 for the previous ` +
          "successful run, -2 for the one before it, or a run id (the current run is still being extracted)"
      );
    }
    return { kind: "offset", offset: value };
  }
  if (typeof value === "string" && value.length > 0) {
    if (value === "last") return { kind: "offset", offset: -1 };
    if (/^-?\d+$/.test(value)) {
      // Models that cannot emit real numbers spell offsets as "-1".
      return parseFromRun(Number(value));
    }
    return { kind: "id", id: value };
  }
  throw new LiveToolError(
    "arguments.from_run must be -1 (the previous successful run), a negative offset " +
      'like -2, "last", or a run id'
  );
}

/**
 * Committed runs selected by `from_run`, newest last, plus the memory keys each
 * one created or updated. Offsets count from -1 = newest; `window` widens the
 * selection from `-offset` runs back through the newest.
 */
function selectRuns(
  state: LiveMemoryToolsState,
  selection: FromRunSelection,
  window: boolean
): { runs: LiveCommittedBlock[]; allowed: Set<string>; runId: string | null } {
  const blocks = state.committedBlocks;
  const allowed = new Set<string>();
  const addChanges = (block: LiveCommittedBlock | undefined): void => {
    if (!block) return;
    for (const ref of [...block.changes.created, ...block.changes.updated]) {
      allowed.add(liveRefKey(ref));
    }
  };

  if (selection.kind === "id") {
    const block = blocks.find((candidate) => candidate.block_id === selection.id);
    if (block === undefined) {
      throw new LiveToolError(`arguments.from_run: unknown run id "${selection.id}"`);
    }
    addChanges(block);
    return { runs: [block], allowed, runId: block.block_id };
  }

  const depth = -selection.offset;
  if (depth > blocks.length) return { runs: [], allowed, runId: null };
  // -1 is the newest committed run, so an offset of `-depth` names index len - depth;
  // a window widens forward from that run through the newest (-1).
  const target = blocks.length - depth;
  const runs = window ? blocks.slice(target) : blocks.slice(target, target + 1);
  for (const block of runs) addChanges(block);
  return { runs, allowed, runId: blocks[target]?.block_id ?? null };
}

function handleFind(
  state: LiveMemoryToolsState,
  args: Record<string, unknown>
): LiveToolTextResult {
  assertExactKeys(args, FIND_KEYS, "arguments");
  const order = args.order;
  if (order !== undefined && order !== "recent" && order !== "oldest") {
    throw new LiveToolError("arguments.order must be recent or oldest");
  }
  const fromRun = parseFromRun(args.from_run);
  if (fromRun === undefined) {
    throw new LiveToolError(
      'arguments.from_run is required: use "last" (the previous successful run), ' +
        "a negative offset like -1 or -2, or a run id — this tool never lists all memories"
    );
  }
  const windowArg = args.window;
  if (windowArg !== undefined && typeof windowArg !== "boolean") {
    throw new LiveToolError("arguments.window must be a boolean");
  }
  if (windowArg === true && fromRun?.kind !== "offset") {
    throw new LiveToolError(
      "arguments.window is only accepted with a negative from_run offset like -1 or -2"
    );
  }
  const cursor = args.cursor;
  let offset = 0;
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || !/^\d+$/.test(cursor)) {
      throw new LiveToolError("arguments.cursor must be a non-negative integer token");
    }
    offset = Number.parseInt(cursor, 10);
  }

  let candidates =
    order === "oldest" ? activeInRecentOrder(state).reverse() : activeInRecentOrder(state);
  let runId: string | null = null;
  if (fromRun !== undefined) {
    const selected = selectRuns(state, fromRun, windowArg === true);
    runId = selected.runId;
    candidates = candidates.filter((memory) => selected.allowed.has(liveRefKey(memory.ref)));
  }

  candidates = candidates.slice(0, state.findLimit);

  const page = candidates.slice(offset, offset + state.pageSize);
  const summaries: LiveMemorySummary[] = page.map((memory) => ({
    ref: { ...memory.ref },
    what: memory.what,
    fact_type: memory.fact_type,
    context: memory.context,
    entities: [...memory.entities],
    labels: [...memory.labels],
  }));
  const nextOffset = offset + state.pageSize;
  const nextCursor = nextOffset < candidates.length ? String(nextOffset) : null;

  const header = `Found ${candidates.length} matching active memory record(s); showing ${
    summaries.length === 0 ? 0 : offset + 1
  }-${offset + summaries.length}.`;
  const body = summaries
    .map((summary) => `${formatLiveRef(summary.ref)} ${summary.what}`)
    .join("\n");
  const footer = nextCursor ? `\nnext_cursor: ${nextCursor}` : "";
  const runNote = fromRun !== undefined ? `\nrun_id: ${runId ?? "none"}` : "";
  const emptyNote =
    fromRun !== undefined && runId === null
      ? "\nNo committed run exists at that offset; -1 is the previous successful run."
      : "";
  const details: Record<string, unknown> = {
    ok: true,
    tool: "hindsight_find_memories",
    memories: summaries,
    total: candidates.length,
    next_cursor: nextCursor,
  };
  if (fromRun !== undefined) details.run_id = runId;
  return textResult(`${header}${body ? `\n${body}` : ""}${footer}${runNote}${emptyNote}`, details);
}

/* ------------------------------------------------------------------ */
/* finalize                                                            */
/* ------------------------------------------------------------------ */

/**
 * Validate the complete staged set and latch the final result. Latches only
 * after validation succeeds, so a rejected graph stays correctable within the
 * turn.
 */
function commitFinalization(state: LiveMemoryToolsState): LiveToolResult {
  if (state.finalized) throw new LiveToolError("this turn has already been finalized");
  if (state.responseFailure) {
    throw new LiveToolError(
      "cannot finalize in this response: an earlier operation here failed and " +
        "you cannot see its result; fix it and finalize in a new response"
    );
  }
  const graph = orderLiveMemories([...state.staged.values()], state.chunkIndexByChunkId);
  if (!graph.ok) {
    throw new LiveToolError(`causal graph is invalid: ${graph.errors.join("; ")}`);
  }
  const result = finalizeState(state);
  state.finalized = true;
  state.result = result;
  return result;
}

function handleFinalize(
  state: LiveMemoryToolsState,
  args: Record<string, unknown>
): LiveToolTextResult {
  assertExactKeys(args, new Set<string>(), "arguments");
  const { memories, changes } = commitFinalization(state);
  return textResult(
    `Finalized turn with ${memories.length} active memory record(s) ` +
      `(${changes.created.length} created, ${changes.updated.length} updated, ` +
      `${changes.removed.length} removed).`,
    {
      ok: true,
      tool: "hindsight_finalize_turn",
      memory_count: memories.length,
      changes,
    },
    true
  );
}

/* ------------------------------------------------------------------ */
/* dispatcher                                                          */
/* ------------------------------------------------------------------ */

function createState(options: CreateLiveMemoryToolsOptions): LiveMemoryToolsState {
  const chunks = options.sourceChunks.slice();
  let currentChunkIndex = chunks.findIndex(
    (chunk) => chunk.chunk_id === options.currentChunk.chunk_id
  );
  if (currentChunkIndex === -1) {
    chunks.push(options.currentChunk);
    currentChunkIndex = chunks.length - 1;
  }
  const chunkIndexByChunkId = new Map<string, number>();
  chunks.forEach((chunk, index) => {
    chunkIndexByChunkId.set(chunk.chunk_id, index);
  });

  const staged = new Map<string, LiveMemory>();
  const priorKeys = new Set<string>();
  const usedIds = new Set<number>();
  for (const memory of options.priorMemories) {
    const key = liveRefKey(memory.ref);
    staged.set(key, cloneMemory(memory));
    priorKeys.add(key);
    if (memory.ref.chunk_id === options.currentChunk.chunk_id) {
      usedIds.add(memory.ref.memory_id);
    }
  }

  const allowedOldRefs: SourceRef[] = [];
  chunks.forEach((chunk, index) => {
    if (index === currentChunkIndex) return;
    for (let contentIndex = 0; contentIndex < chunk.content.length; contentIndex += 1) {
      allowedOldRefs.push({ chunk_id: chunk.chunk_id, content_index: contentIndex });
    }
  });

  return {
    priorKeys,
    chunks,
    chunkIndexByChunkId,
    currentChunk: options.currentChunk,
    currentChunkIndex,
    allowedOldRefs,
    committedBlocks: options.committedBlocks,
    labelGroups: options.currentBankLabelGroups,
    findLimit: options.findLimit ?? 500,
    pageSize: options.pageSize ?? 20,
    supersededKeys: new Set(
      (options.supersededMemories ?? []).map((memory) => liveRefKey(memory.ref))
    ),
    staged,
    usedIds,
    nextMemoryId: 1,
    createdOrder: [],
    updatedOrder: [],
    removedOrder: [],
    removalDetails: [],
    changeOrder: [],
    finalized: false,
    result: null,
    capability: issueMemoryAttemptCapability(),
    responseFailure: false,
    audit: [],
    auditDropped: 0,
    mutationEvidence: [],
    opSeq: 0,
  };
}

/**
 * Build the live memory-tool dispatcher for one extraction operation.
 *
 * The returned object exposes the exact allowlisted schemas and a synchronous
 * `execute(name, args)` that rejects unknown/inherited/codemode tool names
 * without executing anything. Mutations stage atomically per call and are only
 * adopted by `hindsight_finalize_turn`.
 */
export function createLiveMemoryTools(
  options: CreateLiveMemoryToolsOptions
): LiveMemoryToolsDispatcher {
  const state = createState(options);
  domains.set(state.capability, state);

  return {
    tools: liveMemoryToolSchemas(),
    get finalized() {
      return state.finalized;
    },
    capability: state.capability,
    execute: (name, args) => executeMemoryOperation(state.capability, name, args),
    beginResponse: () => {
      state.responseFailure = false;
    },
    noteResponseFailure: () => {
      state.responseFailure = true;
    },
    audit: () => state.audit.map((entry) => ({ ...entry })),
    mutations: () =>
      state.mutationEvidence.map((entry) => ({
        ...entry,
        refs: entry.refs.map((ref) => ({ ...ref })),
      })),
    reject: (name, args, reason) => {
      const rejected = isReadOnlyLiveTool(name) ? "read-only" : "mutating";
      recordOperation(state, name, args, {
        status: "error",
        finalized: false,
        rejected,
        error: reason,
      });
      if (rejected === "mutating") state.responseFailure = true;
    },
    getResult: () => (state.result === null ? undefined : state.result),
    snapshot: () => ({
      memories: activeInSourceOrder(state).map(cloneMemory),
      changes: computeChanges(state),
      finalized: state.finalized,
    }),
  };
}

/* ------------------------------------------------------------------ */
/* shared handlers                                                     */
/* ------------------------------------------------------------------ */

/** Attempt state by capability; the only map from authorization to memory. */
const domains = new WeakMap<MemoryAttemptCapability, LiveMemoryToolsState>();

/** Shown to any caller without this attempt's capability. */
export const MEMORY_AUTHORITY_DENIED =
  "this memory operation is not authorized: only the live-extraction attempt that owns " +
  "the staged memory state can call it";

type OperationOutcome = {
  status: "ok" | "error";
  error?: string;
  finalized: boolean;
  rejected?: "mutating" | "read-only";
  mutations?: LiveMemoryMutationAudit;
};

function digestArgs(args: unknown): { digest: string; summary: string } {
  let text: string;
  try {
    text = JSON.stringify(args) ?? "undefined";
  } catch {
    text = "<unserializable arguments>";
  }
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const summary =
    text.length > MAX_ARG_SUMMARY_CHARS ? `${text.slice(0, MAX_ARG_SUMMARY_CHARS)}...` : text;
  return { digest, summary };
}

function auditRef(value: unknown): LiveMemoryRef | undefined {
  if (
    !isRecord(value) ||
    typeof value.chunk_id !== "string" ||
    typeof value.memory_id !== "number"
  ) {
    return undefined;
  }
  return { chunk_id: value.chunk_id, memory_id: value.memory_id };
}

function auditRefs(value: unknown): LiveMemoryRef[] {
  if (!Array.isArray(value)) return [];
  return value.map(auditRef).filter((ref): ref is LiveMemoryRef => ref !== undefined);
}

/**
 * The real effect a mutating handler reported, or `undefined` for failures and
 * reads. Only the handler's own result details are read; script text never
 * contributes.
 */
function mutationAuditFor(
  name: string,
  details: Record<string, unknown>
): LiveMemoryMutationAudit | undefined {
  if (details.ok !== true || !MUTATING_TOOLS.has(name)) return undefined;
  const changes = isRecord(details.changes) ? details.changes : undefined;
  const created = auditRefs(changes?.created);
  const updated = auditRefs(changes?.updated);
  const removed = auditRefs(changes?.removed);
  const refs =
    name === "hindsight_finalize_turn"
      ? [...created, ...updated, ...removed]
      : auditRefs(details.refs);
  if (refs.length === 0) return undefined;
  return {
    refs: refs.slice(0, MAX_MUTATION_REFS_PER_ENTRY).map((ref) => ({ ...ref })),
    ref_count: refs.length,
    ...(changes === undefined
      ? {}
      : { created: created.length, updated: updated.length, removed: removed.length }),
    ...(typeof details.memory_count === "number" ? { memory_count: details.memory_count } : {}),
  };
}

/** Record one real operation; the audit is bounded, the counter is not. */
function recordOperation(
  state: LiveMemoryToolsState,
  name: string,
  args: unknown,
  outcome: OperationOutcome
): void {
  state.opSeq += 1;
  const { digest, summary } = digestArgs(args);
  const entry: LiveMemoryOperationAudit = {
    seq: state.opSeq,
    tool: name,
    status: outcome.status,
    arg_digest: digest,
    arg_summary: summary,
    finalized: outcome.finalized,
    ...(outcome.rejected === undefined ? {} : { rejected: outcome.rejected }),
    ...(outcome.mutations === undefined ? {} : { mutations: outcome.mutations }),
    ...(outcome.error !== undefined
      ? {
          error:
            outcome.error.length > MAX_AUDIT_ERROR_CHARS
              ? `${outcome.error.slice(0, MAX_AUDIT_ERROR_CHARS)}...`
              : outcome.error,
        }
      : {}),
  };
  state.audit.push(entry);
  while (state.audit.length > MAX_AUDIT_ENTRIES) {
    state.audit.shift();
    state.auditDropped += 1;
  }
  if (outcome.mutations !== undefined) {
    state.mutationEvidence.push({
      seq: state.opSeq,
      tool: name,
      ...outcome.mutations,
      refs: outcome.mutations.refs.map((ref) => ({ ...ref })),
    });
    while (state.mutationEvidence.length > MAX_MUTATION_EVIDENCE_ENTRIES) {
      state.mutationEvidence.shift();
    }
  }
}

/** One validated operation against an owned state; callers hold the lock. */
function runOperation(
  state: LiveMemoryToolsState,
  name: string,
  args: unknown
): LiveToolTextResult {
  const startedFinalized = state.finalized;
  let result: LiveToolTextResult;
  try {
    if (typeof name !== "string" || !LIVE_TOOL_NAMES.includes(name)) {
      throw new LiveToolError(
        `tool "${String(name)}" is not available to live extraction; call only the ` +
          "Hindsight memory tools (hindsight_find_memories, hindsight_read_memories, " +
          "hindsight_upsert_memories, hindsight_remove_memories, hindsight_finalize_turn)"
      );
    }
    const record = asRecord(
      coerceToSchema(LIVE_TOOL_PARAMETERS.get(name), args ?? {}),
      "arguments"
    );
    if (state.finalized && MUTATING_TOOLS.has(name)) {
      throw new LiveToolError("the turn is already finalized; no further mutations are allowed");
    }
    switch (name) {
      case "hindsight_find_memories":
        result = handleFind(state, record);
        break;
      case "hindsight_read_memories":
        result = handleRead(state, record);
        break;
      case "hindsight_upsert_memories":
        result = handleUpsert(state, record);
        break;
      case "hindsight_remove_memories":
        result = handleRemove(state, record);
        break;
      case "hindsight_finalize_turn":
        result = handleFinalize(state, record);
        break;
      default:
        throw new LiveToolError(`tool "${name}" is not available to live extraction`);
    }
  } catch (error) {
    const message = error instanceof LiveToolError ? error.message : errorMessage(error);
    result = errorResult(name, message);
  }
  const ok = result.details.ok === true;
  const mutations = ok ? mutationAuditFor(name, result.details) : undefined;
  recordOperation(state, name, args, {
    status: ok ? "ok" : "error",
    finalized: !startedFinalized && state.finalized,
    ...(mutations === undefined ? {} : { mutations }),
    ...(ok ? {} : { error: String(result.details.error ?? "operation failed") }),
  });
  if (!ok && !READ_ONLY_TOOLS.has(name)) {
    // A mutation whose result the model cannot see (a later sibling call, a
    // script that caught the error) must not be finalized over in this
    // response; the next response clears the ledger.
    state.responseFailure = true;
  }
  return result;
}

/**
 * Run one memory operation under an attempt capability.
 *
 * The single entry point for both in-attempt routes: the direct dispatcher and
 * the codemode sandbox bridge. Without a live capability from this attempt the
 * call is denied before the state is touched, and nothing is executed or
 * recorded.
 */
export function executeMemoryOperation(
  capability: unknown,
  name: string,
  args: unknown
): LiveToolTextResult {
  if (!isMemoryAttemptCapability(capability)) {
    return errorResult(typeof name === "string" ? name : String(name), MEMORY_AUTHORITY_DENIED);
  }
  const state = domains.get(capability);
  if (state === undefined) {
    return errorResult(typeof name === "string" ? name : String(name), MEMORY_AUTHORITY_DENIED);
  }
  return runOperation(state, name, args);
}
