/**
 * The `codemode` route for live extraction.
 *
 * Scripts run in Pi's own QuickJS sandbox through Pi's codemode executor
 * ({@link loadHostCodemode}), but the only capability they get is the five
 * memory operations of this attempt's domain: no registry, no models, no
 * filesystem, no network, and no recursive `codemode`. Nested calls reach the
 * same handlers as direct tool calls, through the attempt's capability, with
 * arguments validated by the real domain validators (the sandbox's JSON schemas
 * are documentation only).
 *
 * Authority is never inferred from the script: `result.calls` cannot show a
 * `catch`ed failure, and printing "finalized" changes nothing. The domain
 * records every operation it actually executed, and only a real successful
 * finalizer locks the ledger.
 *
 * Caps, all explicit (the host executor adds its own 256 MiB VM heap cap and
 * its 60 s arrival-order worker admission queue; both are reused as-is):
 *
 * - {@link SCRIPT_DEADLINE_MS} wall clock per script, enforced through the abort
 *   signal because a script that requests no deadline gets none from the host.
 * - {@link SCRIPT_MAX_TIMEOUT_MS} and {@link SCRIPT_MAX_OUTPUT_TOKENS} clamp a
 *   script's own `// @options:` line; it may only ask for less. Its
 *   `max_output_tokens` bounds only what this route renders, since the host's own
 *   capture budget is raised out of reach (below).
 * - {@link SCRIPT_MAX_MEMORY_OPS}, {@link SCRIPT_MAX_ARG_BYTES}, and
 *   {@link SCRIPT_MAX_TOTAL_ARG_BYTES} bound host-side amplification, which no
 *   VM heap limit constrains.
 * - {@link SCRIPT_RENDERED_OUTPUT_CHARS} bounds what reaches the model. The
 *   host's own capture caps (16 Mi chars, 100k items) are higher and separate.
 *
 * Spill files are a strict zero-writes guarantee: the host executor saves output
 * to a temp file only when it truncates, and every script gets a capture budget
 * above anything the sandbox can produce ({@link WRAPPER_OUTPUT_TOKENS}), so it
 * never truncates.
 *
 * Images are a separate, accepted boundary (user decision). The sandbox prologue
 * shadows `image()`, so accidental image use fails before the host can save
 * anything. A script that deliberately reaches the non-writable host global as
 * `globalThis.image` can still make the wrapper save one or more distinct image
 * temp files (one per distinct image item; one call sequence can produce
 * several). No cleanup is attempted, because no result path is provably
 * host-generated: model text can print any "[Image saved to ...]" label next to
 * an image item.
 */

import { unlink } from "node:fs/promises";
import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
  CODEMODE_OPTIONS_PREFIX,
  CodemodeSourceError,
  parseCodemodeSource,
} from "@earendil-works/pi-codemode";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { loadHostCodemode } from "./codemode-loader";
import { formatLiveRef } from "./memory-model";
import {
  errorResult,
  executeMemoryOperation,
  isReadOnlyLiveTool,
  type LiveMemoryMutationEvidence,
  type LiveMemoryOperationAudit,
  type LiveMemoryToolsDispatcher,
  type LiveToolTextResult,
} from "./tools";

/** The outer tool name. Not a memory operation, so a script cannot nest scripts. */
export const CODEMODE_SCRIPT_TOOL = "codemode";

/** Hard wall-clock deadline for one script, including its nested calls. */
export const SCRIPT_DEADLINE_MS = 60_000;
/** Largest `timeout_ms` a script's own options line may ask for. */
export const SCRIPT_MAX_TIMEOUT_MS = SCRIPT_DEADLINE_MS;
/** Characters of rendered output returned to the model. */
export const SCRIPT_RENDERED_OUTPUT_CHARS = 10_000;
/**
 * Token budget equivalent to {@link SCRIPT_RENDERED_OUTPUT_CHARS} (4 chars/token).
 * A script's own `max_output_tokens` may only lower how much of its output this
 * route renders; the host's capture budget is separate and unreachable.
 */
export const SCRIPT_MAX_OUTPUT_TOKENS = SCRIPT_RENDERED_OUTPUT_CHARS / 4;
/**
 * The host executor's own capture budget, in tokens. It truncates — and writes the
 * full text to a temp file - only when the joined output exceeds
 * `max_output_tokens * 4` characters (`truncateOutput` in Pi's
 * `dist/extensions/codemode/execute.js`). This budget exceeds every text the
 * sandbox can produce, so that branch never runs: `text()`/`console.*` output is
 * capped at 16 Mi characters (`MAX_OUTPUT_CHARS` in pi-codemode's prelude) and any
 * single string, such as a return value or an error description, is capped by the
 * 256 MiB VM heap. 512 Mi characters leaves 2x margin over the worst case.
 */
const WRAPPER_OUTPUT_TOKENS = 2 ** 27;
/**
 * Memory calls one script may attempt, including bridge rejections and failed
 * operations. Exhausting it stops the sandbox; a caught rejection cannot extend
 * the loop indefinitely or flood the audit.
 */
export const SCRIPT_MAX_MEMORY_OPS = 64;
/** Bytes of one operation's arguments, after serialization. */
export const SCRIPT_MAX_ARG_BYTES = 256 * 1024;
/** Bytes of all arguments one script passes; exhausting it stops the sandbox. */
export const SCRIPT_MAX_TOTAL_ARG_BYTES = 1024 * 1024;
/** Bytes of the frozen `strings` dictionary. */
export const SCRIPT_MAX_STRINGS_BYTES = 256 * 1024;
/** Audit entries named in the rendered summary. */
const AUDIT_SUMMARY_ENTRIES = 24;
/** Mutating operations named in the rendered mutation summary. */
const MUTATION_SUMMARY_ENTRIES = 12;
/** Refs named across the whole rendered mutation summary. */
const MUTATION_SUMMARY_REFS = 32;

const ENVELOPE_KEYS = new Set(["code", "strings"]);

/**
 * Added only for a failure the sandbox reported, never for a preflight rejection.
 * Its wording must not claim the script did not run: a runtime error can follow
 * real staged operations.
 */
const RUNTIME_FAILURE_NOTE =
  "The script failed at runtime after the sandbox accepted it; memory operations that " +
  "completed before the failure are listed below.";

export interface MemoryScriptRequest {
  /** Provider call id of the outer `codemode` call. */
  toolCallId: string;
  /** The outer call's arguments: `{ code, strings? }`. */
  args: unknown;
  /** This attempt's memory domain, i.e. the only capability the script gets. */
  tools: LiveMemoryToolsDispatcher;
  /** Parent-owned abort signal, combined with the script deadline. */
  signal?: AbortSignal;
}

export interface MemoryScriptOutcome {
  /** The one provider tool result for the outer call. */
  result: LiveToolTextResult;
  /** Real memory operations this script executed, in order. */
  operations: readonly LiveMemoryOperationAudit[];
  /** Whether the script itself completed without an error. */
  scriptOk: boolean;
}

/* ------------------------------------------------------------------ */
/* envelope and source                                                 */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textResult(
  text: string,
  details: Record<string, unknown>,
  terminate = false
): LiveToolTextResult {
  const result: LiveToolTextResult = { content: [{ type: "text", text }], details };
  if (terminate) result.terminate = true;
  return result;
}

/** Validate `{ code, strings? }` exactly as Nautilus's envelope does. */
function parseEnvelope(args: unknown): { code: string; strings?: Record<string, string> } {
  if (!isRecord(args)) {
    throw new Error('the codemode call must be an object like { "code": "..." }');
  }
  for (const key of Object.keys(args)) {
    if (!ENVELOPE_KEYS.has(key)) {
      throw new Error(
        `the codemode call has an unexpected field "${key}"; it accepts only "code" and "strings"`
      );
    }
  }
  if (typeof args.code !== "string" || args.code.trim().length === 0) {
    throw new Error('the codemode call requires a non-empty "code" string');
  }
  const rawStrings = args.strings;
  if (rawStrings === undefined) return { code: args.code };
  if (!isRecord(rawStrings)) {
    throw new Error('"strings" must be an object mapping names to strings');
  }
  // A null prototype keeps a `__proto__` name an own property of the copy
  // instead of switching this object's prototype (the JSON.parse prologue then
  // preserves it for the guest).
  const strings: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(rawStrings)) {
    if (typeof value !== "string") {
      throw new Error(`strings[${JSON.stringify(name)}] must be a string`);
    }
    strings[name] = value;
  }
  const bytes = Buffer.byteLength(JSON.stringify(strings), "utf8");
  if (bytes > SCRIPT_MAX_STRINGS_BYTES) {
    throw new Error(
      `"strings" is ${bytes} bytes, over the ${SCRIPT_MAX_STRINGS_BYTES}-byte limit for one script`
    );
  }
  return { code: args.code, strings };
}

const DIRECTIVE_PATTERN = /^\s*(?:"use strict";|'use strict';)/;

/**
 * Put the frozen `strings` prologue on the same line as the guest body, inside
 * the sandbox function's outer scope, with the guest body in an inner async
 * function. A guest's own `const strings`, or a shadowed `JSON`/`Object`, then
 * cannot collide with or TDZ the setup, and a top-level `return` still returns
 * the guest result. `JSON.parse` (not an object literal) keeps `__proto__` and
 * `constructor` own properties instead of switching prototypes.
 */
function wrapGuestBody(prologue: string, body: string): string {
  const directive = DIRECTIVE_PATTERN.exec(body);
  const head = directive === null ? "" : directive[0];
  const rest = directive === null ? body : body.slice(head.length);
  return `${head}${prologue}return await (async function () {${rest}\n})();`;
}

/** One line, so the guest's own line numbers still match what it wrote. */
function stringsPrologue(strings: Record<string, string>): string {
  return `const strings = Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(strings))}));`;
}

/** Told to a script that calls `image()`, whose output this route never keeps. */
export const IMAGE_UNAVAILABLE_NOTE =
  "image() is not available to extraction scripts: memory extraction returns text only";

/**
 * Sandbox-scope prologue, on the guest's first line: the frozen `strings`
 * dictionary (when the call supplied one) and a shadowed `image()`.
 *
 * Shadowing `image()` blocks accidental image use before the host saves a file.
 * A deliberate `globalThis.image` still reaches the host's non-writable global
 * and can save one or more distinct image temp files: that residual is accepted
 * (user decision), and no cleanup is attempted because no path in the result is
 * provably host-generated.
 */
function sandboxPrologue(strings: Record<string, string> | undefined): string {
  const shadow = `const image = () => { throw new Error(${JSON.stringify(IMAGE_UNAVAILABLE_NOTE)}); };`;
  return strings === undefined ? shadow : `${stringsPrologue(strings)}${shadow}`;
}

interface ComposedSource {
  code: string;
  /** Effective request, after clamping the script's own options. */
  timeoutMs: number;
  /** Rendered-output budget the script asked for, clamped to the route's cap. */
  maxOutputTokens: number;
  /** True when the script asked for more than the route allows. */
  clamped: boolean;
}

/**
 * Parse the options line first (Pi's parser requires it on the first line), clamp
 * what it asks for, then inject the prologue on the guest's first line.
 *
 * The line this route writes is always the first line, with
 * {@link WRAPPER_OUTPUT_TOKENS} as the host capture budget, so the host can never
 * truncate and never writes a spill file. A script that wrote no options line
 * therefore has every stack-trace line number one higher than its own (line 1 is
 * this route's line); one that did keeps its own numbering.
 */
function composeSource(code: string, strings: Record<string, string> | undefined): ComposedSource {
  let parsed: { code: string; options: { timeoutMs?: number; maxOutputTokens?: number } };
  try {
    parsed = parseCodemodeSource(code);
  } catch (error) {
    const message = error instanceof CodemodeSourceError ? error.message : String(error);
    throw new Error(
      `invalid codemode source: ${message}. A // @options: line must be the first line ` +
        "of the script."
    );
  }
  const requestedTimeout = parsed.options.timeoutMs;
  const requestedTokens = parsed.options.maxOutputTokens;
  const timeoutMs = Math.min(
    requestedTimeout === undefined ? SCRIPT_MAX_TIMEOUT_MS : requestedTimeout,
    SCRIPT_MAX_TIMEOUT_MS
  );
  const maxOutputTokens = Math.max(
    1,
    Math.min(
      requestedTokens === undefined ? SCRIPT_MAX_OUTPUT_TOKENS : requestedTokens,
      SCRIPT_MAX_OUTPUT_TOKENS
    )
  );
  const firstLineEnd = code.indexOf("\n");
  const hasOptionsLine =
    firstLineEnd !== -1 &&
    code.slice(0, firstLineEnd).trimStart().startsWith(CODEMODE_OPTIONS_PREFIX);
  const body = hasOptionsLine ? code.slice(firstLineEnd + 1) : code;
  const head =
    `${CODEMODE_OPTIONS_PREFIX} ` +
    JSON.stringify({ max_output_tokens: WRAPPER_OUTPUT_TOKENS, timeout_ms: timeoutMs }) +
    "\n";
  const clamped =
    (requestedTimeout !== undefined && requestedTimeout > SCRIPT_MAX_TIMEOUT_MS) ||
    (requestedTokens !== undefined && requestedTokens > SCRIPT_MAX_OUTPUT_TOKENS);
  return {
    code: `${head}${wrapGuestBody(sandboxPrologue(strings), body)}`,
    timeoutMs,
    maxOutputTokens,
    clamped,
  };
}

/* ------------------------------------------------------------------ */
/* bridge                                                              */
/* ------------------------------------------------------------------ */

interface BridgeStats {
  /** Calls the bridge saw, including ones it rejected before the domain ran. */
  attempts: number;
  /** Operations the bridge rejected before the domain ran. */
  rejected: number;
  /** Argument bytes passed to executed operations. */
  bytes: number;
  /** Stop the sandbox after a hard budget is exhausted. */
  stop: (message: string) => void;
}

function newBridgeStats(stop: (message: string) => void): BridgeStats {
  return { attempts: 0, rejected: 0, bytes: 0, stop };
}

function byteLengthOf(args: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(args) ?? "undefined", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function rejectOutcome(name: string, message: string): AgentToolCallOutcome {
  const rejected = errorResult(name, message);
  return {
    toolCall: nestedCall(name),
    result: { content: rejected.content, details: rejected.details as never },
    isError: true,
  };
}

/** The nested call id is a local label; the provider only sees the outer id. */
function nestedCall(name: string): ToolCall {
  return { type: "toolCall", id: `nested:${name}`, name, arguments: {} };
}

function rejectCall(
  domain: LiveMemoryToolsDispatcher,
  name: string,
  args: unknown,
  stats: BridgeStats,
  message: string,
  stopScript: boolean
): AgentToolCallOutcome {
  stats.rejected += 1;
  // Same barrier as a domain failure: a mutating call the domain never saw still
  // happened as far as the response is concerned. A read-only rejection keeps its
  // exemption but is still audited with its classification.
  domain.reject(name, args, message);
  if (stopScript) stats.stop(message);
  return rejectOutcome(name, message);
}

/** Start one attempted call, or stop the sandbox when the call budget is spent. */
function beginAttempt(
  domain: LiveMemoryToolsDispatcher,
  name: string,
  args: unknown,
  stats: BridgeStats
): AgentToolCallOutcome | undefined {
  if (stats.attempts < SCRIPT_MAX_MEMORY_OPS) {
    stats.attempts += 1;
    return undefined;
  }
  return rejectCall(
    domain,
    name,
    args,
    stats,
    `this script already attempted ${SCRIPT_MAX_MEMORY_OPS} memory calls, the limit for ` +
      "one script; stopping the sandbox — split the work across scripts",
    true
  );
}

function cappedOutcome(
  domain: LiveMemoryToolsDispatcher,
  name: string,
  args: unknown,
  stats: BridgeStats
): AgentToolCallOutcome {
  const spent = beginAttempt(domain, name, args, stats);
  if (spent !== undefined) return spent;
  const bytes = byteLengthOf(args);
  if (bytes > SCRIPT_MAX_ARG_BYTES) {
    return rejectCall(
      domain,
      name,
      args,
      stats,
      `arguments are ${bytes} bytes, over the ${SCRIPT_MAX_ARG_BYTES}-byte limit for one operation`,
      false
    );
  }
  if (stats.bytes + bytes > SCRIPT_MAX_TOTAL_ARG_BYTES) {
    return rejectCall(
      domain,
      name,
      args,
      stats,
      `this script passed more than ${SCRIPT_MAX_TOTAL_ARG_BYTES} bytes of arguments in total; ` +
        "the limit bounds host-side amplification; stopping the sandbox",
      true
    );
  }
  stats.bytes += bytes;
  // The domain validates the real arguments and records the real outcome, good
  // or bad: a `catch`ed script error never erases a real failed operation.
  const result = executeMemoryOperation(domain.capability, name, args);
  return {
    toolCall: nestedCall(name),
    result: { content: result.content, details: result.details as never },
    isError: result.details.ok !== true,
  };
}

/**
 * Minimal session context for Pi's executor: exactly the five memory handlers,
 * and a session branch with no entries so `store()`/`load()` start empty. No
 * `modelRegistry` means no `models.*` globals; no `appendEntry` means
 * `storeWrites` are dropped instead of persisted to any session.
 */
function bridgeContext(
  domain: LiveMemoryToolsDispatcher,
  stats: BridgeStats
): ExtensionToolContext {
  const bridged = domain.tools.map((schema) => ({
    name: schema.name,
    label: schema.name,
    description: schema.description,
    // Documentation for the sandbox's declarations; never validation.
    parameters: schema.parameters as object,
    execute: async (_toolCallId: string, params: unknown) =>
      cappedOutcome(domain, schema.name, params, stats),
  }));
  const names = new Set(bridged.map((tool) => tool.name));
  const bridge = {
    tools: bridged,
    executeTool: (name: string, args: unknown) => {
      if (names.has(name)) return Promise.resolve(cappedOutcome(domain, name, args, stats));
      const spent = beginAttempt(domain, name, args, stats);
      if (spent !== undefined) return Promise.resolve(spent);
      // An unknown name has no read-only exemption, so it poisons the same
      // response-scoped barrier as a domain-level unknown call.
      return Promise.resolve(rejectCall(domain, name, args, stats, `unknown tool ${name}`, false));
    },
    sessionManager: { getBranch: () => [] },
  };
  return bridge as unknown as ExtensionToolContext;
}

/* ------------------------------------------------------------------ */
/* result cleanup                                                      */
/* ------------------------------------------------------------------ */

async function discardFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Best effort: the file is already gone or the host sandbox is read-only.
  }
}

/**
 * Drop image items: this route returns text only. Nothing is deleted, because no
 * path in the result is provably host-generated: model text can print any
 * "[Image saved to <path> (image/png, 1 B)]" label immediately before an image
 * item, so trusting that adjacency would authorize deleting an arbitrary file.
 * The prologue shadows `image()` so accidental use is blocked. Deliberate
 * `globalThis.image` use can still make the host save one or more distinct image
 * temp files; that residual is accepted, and no path in the result is ever
 * deleted.
 */
function collectText(content: readonly { type: string; text?: string; data?: unknown }[]): string {
  const parts: string[] = [];
  let images = 0;
  for (const item of content) {
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item.type === "image") images += 1;
  }
  if (images > 0) {
    parts.push(`[${images} image output item(s) removed: memory extraction returns text only]`);
  }
  return parts.join("\n");
}

/** Head-and-tail cut so both the start and the error at the end stay visible. */
function boundRendered(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const headChars = Math.floor(budget / 2);
  const tailChars = budget - headChars - 80;
  const head = text.slice(0, headChars);
  const tail = text.slice(text.length - tailChars);
  return (
    `${head}\n[... ${text.length - headChars - tailChars} characters of script output ` +
    `omitted; return only what you need ...]\n${tail}`
  );
}

function auditSummary(operations: readonly LiveMemoryOperationAudit[]): string {
  if (operations.length === 0) {
    return "Host audit: the script executed no memory operations.";
  }
  const shown = operations.slice(-AUDIT_SUMMARY_ENTRIES);
  const lines = shown.map((entry) => {
    const status = entry.status === "ok" ? "ok" : `failed (${entry.error ?? "error"})`;
    const rejected =
      entry.rejected === undefined ? "" : `, rejected ${entry.rejected} before execution`;
    const finalized = entry.finalized ? ", finalized the turn" : "";
    return `- #${entry.seq} ${entry.tool}: ${status}${rejected}${finalized}`;
  });
  const omitted = operations.length - shown.length;
  const note = omitted > 0 ? `\n(${omitted} earlier operation(s) not shown)` : "";
  return `Host audit of memory operations this script actually executed:\n${lines.join("\n")}${note}`;
}

/**
 * Refs and counts the handlers really returned, rendered from the independent
 * mutation-evidence store even when the script ignored them or the rolling audit
 * evicted their rows. This adds a text budget so a large batch cannot crowd out
 * the script's own error and output.
 */
function mutationSummary(mutations: readonly LiveMemoryMutationEvidence[]): string {
  if (mutations.length === 0) return "";
  const shown = mutations.slice(-MUTATION_SUMMARY_ENTRIES);
  const lines: string[] = [];
  let refsLeft = MUTATION_SUMMARY_REFS;
  for (const entry of shown) {
    const counts = [
      entry.created === undefined ? undefined : `${entry.created} created`,
      entry.updated === undefined ? undefined : `${entry.updated} updated`,
      entry.removed === undefined ? undefined : `${entry.removed} removed`,
    ].filter((part): part is string => part !== undefined);
    const countsNote = counts.length > 0 ? ` (${counts.join(", ")})` : "";
    const refs = entry.refs.slice(0, refsLeft).map(formatLiveRef);
    refsLeft -= refs.length;
    lines.push(
      `- #${entry.seq} ${entry.tool}: ${entry.ref_count} ref(s)${countsNote}` +
        (refs.length > 0 ? `\n  ${refs.join(", ")}` : "")
    );
    if (entry.ref_count > refs.length) {
      lines.push(`  (${entry.ref_count - refs.length} more ref(s) not shown)`);
    }
    if (refsLeft <= 0) break;
  }
  const omitted = mutations.length - shown.length;
  const note = omitted > 0 ? `\n(${omitted} earlier mutating operation(s) not shown)` : "";
  return (
    "Host-recorded mutations (real refs from the handlers, even if the script ignored them):\n" +
    `${lines.join("\n")}${note}`
  );
}

/* ------------------------------------------------------------------ */
/* executor                                                            */
/* ------------------------------------------------------------------ */

function scriptFailure(error: unknown): MemoryScriptOutcome {
  const message = error instanceof Error ? error.message : String(error);
  return {
    result: errorResult(CODEMODE_SCRIPT_TOOL, message),
    operations: [],
    scriptOk: false,
  };
}

/**
 * Run one extraction script. Never throws for a script failure (that becomes a
 * tool result), but throws if the host executor is unavailable: a missing Pi
 * module is a configuration failure, not something the model can fix.
 */
export async function executeMemoryScript(
  request: MemoryScriptRequest
): Promise<MemoryScriptOutcome> {
  const { toolCallId, tools: domain } = request;
  // Operations before this script's first call; the audit is bounded, so the
  // last seq is the stable marker.
  const firstSeq = domain.audit().at(-1)?.seq ?? 0;

  let envelope: ReturnType<typeof parseEnvelope>;
  let source: ComposedSource;
  try {
    envelope = parseEnvelope(request.args);
    source = composeSource(envelope.code, envelope.strings);
  } catch (error) {
    return scriptFailure(error);
  }

  const executeCodemode = await loadHostCodemode();
  const budgetAbort = new AbortController();
  const stats = newBridgeStats((message) => {
    if (!budgetAbort.signal.aborted) budgetAbort.abort(new Error(message));
  });
  const deadline = AbortSignal.timeout(SCRIPT_DEADLINE_MS);
  const signals = [budgetAbort.signal, deadline];
  if (request.signal !== undefined) signals.push(request.signal);
  const signal = AbortSignal.any(signals);

  let host: Awaited<ReturnType<typeof executeCodemode>>;
  try {
    host = await executeCodemode(
      toolCallId,
      { code: source.code },
      signal,
      undefined,
      bridgeContext(domain, stats),
      // The options object is empty, so `models` stays absent (a truthy
      // `options.models` would install the model globals) and `appendEntry` is
      // absent, so `storeWrites` are dropped by construction.
      {}
    );
  } catch (error) {
    // The host can fail after real operations ran (for example a failed image
    // save); keep the audit so partial effects are not erased from the record.
    return {
      ...scriptFailure(error),
      operations: domain.audit().filter((entry) => entry.seq > firstSeq),
    };
  }

  // The host truncation below cannot fire with the budget this route sets; it is
  // kept only so a host that ignores that budget leaves no file of ours behind.
  // Its path is host-structured (`details.fullOutputPath`, set by the wrapper
  // from its own `writeOutputFile` result), never model text.
  const spilled = host.details?.fullOutputPath;
  if (typeof spilled === "string") await discardFile(spilled);
  const rendered = collectText(host.content as { type: string; text?: string }[]);
  const scriptOk = host.isError !== true;
  const finalized = domain.finalized;
  const operations = domain
    .audit()
    .filter((entry) => entry.seq > firstSeq)
    .map((entry) => ({ ...entry }));
  const mutations = domain
    .mutations()
    .filter((entry) => entry.seq > firstSeq)
    .map((entry) => ({ ...entry, refs: entry.refs.map((ref) => ({ ...ref })) }));

  const scriptBudget = Math.min(source.maxOutputTokens * 4, SCRIPT_RENDERED_OUTPUT_CHARS);
  const sections = [boundRendered(rendered, scriptBudget)];
  if (!scriptOk) sections.push(RUNTIME_FAILURE_NOTE);
  if (!scriptOk && finalized) {
    sections.push(
      "The turn was already finalized before this script error: the accepted memory set " +
        "and its validated result are unchanged, and this error is reported separately."
    );
  }
  if (typeof spilled === "string") {
    sections.push(
      "[The full output was too large and has been discarded; nothing was left on disk.]"
    );
  }
  sections.push(auditSummary(operations));
  sections.push(mutationSummary(mutations));
  if (stats.rejected > 0) {
    // The bridge refused calls before the domain ran (caps or an unknown name);
    // say so instead of implying that memory work happened.
    sections.push(
      `The host rejected ${stats.rejected} memory call(s) from this script before they executed.`
    );
  }

  const text = boundRendered(
    sections.filter((part) => part.length > 0).join("\n\n"),
    SCRIPT_RENDERED_OUTPUT_CHARS
  );
  // A read-only script that fails changes nothing, so it stays non-blocking for
  // the response's failure ledger (the domain owns that decision).
  const mutatingOps = operations.filter((entry) => !isReadOnlyLiveTool(entry.tool));
  return {
    scriptOk,
    operations,
    result: textResult(text, {
      ok: scriptOk,
      tool: CODEMODE_SCRIPT_TOOL,
      script_ok: scriptOk,
      finalized,
      memory_ops: operations.length,
      mutating_ops: mutatingOps.length,
      memory_operations: operations,
      timeout_ms: source.timeoutMs,
      max_output_tokens: source.maxOutputTokens,
      ...(source.clamped ? { options_clamped: true } : {}),
      ...(typeof spilled === "string" ? { output_truncated: true } : {}),
    }),
  };
}
