/**
 * Behavior tests for the text-batch carrier.
 *
 * The carrier is pure, so these tests drive the real parser and formatter
 * directly: no fixtures, no provider boundary, no domain.
 */

import { describe, expect, it } from "bun:test";
import {
  formatLiveBatchFeedback,
  type LiveBatchFeedback,
  type LiveBatchOpResult,
  parseLiveBatch,
} from "../../src/live-extraction/batch";

/** Parse and assert success, narrowing for the caller. */
function expectOk(text: string) {
  const parsed = parseLiveBatch(text);
  if (!parsed.ok) throw new Error(`expected a parsed batch, got: ${parsed.problems.join("; ")}`);
  return parsed.ops;
}

function expectProblems(text: string): string[] {
  const parsed = parseLiveBatch(text);
  if (parsed.ok) throw new Error("expected a parse rejection");
  return parsed.problems;
}

const STATE = { staged: 2, removed: 1, finalized: false };

function result(index: number, op: string, ok: boolean, content: string): LiveBatchOpResult {
  return { index, op, ok, content };
}

describe("parseLiveBatch", () => {
  it("parses a plain batch of ops", () => {
    const ops = expectOk('{"ops": [{"op": "finalize"}]}');
    expect(ops).toEqual([{ tool: "hindsight_finalize_turn", args: {} }]);
  });

  it("parses a batch wrapped in a single json fence", () => {
    const text = '```json\n{"ops": [{"op": "finalize"}]}\n```';
    expect(expectOk(text)).toEqual([{ tool: "hindsight_finalize_turn", args: {} }]);
  });

  it("parses a batch wrapped in a bare fence", () => {
    const text = '```\n{"ops": [{"op": "finalize"}]}\n```';
    expect(expectOk(text)).toEqual([{ tool: "hindsight_finalize_turn", args: {} }]);
  });

  it("tolerates surrounding whitespace", () => {
    const text = '\n\n  ```JSON\n  {"ops": [{"op": "finalize"}]}  \n  ```  \n';
    expect(expectOk(text)).toEqual([{ tool: "hindsight_finalize_turn", args: {} }]);
  });

  it("maps every short op name to its full tool name", () => {
    const text = JSON.stringify({
      ops: [{ op: "upsert" }, { op: "find" }, { op: "read" }, { op: "remove" }, { op: "finalize" }],
    });
    expect(expectOk(text).map((op) => op.tool)).toEqual([
      "hindsight_upsert_memories",
      "hindsight_find_memories",
      "hindsight_read_memories",
      "hindsight_remove_memories",
      "hindsight_finalize_turn",
    ]);
  });

  it("passes every argument through untouched, including finalize: true", () => {
    const text = JSON.stringify({
      ops: [
        {
          op: "upsert",
          memories: [{ ref: "m1", content: "a fact", tags: ["x"] }],
          finalize: true,
        },
        { op: "find", query: "fact", limit: 3, nested: { deep: [1, 2] } },
      ],
    });

    const ops = expectOk(text);

    expect(ops[0]).toEqual({
      tool: "hindsight_upsert_memories",
      args: {
        memories: [{ ref: "m1", content: "a fact", tags: ["x"] }],
        finalize: true,
      },
    });
    expect(ops[1]?.args).toEqual({ query: "fact", limit: 3, nested: { deep: [1, 2] } });
    expect(ops[1]?.args).not.toHaveProperty("op");
  });

  it("rejects a batch surrounded by prose", () => {
    const problems = expectProblems(
      'Sure! Here is the batch:\n{"ops": [{"op": "finalize"}]}\nDone.'
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("no prose");
  });

  it("rejects two batches in one message", () => {
    const text = '{"ops": [{"op": "find", "query": "a"}]}\n{"ops": [{"op": "finalize"}]}';
    const problems = expectProblems(text);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("no second batch");
  });

  it("rejects two fenced batches in one message", () => {
    const text =
      '```json\n{"ops": [{"op": "finalize"}]}\n```\n```json\n{"ops": [{"op": "finalize"}]}\n```';
    expect(expectProblems(text)).toHaveLength(1);
  });

  it("rejects prose after an otherwise valid fenced batch", () => {
    const text = '```json\n{"ops": [{"op": "finalize"}]}\n```\nAnything else?';
    expect(expectProblems(text)).toHaveLength(1);
  });

  it("rejects a fence with a foreign info string", () => {
    const text = '```js\n{"ops": [{"op": "finalize"}]}\n```';
    const problems = expectProblems(text);
    expect(problems[0]).toContain('"js"');
  });

  it("rejects a missing ops key", () => {
    expect(expectProblems("{}")[0]).toContain('missing "ops"');
  });

  it("rejects an empty ops array", () => {
    expect(expectProblems('{"ops": []}')[0]).toContain("must not be empty");
  });

  it("rejects ops that is not an array", () => {
    expect(expectProblems('{"ops": {"op": "finalize"}}')[0]).toContain('"ops" must be an array');
  });

  it("rejects an unknown top-level key", () => {
    const problems = expectProblems('{"ops": [{"op": "finalize"}], "note": "hi"}');
    expect(problems.some((problem) => problem.includes('"note"'))).toBe(true);
  });

  it("reports an unknown op name with its position", () => {
    expect(expectProblems('{"ops": [{"op": "upsert"}, {"op": "upsertt"}]}')).toEqual([
      'ops[1]: unknown op "upsertt"',
    ]);
  });

  it("rejects an op without a name", () => {
    expect(expectProblems('{"ops": [{"content": "x"}]}')[0]).toBe('ops[0]: missing "op"');
  });

  it("rejects an op whose name is not a string", () => {
    const problems = expectProblems('{"ops": [{"op": 1}, {"op": null}, {"op": ["find"]}]}');
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain('"op" must be a string');
  });

  it("rejects non-object ops", () => {
    const problems = expectProblems('{"ops": [5, "find", null, ["upsert"]]}');
    expect(problems).toHaveLength(4);
    expect(problems[0]).toBe("ops[0]: each op must be an object, got number");
    expect(problems[1]).toBe("ops[1]: each op must be an object, got string");
    expect(problems[2]).toBe("ops[2]: each op must be an object, got null");
    expect(problems[3]).toBe("ops[3]: each op must be an object, got an array");
  });

  it("collects every problem in one pass", () => {
    const text = JSON.stringify({
      ops: [{ op: "upsertt" }, 7, { content: "no op" }, { op: "finalize" }, { op: "read" }],
      extra: true,
    });
    const problems = expectProblems(text);
    expect(problems).toHaveLength(4);
    expect(problems[0]).toContain('"extra"');
    expect(problems[1]).toBe('ops[0]: unknown op "upsertt"');
    expect(problems[2]).toBe("ops[1]: each op must be an object, got number");
    expect(problems[3]).toBe('ops[2]: missing "op"');
  });

  it("rejects an op name that only exists on Object.prototype", () => {
    for (const name of ["constructor", "toString", "__proto__", "valueOf", "hasOwnProperty"]) {
      expect(expectProblems(JSON.stringify({ ops: [{ op: name }] }))).toEqual([
        `ops[0]: unknown op "${name}"`,
      ]);
    }
  });

  it("rejects the whole batch when a prototype op sits beside a valid one", () => {
    for (const name of ["constructor", "toString", "__proto__", "valueOf"]) {
      const text = JSON.stringify({
        ops: [{ op: "upsert", memories: [], finalize: true }, { op: name }],
      });
      // A rejection returns problems, never ops, so nothing can execute.
      expect(expectProblems(text)).toEqual([`ops[1]: unknown op "${name}"`]);
    }
  });

  it("reports every problem when several ops are unknown", () => {
    const text = JSON.stringify({
      ops: [{ op: "constructor" }, { op: "find", from_run: "last" }, { op: "toString" }],
    });
    expect(expectProblems(text)).toEqual([
      'ops[0]: unknown op "constructor"',
      'ops[2]: unknown op "toString"',
    ]);
  });

  it("treats backtick runs inside unfenced JSON strings as data", () => {
    const text = JSON.stringify({
      ops: [
        {
          op: "upsert",
          memories: [{ what: "Use ```json fences for examples.", context: "```\n```json" }],
        },
      ],
    });

    const ops = expectOk(text);
    expect(ops[0]?.args).toEqual({
      memories: [{ what: "Use ```json fences for examples.", context: "```\n```json" }],
    });
  });

  it("treats backtick runs inside a fenced batch's strings as data", () => {
    const body = JSON.stringify({
      ops: [
        {
          op: "upsert",
          memories: [{ what: "Prefer ``` fences, not ```json ``` runs." }],
        },
      ],
    });
    const ops = expectOk(`\`\`\`json\n${body}\n\`\`\``);
    expect(ops[0]?.args).toEqual({
      memories: [{ what: "Prefer ``` fences, not ```json ``` runs." }],
    });
  });

  it("rejects prose before a fence even when the batch itself is valid", () => {
    const text = 'Here you go:\n```json\n{"ops": [{"op": "finalize"}]}\n```';
    expect(expectProblems(text)).toHaveLength(1);
  });

  it("parses a fenced batch that holds the literal text of an example fence", () => {
    const body = JSON.stringify({
      ops: [{ op: "upsert", memories: [{ what: 'Reply with {"ops": [...]} in ```json fences.' }] }],
    });
    expect(expectOk(`\`\`\`\n${body}\n\`\`\``)[0]?.tool).toBe("hindsight_upsert_memories");
  });

  it("rejects a top-level value that is not an object", () => {
    expect(expectProblems("[]")[0]).toContain("must be a JSON object");
    expect(expectProblems('"ops"')[0]).toContain("must be a JSON object");
    expect(expectProblems("3")[0]).toContain("must be a JSON object");
    expect(expectProblems("null")[0]).toContain("must be a JSON object");
  });

  it("names a top-level JSON array as the wrong type, not an envelope violation", () => {
    const problems = expectProblems('[{"op": "finalize"}]');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("must be a JSON object");
    expect(problems[0]).toContain("got an array");
    expect(problems[0]).not.toContain("exactly one JSON batch");
  });

  it("rejects invalid JSON with a reason", () => {
    expect(expectProblems('{"ops": [{"op": "finalize"},]}')[0]).toContain("not valid JSON");
  });

  it("reports the JSON syntax error for a truncated batch", () => {
    const problems = expectProblems('{"ops": [{"op": "finalize"}');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not valid JSON");
    expect(problems[0]).not.toContain("exactly one JSON batch");
  });

  it("rejects an empty response", () => {
    expect(expectProblems("   \n\t ")[0]).toContain("empty");
  });

  it("never throws on garbage input", () => {
    const inputs: string[] = [
      "",
      "   ",
      "not json at all",
      "1",
      "true",
      "null",
      "[1, 2, 3]",
      "[]",
      '{"ops": [{"op": {"nested": true}}]}',
      '{"ops": [[[[]]]]}',
      '{"ops": {"0": {"op": "finalize"}}}',
      `{"ops": ${"[".repeat(5000)}`,
      `${"[".repeat(50_000)}`,
      `${"\u0000\u0001"}broken`,
      "```",
      "```json",
      "```json\n```",
      '```json\n{"ops": [{"op": "finalize"}]}',
      undefined as unknown as string,
      null as unknown as string,
      42 as unknown as string,
      {} as unknown as string,
      [] as unknown as string,
    ];

    for (const input of inputs) {
      const parsed = parseLiveBatch(input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.problems.length).toBeGreaterThan(0);
    }
  });
});

describe("formatLiveBatchFeedback", () => {
  it("renders an accepted batch with one line per op and a closing state line", () => {
    const feedback: LiveBatchFeedback = {
      results: [
        result(0, "upsert", true, "Staged 2 memory record(s)."),
        result(1, "finalize", true, "Finalized turn with 4 active memory record(s)."),
      ],
      state: { staged: 4, removed: 0, finalized: true },
    };

    expect(formatLiveBatchFeedback(feedback)).toBe(
      [
        "accepted: 2 ops.",
        "  1. upsert ok:",
        "    Staged 2 memory record(s).",
        "  2. finalize ok:",
        "    Finalized turn with 4 active memory record(s).",
        "state: 4 staged · 0 removed · finalized",
      ].join("\n")
    );
  });

  it("prints a multi-line payload verbatim under its status line", () => {
    const feedback: LiveBatchFeedback = {
      results: [
        result(
          0,
          "find",
          true,
          "Found 1 matching active memory record(s); showing 1-1.\nsha256:abc#1 the fact\nnext_cursor: 1"
        ),
      ],
      state: { staged: 0, removed: 0, finalized: false },
    };

    expect(formatLiveBatchFeedback(feedback).split("\n")).toEqual([
      "accepted: 1 op.",
      "  1. find ok:",
      "    Found 1 matching active memory record(s); showing 1-1.",
      "    sha256:abc#1 the fact",
      "    next_cursor: 1",
      "state: 0 staged · 0 removed · not finalized",
    ]);
  });

  it("renders a partially applied batch with the failure payload inline", () => {
    const feedback: LiveBatchFeedback = {
      results: [
        result(0, "upsert", true, "Staged 1 memory record(s)."),
        result(1, "find", false, 'Error (hindsight_find_memories): unknown ref "m9"'),
        result(
          2,
          "remove",
          false,
          "Error (hindsight_remove_memories): cannot remove a staged memory"
        ),
      ],
      state: STATE,
    };

    expect(formatLiveBatchFeedback(feedback)).toBe(
      [
        "1 of 3 ops applied.",
        "  1. upsert ok:",
        "    Staged 1 memory record(s).",
        "  2. find error:",
        '    Error (hindsight_find_memories): unknown ref "m9"',
        "  3. remove error:",
        "    Error (hindsight_remove_memories): cannot remove a staged memory",
        "state: 2 staged · 1 removed · not finalized",
      ].join("\n")
    );
  });

  it("renders a rejection with every problem and the state line", () => {
    const feedback: LiveBatchFeedback = {
      problems: ['ops[0]: unknown op "upsertt"', 'ops[2]: missing "op"'],
      state: STATE,
    };

    expect(formatLiveBatchFeedback(feedback)).toBe(
      [
        "rejected: nothing was executed.",
        '  - ops[0]: unknown op "upsertt"',
        '  - ops[2]: missing "op"',
        "state: 2 staged · 1 removed · not finalized",
      ].join("\n")
    );
  });

  it("preserves a multi-line domain error as payload lines", () => {
    const feedback: LiveBatchFeedback = {
      results: [
        result(
          0,
          "upsert",
          false,
          "Error (hindsight_upsert_memories): invalid memories[0]:\n  - content is required"
        ),
      ],
      state: { staged: 0, removed: 0, finalized: false },
    };

    expect(formatLiveBatchFeedback(feedback).split("\n")).toEqual([
      "0 of 1 ops applied.",
      "  1. upsert error:",
      "    Error (hindsight_upsert_memories): invalid memories[0]:",
      "      - content is required",
      "state: 0 staged · 0 removed · not finalized",
    ]);
  });

  it("renders only the state line when nothing was reported", () => {
    expect(formatLiveBatchFeedback({ state: { staged: 0, removed: 0, finalized: false } })).toBe(
      "state: 0 staged · 0 removed · not finalized"
    );
  });

  it("omits the status colon when an op reports no payload", () => {
    const feedback: LiveBatchFeedback = {
      results: [result(0, "finalize", true, "")],
      state: STATE,
    };
    expect(formatLiveBatchFeedback(feedback).split("\n")).toEqual([
      "accepted: 1 op.",
      "  1. finalize ok",
      "state: 2 staged · 1 removed · not finalized",
    ]);
  });

  it("puts the state line last whatever was reported", () => {
    for (const feedback of [
      { state: STATE },
      { problems: ["bad"], state: STATE },
      { results: [result(0, "finalize", true, "ok")], state: STATE },
    ] satisfies LiveBatchFeedback[]) {
      const lines = formatLiveBatchFeedback(feedback).split("\n");
      expect(lines.at(-1)).toBe("state: 2 staged · 1 removed · not finalized");
    }
  });
});
