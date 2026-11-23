/**
 * Behavior tests for the attempt transcript's verbatim sections: markdown in
 * thinking must stay inside its fence instead of becoming report structure.
 */

import { describe, expect, it } from "bun:test";
import { formatLiveAttemptReport } from "../../src/live-extraction/attempt-report";
import type { LiveRequestRecord } from "../../src/live-extraction/backend";
import { demoteHeadings } from "../../src/live-extraction/markdown";
import type { LiveMemory, LiveMemoryRef, LiveToolResult } from "../../src/live-extraction/types";

function report(thinking: string): string {
  const record = {
    request_seq: 1,
    durationMs: 10,
    usageReported: false,
    output: { text: "", toolCalls: [] },
    response: { content: [{ type: "thinking", thinking }] },
  } as unknown as LiveRequestRecord;
  return formatLiveAttemptReport({
    sessionId: "session-1",
    blockId: "block-1",
    attempt: 1,
    status: "complete",
    records: [record],
  });
}

/** Body lines of the fenced block directly following `heading`, verbatim. */
function fencedAfter(md: string, heading: string): string[] {
  const lines = md.split("\n");
  const start = lines.indexOf(heading);
  let openingIndex = start + 1;
  while (openingIndex < lines.length && lines[openingIndex] === "") openingIndex += 1;
  const opening = lines[openingIndex] ?? "";
  const close = lines.findIndex(
    (line, index) => index > openingIndex && /^`+$/.test(line) && line.length >= opening.length
  );
  return lines.slice(openingIndex + 1, close);
}

describe("verbatim thinking", () => {
  it("uses four backticks when the thinking has no long backtick run", () => {
    expect(report("plain thinking")).toContain("### Thinking\n\n````\nplain thinking\n````");
  });

  it("keeps a heading inside thinking that itself contains four backticks", () => {
    const md = report("start\n````\n## Not a report section\nend");
    expect(fencedAfter(md, "### Thinking")).toEqual([
      "start",
      "````",
      "## Not a report section",
      "end",
    ]);
  });

  it("marks a transcript rewritten mid-attempt as in progress", () => {
    const md = formatLiveAttemptReport({
      sessionId: "session-1",
      blockId: "block-1",
      attempt: 1,
      status: "in-progress",
      records: [],
    });
    expect(md).toContain("- Attempt: 1 · in progress");
  });
});

describe("extraction task headings", () => {
  const MISSION = [
    "# Retain mission",
    "",
    "## Rules",
    "",
    "~~~sh",
    "# a shell comment, not a heading",
    "## also not a heading",
    "#",
    "~~~",
    "",
    "### Notes",
    "keep this",
  ].join("\n");

  function taskReport(task: { main: string; reprompt?: string }): string[] {
    return formatLiveAttemptReport({
      sessionId: "session-1",
      blockId: "block-1",
      attempt: 1,
      status: "complete",
      task,
      records: [],
    }).split("\n");
  }

  /** Report lines outside the task's own `~~~sh` block. */
  function outsideMissionFence(lines: string[]): string[] {
    const open = lines.indexOf("~~~sh");
    const close = lines.indexOf("~~~", open + 1);
    return [...lines.slice(0, open), ...lines.slice(close + 1)];
  }

  it("demotes the mission's own headings below the transcript's structure", () => {
    const lines = taskReport({ main: MISSION });
    const outside = outsideMissionFence(lines);
    // Only the transcript's own headings survive at levels 1-3.
    expect(outside.filter((line) => /^#{1,3}(?:\s|$)/.test(line))).toEqual([
      "# Extraction run `block-1`",
      "## Extraction task",
    ]);
    expect(outside).toContain("#### Retain mission");
    expect(outside).toContain("#### Rules");
    expect(outside).toContain("#### Notes");
  });

  it("keeps the mission's fenced code byte-identical", () => {
    const lines = taskReport({ main: MISSION });
    const open = lines.indexOf("~~~sh");
    const close = lines.indexOf("~~~", open + 1);
    expect(lines.slice(open, close + 1)).toEqual([
      "~~~sh",
      "# a shell comment, not a heading",
      "## also not a heading",
      "#",
      "~~~",
    ]);
  });

  it("demotes the reprompt's headings and leaves its fences alone", () => {
    const lines = taskReport({
      main: "Main task.",
      reprompt: ["## Retry rules", "", "```", "# not a heading", "```"].join("\n"),
    });
    const repromptStart = lines.indexOf("### Reprompt");
    const open = lines.indexOf("```", repromptStart);
    const close = lines.indexOf("```", open + 1);
    const outside = [...lines.slice(0, open), ...lines.slice(close + 1)];
    expect(outside.filter((line) => /^#{1,3}(?:\s|$)/.test(line))).toEqual([
      "# Extraction run `block-1`",
      "## Extraction task",
      "### Reprompt",
    ]);
    expect(outside).toContain("#### Retry rules");
    expect(lines.slice(open, close + 1)).toEqual(["```", "# not a heading", "```"]);
  });
});

describe("demoteHeadings", () => {
  it("clamps headings to the floor and keeps deeper ones as written", () => {
    expect(demoteHeadings("# one\n### three\n##### five", 4)).toBe(
      "#### one\n#### three\n##### five"
    );
  });

  it("ignores hash lines in code fences and closes on the matching fence", () => {
    const text = [
      "```",
      "# code",
      "```",
      "# heading",
      "~~~~",
      "# code",
      "~~~",
      "# still code",
    ].join("\n");
    expect(demoteHeadings(text, 4)).toBe(
      ["```", "# code", "```", "#### heading", "~~~~", "# code", "~~~", "# still code"].join("\n")
    );
  });

  it("clamps an indented heading without moving its indentation", () => {
    expect(demoteHeadings("  # one\n   ## two\n    ### code", 4)).toBe(
      "  #### one\n   #### two\n    ### code"
    );
  });
});

/** Level 1-3 ATX heading lines outside fenced blocks: the document outline. */
function outline(md: string): string[] {
  const headings: string[] = [];
  let open: { char: string; length: number } | null = null;
  for (const line of md.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (open) {
      if (fence && line.trim() === fence && fence[0] === open.char && fence.length >= open.length) {
        open = null;
      }
      continue;
    }
    if (fence) {
      open = { char: fence[0] as string, length: fence.length };
      continue;
    }
    if (/^ {0,3}#{1,3}(?=\s|$)/.test(line)) headings.push(line);
  }
  return headings;
}

describe("record field headings", () => {
  const ref: LiveMemoryRef = { chunk_id: "sha256:chunk-a", memory_id: 1 };

  function liveMemory(fields: Partial<LiveMemory>): LiveMemory {
    return {
      ref,
      what: "a fact",
      start: null,
      end: null,
      when: null,
      where: null,
      significance: null,
      hindsight_text: "a fact",
      supporting_items: [],
      fact_type: "experience",
      context: "context",
      source_refs: [{ content_index: 0, chunk_id: ref.chunk_id }],
      occurred_start: null,
      occurred_end: null,
      possible_earliest: null,
      possible_latest: null,
      entities: [],
      labels: [],
      causal_relations: [],
      ...fields,
    };
  }

  function recordReport(input: { result: LiveToolResult; priorMemories?: LiveMemory[] }): string {
    return formatLiveAttemptReport({
      sessionId: "session-1",
      blockId: "block-1",
      attempt: 1,
      status: "complete",
      records: [],
      ...input,
    });
  }

  const created = (memory: LiveMemory): LiveToolResult => ({
    memories: [memory],
    changes: { created: [ref], updated: [], removed: [] },
  });

  it("clamps headings in a memory's what and indented field values", () => {
    const md = recordReport({
      result: created(
        liveMemory({
          what: "a fact\n# Hijacked section\nstill the fact",
          hindsight_text: "text\n  ## Hijacked subheading",
          context: "actual context",
        })
      ),
    });
    expect(outline(md)).toEqual(["# Extraction run `block-1`", "## Created records"]);
    // The value's own line breaks stay put; only the heading level is clamped.
    expect(md).toContain("- [experience] a fact\n#### Hijacked section\nstill the fact");
    // An indented field keeps its list indentation on the demoted line.
    expect(md).toContain("  hindsight_text: text\n  #### Hijacked subheading");
    expect(md).toContain("\n  context: actual context");
  });

  it("keeps a fenced block inside a memory value verbatim", () => {
    const md = recordReport({
      result: created(
        liveMemory({ hindsight_text: ["before", "", "```", "# not a section", "```"].join("\n") })
      ),
    });
    expect(outline(md)).toEqual(["# Extraction run `block-1`", "## Created records"]);
    expect(md).toContain("  hindsight_text: before\n\n```\n# not a section\n```");
  });

  it("clamps headings in the was: lines of an update", () => {
    const md = recordReport({
      priorMemories: [liveMemory({ what: "old fact\n# Hijacked old section" })],
      result: {
        memories: [liveMemory({ what: "new fact" })],
        changes: { created: [], updated: [ref], removed: [] },
      },
    });
    expect(outline(md)).toEqual(["# Extraction run `block-1`", "## Updated records"]);
    expect(md).toContain("  was: old fact\n  #### Hijacked old section");
  });
});
