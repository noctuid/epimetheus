/**
 * Behavior tests for the review document: inert chunk markdown, visible
 * citation numbers, linked citations, and compact heading spacing.
 */

import { describe, expect, it } from "bun:test";
import { formatLiveReview } from "../../src/live-extraction/review";
import type { LiveMemory, LiveSourceChunk } from "../../src/live-extraction/types";

const chunk: LiveSourceChunk = {
  chunk_id: "sha256:chunk-a",
  content: [
    { kind: "user", text: "# not a heading\n\njust text", entry_id: "m1" },
    { kind: "assistant", text: "```\nfenced\n```", entry_id: "m2" },
  ] as unknown as LiveSourceChunk["content"],
  source_units: [{ message_index: 0 }, { message_index: 1 }],
  entry_ids: ["m1", "m2"],
  timestamps: ["2026-01-01T00:00:00.000Z", null],
};

const memory: LiveMemory = {
  ref: { chunk_id: "sha256:chunk-a", memory_id: 1 },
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
  source_refs: [{ content_index: 1, chunk_id: "sha256:chunk-a" }],
  occurred_start: null,
  occurred_end: null,
  possible_earliest: null,
  possible_latest: null,
  entities: [],
  labels: [],
  causal_relations: [],
};

describe("review document", () => {
  it("shows chunk entries under numbered subheadings with fenced text", () => {
    const md = formatLiveReview({ documentId: "doc", sourceChunks: [chunk], memories: [memory] });
    expect(md).toContain("#### [0] m1 — ");
    expect(md).toContain("#### [1] m2 — ");
    // Markdown in the chunk stays inside a fence (four backticks tolerate the
    // entry's own ``` fences).
    expect(md).toContain("````\nuser: # not a heading");
    expect(md).toContain("```\nfenced\n```\n````");
  });

  it("links citations to the cited entry's anchor", () => {
    const md = formatLiveReview({ documentId: "doc", sourceChunks: [chunk], memories: [memory] });
    expect(md).toContain('<a id="chunk-000000-1"></a>');
    expect(md).toContain("](#chunk-000000-1)");
    expect(md).toContain("sha256:chunk-a#1");
  });

  it("keeps headings tight (content directly after, no empty line)", () => {
    const md = formatLiveReview({ documentId: "doc", sourceChunks: [chunk], memories: [memory] });
    expect(md).not.toContain("# Main-agent-live extraction review\n\n");
    expect(md).not.toContain("## Source\n\n");
    expect(md).not.toContain("### Chunk 000000 — sha256:chunk-a\n\n");
    expect(md).not.toContain("#### [1] m2 — unknown\n\n");
  });

  it("keeps a heading inside an excerpt that itself contains four backticks", () => {
    const tricky: LiveSourceChunk = {
      ...chunk,
      content: [
        { kind: "user", text: "hello\n````\n## Not a review section\nend", entry_id: "m1" },
      ] as unknown as LiveSourceChunk["content"],
      source_units: [{ message_index: 0 }],
      entry_ids: ["m1"],
      timestamps: [null],
    };
    const md = formatLiveReview({ documentId: "doc", sourceChunks: [tricky], memories: [] });
    const lines = md.split("\n");
    const start = lines.indexOf("#### [0] m1 — unknown");
    // The fence outruns the excerpt's own four backticks, and its body is verbatim.
    expect(lines[start + 1]).toBe("`````");
    const close = lines.indexOf("`````", start + 2);
    expect(lines.slice(start + 2, close)).toEqual([
      "user: hello",
      "````",
      "## Not a review section",
      "end",
    ]);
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

describe("model-authored text headings", () => {
  const reviewOutline = [
    "# Main-agent-live extraction review",
    "## Memories",
    "### Chunk sha256:chunk-a",
    "## Source",
    "### Chunk 000000 — sha256:chunk-a",
    "## Open questions",
  ];

  it("clamps headings in memory fields below the review's sections", () => {
    const hijacked: LiveMemory = {
      ...memory,
      what: "a fact\n# Hijacked section",
      hindsight_text: "a fact\n  ## Hijacked subheading",
      context: "ctx\n### Hijacked context",
    };
    const md = formatLiveReview({ documentId: "doc", sourceChunks: [chunk], memories: [hijacked] });
    expect(outline(md)).toEqual(reviewOutline);
    expect(md).toContain("[experience] a fact\n#### Hijacked section");
    expect(md).toContain("  - Hindsight: a fact\n  #### Hijacked subheading");
    expect(md).toContain("  - Context: ctx\n#### Hijacked context");
  });

  it("keeps a fenced block inside a memory value verbatim", () => {
    const hijacked: LiveMemory = {
      ...memory,
      hindsight_text: ["before", "", "```", "# not a section", "```"].join("\n"),
    };
    const md = formatLiveReview({ documentId: "doc", sourceChunks: [chunk], memories: [hijacked] });
    expect(outline(md)).toEqual(reviewOutline);
    expect(md).toContain("  - Hindsight: before\n\n```\n# not a section\n```");
  });

  it("clamps headings in question text and the recorded alternative", () => {
    const md = formatLiveReview({
      documentId: "doc",
      sourceChunks: [chunk],
      memories: [memory],
      questions: [
        {
          id: "q1",
          status: "open",
          question: "Which one?\n## Hijacked question section",
          recorded: "a less specific fact\n### Hijacked recorded section",
          suggestions: ["ask"],
        },
      ],
    });
    expect(outline(md)).toEqual(reviewOutline);
    expect(md).toContain("- [q1] (open) Which one?\n#### Hijacked question section");
    expect(md).toContain(
      "  - Recorded instead: a less specific fact\n#### Hijacked recorded section"
    );
  });

  it("clamps headings in removal reasons", () => {
    const md = formatLiveReview({
      documentId: "doc",
      sourceChunks: [chunk],
      memories: [],
      changes: {
        created: [],
        updated: [],
        removed: [memory.ref],
        removals: [
          {
            refs: [memory.ref],
            reason: "superseded\n## Hijacked removal section",
            evidence_refs: [],
          },
        ],
      },
    });
    expect(outline(md)).toEqual([
      "# Main-agent-live extraction review",
      "## Changes",
      "### Removal reasons",
      "## Memories",
      "## Source",
      "### Chunk 000000 — sha256:chunk-a",
      "## Open questions",
    ]);
    expect(md).toContain(": superseded\n#### Hijacked removal section (evidence: )");
  });
});
