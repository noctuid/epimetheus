/**
 * Behavior tests for live-extraction prompt loading and rendering.
 *
 * These exercise the real packaged prompt and the real renderer; they do not
 * duplicate template logic.
 */

import { describe, expect, it } from "bun:test";
import {
  LIVE_PROMPT_URL,
  LIVE_REPROMPT_URL,
  LivePromptError,
  type LivePromptInputs,
  loadDraftOncePrompt,
  loadLivePrompt,
  renderLivePrompt,
} from "../../src/live-extraction/prompt";
import { liveMemoryToolSchemas, renderLiveToolSchemaText } from "../../src/live-extraction/tools";

function inputs(overrides: Partial<LivePromptInputs> = {}): LivePromptInputs {
  return {
    RETAIN_MISSION: "Remember durable preferences.",
    DRAFT_ONCE: "",
    ENTITY_LABELS: "(none configured)",
    SESSION_CONTEXT: "pi: test session",
    PROJECT: "epimetheus",
    CWD: "/test/project",
    CHUNK_ID: "sha256:chunk",
    SOURCE_MAPPING: "0: user message",
    TOOL_SCHEMAS: renderLiveToolSchemaText(liveMemoryToolSchemas()),
    ...overrides,
  };
}

describe("loadLivePrompt", () => {
  it("reads the packaged prompt and splits main and reprompt", () => {
    const prompt = loadLivePrompt();
    expect(prompt.main).toContain("extracting durable memories");
    expect(prompt.reprompt).toContain("without finalizing");
  });

  it("renders every placeholder from the packaged prompt", () => {
    const rendered = renderLivePrompt(inputs());
    expect(rendered.main).toContain("0: user message"); // SOURCE_MAPPING value
    expect(rendered.main).toContain("## Retain mission");
    expect(rendered.main).toContain("Remember durable preferences."); // RETAIN_MISSION value
    expect(rendered.main).not.toContain("{{");
    expect(rendered.reprompt).not.toContain("{{");
  });

  it("teaches the text batch as the only route", () => {
    const rendered = renderLivePrompt(inputs());
    // The policy paragraph and the exact schemas are both in the instruction.
    expect(rendered.main).toContain("Reply with ordinary text containing exactly one JSON batch");
    expect(rendered.main).toContain('{"ops": [{"op": "finalize"}]}');
    for (const name of [
      "hindsight_find_memories",
      "hindsight_read_memories",
      "hindsight_upsert_memories",
      "hindsight_remove_memories",
      "hindsight_finalize_turn",
    ]) {
      expect(rendered.main).toContain(name);
    }
    // Codemode stays an untaught compatibility route.
    expect(rendered.main).not.toContain("codemode");
  });

  it("teaches the batch protocol in the corrective reminder", () => {
    const reprompt = loadLivePrompt().reprompt;
    expect(reprompt).toContain("without finalizing");
    expect(reprompt).toContain("exactly one JSON batch");
    expect(reprompt).toContain("finalize");
  });
});

describe("loadLivePrompt", () => {
  it("reads both prompt files", () => {
    const prompt = loadLivePrompt();
    expect(prompt.main.length).toBeGreaterThan(0);
    expect(prompt.reprompt.length).toBeGreaterThan(0);
  });

  it("rejects an empty main file", () => {
    const emptyMain = new URL("data:text/plain,%20%20%20");
    expect(() => loadLivePrompt(emptyMain, LIVE_REPROMPT_URL)).toThrow(LivePromptError);
  });

  it("rejects an empty reprompt file", () => {
    const emptyReprompt = new URL("data:text/plain,%20%20%20");
    expect(() => loadLivePrompt(LIVE_PROMPT_URL, emptyReprompt)).toThrow(LivePromptError);
  });

  it("fails closed on an unreadable file", () => {
    const missing = new URL("file:///nonexistent/prompt.md");
    expect(() => loadLivePrompt(missing, LIVE_REPROMPT_URL)).toThrow(LivePromptError);
  });
});

describe("renderLivePrompt", () => {
  it("injects the drafting guidance when set and omits it when empty", () => {
    expect(loadDraftOncePrompt()).toContain("at most once");
    expect(renderLivePrompt(inputs({ DRAFT_ONCE: loadDraftOncePrompt() })).main).toContain(
      "at most once"
    );
    expect(renderLivePrompt(inputs({ DRAFT_ONCE: "" })).main).not.toContain("at most once");
  });

  it("rejects a template variable with no value", () => {
    const template = { main: "{{RETAIN_MISSION}} {{MISSING}}", reprompt: "retry" };
    expect(() => renderLivePrompt(inputs(), template)).toThrow(/MISSING/);
  });

  it("does not recursively expand replacement values", () => {
    const template = { main: "{{RETAIN_MISSION}}", reprompt: "retry" };
    const rendered = renderLivePrompt(inputs({ RETAIN_MISSION: "{{CWD}}" }), template);
    expect(rendered.main).toBe("{{CWD}}");
  });
});
