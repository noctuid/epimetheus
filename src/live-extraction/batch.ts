/**
 * The text-batch carrier for live extraction.
 *
 * A batch is ordinary assistant text: exactly one JSON object, optionally in a
 * single ``` / ```json fence, shaped `{"ops": [{"op": "<short>", ...args}]}`.
 * This module is pure and owns only the envelope: it maps short op names to the
 * full tool names and passes every other key through untouched. Argument
 * validation belongs to the domain's strict validators, which are not
 * duplicated here.
 *
 * {@link formatLiveBatchFeedback} renders the host's reply to a batch as an
 * ordinary user-role message, so the model reads outcomes and current state
 * instead of a tool result.
 */

export interface LiveBatchOp {
  tool: string;
  args: Record<string, unknown>;
}

export type LiveBatchParse = { ok: true; ops: LiveBatchOp[] } | { ok: false; problems: string[] };

export interface LiveBatchOpResult {
  /** Zero-based position of the op in the batch. */
  index: number;
  op: string;
  ok: boolean;
  /**
   * The op's domain result text, exactly as its tool result would have carried
   * it. This is what the model reads back, so it must not be a summary.
   */
  content: string;
}

export interface LiveBatchFeedback {
  /** Parse rejection; nothing was executed. */
  problems?: string[];
  results?: LiveBatchOpResult[];
  state: { staged: number; removed: number; finalized: boolean };
}

/**
 * Short op name -> full tool name. A `Map`, not an object literal, so an
 * inherited name such as `constructor` can never resolve to an op.
 */
const OPS: ReadonlyMap<string, string> = new Map([
  ["upsert", "hindsight_upsert_memories"],
  ["find", "hindsight_find_memories"],
  ["read", "hindsight_read_memories"],
  ["remove", "hindsight_remove_memories"],
  ["finalize", "hindsight_finalize_turn"],
]);

const FENCE = "```";

const ENVELOPE_PROBLEM =
  "the response must be exactly one JSON batch, optionally in a single code fence, " +
  "with no prose around it and no second batch";

const UNCLOSED_FENCE_PROBLEM =
  "the response opens a code fence but does not close it at the very end; put the " +
  "batch alone in the response or wrap it in one complete fence";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Locate the first top-level `{...}` region, string-aware. `end` is exclusive and
 * is `-1` when the object never closes. Used only after a failed parse, to tell
 * "outside the batch" (prose or a second batch) apart from "broken JSON".
 */
function scanObject(text: string): { start: number; end: number } | undefined {
  const start = text.indexOf("{");
  if (start === -1) return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return { start, end: index + 1 };
    }
  }
  return { start, end: -1 };
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}

/**
 * Interpret a code fence only when the text opens with one: an opener line, the
 * batch, then the closing fence at the very end and nothing outside. A backtick
 * run anywhere else is data — memory text may legitimately contain one.
 */
function unwrapFence(text: string, problems: string[]): string | undefined {
  if (!text.startsWith(FENCE)) return text;

  const newline = text.indexOf("\n");
  if (newline === -1) {
    problems.push("the code fence has no batch object");
    return undefined;
  }

  const info = text.slice(FENCE.length, newline).replace(/\r$/, "").trim();
  if (info !== "" && info.toLowerCase() !== "json") {
    problems.push(`unexpected code fence info string "${info}"`);
    return undefined;
  }

  const inner = text.slice(newline + 1).trimEnd();
  if (!inner.endsWith(FENCE)) {
    problems.push(UNCLOSED_FENCE_PROBLEM);
    return undefined;
  }
  return inner.slice(0, -FENCE.length);
}

/**
 * Parse a response body as a single batch.
 *
 * Only the envelope and op names are validated; all problems are collected at
 * once and a rejection means nothing runs. Never throws on arbitrary input.
 */
export function parseLiveBatch(text: string): LiveBatchParse {
  try {
    return parseEnvelope(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, problems: [`unreadable batch: ${detail}`] };
  }
}

function parseEnvelope(text: string): LiveBatchParse {
  const problems: string[] = [];
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, problems: ["the response is empty"] };

  const body = unwrapFence(trimmed, problems);
  if (body === undefined) return { ok: false, problems };
  const bodyText = body.trim();

  // Parse first so a rejection names the real cause: a top-level array is a
  // type error, a truncated object is a syntax error. The scan only classifies
  // a failed parse as "one complete batch plus something outside it".
  let value: unknown;
  try {
    value = JSON.parse(bodyText);
  } catch (error) {
    const scan = scanObject(bodyText);
    const outsideBatch =
      scan !== undefined && scan.end !== -1 && (scan.start !== 0 || scan.end !== bodyText.length);
    if (outsideBatch) return { ok: false, problems: [ENVELOPE_PROBLEM] };

    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, problems: [`the batch is not valid JSON: ${detail}`] };
  }

  if (!isPlainObject(value)) {
    return {
      ok: false,
      problems: [`the batch must be a JSON object, got ${describe(value)}`],
    };
  }

  const extraKeys = Object.keys(value).filter((key) => key !== "ops");
  if (extraKeys.length > 0) {
    problems.push(`unknown top-level key(s): ${extraKeys.map((key) => `"${key}"`).join(", ")}`);
  }
  if (!Object.hasOwn(value, "ops")) {
    problems.push('missing "ops" array');
    return { ok: false, problems };
  }

  const rawOps = value.ops;
  if (!Array.isArray(rawOps)) {
    problems.push(`"ops" must be an array, got ${describe(rawOps)}`);
    return { ok: false, problems };
  }
  if (rawOps.length === 0) {
    problems.push('"ops" must not be empty');
    return { ok: false, problems };
  }

  const ops: LiveBatchOp[] = [];
  for (const [index, rawOp] of rawOps.entries()) {
    const at = `ops[${index}]`;
    if (!isPlainObject(rawOp)) {
      problems.push(`${at}: each op must be an object, got ${describe(rawOp)}`);
      continue;
    }

    if (!Object.hasOwn(rawOp, "op")) {
      problems.push(`${at}: missing "op"`);
      continue;
    }
    const name = rawOp.op;
    if (typeof name !== "string") {
      problems.push(`${at}: "op" must be a string, got ${describe(name)}`);
      continue;
    }
    const tool = OPS.get(name);
    if (tool === undefined) {
      problems.push(`${at}: unknown op "${name}"`);
      continue;
    }

    const args = Object.fromEntries(Object.entries(rawOp).filter(([key]) => key !== "op"));
    ops.push({ tool, args });
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, ops };
}

function formatStateLine(state: LiveBatchFeedback["state"]): string {
  return (
    `state: ${state.staged} staged · ${state.removed} removed · ` +
    `${state.finalized ? "finalized" : "not finalized"}`
  );
}

/** Payload lines keep their own breaks; a uniform indent marks them as data. */
function payloadLines(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  return trimmed.split(/\r?\n/).map((line) => (line.length === 0 ? "" : `    ${line}`));
}

function plural(count: number): string {
  return `${count} op${count === 1 ? "" : "s"}`;
}

/**
 * Render the feedback message the model reads after a batch. Each op's status
 * line is followed by its domain result verbatim, so the model sees the same
 * payload a tool result would have carried. The state line always closes.
 */
export function formatLiveBatchFeedback(feedback: LiveBatchFeedback): string {
  const lines: string[] = [];
  const problems = feedback.problems ?? [];
  const results = feedback.results;

  if (problems.length > 0) {
    lines.push("rejected: nothing was executed.");
    for (const problem of problems) lines.push(`  - ${problem}`);
  } else if (results !== undefined) {
    const applied = results.filter((result) => result.ok).length;
    if (applied === results.length) {
      lines.push(`accepted: ${plural(results.length)}.`);
    } else {
      lines.push(`${applied} of ${results.length} ops applied.`);
    }
    for (const result of results) {
      const payload = payloadLines(result.content);
      const status = `  ${result.index + 1}. ${result.op} ${result.ok ? "ok" : "error"}`;
      lines.push(payload.length === 0 ? status : `${status}:`);
      lines.push(...payload);
    }
  }

  lines.push(formatStateLine(feedback.state));
  return lines.join("\n");
}
