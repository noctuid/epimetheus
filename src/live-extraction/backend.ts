/**
 * Live-extraction bounded direct-request loop.
 *
 * One extraction block replays a captured, immutable provider-bound context,
 * appends the extraction suffix once, and runs a bounded request/tool-result
 * loop against the local memory dispatcher. The backend never loads extensions
 * or sessions, never reads private parent agent state, and never dispatches a
 * tool outside the memory allowlist.
 *
 * The caller supplies the captured context, physical model, an injected
 * `ModelRuntime.streamSimple`-shaped request function, stream options, and the
 * isolated memory dispatcher. The caller also owns the abort signal; the
 * backend never forwards foreground stream callbacks. Every response is
 * recorded (including failed/partial ones) and reported through `onRequest`
 * before it can affect adoption.
 */

import {
  type Api,
  type AssistantMessage,
  type Context,
  isRetryableAssistantError,
  type JsonValue,
  type Message,
  type Model,
  type ModelsSimpleStreamOptions,
  type StopReason,
  type ToolResultMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import type { LiveExtractionCacheComparison, LiveExtractionMetrics } from "./display-types";
import type { LivePrompt } from "./prompt";
import { CODEMODE_SCRIPT_TOOL, executeMemoryScript } from "./script-run";
import type { LiveMemoryToolsDispatcher, LiveToolTextResult } from "./tools";
import type { LiveToolResult } from "./types";
import type { LiveWireDebug } from "./wire";

/** Provider requests allowed for one extraction block unless overridden. */
export const LIVE_MAX_REQUESTS = 64;

/** Corrective reminders allowed after a natural stop before failing. */
export const LIVE_MAX_CORRECTIVE_REMINDERS = 2;

/** Total rounds without a usable memory-tool call tolerated before aborting. */
export const LIVE_MAX_UNPRODUCTIVE_ROUNDS = 3;

/** Transient provider-error retries allowed for one extraction block. */
export const LIVE_MAX_PROVIDER_RETRIES = 2;

/** Base delay for provider-error backoff; doubles per retry and is capped. */
const LIVE_PROVIDER_RETRY_BASE_DELAY_MS = 500;
const LIVE_PROVIDER_RETRY_MAX_DELAY_MS = 4000;

/** Only these tool names may execute; inherited/unknown calls are rejected. */
export const LIVE_ALLOWED_MEMORY_TOOLS = [
  "hindsight_find_memories",
  "hindsight_read_memories",
  "hindsight_upsert_memories",
  "hindsight_remove_memories",
  "hindsight_finalize_turn",
] as const;

/** Tools the loop may dispatch: the memory allowlist plus the script executor. */
const ALLOWED_TOOL_SET: ReadonlySet<string> = new Set<string>([
  ...LIVE_ALLOWED_MEMORY_TOOLS,
  CODEMODE_SCRIPT_TOOL,
]);

/** Structural stream surface the loop awaits; satisfied by `streamSimple`. */
export interface LiveRequestStream {
  result(): Promise<AssistantMessage>;
  /**
   * Event surface of `AssistantMessageEventStream`, when the source provides
   * one. The loop consumes it to time the decode window; structural sources
   * that only implement `result()` skip that measurement.
   */
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}

/** Injected typed request function, typically `modelRuntime.streamSimple`. */
export interface LiveRequestFunction {
  (model: Model<Api>, context: Context, options: ModelsSimpleStreamOptions): LiveRequestStream;
  /**
   * Facts about the body of the most recently sent request, when the caller can
   * observe the final payload. Requests are serial, so the loop reads this
   * right after the response settles.
   */
  wireDebug?: () => LiveWireDebug | undefined;
}

/** Provider options safe to forward; foreground callbacks/signals are excluded. */
export type LiveStreamOptions = Omit<
  ModelsSimpleStreamOptions,
  "signal" | "onPayload" | "onResponse" | "transformHeaders"
>;

/** Normalized provider usage for one request; cost is the SDK total estimate. */
export interface LiveRequestUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  reasoning?: number;
  cacheWrite1h?: number;
}

/** One model-requested tool call, normalized for accounting. */
export interface LiveToolCallOutput {
  id: string;
  name: string;
  arguments: unknown;
}

/** Normalized assistant output captured before adoption. */
export interface LiveAssistantOutput {
  text: string;
  toolCalls: LiveToolCallOutput[];
}

/** One dispatched tool call result, including rejected calls. */
export interface LiveToolCallResult {
  tool_call_id: string;
  name: string;
  ok: boolean;
  content: unknown;
  details?: unknown;
}

/** Accounting and metadata for one provider request in the loop. */
export interface LiveRequestRecord {
  /** 1-based request sequence within the block. */
  request_seq: number;
  durationMs: number;
  /** Request dispatch -> first streamed content token, when events were seen. */
  ttftMs?: number;
  /** First streamed content token -> response end, when events were seen. */
  decodeMs?: number;
  stopReason?: StopReason;
  errorMessage?: string;
  output: LiveAssistantOutput;
  /** Provider usage; `undefined` means unknown, never an inferred zero. */
  usage?: LiveRequestUsage;
  /** Whether usage was provider-reported (a known zero counts as reported). */
  usageReported: boolean;
  /** Outgoing-body facts for prompt-cache diagnosis; absent when unobserved. */
  cacheDebug?: LiveWireDebug;
  cacheComparison?: LiveExtractionCacheComparison;
  /** Tool results produced for this response's calls, including rejections. */
  toolResults?: LiveToolCallResult[];
  /** Full normalized assistant response, retained for the caller. */
  response?: AssistantMessage;
}

/** Successful bounded loop result; adoption only happens after finalization. */
export interface LiveLoopResult {
  result: LiveToolResult;
  records: LiveRequestRecord[];
  requests: number;
  durationMs: number;
  finalized: true;
}

export type LiveLoopErrorKind =
  | "invalid-input"
  | "aborted"
  | "guard"
  | "provider"
  | "limit"
  | "protocol";

/** Typed loop failure retaining every request record for accounting. */
export class LiveLoopError extends Error {
  readonly kind: LiveLoopErrorKind;
  readonly records: readonly LiveRequestRecord[];
  readonly requests: number;
  readonly finalized: boolean;
  /** Validated result when finalization succeeded but adoption was blocked. */
  readonly result?: LiveToolResult;
  /** How the request preserved the wire prefix; kept for failure accounting. */
  readonly prefixReuse?: LiveExtractionMetrics["prefixReuse"];

  constructor(
    kind: LiveLoopErrorKind,
    message: string,
    options: {
      records: readonly LiveRequestRecord[];
      requests: number;
      finalized?: boolean;
      result?: LiveToolResult;
      prefixReuse?: LiveExtractionMetrics["prefixReuse"];
      cause?: unknown;
    }
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LiveLoopError";
    this.kind = kind;
    this.records = options.records;
    this.requests = options.requests;
    this.finalized = options.finalized ?? false;
    if (options.result !== undefined) this.result = options.result;
    if (options.prefixReuse !== undefined) this.prefixReuse = options.prefixReuse;
  }
}

export interface LiveExtractionLoopOptions {
  /** Captured provider-bound context; cloned before the suffix is appended. */
  context: Context;
  /** Physical model for the extraction requests. */
  model: Model<Api>;
  /** Injected request function, typically `modelRuntime.streamSimple.bind(...)`. */
  request: LiveRequestFunction;
  /** Isolated local memory dispatcher; only its allowlisted tools execute. */
  tools: LiveMemoryToolsDispatcher;
  /** Rendered initial and corrective extraction suffixes. */
  prompt: LivePrompt;
  /** Safe provider options; foreground callbacks and foreign signals are ignored. */
  streamOptions?: LiveStreamOptions;
  /** Parent-owned abort signal; the backend never substitutes another. */
  signal?: AbortSignal;
  /** Rechecked before every request and before final adoption. */
  guard?: () => void | Promise<void>;
  /** Called with each request record before it can affect adoption. */
  onRequest?: (record: LiveRequestRecord) => void;
  /** How the request preserved the wire prefix; carried onto failure records. */
  prefixReuse?: LiveExtractionMetrics["prefixReuse"];
  /** Maximum provider requests for one block; defaults to {@link LIVE_MAX_REQUESTS}. */
  maxRequests?: number;
  /** Maximum corrective reminders; defaults to {@link LIVE_MAX_CORRECTIVE_REMINDERS}. */
  maxCorrectiveReminders?: number;
  /** Transient provider-error retries for the whole block; defaults to {@link LIVE_MAX_PROVIDER_RETRIES}. */
  maxProviderRetries?: number;
  /** Base backoff delay for provider retries; tests pass `0`. */
  providerRetryBaseDelayMs?: number;
  /** Clock injection for deterministic timestamps; defaults to `Date.now`. */
  now?: () => number;
}

/* ------------------------------------------------------------------ */
/* pure helpers                                                        */
/* ------------------------------------------------------------------ */

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a thrown request error is worth retrying. Mirrors the pinned SDK
 * policy: an explicit `x-should-retry` header wins, then the HTTP status —
 * 408/409/429/5xx are transient and a status-less error (transport) is too.
 * A permanent 4xx such as a 401 must never be resent.
 */
function isRetryableRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as { status?: unknown; headers?: unknown };
  if (candidate.headers instanceof Headers) {
    const shouldRetry = candidate.headers.get("x-should-retry");
    if (shouldRetry === "true") return true;
    if (shouldRetry === "false") return false;
  }
  if (candidate.status === undefined) return true;
  if (typeof candidate.status !== "number") return false;
  const status = candidate.status;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** Prompt tokens Pi bills for a request, mirroring cache-canary's formula. */
function promptTokensOf(usage: Pick<Usage, "input" | "cacheRead" | "cacheWrite">): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function hasCacheActivity(usage: Pick<Usage, "cacheRead" | "cacheWrite">): boolean {
  return usage.cacheRead + usage.cacheWrite > 0;
}

/**
 * Whether a context message was produced by the same physical model. Pi keys
 * a message's model either as the bare id or as `provider/id`.
 */
function samePhysicalModel(
  message: { provider?: unknown; model?: unknown },
  model: Pick<Model<Api>, "provider" | "id">
): boolean {
  const composite = `${model.provider}/${model.id}`;
  const id = typeof message.model === "string" ? message.model : undefined;
  if (id !== model.id && id !== composite) return false;
  return message.provider === model.provider || id === composite;
}

/**
 * Whether a failed response carries any usage evidence. Providers commonly
 * default every field to zero on a failed response; that is not evidence of a
 * free request, so all-zero failed usage is reported as unknown.
 */
function hasUsageEvidence(usage: Usage): boolean {
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    (usage.cacheWrite1h ?? 0) > 0 ||
    (usage.reasoning ?? 0) > 0 ||
    usage.totalTokens > 0 ||
    usage.cost.input > 0 ||
    usage.cost.output > 0 ||
    usage.cost.cacheRead > 0 ||
    usage.cost.cacheWrite > 0 ||
    usage.cost.total > 0
  );
}

function normalizeUsage(usage: Usage): LiveRequestUsage {
  const normalized: LiveRequestUsage = {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost: usage.cost.total,
  };
  if (usage.reasoning !== undefined) normalized.reasoning = usage.reasoning;
  if (usage.cacheWrite1h !== undefined) normalized.cacheWrite1h = usage.cacheWrite1h;
  return normalized;
}

function normalizeAssistantOutput(response: AssistantMessage): LiveAssistantOutput {
  let text = "";
  const toolCalls: LiveToolCallOutput[] = [];
  for (const block of response.content) {
    if (block.type === "text") {
      text += block.text;
    } else if (block.type === "toolCall") {
      toolCalls.push({ id: block.id, name: block.name, arguments: block.arguments });
    }
  }
  return { text, toolCalls };
}

/** Execution-ordered operation counter; unaffected by the bounded audit window. */
function lastAuditSeq(tools: LiveMemoryToolsDispatcher): number {
  const audit = tools.audit();
  return audit.length === 0 ? 0 : (audit[audit.length - 1]?.seq ?? 0);
}

function toolCallsOf(response: AssistantMessage): LiveToolCallOutput[] {
  const calls: LiveToolCallOutput[] = [];
  for (const block of response.content) {
    if (block.type === "toolCall") {
      calls.push({ id: block.id, name: block.name, arguments: block.arguments });
    }
  }
  return calls;
}

/**
 * Pure prompt-cache comparison against the previous same-physical-model main
 * request. Returns `undefined` (unknown) without a comparable baseline or when
 * the provider reports no cache activity on either side, so a bare `cacheRead`
 * can never fabricate a full hit.
 */
export function measureLiveCacheReuse(
  context: Context,
  model: Pick<Model<Api>, "provider" | "id">,
  response: AssistantMessage
): LiveExtractionCacheComparison | undefined {
  let baseline: { promptTokens: number; reportedCache: boolean } | undefined;
  for (const message of context.messages) {
    if (message.role !== "assistant") continue;
    if (!samePhysicalModel(message, model)) continue;
    const promptTokens = message.usage ? promptTokensOf(message.usage) : 0;
    if (promptTokens <= 0) continue;
    baseline = {
      promptTokens,
      reportedCache:
        (baseline?.reportedCache ?? false) ||
        hasCacheActivity(message.usage as Pick<Usage, "cacheRead" | "cacheWrite">),
    };
  }
  if (!baseline) return undefined;
  const actualPrompt = promptTokensOf(response.usage);
  if (actualPrompt <= 0) return undefined;
  if (!hasCacheActivity(response.usage) && !baseline.reportedCache) return undefined;
  const reusableTokens = Math.min(baseline.promptTokens, actualPrompt);
  const missedTokens = Math.max(0, reusableTokens - response.usage.cacheRead);
  return { reusableTokens, missedTokens };
}

function cloneContext(context: Context): Context {
  const clone: Context = { messages: structuredClone(context.messages) };
  if (context.systemPrompt !== undefined) clone.systemPrompt = context.systemPrompt;
  // Tool declarations are inert for extraction; fresh wrappers keep the input
  // array immutable without risking schema/symbol loss in a deep clone.
  if (context.tools !== undefined) clone.tools = context.tools.map((tool) => ({ ...tool }));
  return clone;
}

/* ------------------------------------------------------------------ */
/* loop                                                               */
/* ------------------------------------------------------------------ */

/**
 * Bounded direct-request loop for one live-extraction block. Construction
 * validates the options; {@link run} performs the requests and returns the
 * validated result only after an explicit finalize.
 */
export class LiveExtractionLoop {
  private readonly context: Context;
  private readonly model: Model<Api>;
  private readonly request: LiveRequestFunction;
  private readonly tools: LiveMemoryToolsDispatcher;
  private readonly prompt: LivePrompt;
  private readonly streamOptions: LiveStreamOptions;
  private readonly signal?: AbortSignal;
  private readonly guard?: () => void | Promise<void>;
  private readonly onRequest?: (record: LiveRequestRecord) => void;
  private readonly maxRequests: number;
  private readonly prefixReuse: LiveExtractionMetrics["prefixReuse"];
  private readonly maxCorrectiveReminders: number;
  private readonly maxProviderRetries: number;
  private readonly providerRetryBaseDelayMs: number;
  private readonly now: () => number;
  private readonly records: LiveRequestRecord[] = [];
  private readonly startedAt: number;

  constructor(options: LiveExtractionLoopOptions) {
    this.now = options.now ?? Date.now;
    validateOptions(options);
    this.context = options.context;
    this.model = options.model;
    this.request = options.request;
    this.tools = options.tools;
    this.prompt = options.prompt;
    this.streamOptions = options.streamOptions ?? {};
    if (options.signal !== undefined) this.signal = options.signal;
    if (options.guard !== undefined) this.guard = options.guard;
    if (options.onRequest !== undefined) this.onRequest = options.onRequest;
    this.prefixReuse = options.prefixReuse;
    this.maxRequests = options.maxRequests ?? LIVE_MAX_REQUESTS;
    this.maxCorrectiveReminders = options.maxCorrectiveReminders ?? LIVE_MAX_CORRECTIVE_REMINDERS;
    this.maxProviderRetries = options.maxProviderRetries ?? LIVE_MAX_PROVIDER_RETRIES;
    this.providerRetryBaseDelayMs =
      options.providerRetryBaseDelayMs ?? LIVE_PROVIDER_RETRY_BASE_DELAY_MS;
    this.startedAt = this.now();
  }

  async run(): Promise<LiveLoopResult> {
    let working: Context;
    try {
      working = cloneContext(this.context);
    } catch (error) {
      throw this.fail("invalid-input", `captured context is not cloneable: ${errorText(error)}`, {
        cause: error,
      });
    }
    // Append the extraction suffix exactly once; the captured prefix stays
    // immutable because every later message is appended to the clone.
    working.messages.push(this.userMessage(this.prompt.main));

    let requestSeq = 0;
    let corrective = 0;
    let providerRetries = 0;
    let unproductiveRounds = 0;

    while (true) {
      if (requestSeq >= this.maxRequests) {
        // A pause or abort that arrived with the last response wins over the
        // limit: the block is requeued (never failed) on a graceful pause.
        await this.recheck();
        throw this.fail(
          "limit",
          `live extraction exceeded ${this.maxRequests} provider requests without finalizing`
        );
      }
      await this.recheck();
      requestSeq += 1;
      let response: AssistantMessage;
      try {
        response = await this.performRequest(requestSeq, working);
      } catch (error) {
        // Only transient provider failures retry with backoff; an aborted
        // signal, a permanent provider error (e.g. 401), or any non-provider
        // failure is final. Every retry is already recorded. The retry budget
        // spans the whole block, not each request.
        if (
          error instanceof LiveLoopError &&
          error.kind === "provider" &&
          isRetryableRequestError(error.cause) &&
          providerRetries < this.maxProviderRetries &&
          requestSeq < this.maxRequests
        ) {
          providerRetries += 1;
          await this.retryBackoff(providerRetries);
          continue;
        }
        // Surface a pause/abort that arrived during the failed request instead
        // of failing the block on the provider error.
        await this.recheck();
        throw error;
      }

      if (response.stopReason === "aborted") {
        throw this.fail("aborted", "live extraction response was aborted");
      }
      if (response.stopReason === "error") {
        // Reuse the SDK classifier so only transient failures are retried; a
        // permanent auth/quota error fails on its first response.
        if (
          isRetryableAssistantError(response) &&
          providerRetries < this.maxProviderRetries &&
          requestSeq < this.maxRequests
        ) {
          providerRetries += 1;
          await this.retryBackoff(providerRetries);
          continue;
        }
        // A graceful pause that arrived with this response is reported as a
        // pause, so the block is requeued rather than failed.
        await this.recheck();
        throw this.fail(
          "provider",
          `live extraction response failed: ${response.errorMessage ?? "error"}`
        );
      }
      if (response.stopReason === "length") {
        await this.recheck();
        throw this.fail("provider", "live extraction response was truncated");
      }
      if (response.stopReason === "pending" || response.stopReason === "deferred") {
        await this.recheck();
        throw this.fail(
          "provider",
          `live extraction response was not final (${response.stopReason})`
        );
      }

      // Preserve the complete assistant response before adopting anything.
      working.messages.push(response);

      const calls = toolCallsOf(response);
      // A round with no tool calls or only unavailable-tool calls makes no
      // progress; the norm is zero such rounds and three total end the run.
      // A script that executes no memory operation is the same kind of waste.
      const knownCalls = calls.filter((call) => ALLOWED_TOOL_SET.has(call.name));
      const auditBefore = lastAuditSeq(this.tools);
      if (knownCalls.length === 0) {
        unproductiveRounds += 1;
        if (unproductiveRounds >= LIVE_MAX_UNPRODUCTIVE_ROUNDS) {
          throw this.fail(
            "protocol",
            `live extraction had ${unproductiveRounds} rounds without a usable ` +
              "memory-tool call (no tool calls or only unavailable tools)"
          );
        }
      }
      if (calls.length === 0) {
        if (corrective >= this.maxCorrectiveReminders) {
          throw this.fail(
            "protocol",
            "live extraction stopped without finalizing after bounded corrective reminders"
          );
        }
        corrective += 1;
        working.messages.push(this.userMessage(this.prompt.reprompt));
        continue;
      }

      // One response's failure ledger spans native calls and every script of
      // that response: the model cannot see a sibling call's result, so a
      // batched finalize after a failed operation would close the turn blind.
      // Only a failed known read-only call is safe to ignore; an unknown (e.g.
      // misspelled) name may have been intended as a mutation. The domain owns
      // the ledger and rejects a finalize it blocks.
      this.tools.beginResponse();
      for (const call of calls) {
        const toolResult = await this.dispatchTool(call);
        const record = this.records[this.records.length - 1];
        if (record) {
          record.toolResults ??= [];
          record.toolResults.push({
            tool_call_id: call.id,
            name: call.name,
            ok: toolResult.details.ok === true,
            content: toolResult.content,
            ...(toolResult.details !== undefined ? { details: toolResult.details } : {}),
          });
        }
        working.messages.push(this.toolResultMessage(call, toolResult));
        // After finalization no further mutation or request is allowed.
        if (this.tools.finalized) break;
      }
      // A script is one provider call, but a script that touched no memory made
      // no more progress than an unavailable-tool call. Zero-memory scripts are
      // allowed (they may just be inspecting) and waste the round.
      const executedOps = lastAuditSeq(this.tools) - auditBefore;
      const ranScript = knownCalls.some((call) => call.name === CODEMODE_SCRIPT_TOOL);
      if (ranScript && !this.tools.finalized && executedOps === 0) {
        unproductiveRounds += 1;
        if (unproductiveRounds >= LIVE_MAX_UNPRODUCTIVE_ROUNDS) {
          throw this.fail(
            "protocol",
            `live extraction had ${unproductiveRounds} rounds without a usable memory ` +
              "operation (no tool calls, only unavailable tools, or scripts that executed nothing)"
          );
        }
      }

      if (this.tools.finalized) {
        // Recheck the guard/cancellation before adopting the finalized result.
        await this.recheck();
        return this.adopt(requestSeq);
      }
    }
  }

  private async performRequest(seq: number, working: Context): Promise<AssistantMessage> {
    const started = this.now();
    let response: AssistantMessage;
    let firstTokenAt: number | undefined;
    try {
      const stream = this.request(this.model, working, this.buildStreamOptions());
      // Consume the event surface when there is one so the decode window (first
      // content token -> end) is measurable pi-perf style.
      const events = stream[Symbol.asyncIterator]?.();
      if (events) {
        for (let next = await events.next(); next.done !== true; next = await events.next()) {
          const type = (next.value as { type?: unknown }).type;
          if (
            firstTokenAt === undefined &&
            typeof type === "string" &&
            type !== "start" &&
            type !== "done" &&
            type !== "error"
          ) {
            firstTokenAt = this.now();
          }
        }
      }
      response = await stream.result();
    } catch (error) {
      const durationMs = this.now() - started;
      this.recordFailure(seq, durationMs, error, this.request.wireDebug?.());
      if (this.signal?.aborted) {
        throw this.fail("aborted", "live extraction was aborted", { cause: error });
      }
      throw this.fail("provider", `live extraction request ${seq} failed: ${errorText(error)}`, {
        cause: error,
      });
    }
    const ended = this.now();
    this.recordResponse(
      seq,
      response,
      ended - started,
      working,
      firstTokenAt === undefined ? undefined : ended - firstTokenAt,
      firstTokenAt === undefined ? undefined : firstTokenAt - started,
      this.request.wireDebug?.()
    );
    return response;
  }

  private recordResponse(
    seq: number,
    response: AssistantMessage,
    durationMs: number,
    working: Context,
    decodeMs?: number,
    ttftMs?: number,
    wire?: LiveWireDebug
  ): void {
    const failed = response.stopReason === "error" || response.stopReason === "aborted";
    const usage =
      failed && !hasUsageEvidence(response.usage) ? undefined : normalizeUsage(response.usage);
    const record: LiveRequestRecord = {
      request_seq: seq,
      durationMs,
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(decodeMs !== undefined ? { decodeMs } : {}),
      stopReason: response.stopReason,
      output: normalizeAssistantOutput(response),
      usageReported: usage !== undefined,
      response,
    };
    if (response.errorMessage !== undefined) record.errorMessage = response.errorMessage;
    if (usage !== undefined) record.usage = usage;
    if (wire !== undefined) record.cacheDebug = wire;
    const comparison = measureLiveCacheReuse(working, this.model, response);
    if (comparison) record.cacheComparison = comparison;
    this.records.push(record);
    this.onRequest?.(record);
  }

  private recordFailure(
    seq: number,
    durationMs: number,
    error: unknown,
    wire?: LiveWireDebug
  ): void {
    const record: LiveRequestRecord = {
      request_seq: seq,
      durationMs,
      output: { text: "", toolCalls: [] },
      usageReported: false,
      errorMessage: errorText(error),
      ...(wire !== undefined ? { cacheDebug: wire } : {}),
    };
    this.records.push(record);
    this.onRequest?.(record);
  }

  /** Bounded exponential backoff before a provider-error retry. */
  private async retryBackoff(attempt: number): Promise<void> {
    const delay = Math.min(
      this.providerRetryBaseDelayMs * 2 ** (attempt - 1),
      LIVE_PROVIDER_RETRY_MAX_DELAY_MS
    );
    if (delay <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }

  private async recheck(): Promise<void> {
    if (this.signal?.aborted) {
      throw this.fail("aborted", "live extraction was aborted");
    }
    if (this.guard) {
      try {
        await this.guard();
      } catch (error) {
        throw this.fail("guard", `live extraction guard failed: ${errorText(error)}`, {
          cause: error,
        });
      }
    }
  }

  private async dispatchTool(call: LiveToolCallOutput): Promise<LiveToolTextResult> {
    if (!ALLOWED_TOOL_SET.has(call.name)) {
      // An unknown (e.g. misspelled) name may have been intended as a mutation,
      // and the model cannot see a sibling's result, so it poisons this
      // response's ledger like a failed mutation would.
      this.tools.noteResponseFailure();
      return {
        content: [
          {
            type: "text",
            text:
              `Error (${call.name}): ${call.name} is not available in this request and ` +
              "never will be — every such call fails and only wastes the turn. This is " +
              "memory extraction: call ONLY the Hindsight memory tools by name " +
              "(hindsight_find_memories, hindsight_read_memories, hindsight_upsert_memories, " +
              "hindsight_remove_memories, hindsight_finalize_turn) or batch them in a " +
              "`codemode` script",
          },
        ],
        details: { ok: false, tool: call.name, error: "not available" },
      };
    }
    if (call.name === CODEMODE_SCRIPT_TOOL) {
      try {
        const outcome = await executeMemoryScript({
          toolCallId: call.id,
          args: call.arguments,
          tools: this.tools,
          ...(this.signal ? { signal: this.signal } : {}),
        });
        return outcome.result;
      } catch (error) {
        // The host codemode executor is unavailable or changed shape: fail the
        // block loudly instead of silently running a weaker private pipeline.
        throw this.fail("protocol", `live extraction codemode route failed: ${errorText(error)}`, {
          cause: error,
        });
      }
    }
    return this.tools.execute(call.name, call.arguments);
  }

  private toolResultMessage(
    call: LiveToolCallOutput,
    result: LiveToolTextResult
  ): ToolResultMessage {
    return {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: result.content,
      details: result.details as unknown as JsonValue,
      isError: result.details.ok !== true,
      timestamp: this.now(),
    };
  }

  private userMessage(text: string): Message {
    return { role: "user", content: [{ type: "text", text }], timestamp: this.now() };
  }

  private buildStreamOptions(): ModelsSimpleStreamOptions {
    const options = { ...this.streamOptions } as Record<string, unknown>;
    // Foreground/source callbacks and any foreign signal must never be forwarded.
    delete options.onPayload;
    delete options.onResponse;
    delete options.transformHeaders;
    delete options.signal;
    if (this.signal) options.signal = this.signal;
    return options as ModelsSimpleStreamOptions;
  }

  private adopt(requests: number): LiveLoopResult {
    const result = this.tools.getResult();
    if (!result) {
      throw this.fail("protocol", "live extraction finalized without a validated result");
    }
    return {
      result,
      records: [...this.records],
      requests,
      durationMs: this.now() - this.startedAt,
      finalized: true,
    };
  }

  private fail(
    kind: LiveLoopErrorKind,
    message: string,
    options: { cause?: unknown } = {}
  ): LiveLoopError {
    const finalized = this.tools.finalized;
    const result = finalized ? this.tools.getResult() : undefined;
    return new LiveLoopError(kind, message, {
      records: [...this.records],
      requests: this.records.length,
      finalized,
      ...(result !== undefined ? { result } : {}),
      ...(this.prefixReuse !== undefined ? { prefixReuse: this.prefixReuse } : {}),
      ...options,
    });
  }
}

function validateOptions(options: LiveExtractionLoopOptions): void {
  if (!Array.isArray(options.context.messages)) {
    throw new LiveLoopError("invalid-input", "captured context must have a messages array", {
      records: [],
      requests: 0,
    });
  }
  if (options.prompt.main.trim().length === 0) {
    throw new LiveLoopError("invalid-input", "extraction main prompt must be non-empty", {
      records: [],
      requests: 0,
    });
  }
  if (options.prompt.reprompt.trim().length === 0) {
    throw new LiveLoopError("invalid-input", "extraction corrective prompt must be non-empty", {
      records: [],
      requests: 0,
    });
  }
  const provided = new Set(options.tools.tools.map((tool) => tool.name));
  for (const name of LIVE_ALLOWED_MEMORY_TOOLS) {
    if (!provided.has(name)) {
      throw new LiveLoopError(
        "invalid-input",
        `memory dispatcher is missing required tool "${name}"`,
        { records: [], requests: 0 }
      );
    }
  }
  const maxRequests = options.maxRequests ?? LIVE_MAX_REQUESTS;
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) {
    throw new LiveLoopError("invalid-input", "maxRequests must be a positive safe integer", {
      records: [],
      requests: 0,
    });
  }
  const maxCorrective = options.maxCorrectiveReminders ?? LIVE_MAX_CORRECTIVE_REMINDERS;
  if (!Number.isSafeInteger(maxCorrective) || maxCorrective < 0) {
    throw new LiveLoopError(
      "invalid-input",
      "maxCorrectiveReminders must be a non-negative safe integer",
      { records: [], requests: 0 }
    );
  }
  const maxProviderRetries = options.maxProviderRetries ?? LIVE_MAX_PROVIDER_RETRIES;
  if (!Number.isSafeInteger(maxProviderRetries) || maxProviderRetries < 0) {
    throw new LiveLoopError(
      "invalid-input",
      "maxProviderRetries must be a non-negative safe integer",
      { records: [], requests: 0 }
    );
  }
  const baseDelay = options.providerRetryBaseDelayMs ?? LIVE_PROVIDER_RETRY_BASE_DELAY_MS;
  if (typeof baseDelay !== "number" || !Number.isFinite(baseDelay) || baseDelay < 0) {
    throw new LiveLoopError(
      "invalid-input",
      "providerRetryBaseDelayMs must be a non-negative finite number",
      { records: [], requests: 0 }
    );
  }
}

/** Convenience wrapper for a single bounded loop run. */
export function runLiveExtraction(options: LiveExtractionLoopOptions): Promise<LiveLoopResult> {
  return new LiveExtractionLoop(options).run();
}
