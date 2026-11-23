/**
 * Live-extraction prepared-body replay.
 *
 * A live extraction request may replay the immutable FINAL MAIN provider body
 * captured after every request hook (late replacements, retired media, injected
 * context) instead of reconstructing the prefix from the source session. The
 * captured body is never re-serialized and its provider/system/media/tools
 * fields are preserved; only an explicitly serialized minimal tail is appended.
 *
 * The tail is built by the SDK from a minimal `Context` containing the settled
 * run's final assistant, the anchored memory-tool/policy system delta, and the
 * extraction instruction plus every later tool round. Because the auxiliary
 * context is minimal, the SDK's serialized tail is appended whole: there is no
 * fixed last-N slice and no assumption about how many source messages the
 * original request contained. The captured body itself is the anchor.
 *
 * Replay is only attempted when the provider can anchor appended declarations at
 * the tail (`supportsMidConvo*`), the physical model matches, and the payload is
 * a known `messages`/`input` shape. Anything else is reported before any request
 * is sent so the caller can use the existing reconstruction pipeline instead.
 * Pure helpers only: no I/O, no model calls, no host mutation.
 */

import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { LiveBlockDescriptor } from "./descriptor";
import { appendMemoryToolDeclarations, detectToolAdditionCapability } from "./prefix";
import type { LivePreparedModel, LivePreparedPrefixSnapshot } from "./prepared-capture";
import type { LiveToolSchemaInfo } from "./tools";

/** Provider body key a prepared snapshot can replay. */
export type LivePreparedPayloadKind = "messages" | "input";

/** A validated, ready-to-use replay plan for one prepared snapshot. */
export interface LivePreparedReplayPlan {
  kind: LivePreparedPayloadKind;
  model: LivePreparedModel;
  snapshot: LivePreparedPrefixSnapshot;
}

/** Replay is possible for this snapshot and model. */
export interface LivePreparedReplayAvailable {
  ok: true;
  plan: LivePreparedReplayPlan;
}

/** Replay must fall back to the existing pipeline; the reason is content-free. */
export interface LivePreparedReplayUnavailable {
  ok: false;
  reason: string;
}

export type LivePreparedReplayDecision =
  | LivePreparedReplayAvailable
  | LivePreparedReplayUnavailable;

/**
 * Explicit generation controls an extraction request may intentionally set.
 * Only these overlay the copied foreground body; everything else is preserved.
 */
export type LivePreparedRequestedOptions = Pick<
  ModelsSimpleStreamOptions,
  "maxTokens" | "temperature" | "reasoning" | "thinkingBudgets" | "samplingParams" | "toolChoice"
>;

/**
 * Provider payload keys that are generation controls, grouped by the SDK option
 * that authorizes the overlay. Values always come from the SDK-serialized tail;
 * this table only decides which keys may be replaced.
 *
 * Read from the actual SDK serializers: `max_tokens`/`max_completion_tokens`
 * (openai-completions) and `max_output_tokens` (openai-responses);
 * `temperature`/`temp`; `reasoning_effort` (OpenAI-style), `reasoning`
 * (openrouter/responses), `thinking` (anthropic/zai/deepseek), `enable_thinking`
 * (qwen), `chat_template_kwargs`/`chat_template_args` (qwen/baseten), and
 * `thinking_token_budget`.
 */
const MAX_TOKEN_KEYS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;
const TEMPERATURE_KEYS = ["temperature", "temp"] as const;
const REASONING_KEYS = [
  "reasoning_effort",
  "reasoning",
  "thinking",
  "enable_thinking",
  "chat_template_kwargs",
  "chat_template_args",
  "thinking_token_budget",
] as const;
/**
 * Actual SDK sampling keys (snake_case). `SamplingParams` is a free-form record
 * merged last by the SDK, so an allowlist is required: model/tools/system/
 * messages/input/provider/metadata/cache fields must stay immutable even when a
 * malformed `samplingParams` names them.
 */
const SAMPLING_KEYS = [
  "temperature",
  "top_p",
  "top_k",
  "min_p",
  "repetition_penalty",
  "frequency_penalty",
  "presence_penalty",
  "seed",
  "logit_bias",
] as const;

function overlayKey(
  body: Record<string, unknown>,
  tail: Record<string, unknown>,
  key: string,
  changed: string[]
): void {
  if (!(key in tail)) return;
  if (JSON.stringify(body[key]) === JSON.stringify(tail[key])) return;
  body[key] = structuredClone(tail[key]);
  changed.push(key);
}

/**
 * Overlay only the generation controls the extraction explicitly requested,
 * taking their provider-serialized values from the tail. A field the SDK added
 * by default is never copied, and the foreground body's fields are preserved
 * when the option was not requested. Only serialized choices that still allow
 * tools (auto/required/any strings or provider object forms) are copied; a
 * forced/none choice is dropped so it cannot disable the memory tools.
 */
function overlayGenerationControls(
  body: Record<string, unknown>,
  tail: Record<string, unknown>,
  requested: LivePreparedRequestedOptions | undefined,
  onOverrides: ((keys: readonly string[]) => void) | undefined
): void {
  const foregroundChoice = body.tool_choice ?? body.toolChoice;
  delete body.tool_choice;
  delete body.toolChoice;
  if (!requested) {
    return;
  }
  const changed: string[] = [];
  if (requested.maxTokens !== undefined) {
    for (const key of MAX_TOKEN_KEYS) overlayKey(body, tail, key, changed);
  }
  if (requested.temperature !== undefined) {
    for (const key of TEMPERATURE_KEYS) overlayKey(body, tail, key, changed);
  }
  if (requested.reasoning !== undefined || requested.thinkingBudgets !== undefined) {
    for (const key of REASONING_KEYS) overlayKey(body, tail, key, changed);
  }
  if (requested.samplingParams) {
    // Allowlist only: a free-form sampling record must never overwrite an
    // immutable prefix/provider field such as `tools`, `messages`, or `model`.
    for (const key of SAMPLING_KEYS) {
      if (key in requested.samplingParams) overlayKey(body, tail, key, changed);
    }
  }
  const choice = requested.toolChoice as string | undefined;
  if (
    (choice === "auto" || choice === "required") &&
    "tool_choice" in tail &&
    isSafeSerializedToolChoice(tail.tool_choice)
  ) {
    body.tool_choice = structuredClone(tail.tool_choice);
    if (JSON.stringify(foregroundChoice) !== JSON.stringify(body.tool_choice)) {
      changed.push("tool_choice");
    }
  }
  if (changed.length > 0) onOverrides?.(changed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether a serialized tool choice still allows the model to call tools.
 * Accepts auto/required/any strings and the provider object forms (`{type:"auto"}`,
 * `{type:"any"}`); a `none` string or forced-tool object is unsafe.
 */
function isSafeSerializedToolChoice(value: unknown): boolean {
  const safe = (choice: unknown): boolean =>
    typeof choice === "string" && ["auto", "required", "any"].includes(choice.toLowerCase());
  if (typeof value === "string") return safe(value);
  if (isRecord(value)) return safe(value.type);
  return false;
}

/** Provider body key the snapshot replays, or undefined for an unknown shape. */
export function preparedPayloadKind(payload: unknown): LivePreparedPayloadKind | undefined {
  if (!isRecord(payload)) return undefined;
  if (Array.isArray(payload.messages)) return "messages";
  if (Array.isArray(payload.input)) return "input";
  return undefined;
}

/** Physical identity match: provider, id, and api must all agree. */
export function samePreparedModel(left: LivePreparedModel, right: LivePreparedModel): boolean {
  return left.provider === right.provider && left.id === right.id && left.api === right.api;
}

function modelSnapshotOf(model: Pick<Model<Api>, "provider" | "id" | "api">): LivePreparedModel {
  return { provider: model.provider, id: model.id, api: String(model.api ?? "") };
}

function isFinalAssistant(value: unknown): value is AssistantMessage {
  return isRecord(value) && value.role === "assistant" && Array.isArray(value.content);
}

/**
 * Decide whether a prepared snapshot may replace source reconstruction. All
 * checks are structural and content-free; a rejection means the caller must use
 * the existing pipeline without sending an extra paid request.
 */
export function planLivePreparedReplay(
  snapshot: LivePreparedPrefixSnapshot,
  model: Pick<Model<Api>, "provider" | "id" | "api" | "compat">
): LivePreparedReplayDecision {
  if (snapshot.version !== 1) {
    return { ok: false, reason: "prepared snapshot version mismatch" };
  }
  if (!samePreparedModel(snapshot.model, modelSnapshotOf(model))) {
    return { ok: false, reason: "prepared snapshot physical model mismatch" };
  }
  const kind = preparedPayloadKind(snapshot.payload);
  if (!kind) {
    return { ok: false, reason: "unsupported prepared provider payload" };
  }
  if (!isFinalAssistant(snapshot.finalAssistant)) {
    return { ok: false, reason: "prepared snapshot final assistant unavailable" };
  }
  if (!detectToolAdditionCapability(model).anchoredAdditions) {
    return { ok: false, reason: "provider cannot anchor appended tool declarations" };
  }
  return { ok: true, plan: { kind, model: snapshot.model, snapshot } };
}

/**
 * Whether a warm snapshot's settled-run scope belongs to this queued block. A
 * snapshot without a matching scope is never replayed; the caller reconstructs.
 */
export function preparedSnapshotMatchesDescriptor(
  snapshot: LivePreparedPrefixSnapshot,
  descriptor: Pick<
    LiveBlockDescriptor,
    "session_id" | "start_entry_id" | "end_entry_id" | "native_entry_ids"
  >
): boolean {
  if (snapshot.sourceSessionId !== descriptor.session_id) return false;
  const scope = snapshot.scope;
  if (!scope) return false;
  if (scope.sessionId !== descriptor.session_id) return false;
  if (scope.startEntryId !== descriptor.start_entry_id) return false;
  if (scope.endEntryId !== descriptor.end_entry_id) return false;
  if (scope.nativeEntryIds.length !== descriptor.native_entry_ids.length) return false;
  // Ordering is part of the exact bound proof: the persistence validator is
  // ordered, so the warm path must be too. A set match is not sufficient.
  return scope.nativeEntryIds.every((id, index) => id === descriptor.native_entry_ids[index]);
}

/**
 * Append the SDK-serialized minimal tail to the immutable captured body. The
 * captured prefix is cloned, the whole auxiliary item list is appended (no
 * last-N slice), and provider/system/media/tools fields are preserved. The
 * captured `tool_choice` is dropped so a foreground forced/none choice cannot
 * suppress the memory tools; provider default (auto) then applies. Explicit
 * generation controls requested for the extraction are overlaid from the tail.
 */
export function replayLivePreparedBody(
  plan: LivePreparedReplayPlan,
  tail: unknown,
  requested?: LivePreparedRequestedOptions,
  onOverrides?: (keys: readonly string[]) => void
): Record<string, unknown> {
  const base = plan.snapshot.payload;
  const prefix = base[plan.kind];
  if (!Array.isArray(prefix)) {
    throw new Error("prepared replay: captured prefix is not an array");
  }
  if (!isRecord(tail)) {
    throw new Error("prepared replay: auxiliary payload is not an object");
  }
  const appended = tail[plan.kind];
  if (!Array.isArray(appended)) {
    throw new Error("prepared replay: auxiliary payload has no matching item list");
  }
  const body = structuredClone(base) as Record<string, unknown>;
  body[plan.kind] = [
    ...(body[plan.kind] as unknown[]),
    ...(structuredClone(appended) as unknown[]),
  ];
  overlayGenerationControls(body, tail, requested, onOverrides);
  return body;
}

/**
 * Build the minimal SDK context whose serialization becomes the appended tail:
 * the settled run's final assistant, then the anchored memory-tool/policy system
 * delta. The caller appends the Markdown instruction and later rounds. Only the
 * returned context is serialized; the captured prefix is never reserialized.
 */
export function buildPreparedTailContext(
  snapshot: LivePreparedPrefixSnapshot,
  tools: readonly LiveToolSchemaInfo[],
  model: Pick<Model<Api>, "api" | "compat">,
  now?: () => number
): Context {
  if (!isFinalAssistant(snapshot.finalAssistant)) {
    throw new Error("prepared replay: final assistant is unavailable");
  }
  const base: Context = { messages: [snapshot.finalAssistant] };
  return appendMemoryToolDeclarations(base, tools, {
    model,
    capability: { anchoredAdditions: true, api: String(model.api ?? "") },
    ...(now ? { now } : {}),
  }).context;
}
