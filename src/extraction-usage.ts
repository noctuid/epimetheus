/**
 * Shared extraction usage contract.
 *
 * This is the common accounting interface for extraction methods
 * (`main-agent-live`). It is pure: it never touches
 * the filesystem, calls a model, or mutates its inputs. Callers gather one
 * {@link ExtractionUsageRequest} per provider request (normalized with
 * {@link normalizeExtractionUsage}), group them into actors, and build a
 * JSON-serializable report for `usage.json`, `review.md`, and
 * `/hindsight extract-status`.
 *
 * Accounting rules:
 * - Every request is counted exactly once; duplicate updates for the same
 *   `requestId` are deduped, while distinct retry ids stay distinct.
 * - A request with no usage is `unknown`, never inferred as zero. A usage
 *   object that reports explicit zeros is `reported` and known.
 * - `input` is the SDK's uncached prompt input. The report's
 *   `totalInputTokens` adds `cacheRead` + `cacheWrite`; `cachedInputTokens` is
 *   the `cacheRead` subset, never additional.
 * - Cost is the SDK estimate. When no price/usage was available it is
 *   `undefined` (and `null` in totals), never fabricated.
 */

/** Model identity for one provider request; `api` is optional. */
export interface ExtractionUsageModel {
  provider: string;
  id: string;
  api?: string;
  /** Served model reported by the provider, when different from the request. */
  responseModel?: string;
}

/** Normalized provider usage for one request. */
export interface ExtractionUsageValue {
  /** SDK uncached prompt input tokens; the report adds cache read/write. */
  input: number;
  /** Generated output tokens. */
  output: number;
  /** Cached input tokens, included in the report’s total input. */
  cacheRead: number;
  /** Cache-write input tokens, included in the report’s total input. */
  cacheWrite: number;
  /** SDK cost estimate in USD; `undefined` when no price/usage was available. */
  cost?: number;
}

/**
 * Content-free facts about one outgoing provider request body, kept for
 * prompt-cache forensics. Never contains prompt text, header values, or a
 * conversation id.
 */
export interface ExtractionUsageWireDebug {
  /** How the request preserved the captured wire prefix. */
  prefixReuse?: "replayed-body" | "tail-delta" | "consolidated" | "shortened";
  /** sha256 (hex) of the serialized item array (`messages`/`input`/`contents`). */
  messagesSha256?: string;
  /** UTF-8 byte length of the serialized outgoing body. */
  bodyBytes?: number;
  /** Whether the allowlisted routing header was attached; its value is never kept. */
  routingHeader: boolean;
  /** Where the attached header came from; `none` when nothing was attached. */
  routingHeaderSource: "ram" | "disk" | "sidecar" | "none";
  /**
   * Whether the capture ever observed the routing header for this run. True
   * while `routingHeader` can still be false when the replay checks refuse it.
   */
  routingHeaderObserved: boolean;
  /** Capture-time gate: our `before_provider_headers` hook ran this run. */
  routingHeadersHook?: boolean;
  /** Capture-time gate: the allowlisted header was present at our handler. */
  routingHeaderAtHook?: boolean;
  /**
   * Capture-time gate: the final assembled header map carried the allowlisted
   * header at the payload stage. Independent of `routingHeaderAtHook`, so a
   * header injected by a later handler is `headerAtHook=false` /
   * `headerAtPairing=true`.
   */
  routingHeaderAtPairing?: boolean;
  /** Capture-time gate: a physical model existed at the informative hook call. */
  routingModelAtHook?: boolean;
  /** Capture-time gate: a source session id existed at the informative hook. */
  routingSessionAtHook?: boolean;
  /** Capture-time gate: the payload hook paired the observation into a capture. */
  routingPaired?: boolean;
  /** Replay gate: the capture's source session matched the replay session. */
  routingSessionMatch?: boolean;
  /** Replay gate: the capture's physical model matched the replay model. */
  routingModelMatch?: boolean;
  /** Whether the body carries a provider prompt-cache key (`prompt_cache_key`). */
  promptCacheKey: boolean;
  /** Whether the request carried a prompt-cache session id. */
  sessionId: boolean;
}

/** One SDK usage record; summary records can aggregate multiple calls. */
export interface ExtractionUsageRequest {
  /** Stable request identity; replayed duplicate updates share it. */
  requestId: string;
  /** 1-based attempt that produced the request; omitted when not recorded. */
  attempt?: number;
  model?: ExtractionUsageModel;
  /** `undefined` means unknown usage, never zero. */
  usage?: ExtractionUsageValue;
  /**
   * Whether usage counts as provider-reported (a known zero counts as
   * reported). The SDK normalizes an absent `cached_tokens` to `0`, so a
   * reported zero is never proof of a cache miss.
   */
  usageReported?: boolean;
  /** Outgoing-body facts for prompt-cache diagnosis; absent when unobserved. */
  cacheDebug?: ExtractionUsageWireDebug;
  /** Wall-clock request duration in milliseconds; omitted when unknown. */
  durationMs?: number;
  /** Request start/end timestamps (ISO 8601); omitted when unknown. */
  startedAt?: string;
  endedAt?: string;
}

/** One extractor and every request it made. */
export interface ExtractionUsageActor {
  actorId: string;
  role: "extractor";
  requests: readonly ExtractionUsageRequest[];
}

/** Aggregated request and token totals for one scope. */
export interface ExtractionUsageTotals {
  /** Deduplicated SDK usage records, including aggregated summaries. */
  requests: number;
  /** Requests carrying provider usage. */
  reported: number;
  /** Requests with no provider usage; never inferred as zero. */
  unknown: number;
  /** Summed total input tokens, or `null` when all usage is unknown. */
  totalInputTokens: number | null;
  /** Summed `cacheRead` tokens (subset of `totalInputTokens`), or `null`. */
  cachedInputTokens: number | null;
  /** Summed output tokens, or `null` when all usage is unknown. */
  outputTokens: number | null;
  /** Summed SDK cost estimate in USD, or `null` when no cost is known. */
  cost: number | null;
  /** Requests with no known cost estimate (includes requests without usage). */
  costUnknown: number;
  /** Summed request durations in milliseconds, or `null` when none recorded. */
  requestDurationMs: number | null;
  /** Elapsed wall time from earliest start to latest end, or `null`. */
  wallTimeMs: number | null;
}

/** Totals for one model used by an actor. */
export interface ExtractionUsageModelRow extends ExtractionUsageTotals {
  /** `null` when the model was not recorded. */
  model: ExtractionUsageModel | null;
}

/** One actor's deduplicated requests, totals, and per-model rows. */
export interface ExtractionUsageActorReport {
  actorId: string;
  role: "extractor";
  /** Deduplicated requests retained so downstream consumers can re-derive. */
  requests: ExtractionUsageRequest[];
  totals: ExtractionUsageTotals;
  models: ExtractionUsageModelRow[];
}

/** Persisted `usage.json` report. */
export interface ExtractionUsageReport {
  version: 1;
  method: "main-agent-live";
  sessionId: string;
  extractionId: string;
  actors: ExtractionUsageActorReport[];
  /** Aggregate of every extractor actor. */
  extractorsTotal: ExtractionUsageTotals;
}

/** Inputs for {@link buildExtractionUsageReport}. */
export interface BuildExtractionUsageReportInput {
  method: "main-agent-live";
  sessionId: string;
  extractionId: string;
  actors: readonly ExtractionUsageActor[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function extractCost(value: unknown): number | undefined {
  const direct = finiteNumber(value);
  if (direct !== undefined) return direct;
  if (isRecord(value)) return finiteNumber(value.total);
  return undefined;
}

/**
 * Normalize raw SDK usage (`input`/`output`/`cacheRead`/`cacheWrite` plus
 * `cost.total`) or a live usage record (numeric `cost`) into an
 * {@link ExtractionUsageValue}. Returns `undefined` when any required token
 * bucket is missing or non-finite, so the caller counts the request as unknown
 * rather than fabricating a zero. `cost` is optional. `input` stays the SDK's
 * uncached input; {@link buildExtractionUsageReport} sums the cache buckets
 * into the report's total input.
 */
export function normalizeExtractionUsage(value: unknown): ExtractionUsageValue | undefined {
  if (!isRecord(value)) return undefined;
  const input = finiteNumber(value.input);
  const output = finiteNumber(value.output);
  const cacheRead = finiteNumber(value.cacheRead);
  const cacheWrite = finiteNumber(value.cacheWrite);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const normalized: ExtractionUsageValue = { input, output, cacheRead, cacheWrite };
  const cost = extractCost(value.cost);
  if (cost !== undefined) normalized.cost = cost;
  return normalized;
}

function totalsFor(requests: readonly ExtractionUsageRequest[]): ExtractionUsageTotals {
  let reported = 0;
  let unknown = 0;
  let input = 0;
  let cached = 0;
  let cacheWrite = 0;
  let output = 0;
  let cost = 0;
  let costKnown = 0;
  let duration = 0;
  let durationKnown = false;
  let earliest: number | undefined;
  let latest: number | undefined;
  for (const request of requests) {
    const requestDuration = finiteNumber(request.durationMs);
    if (requestDuration !== undefined) {
      duration += Math.max(0, requestDuration);
      durationKnown = true;
    }
    const started = parseTimestamp(request.startedAt);
    const ended = parseTimestamp(request.endedAt);
    if (started !== undefined) {
      earliest = earliest === undefined ? started : Math.min(earliest, started);
    }
    if (ended !== undefined) {
      latest = latest === undefined ? ended : Math.max(latest, ended);
    }
    const usage = request.usage;
    if (!usage) {
      unknown += 1;
      continue;
    }
    reported += 1;
    input += usage.input;
    cached += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
    output += usage.output;
    if (usage.cost !== undefined && Number.isFinite(usage.cost)) {
      cost += usage.cost;
      costKnown += 1;
    }
  }
  const count = requests.length;
  // No requests at all is an honest zero. Requests with no usage at all is
  // unknown, so token/cost fields stay null rather than claiming zero tokens.
  const known = reported > 0;
  const empty = count === 0;
  return {
    requests: count,
    reported,
    unknown,
    totalInputTokens: known ? input + cached + cacheWrite : empty ? 0 : null,
    cachedInputTokens: known ? cached : empty ? 0 : null,
    outputTokens: known ? output : empty ? 0 : null,
    cost: known && costKnown > 0 ? cost : empty ? 0 : null,
    costUnknown: count - costKnown,
    requestDurationMs: durationKnown ? duration : null,
    wallTimeMs:
      earliest !== undefined && latest !== undefined && latest >= earliest
        ? latest - earliest
        : null,
  };
}

function mergeUsage(
  previous: ExtractionUsageValue | undefined,
  latest: ExtractionUsageValue | undefined
): ExtractionUsageValue | undefined {
  if (!previous) return latest;
  if (!latest) return previous;
  // Latest token fields win; a known cost from the same id survives a later
  // update that omits it (never inferred from another request or model).
  const merged: ExtractionUsageValue = {
    input: latest.input,
    output: latest.output,
    cacheRead: latest.cacheRead,
    cacheWrite: latest.cacheWrite,
  };
  const cost = latest.cost ?? previous.cost;
  if (cost !== undefined) merged.cost = cost;
  return merged;
}

/** Merge complementary known metadata for one actual request id. */
function mergeRequest(
  previous: ExtractionUsageRequest,
  latest: ExtractionUsageRequest
): ExtractionUsageRequest {
  const model = latest.model ?? previous.model;
  const usage = mergeUsage(previous.usage, latest.usage);
  const merged: ExtractionUsageRequest = { requestId: previous.requestId };
  if (model) merged.model = model;
  if (usage) merged.usage = usage;
  const attempt = latest.attempt ?? previous.attempt;
  if (attempt !== undefined) merged.attempt = attempt;
  const usageReported = latest.usageReported ?? previous.usageReported;
  if (usageReported !== undefined) merged.usageReported = usageReported;
  const cacheDebug = latest.cacheDebug ?? previous.cacheDebug;
  if (cacheDebug !== undefined) merged.cacheDebug = cacheDebug;
  const durationMs = latest.durationMs ?? previous.durationMs;
  if (durationMs !== undefined) merged.durationMs = durationMs;
  const startedAt = latest.startedAt ?? previous.startedAt;
  if (startedAt !== undefined) merged.startedAt = startedAt;
  const endedAt = latest.endedAt ?? previous.endedAt;
  if (endedAt !== undefined) merged.endedAt = endedAt;
  return merged;
}

/**
 * Keep one request per id, merging complementary known metadata from replayed
 * updates. Latest explicit values win; distinct retry ids stay separate.
 */
function dedupeRequests(requests: readonly ExtractionUsageRequest[]): ExtractionUsageRequest[] {
  const byId = new Map<string, ExtractionUsageRequest>();
  for (const request of requests) {
    const existing = byId.get(request.requestId);
    byId.set(request.requestId, existing ? mergeRequest(existing, request) : request);
  }
  return [...byId.values()];
}

/** Merge duplicate actor rows for the same role and id. */
function mergeActors(actors: readonly ExtractionUsageActor[]): ExtractionUsageActor[] {
  const merged = new Map<string, ExtractionUsageActor>();
  for (const actor of actors) {
    const key = `${actor.role}\u0000${actor.actorId}`;
    const existing = merged.get(key);
    if (existing) {
      merged.set(key, {
        actorId: existing.actorId,
        role: existing.role,
        requests: [...existing.requests, ...actor.requests],
      });
    } else {
      merged.set(key, {
        actorId: actor.actorId,
        role: actor.role,
        requests: [...actor.requests],
      });
    }
  }
  return [...merged.values()];
}

function modelKey(model: ExtractionUsageModel | null): string {
  return model
    ? `${model.provider}\u0000${model.id}\u0000${model.api ?? ""}\u0000${model.responseModel ?? model.id}`
    : "";
}

/** Group an actor's requests into one row per distinct model. */
function modelRows(requests: readonly ExtractionUsageRequest[]): ExtractionUsageModelRow[] {
  const groups = new Map<
    string,
    { model: ExtractionUsageModel | null; requests: ExtractionUsageRequest[] }
  >();
  for (const request of requests) {
    const model = request.model ?? null;
    const key = modelKey(model);
    const group = groups.get(key);
    if (group) group.requests.push(request);
    else groups.set(key, { model, requests: [request] });
  }
  return [...groups.values()].map((group) => ({
    model: group.model,
    ...totalsFor(group.requests),
  }));
}

/**
 * Build a JSON-serializable extraction usage report. Pure and deterministic:
 * duplicate actors and replayed request updates are deduped, but distinct retry
 * ids are preserved.
 */
export function buildExtractionUsageReport(
  input: BuildExtractionUsageReportInput
): ExtractionUsageReport {
  const actors = mergeActors(input.actors).map((actor): ExtractionUsageActorReport => {
    const requests = dedupeRequests(actor.requests);
    return {
      actorId: actor.actorId,
      role: actor.role,
      requests,
      totals: totalsFor(requests),
      models: modelRows(requests),
    };
  });
  const extractorRequests = actors.flatMap((actor) => actor.requests);
  return {
    version: 1,
    method: input.method,
    sessionId: input.sessionId,
    extractionId: input.extractionId,
    actors,
    extractorsTotal: totalsFor(extractorRequests),
  };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal controls from untrusted labels
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g;

/** Strip terminal controls and normalize line breaks for a single-line field. */
export function sanitizeLine(value: string): string {
  return value.replace(CONTROL_CHARS, "").replace(/[\r\n\t]+/g, " ");
}

/** Escape one markdown table cell; strips terminal controls. */
function escapeCell(value: string): string {
  return sanitizeLine(value).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/`/g, "'");
}

function formatModel(model: ExtractionUsageModel | null): string {
  if (!model) return "unknown";
  let base = `${model.provider}/${model.id}`;
  if (model.responseModel && model.responseModel !== model.id) {
    base += ` (served: ${model.responseModel})`;
  }
  return model.api ? `${base} (${model.api})` : base;
}

function formatNumber(value: number | null): string {
  return value === null ? "unknown" : value.toLocaleString("en-US");
}

function formatCost(totals: ExtractionUsageTotals): string {
  if (totals.cost === null) return "unknown";
  const base = `$${totals.cost.toFixed(4)}`;
  return totals.costUnknown > 0 ? `${base} (partial)` : base;
}

function totalsCells(totals: ExtractionUsageTotals | null): string[] {
  if (!totals) return ["n/a", "n/a", "n/a", "n/a", "n/a", "n/a", "n/a"];
  return [
    String(totals.requests),
    String(totals.reported),
    String(totals.unknown),
    formatNumber(totals.totalInputTokens),
    formatNumber(totals.cachedInputTokens),
    formatNumber(totals.outputTokens),
    formatCost(totals),
  ];
}

function tableRow(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

interface RequestGroup {
  attempt: number | undefined;
  model: ExtractionUsageModel | null;
  requests: ExtractionUsageRequest[];
}

/** One row per attempt and model, so retries stay separately reviewable. */
function groupRequests(requests: readonly ExtractionUsageRequest[]): RequestGroup[] {
  const groups = new Map<string, RequestGroup>();
  for (const request of requests) {
    const attempt = typeof request.attempt === "number" ? request.attempt : undefined;
    const model = request.model ?? null;
    const key = `${attempt ?? ""}\u0000${modelKey(model)}`;
    const existing = groups.get(key);
    if (existing) existing.requests.push(request);
    else groups.set(key, { attempt, model, requests: [request] });
  }
  return [...groups.values()];
}

function formatDurationMs(value: number | null): string {
  if (value === null) return "—";
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

function timestampOf(
  requests: readonly ExtractionUsageRequest[],
  field: "startedAt" | "endedAt",
  mode: "min" | "max"
): string | undefined {
  let best: number | undefined;
  let value: string | undefined;
  for (const request of requests) {
    const raw = request[field];
    const parsed = parseTimestamp(raw);
    if (parsed === undefined) continue;
    if (best === undefined || (mode === "min" ? parsed < best : parsed > best)) {
      best = parsed;
      value = raw;
    }
  }
  return value;
}

/**
 * User-facing local wall-clock rendering of an instant, e.g.
 * `2026-06-10 21:20:41 (UTC-04:00)`. Unparseable values pass through unchanged.
 */
export function formatLocalTime(value: string | Date): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    ` (UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)})`
  );
}

/**
 * Model-facing local rendering as ISO 8601 with the UTC offset, e.g.
 * `2026-06-10T21:20:41-04:00` — the same shape temporal bounds are submitted
 * in. Sub-second precision is dropped so the source-map column stays fixed.
 */
export function formatLocalIso(value: string | Date): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function formatTimestamp(value: string | undefined): string {
  return value === undefined ? "—" : escapeCell(formatLocalTime(value));
}

function actorRows(report: ExtractionUsageReport): string[] {
  const rows: string[] = [];
  for (const actor of report.actors) {
    const label = escapeCell(actor.actorId);
    const groups = groupRequests(actor.requests);
    if (groups.length === 0) {
      rows.push(
        tableRow([
          label,
          "—",
          actor.role,
          "—",
          ...totalsCells(actor.totals),
          formatDurationMs(actor.totals.requestDurationMs),
          formatDurationMs(actor.totals.wallTimeMs),
          "—",
          "—",
        ])
      );
      continue;
    }
    for (const group of groups) {
      const totals = totalsFor(group.requests);
      rows.push(
        tableRow([
          label,
          group.attempt === undefined ? "—" : String(group.attempt),
          actor.role,
          escapeCell(formatModel(group.model)),
          ...totalsCells(totals),
          formatDurationMs(totals.requestDurationMs),
          formatDurationMs(totals.wallTimeMs),
          formatTimestamp(timestampOf(group.requests, "startedAt", "min")),
          formatTimestamp(timestampOf(group.requests, "endedAt", "max")),
        ])
      );
    }
  }
  return rows;
}

const COLUMNS = [
  "Actor",
  "Attempt",
  "Role",
  "Model",
  "Usage records",
  "Reported",
  "Unknown",
  "Total input",
  "Cached input",
  "Output",
  "Est. cost",
  "Request time",
  "Wall time",
  "Started",
  "Ended",
];

/**
 * Render a deterministic markdown table summarizing a usage report for
 * `review.md` or `/hindsight extract-status`. Unknown accounting is shown as
 * `unknown`; partial cost is marked. Actor and model labels are markdown-escaped
 * and terminal controls are stripped.
 */
export function formatExtractionUsageReport(report: ExtractionUsageReport): string {
  const lines: string[] = [
    "## Extraction usage",
    "",
    `- Method: ${sanitizeLine(report.method)}`,
    `- Session: ${sanitizeLine(report.sessionId)}`,
    `- Extraction: ${sanitizeLine(report.extractionId)}`,
    "",
    tableRow(COLUMNS),
    tableRow(COLUMNS.map(() => "---")),
    ...actorRows(report),
    tableRow([
      "**Extractors total**",
      "—",
      "extractor",
      "—",
      ...totalsCells(report.extractorsTotal),
      formatDurationMs(report.extractorsTotal.requestDurationMs),
      formatDurationMs(report.extractorsTotal.wallTimeMs),
      "—",
      "—",
    ]),
  ];
  return lines.join("\n");
}
