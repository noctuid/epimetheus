/**
 * Behavior tests for the codemode-backed extraction route.
 *
 * These drive the real script executor, the real memory handlers, and the real
 * QuickJS sandbox (through Pi's own codemode executor): nothing about the
 * sandbox, the bridge, or the domain is faked. Only the provider boundary is
 * scripted.
 */

import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Api,
  AssistantMessage,
  Context,
  JsonObject,
  Model,
  TextContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import { getPackageDir, VERSION as PI_CODING_AGENT_VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtractionSourceEntry } from "../../src/extraction/types";
import {
  LiveExtractionLoop,
  type LiveLoopResult,
  type LiveRequestFunction,
} from "../../src/live-extraction/backend";
import {
  assertSupportedHostVersion,
  loadHostCodemode,
  resetHostCodemodeLoaderForTests,
  SUPPORTED_HOST_RANGE,
} from "../../src/live-extraction/codemode-loader";
import {
  isMemoryAttemptCapability,
  releaseMemoryAttemptCapability,
} from "../../src/live-extraction/memory-authority";
import {
  CODEMODE_SCRIPT_TOOL,
  executeMemoryScript,
  IMAGE_UNAVAILABLE_NOTE,
  type MemoryScriptOutcome,
  SCRIPT_MAX_OUTPUT_TOKENS,
  SCRIPT_MAX_TIMEOUT_MS,
  SCRIPT_RENDERED_OUTPUT_CHARS,
} from "../../src/live-extraction/script-run";
import {
  createLiveMemoryTools,
  executeMemoryOperation,
  type LiveMemoryToolsDispatcher,
  liveMemoryToolNames,
  MEMORY_AUTHORITY_DENIED,
} from "../../src/live-extraction/tools";
import type { LiveSourceChunk } from "../../src/live-extraction/types";
import { setupTempAgentDir } from "../fixtures";
import { isHostOutputFile, real, resetTrap, takenUnlinks, takenWrites } from "./host-write-trap";

setupTempAgentDir("live-extraction-script-run");

/* ------------------------------------------------------------------ */
/* memory domain fixtures                                              */
/* ------------------------------------------------------------------ */

function entry(entryId: string, timestamp: string, text: string): ExtractionSourceEntry {
  return {
    entry_id: entryId,
    timestamp,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function liveChunk(chunkId: string, entries: ExtractionSourceEntry[]): LiveSourceChunk {
  return {
    chunk_id: chunkId,
    content: entries,
    source_units: entries.map((_, index) => ({ message_index: index })),
    entry_ids: entries.map((item) => String(item.entry_id)),
    timestamps: entries.map((item) => (typeof item.timestamp === "string" ? item.timestamp : null)),
  };
}

const currentChunk = liveChunk("sha256:current", [
  entry("e1", "2026-03-01T00:00:00.000Z", "current source"),
]);

function domain(): LiveMemoryToolsDispatcher {
  return createLiveMemoryTools({
    priorMemories: [],
    sourceChunks: [currentChunk],
    currentChunk,
    committedBlocks: [],
    currentBankLabelGroups: [],
  });
}

function memoryInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    what: "new memory",
    fact_type: "experience",
    context: "current context",
    source_refs: [{ content_index: 0 }],
    start: null,
    end: null,
    entities: [],
    causal_relations: [],
    ...overrides,
  };
}

/** Serialize one memory for a script literal, so the script passes the same object. */
function literal(value: unknown): string {
  return JSON.stringify(value);
}

async function runScript(
  code: string,
  strings: Record<string, string> | undefined = undefined,
  tools: LiveMemoryToolsDispatcher = domain()
): Promise<{ outcome: MemoryScriptOutcome; tools: LiveMemoryToolsDispatcher }> {
  const outcome = await executeMemoryScript({
    toolCallId: "call-1",
    args: strings === undefined ? { code } : { code, strings },
    tools,
  });
  return { outcome, tools };
}

/** The single text item the provider would see for the outer call. */
function resultText(outcome: MemoryScriptOutcome): string {
  expect(outcome.result.content).toHaveLength(1);
  const block = outcome.result.content[0];
  return block?.text ?? "";
}

/** The JSON value a script printed with `text(JSON.stringify(...))`. */
function printedJson(outcome: MemoryScriptOutcome): unknown {
  const line = resultText(outcome)
    .split("\n")
    .find((candidate) => /^(?:\[|\{)/.test(candidate));
  expect(line).toBeDefined();
  return JSON.parse(line as string);
}

/* ------------------------------------------------------------------ */
/* provider boundary and loop fixtures                                 */
/* ------------------------------------------------------------------ */

function testModel(): Model<Api> {
  return {
    id: "faux-model",
    name: "Faux Model",
    api: "faux",
    provider: "faux",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
}

function usage(): Usage {
  return {
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 110,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function textBlock(text: string): TextContent {
  return { type: "text", text };
}

function toolCall(name: string, args: unknown, id: string): ToolCall {
  return { type: "toolCall", id, name, arguments: args as JsonObject };
}

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "faux",
    model: "faux-model",
    usage: usage(),
    stopReason: "toolUse",
    timestamp: 0,
  };
}

function baseContext(): Context {
  return {
    systemPrompt: "system prompt",
    messages: [{ role: "user", content: [textBlock("hello")], timestamp: 0 }],
  };
}

const PROMPT = { main: "Extract memories.", reprompt: "Finalize now." };

function scriptedRequest(steps: AssistantMessage[]): {
  request: LiveRequestFunction;
  contexts: Context[];
} {
  const contexts: Context[] = [];
  let index = 0;
  const request: LiveRequestFunction = (_model, context) => {
    contexts.push(structuredClone(context));
    const step = steps[index];
    index += 1;
    if (!step) throw new Error("no more scripted responses");
    return { result: async () => step };
  };
  return { request, contexts };
}

function loop(
  request: LiveRequestFunction,
  tools: LiveMemoryToolsDispatcher = domain()
): LiveExtractionLoop {
  return new LiveExtractionLoop({
    context: baseContext(),
    model: testModel(),
    request,
    tools,
    prompt: PROMPT,
    now: () => 0,
  });
}

/* ------------------------------------------------------------------ */
/* the host executor                                                   */
/* ------------------------------------------------------------------ */

describe("host codemode executor", () => {
  it("loads Pi's own executeCodemode through the file-URL loader", async () => {
    const executeCodemode = await loadHostCodemode();
    expect(typeof executeCodemode).toBe("function");
  });

  it("fails loudly on a host without the codemode executor", async () => {
    const previous = process.env.PI_PACKAGE_DIR;
    const packageDir = mkdtempSync(`${tmpdir()}/no-codemode-`);
    await real.writeFile(
      join(packageDir, "package.json"),
      JSON.stringify({ version: PI_CODING_AGENT_VERSION })
    );
    process.env.PI_PACKAGE_DIR = packageDir;
    resetHostCodemodeLoaderForTests();
    try {
      await expect(loadHostCodemode()).rejects.toThrow(/could not be imported/);
      await expect(loadHostCodemode()).rejects.toThrow(/no private fallback/);
    } finally {
      if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
      else process.env.PI_PACKAGE_DIR = previous;
      resetHostCodemodeLoaderForTests();
    }
    // The restored loader resolves the real host again.
    expect(typeof (await loadHostCodemode())).toBe("function");
  });
});

/* ------------------------------------------------------------------ */
/* batched operations                                                  */
/* ------------------------------------------------------------------ */

describe("batched memory operations in one script", () => {
  it("stages the same memories as the equivalent direct calls", async () => {
    const first = memoryInput({ what: "first fact" });
    const second = memoryInput({ what: "second fact" });
    const direct = domain();
    direct.execute("hindsight_upsert_memories", { memories: [first, second] });
    direct.execute("hindsight_finalize_turn", {});

    const { outcome, tools } = await runScript(
      `
const created = await tools.hindsight_upsert_memories({ memories: ${literal([first, second])} });
text(created);
return await tools.hindsight_finalize_turn({});
`
    );

    expect(tools.getResult()).toEqual(direct.getResult());
    expect(tools.getResult()?.memories.map((memory) => memory.what)).toEqual([
      "first fact",
      "second fact",
    ]);
    expect(outcome.scriptOk).toBe(true);
    expect(outcome.operations.map((operation) => [operation.tool, operation.status])).toEqual([
      ["hindsight_upsert_memories", "ok"],
      ["hindsight_finalize_turn", "ok"],
    ]);
    expect(outcome.operations[1]?.finalized).toBe(true);
    // One provider result for the outer call, whatever the script did inside.
    expect(outcome.result.content).toHaveLength(1);
    expect(resultText(outcome)).toContain("Script completed");
    // The nested domain results were visible to the script, so their refs exist.
    expect(tools.snapshot().changes.created).toHaveLength(2);
  });

  it("offers exactly the five memory operations to the script", async () => {
    const { outcome } = await runScript(
      "text(JSON.stringify(ALL_TOOLS.map((tool) => tool.name)));"
    );
    const text = resultText(outcome);
    const listed = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1)) as string[];
    expect(listed).toEqual([
      "hindsight_find_memories",
      "hindsight_read_memories",
      "hindsight_upsert_memories",
      "hindsight_remove_memories",
      "hindsight_finalize_turn",
    ]);
    expect(resultText(outcome)).not.toContain(CODEMODE_SCRIPT_TOOL);
  });

  it("rejects an unknown tools.<name> as a script error, not a domain failure", async () => {
    const tools = domain();
    const { outcome } = await runScript(
      'await tools.nautilus_search({ query: "x" });',
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(false);
    expect(resultText(outcome)).toContain("does not exist");
    expect(outcome.operations).toHaveLength(0);
    expect(tools.audit()).toHaveLength(0);
    // No mutation was attempted, so nothing poisons the response ledger: a
    // second script in the same response can still finalize.
    const finalized = await runScript(
      "return await tools.hindsight_finalize_turn({});",
      undefined,
      tools
    );
    expect(finalized.outcome.scriptOk).toBe(true);
    expect(tools.finalized).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* strings                                                             */
/* ------------------------------------------------------------------ */

describe("named strings", () => {
  it("keeps literal content byte-exact", async () => {
    // oxlint-disable-next-line no-template-curly-in-string -- the placeholder must stay literal
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the payload must keep `${...}` literal
    const payload = "a ${notExpanded} b \\ backslash \"quote\" 'single' \n\tnewline 中文";
    const strings = {
      payload,
      expected: payload,
      "odd-name": "kept as an own property",
      constructor: "shadowing a prototype key must stay data",
    };
    const { outcome } = await runScript(
      `
text(strings.payload === strings.expected ? "payload-match" : "payload-mismatch");
text(JSON.stringify(strings.payload));
text(Object.getPrototypeOf(strings) === Object.prototype ? "plain-object" : "prototype-switched");
return strings["odd-name"];
`,
      strings
    );
    const text = resultText(outcome);
    expect(text).toContain("payload-match");
    expect(text).toContain("plain-object");
    expect(text).toContain(JSON.stringify(payload));
    expect(text).toContain("kept as an own property");
    expect(outcome.scriptOk).toBe(true);
    expect(outcome.operations).toHaveLength(0);
  });

  it("keeps __proto__ an own property instead of switching the prototype", async () => {
    const strings = JSON.parse('{"__proto__":"own value","payload":"x"}') as Record<string, string>;
    const { outcome } = await runScript(
      `
text(Object.prototype.hasOwnProperty.call(strings, "__proto__") ? "own" : "not-own");
return strings.__proto__;
`,
      strings
    );
    expect(resultText(outcome)).toContain("own");
    expect(resultText(outcome)).toContain("own value");
  });

  it("does not collide with a guest's own strings binding", async () => {
    const { outcome } = await runScript('const strings = "shadowed"; return strings;', {
      payload: "host value",
    });
    expect(resultText(outcome)).toContain("shadowed");
    expect(resultText(outcome)).not.toContain("host value");
  });

  it("injects nothing when the map is absent", async () => {
    const { outcome } = await runScript("return 2 + 2;");
    expect(resultText(outcome)).toContain("4");
    expect(resultText(outcome)).not.toContain("strings");
  });

  it("injects the frozen empty map when the map is empty", async () => {
    const { outcome } = await runScript(
      'text(String(Object.keys(strings).length) + (Object.isFrozen(strings) ? " frozen" : ""));',
      {}
    );
    expect(resultText(outcome)).toContain("0 frozen");
  });
});

/* ------------------------------------------------------------------ */
/* language contract                                                   */
/* ------------------------------------------------------------------ */

describe("plain JavaScript only", () => {
  it("reports TypeScript syntax as a runtime failure, not preflight", async () => {
    const { outcome, tools } = await runScript("const count: number = 1;\nreturn count;");
    expect(outcome.scriptOk).toBe(false);
    const text = resultText(outcome);
    expect(text).toContain("SyntaxError");
    expect(text).toContain("failed at runtime");
    // The sandbox rejected it; only our own preflight may claim it never ran.
    expect(text).not.toContain("The script did not run");
    expect(text).not.toContain("plain JavaScript only — no TypeScript syntax");
    expect(outcome.operations).toHaveLength(0);
    expect(tools.finalized).toBe(false);
  });

  it("treats module-related prose in memory data as data", async () => {
    const memory = memoryInput({ what: "Use import() for module loading" });
    const native = domain();
    const nativeResult = executeMemoryOperation(native.capability, "hindsight_upsert_memories", {
      memories: [memory],
      finalize: true,
    });
    expect(nativeResult.details.ok).toBe(true);

    const tools = domain();
    const { outcome } = await runScript(
      `await tools.hindsight_upsert_memories({ memories: ${literal([memory])}, finalize: true });`,
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(true);
    expect(tools.finalized).toBe(true);
    expect(tools.getResult()?.memories.map((entry) => entry.what)).toEqual(
      native.getResult()?.memories.map((entry) => entry.what)
    );
    expect(outcome.operations[0]?.mutations?.ref_count).toBe(1);
  });

  it("rejects module syntax and decorators at the sandbox boundary", async () => {
    for (const code of [
      'import fs from "node:fs";',
      'const fs = await import("node:fs");',
      "return import.meta.url;",
      "export const value = 1;",
      "@sealed\nclass Thing {}",
    ]) {
      const { outcome } = await runScript(code);
      expect(outcome.scriptOk).toBe(false);
      expect(resultText(outcome)).toContain("Script failed");
      expect(resultText(outcome)).not.toContain("The script did not run");
      expect(outcome.operations).toHaveLength(0);
    }
  });

  it("rejects a misplaced @options line and a non-envelope call", async () => {
    const misplaced = await runScript('const a = 1;\n// @options: {"timeout_ms": 5}\nreturn a;');
    expect(resultText(misplaced.outcome)).toContain("invalid codemode source");

    const notAnObject = await executeMemoryScript({
      toolCallId: "c",
      args: "return 1",
      tools: domain(),
    });
    expect(resultText(notAnObject)).toContain("must be an object");

    const extraField = await executeMemoryScript({
      toolCallId: "c",
      args: { code: "return 1;", language: "js" },
      tools: domain(),
    });
    expect(resultText(extraField)).toContain('unexpected field "language"');
  });
});

/* ------------------------------------------------------------------ */
/* finalize policy                                                     */
/* ------------------------------------------------------------------ */

describe("finalize policy", () => {
  it("keeps accepted work accepted when the script throws after finalizing", async () => {
    const tools = domain();
    const { outcome } = await runScript(
      `
await tools.hindsight_upsert_memories({ memories: ${literal([memoryInput()])} });
await tools.hindsight_finalize_turn({});
throw new Error("late failure after finalizing");
`,
      undefined,
      tools
    );
    expect(tools.finalized).toBe(true);
    expect(tools.getResult()?.memories.map((memory) => memory.what)).toEqual(["new memory"]);
    expect(outcome.scriptOk).toBe(false);
    expect(outcome.result.details.ok).toBe(false);
    expect(outcome.result.details.finalized).toBe(true);
    const text = resultText(outcome);
    expect(text).toContain("late failure after finalizing");
    expect(text).toContain("already finalized before this script error");
  });

  it("adopts the finalized result even when the script then failed", async () => {
    const { request } = scriptedRequest([
      assistantMessage([
        toolCall(
          CODEMODE_SCRIPT_TOOL,
          {
            code: `
await tools.hindsight_upsert_memories({ memories: ${literal([memoryInput()])} });
await tools.hindsight_finalize_turn({});
throw new Error("late failure after finalizing");
`,
          },
          "c1"
        ),
      ]),
    ]);
    const result: LiveLoopResult = await loop(request).run();
    expect(result.finalized).toBe(true);
    expect(result.requests).toBe(1);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["new memory"]);
  });

  it("rejects a mutation after the turn was finalized inside the same script", async () => {
    const tools = domain();
    const { outcome } = await runScript(
      `
await tools.hindsight_finalize_turn({});
try {
  await tools.hindsight_upsert_memories({ memories: ${literal([memoryInput()])} });
  text("mutation-accepted");
} catch (error) {
  text("mutation-rejected: " + error.message);
}
`,
      undefined,
      tools
    );
    expect(resultText(outcome)).toContain("mutation-rejected");
    expect(tools.getResult()?.memories).toHaveLength(0);
    const rejected = outcome.operations.find((op) => op.status === "error");
    expect(rejected?.tool).toBe("hindsight_upsert_memories");
  });
});

/* ------------------------------------------------------------------ */
/* partial effect recovery                                             */
/* ------------------------------------------------------------------ */

describe("partial effect recovery", () => {
  it("discloses refs from a successful upsert even when the script then throws", async () => {
    const tools = domain();
    const created = memoryInput({ what: "created before script error" });
    const { outcome } = await runScript(
      `
await tools.hindsight_upsert_memories({ memories: ${literal([created])} });
throw new Error("after-create");
`,
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(false);
    expect(outcome.operations).toHaveLength(1);
    const mutations = outcome.operations[0]?.mutations;
    expect(mutations?.ref_count).toBe(1);
    const ref = mutations?.refs[0];
    expect(ref).toBeDefined();
    const text = resultText(outcome);
    expect(text).toContain("Host-recorded mutations");
    expect(text).toContain(ref!.chunk_id);
    expect(text).toContain(`${ref!.chunk_id}#${ref!.memory_id}`);

    // The real staged record survives; the next response can finalize the same set.
    tools.beginResponse();
    const finalized = executeMemoryOperation(tools.capability, "hindsight_finalize_turn", {});
    expect(finalized.details.ok).toBe(true);
    expect(tools.getResult()?.memories.map((memory) => memory.ref)).toContainEqual(ref!);
  });

  it("reports a runtime SyntaxError as a runtime failure after real work", async () => {
    const tools = domain();
    const created = memoryInput({ what: "created before JSON error" });
    const { outcome } = await runScript(
      `
await tools.hindsight_upsert_memories({ memories: ${literal([created])} });
JSON.parse("not JSON");
`,
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(false);
    expect(outcome.operations).toHaveLength(1);
    const ref = outcome.operations[0]?.mutations?.refs[0];
    expect(ref).toBeDefined();
    const text = resultText(outcome);
    expect(text).toContain("failed at runtime");
    expect(text).toContain("Host-recorded mutations");
    expect(text).toContain(`${ref!.chunk_id}#${ref!.memory_id}`);
    expect(text).not.toContain("The script did not run");
    expect(text).not.toContain("plain JavaScript only — no TypeScript syntax");
  });

  it("keeps a create's refs and stops the script under a rejected-read flood", async () => {
    const tools = domain();
    const created = memoryInput({ what: "created before flood" });
    const unknownChunk = `sha256:${"b".repeat(64)}`;
    const { outcome } = await runScript(
      `
await tools.hindsight_upsert_memories({ memories: ${literal([created])} });
for (let index = 0; index < 130; index += 1) {
  try {
    await tools.hindsight_read_memories({ refs: [{ chunk_id: "${unknownChunk}", memory_id: 999 }] });
  } catch {}
}
throw new Error("after-create");
`,
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(false);
    // The op budget stops the flood; the throw after the loop never runs.
    expect(outcome.operations).toHaveLength(65);
    expect(outcome.operations.at(-1)?.rejected).toBe("read-only");
    const text = resultText(outcome);
    expect(text).toContain("already attempted 64 memory calls");
    expect(text).not.toContain("after-create");

    const mutations = tools
      .mutations()
      .filter((entry) => entry.tool === "hindsight_upsert_memories");
    expect(mutations).toHaveLength(1);
    const ref = mutations[0]?.refs[0];
    expect(ref).toBeDefined();
    expect(text).toContain("Host-recorded mutations");
    expect(text).toContain(`${ref!.chunk_id}#${ref!.memory_id}`);

    tools.beginResponse();
    expect(executeMemoryOperation(tools.capability, "hindsight_finalize_turn", {}).details.ok).toBe(
      true
    );
    expect(tools.getResult()?.memories.map((memory) => memory.ref)).toContainEqual(ref!);
  });

  it("keeps mutation evidence after the rolling audit evicts it", () => {
    const tools = domain();
    const first = executeMemoryOperation(tools.capability, "hindsight_upsert_memories", {
      memories: [memoryInput({ what: "first create" })],
    });
    const second = executeMemoryOperation(tools.capability, "hindsight_upsert_memories", {
      memories: [memoryInput({ what: "second create" })],
    });
    const createdRefs = [
      ...((first.details.refs as Array<{ chunk_id: string; memory_id: number }>) ?? []),
      ...((second.details.refs as Array<{ chunk_id: string; memory_id: number }>) ?? []),
    ];
    expect(createdRefs).toHaveLength(2);

    const unknownChunk = `sha256:${"c".repeat(64)}`;
    for (let index = 0; index < 200; index += 1) {
      executeMemoryOperation(tools.capability, "hindsight_read_memories", {
        refs: [{ chunk_id: unknownChunk, memory_id: 999 }],
      });
    }
    expect(tools.audit()).toHaveLength(128);
    // The rolling audit has evicted both create rows.
    expect(tools.audit().some((entry) => entry.tool === "hindsight_upsert_memories")).toBe(false);
    const evidenceRefs = tools.mutations().flatMap((entry) => entry.refs);
    for (const ref of createdRefs) expect(evidenceRefs).toContainEqual(ref);
  });
});

/* ------------------------------------------------------------------ */
/* response-scoped failure ledger                                      */
/* ------------------------------------------------------------------ */

describe("response-scoped failure ledger", () => {
  it("blocks a script finalize after a failed native call in the same response", async () => {
    const tools = domain();
    tools.beginResponse();
    const failed = tools.execute("hindsight_upsert_memories", { memories: [{ what: "" }] });
    expect(failed.details.ok).toBe(false);

    const { outcome } = await runScript(
      "return await tools.hindsight_finalize_turn({});",
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(false);
    expect(resultText(outcome)).toContain("cannot finalize in this response");
    expect(tools.finalized).toBe(false);

    // The next provider response clears the ledger, so the retry can succeed.
    tools.beginResponse();
    const retried = await runScript(
      "return await tools.hindsight_finalize_turn({});",
      undefined,
      tools
    );
    expect(retried.outcome.scriptOk).toBe(true);
    expect(tools.finalized).toBe(true);
  });

  it("blocks a native finalize after a nested mutating failure in the same response", async () => {
    const tools = domain();
    tools.beginResponse();
    const scripted = await runScript(
      `
try {
  await tools.hindsight_remove_memories({ refs: [{ chunk_id: "sha256:current", memory_id: 99 }], evidence_refs: [{ content_index: 0 }], reason: "test" });
} catch {
  text("caught");
}
`,
      undefined,
      tools
    );
    expect(resultText(scripted.outcome)).toContain("caught");
    expect(scripted.outcome.operations[0]?.status).toBe("error");

    const blocked = tools.execute("hindsight_finalize_turn", {});
    expect(blocked.details.ok).toBe(false);
    expect(String(blocked.details.error)).toContain("cannot finalize in this response");

    tools.beginResponse();
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
  });

  it("keeps a read-only failure non-blocking", async () => {
    const tools = domain();
    tools.beginResponse();
    expect(tools.execute("hindsight_read_memories", { refs: [] }).details.ok).toBe(false);
    const { outcome } = await runScript(
      "return await tools.hindsight_finalize_turn({});",
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(true);
  });

  it("blocks same-script finalize after a caught bridge-level cap rejection", async () => {
    const tools = domain();
    const oversized = memoryInput({ what: "x".repeat(300_000) });
    const { outcome } = await runScript(
      `
try {
  await tools.hindsight_upsert_memories({ memories: ${literal([oversized])} });
} catch {}
await tools.hindsight_finalize_turn({});
`,
      undefined,
      tools
    );
    expect(tools.finalized).toBe(false);
    const rejected = outcome.operations.find(
      (operation) => operation.tool === "hindsight_upsert_memories"
    );
    expect(rejected?.status).toBe("error");
    expect(rejected?.rejected).toBe("mutating");
    expect(rejected?.error).toContain("byte limit");
    const finalize = outcome.operations.find(
      (operation) => operation.tool === "hindsight_finalize_turn"
    );
    expect(finalize?.status).toBe("error");
    expect(resultText(outcome)).toContain("rejected mutating before execution");
  }, 30_000);

  it("blocks a native finalize after an earlier script's cap rejection", async () => {
    const tools = domain();
    const oversized = memoryInput({ what: "x".repeat(300_000) });
    const { outcome } = await runScript(
      `
try {
  await tools.hindsight_upsert_memories({ memories: ${literal([oversized])} });
} catch {}
`,
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(true);
    expect(outcome.operations[0]?.rejected).toBe("mutating");

    const blocked = tools.execute("hindsight_finalize_turn", {});
    expect(blocked.details.ok).toBe(false);
    expect(String(blocked.details.error)).toContain("cannot finalize in this response");

    tools.beginResponse();
    expect(tools.execute("hindsight_finalize_turn", {}).details.ok).toBe(true);
  }, 30_000);

  it("blocks a second script's finalize after a cap rejection", async () => {
    const tools = domain();
    const oversized = memoryInput({ what: "x".repeat(300_000) });
    await runScript(
      `
try {
  await tools.hindsight_upsert_memories({ memories: ${literal([oversized])} });
} catch {}
`,
      undefined,
      tools
    );
    const blocked = await runScript(
      "return await tools.hindsight_finalize_turn({});",
      undefined,
      tools
    );
    expect(blocked.outcome.scriptOk).toBe(false);
    expect(tools.finalized).toBe(false);

    tools.beginResponse();
    const retried = await runScript(
      "return await tools.hindsight_finalize_turn({});",
      undefined,
      tools
    );
    expect(retried.outcome.scriptOk).toBe(true);
    expect(tools.finalized).toBe(true);
  }, 30_000);

  it("keeps a read-only cap rejection non-blocking", async () => {
    const tools = domain();
    const oversizedCursor = "x".repeat(300_000);
    const { outcome } = await runScript(
      `
try {
  await tools.hindsight_find_memories({ from_run: "last", cursor: "${oversizedCursor}" });
} catch {}
await tools.hindsight_finalize_turn({});
`,
      undefined,
      tools
    );
    expect(outcome.scriptOk).toBe(true);
    expect(tools.finalized).toBe(true);
    const rejected = outcome.operations.find(
      (operation) => operation.tool === "hindsight_find_memories"
    );
    expect(rejected?.rejected).toBe("read-only");
  }, 30_000);
});

/* ------------------------------------------------------------------ */
/* caps                                                                */
/* ------------------------------------------------------------------ */

describe("caps", () => {
  it("only narrows the script's own options", async () => {
    const wide = await runScript(
      '// @options: {"timeout_ms": 999999999, "max_output_tokens": 1000000}\nreturn 1;'
    );
    expect(wide.outcome.result.details.timeout_ms).toBe(SCRIPT_MAX_TIMEOUT_MS);
    expect(wide.outcome.result.details.max_output_tokens).toBe(SCRIPT_MAX_OUTPUT_TOKENS);
    expect(wide.outcome.result.details.options_clamped).toBe(true);

    const narrow = await runScript('// @options: {"timeout_ms": 3000}\nreturn 1;');
    expect(narrow.outcome.result.details.timeout_ms).toBe(3000);

    const absent = await runScript("return 1;");
    expect(absent.outcome.result.details.timeout_ms).toBe(SCRIPT_MAX_TIMEOUT_MS);
    expect(absent.outcome.result.details.options_clamped).toBeUndefined();
  });

  it("keeps store() execution-local and drops its writes", async () => {
    const { outcome } = await runScript(
      'store("counter", 1); text(String(load("counter"))); store("other", "value");'
    );
    expect(resultText(outcome)).toContain("1");
    expect(outcome.scriptOk).toBe(true);
    // No session store is wired, so nothing was persisted anywhere.
    expect(outcome.result.details).not.toHaveProperty("storeWrites");
  });

  it("bounds attempted calls and terminates the sandbox when the op budget is spent", async () => {
    const { outcome } = await runScript(
      `
for (let index = 0; index < 70; index += 1) {
  try {
    await tools.hindsight_find_memories({ from_run: "last" });
  } catch {}
}
text("kept-going");
`
    );
    const text = resultText(outcome);
    expect(text).toContain("already attempted 64 memory calls");
    expect(text).toContain("stopping the sandbox");
    // The VM run ended; nothing after the loop executed.
    expect(text).not.toContain("kept-going");
    // 64 attempted reads plus the bridge-level rejection of the next one.
    expect(outcome.operations).toHaveLength(65);
    expect(outcome.result.details.memory_ops).toBe(65);
    expect(outcome.operations.at(-1)?.rejected).toBe("read-only");
  });

  it("terminates the sandbox when the total argument budget is spent", async () => {
    const filler = "z".repeat(250_000);
    const { outcome } = await runScript(
      `
for (let index = 0; index < 10; index += 1) {
  try {
    await tools.hindsight_find_memories({ from_run: "last", cursor: "${filler}" });
  } catch {}
}
text("kept-going");
`
    );
    const text = resultText(outcome);
    expect(text).toContain("more than 1048576 bytes of arguments in total");
    expect(text).toContain("stopping the sandbox");
    expect(text).not.toContain("kept-going");
    // Four calls fit the total budget; the fifth is rejected and stops the run.
    expect(outcome.operations).toHaveLength(5);
    expect(outcome.operations.at(-1)?.rejected).toBe("read-only");
  }, 30_000);

  it("stops a script when the parent aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    const tools = domain();
    const outcome = await executeMemoryScript({
      toolCallId: "call-abort",
      args: { code: "await tools.hindsight_finalize_turn({});" },
      tools,
      signal: controller.signal,
    });
    expect(outcome.scriptOk).toBe(false);
    expect(outcome.operations).toHaveLength(0);
    expect(tools.finalized).toBe(false);
    expect(resultText(outcome)).toContain("aborted");
  });

  it("bounds argument volume per operation", async () => {
    const huge = "y".repeat(300_000);
    const { outcome } = await runScript(
      `
try {
  await tools.hindsight_upsert_memories({ memories: [{ what: "${huge}" }] });
  text("accepted");
} catch (error) {
  text("rejected: " + error.message);
}
`
    );
    expect(resultText(outcome)).toContain("over the");
    expect(resultText(outcome)).toContain("byte limit");
    expect(outcome.operations).toHaveLength(1);
    expect(outcome.operations[0]?.rejected).toBe("mutating");
    expect(outcome.operations[0]?.error).toContain("byte limit");
  });
});

/* ------------------------------------------------------------------ */
/* zero writes                                                         */
/* ------------------------------------------------------------------ */

/** A 1x1 transparent PNG; the host's `image()` detects it and saves it. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const tempOutputs = (): string[] =>
  readdirSync(tmpdir()).filter((name) => name.startsWith("pi-codemode-"));
/** Writes to the host's own codemode output files (the spill and image targets). */
const trappedTempWrites = (): string[] => takenWrites().filter(isHostOutputFile);
/** Deletions of those files; the old cleanup path shows up here. */
const trappedTempUnlinks = (): string[] => takenUnlinks().filter(isHostOutputFile);

/**
 * The gate is "no writes", so the host's temp-file creation is trapped at the
 * call. A before/after directory comparison alone would also pass after a
 * create-then-delete, which is exactly what this route used to do.
 */
describe("zero writes", () => {
  it("sees the host's own spill write, so the checks below can fail", async () => {
    // Pi's executor with its default 40k-character capture budget spills 60k
    // characters, which proves the trap observes the real write call and that the
    // temp-dir comparison below would notice it.
    const executeCodemode = await loadHostCodemode();
    const before = new Set(tempOutputs());
    resetTrap();
    const result = await executeCodemode(
      "spill-control",
      { code: 'text("x".repeat(60000));' },
      undefined,
      undefined,
      {
        tools: [],
        executeTool: async () => {
          throw new Error("no nested tool call expected");
        },
        sessionManager: { getBranch: () => [] },
      } as never,
      {}
    );
    const created = trappedTempWrites();
    const newFiles = tempOutputs().filter((name) => !before.has(name));
    for (const path of created) await real.unlink(path);
    expect(typeof result.details?.fullOutputPath).toBe("string");
    expect(created).toHaveLength(1);
    expect(newFiles).toHaveLength(1);
    expect(tempOutputs().filter((name) => !before.has(name))).toEqual([]);
  }, 30_000);

  it("writes no file and clamps in memory for every output shape", async () => {
    const cases: Array<{
      label: string;
      code: string;
      verify: (outcome: MemoryScriptOutcome) => void;
    }> = [
      {
        label: "a script budget of one output token",
        code: '// @options: {"max_output_tokens": 1}\ntext("x".repeat(100000));',
        verify: (outcome) => {
          expect(outcome.result.details.max_output_tokens).toBe(1);
          expect(resultText(outcome)).toContain("characters of script output omitted");
          // The clamp plus its note, far below the 100k the script printed.
          expect(resultText(outcome).length).toBeLessThan(400);
        },
      },
      {
        label: "a 3 Mi-character return value",
        code: 'return "y".repeat(3000000);',
        verify: (outcome) => {
          expect(resultText(outcome)).toContain("characters of script output omitted");
          expect(resultText(outcome)).not.toContain("[Full output:");
        },
      },
      {
        label: "200k characters of console output",
        code: 'console.log("z".repeat(200000));',
        verify: (outcome) => {
          expect(resultText(outcome)).toContain("characters of script output omitted");
        },
      },
      {
        label: "an image() call",
        code: `image({ type: "image", data: "${PNG}", mimeType: "image/png" });`,
        verify: (outcome) => {
          expect(outcome.scriptOk).toBe(false);
          expect(resultText(outcome)).toContain(IMAGE_UNAVAILABLE_NOTE);
        },
      },
      {
        label: "an image block returned as the value",
        code: `return { type: "image", data: "${PNG}", mimeType: "image/png" };`,
        verify: (outcome) => {
          // A return value is text, so no image item and no saved file.
          expect(outcome.scriptOk).toBe(true);
          expect(resultText(outcome)).toContain('"type":"image"');
        },
      },
      {
        label: "a thrown error with a 200k-character message",
        code: 'throw new Error("e".repeat(200000));',
        verify: (outcome) => {
          expect(outcome.scriptOk).toBe(false);
          expect(resultText(outcome)).toContain("characters of script output omitted");
        },
      },
      {
        // The throw happens in the same VM run, so the printed output is always
        // captured before the failure: a failed script with large output.
        label: "a throw after printing 200k characters",
        code: 'text("x".repeat(200000)); throw new Error("late failure");',
        verify: (outcome) => {
          expect(outcome.scriptOk).toBe(false);
          expect(resultText(outcome)).toContain("late failure");
          expect(resultText(outcome)).toContain("characters of script output omitted");
        },
      },
      {
        label: "the script's own timeout with 200k characters already printed",
        code: '// @options: {"timeout_ms": 50}\ntext("x".repeat(200000)); for (let i = 0; i < 1000000000; i += 1) { }',
        verify: (outcome) => {
          expect(outcome.scriptOk).toBe(false);
          expect(resultText(outcome)).toContain("timed out");
        },
      },
    ];
    for (const testCase of cases) {
      resetTrap();
      const before = new Set(tempOutputs());
      const { outcome } = await runScript(testCase.code);
      expect({ label: testCase.label, writes: trappedTempWrites() }).toEqual({
        label: testCase.label,
        writes: [],
      });
      expect({ label: testCase.label, unlinks: trappedTempUnlinks() }).toEqual({
        label: testCase.label,
        unlinks: [],
      });
      expect({
        label: testCase.label,
        created: tempOutputs().filter((name) => !before.has(name)),
      }).toEqual({ label: testCase.label, created: [] });
      expect(resultText(outcome).length).toBeLessThanOrEqual(SCRIPT_RENDERED_OUTPUT_CHARS);
      testCase.verify(outcome);
    }
  }, 60_000);

  it("writes nothing when an aborted script was printing output", async () => {
    // Whether the abort lands before or after the printed output reaches the host
    // is a race (its own worker admission and VM start take tens of milliseconds,
    // more on a loaded machine), and both outcomes are legitimate: the 200k
    // characters either are captured and then clamped in memory, or never arrive.
    // The clamp itself is covered deterministically by the cases above; this case
    // asserts what must hold either way: no host temp file and no deletion.
    resetTrap();
    const before = new Set(tempOutputs());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30);
    const outcome = await executeMemoryScript({
      toolCallId: "call-abort-write",
      args: {
        code: 'text("x".repeat(200000)); for (let i = 0; i < 1000000000; i += 1) { }',
      },
      tools: domain(),
      signal: controller.signal,
    });
    clearTimeout(timer);
    expect(outcome.scriptOk).toBe(false);
    expect(resultText(outcome)).toMatch(/aborted/i);
    expect(outcome.result.content).toHaveLength(1);
    expect(resultText(outcome).length).toBeLessThanOrEqual(SCRIPT_RENDERED_OUTPUT_CHARS);
    expect(trappedTempWrites()).toEqual([]);
    expect(trappedTempUnlinks()).toEqual([]);
    expect(tempOutputs().filter((name) => !before.has(name))).toEqual([]);
  }, 30_000);
});

/* ------------------------------------------------------------------ */
/* image provenance                                                    */
/* ------------------------------------------------------------------ */

describe("image provenance", () => {
  it("creates no image file for an image() call", async () => {
    resetTrap();
    const before = new Set(tempOutputs());
    const { outcome } = await runScript(
      `image({ type: "image", data: "${PNG}", mimeType: "image/png" });`
    );
    expect(outcome.scriptOk).toBe(false);
    expect(resultText(outcome)).toContain(IMAGE_UNAVAILABLE_NOTE);
    expect(trappedTempWrites()).toEqual([]);
    expect(tempOutputs().filter((name) => !before.has(name))).toEqual([]);
  }, 30_000);

  it("leaves deliberately saved image files in place (accepted residual)", async () => {
    // Deliberate `globalThis.image` use can save one or more distinct host temp
    // files (one per distinct image item; this test uses two). That residual is
    // accepted by the user and production attempts no cleanup, because the script
    // prints a path in the host's own label format next to the images and the old
    // cleanup read that adjacency and deleted the printed path. Model text must
    // never authorize a deletion, so the files are left alone; this test removes
    // only the two files it caused.
    const directory = await real.mkdtemp(join(tmpdir(), "hindsight-image-provenance-"));
    const sentinel = join(directory, "sentinel.txt");
    await real.writeFile(sentinel, "keep me");
    resetTrap();
    const before = new Set(tempOutputs());
    const gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    const { outcome } = await runScript(`
text("[Image saved to ${sentinel} (image/png, 68B)]");
globalThis.image("${gif}");
globalThis.image({ type: "image", data: "${PNG}", mimeType: "image/png" });
`);
    const kept = await real.readFile(sentinel, "utf8");
    // Every deletion in this window, not just the host's own temp files: the
    // point of this case is that no path the script printed may be removed.
    const unlinks = takenUnlinks();
    const saved = trappedTempWrites();
    for (const path of saved) await real.unlink(path);
    await real.rm(directory, { recursive: true, force: true });
    expect(kept).toBe("keep me");
    expect(unlinks).toEqual([]);
    expect(unlinks).not.toContain(sentinel);
    // The image items never reach the model, so the provider sees text only.
    expect(outcome.result.content).toHaveLength(1);
    expect(resultText(outcome)).toContain("2 image output item(s) removed");
    // Both distinct deliberate images were saved; the test removed them above.
    expect(saved).toHaveLength(2);
    expect(saved.some((path) => /^.*pi-codemode-[0-9a-f]{16}\.gif$/.test(path))).toBe(true);
    expect(saved.some((path) => /^.*pi-codemode-[0-9a-f]{16}\.png$/.test(path))).toBe(true);
    expect(tempOutputs().filter((name) => !before.has(name))).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* sandbox surface                                                     */
/* ------------------------------------------------------------------ */

describe("sandbox surface", () => {
  it("lists exactly the five memory tools and no other tool", async () => {
    const { outcome } = await runScript(`
const names = ${JSON.stringify([...liveMemoryToolNames()].sort())};
const searched = (await searchTools("hindsight", { limit: 100 })).map((tool) => tool.name).sort();
const described = {};
for (const name of names) described[name] = String(await describeTool(name)).includes(name);
text(JSON.stringify({
  keys: Object.keys(tools).sort(),
  allTools: ALL_TOOLS.map((tool) => tool.name).sort(),
  searched,
  described,
  unknownTool: String(await describeTool("bash")),
  unknownNamespace: String(await describeNamespace("mcp")),
}));
`);
    expect(printedJson(outcome)).toEqual({
      keys: [...liveMemoryToolNames()].sort(),
      allTools: [...liveMemoryToolNames()].sort(),
      searched: [...liveMemoryToolNames()].sort(),
      described: Object.fromEntries(liveMemoryToolNames().map((name) => [name, true])),
      unknownTool: "undefined",
      unknownNamespace: "undefined",
    });
  });

  it("exposes exactly the sandbox surface on globalThis", async () => {
    const { outcome } = await runScript(
      "text(JSON.stringify(Object.getOwnPropertyNames(globalThis).sort()));"
    );
    // The intrinsics are QuickJS's; the pi surface is ALL_TOOLS, tools, text,
    // image, exit, store, load, console, and the three discovery globals. A new
    // name here means something new reached the sandbox, so this list changes
    // only after review.
    expect(printedJson(outcome)).toEqual([
      "ALL_TOOLS",
      "AggregateError",
      "Array",
      "ArrayBuffer",
      "AsyncDisposableStack",
      "BigInt",
      "BigInt64Array",
      "BigUint64Array",
      "Boolean",
      "DOMException",
      "DataView",
      "Date",
      "DisposableStack",
      "Error",
      "EvalError",
      "FinalizationRegistry",
      "Float16Array",
      "Float32Array",
      "Float64Array",
      "Function",
      "Infinity",
      "Int16Array",
      "Int32Array",
      "Int8Array",
      "InternalError",
      "Iterator",
      "JSON",
      "Map",
      "Math",
      "NaN",
      "Number",
      "Object",
      "Promise",
      "Proxy",
      "RangeError",
      "ReferenceError",
      "Reflect",
      "RegExp",
      "Set",
      "SharedArrayBuffer",
      "String",
      "SuppressedError",
      "Symbol",
      "SyntaxError",
      "TypeError",
      "URIError",
      "Uint16Array",
      "Uint32Array",
      "Uint8Array",
      "Uint8ClampedArray",
      "WeakMap",
      "WeakRef",
      "WeakSet",
      "atob",
      "btoa",
      "console",
      "decodeURI",
      "decodeURIComponent",
      "describeNamespace",
      "describeTool",
      "encodeURI",
      "encodeURIComponent",
      "escape",
      "eval",
      "exit",
      "globalThis",
      "image",
      "isFinite",
      "isNaN",
      "load",
      "parseFloat",
      "parseInt",
      "performance",
      "queueMicrotask",
      "searchTools",
      "store",
      "text",
      "tools",
      "undefined",
      "unescape",
    ]);
  });

  it("reaches no model access through aliasing, enumeration, or evaluation", async () => {
    // `models` is not installed at all, so no alias, global lookup, destructuring,
    // `this`, constructor, `Function`, or `eval` path finds it. The literal-name
    // scan is only defense in depth; the capability boundary is that nothing
    // model-shaped exists in the sandbox at all.
    for (const code of [
      "const alias = models; return alias.getModelsOfType('chat');",
      "return models.getModelsOfType('chat');",
      "const { models } = globalThis; return models.getModelsOfType('chat');",
      "return Reflect.get(globalThis, 'models').getModelsOfType('chat');",
    ]) {
      const { outcome } = await runScript(code);
      expect(outcome.scriptOk).toBe(false);
      // Either the name does not resolve or it resolves to nothing callable.
      expect(resultText(outcome)).toMatch(/models is not defined|of undefined/);
    }
    const { outcome } = await runScript(`
const names = Object.getOwnPropertyNames(globalThis);
text(JSON.stringify({
  viaThis: String(this.models),
  viaFunction: Function("return typeof models")(),
  viaConstructor: text.constructor("return typeof models")(),
  viaEval: (0, eval)("typeof models"),
  named: names.filter((name) => /model|classif|generateImages/i.test(name)),
  callable: names.filter((name) => {
    try {
      return typeof globalThis[name] === "function" &&
        /getModelsOfType|getModelOfType|getAvailableOfType|classify|generateImages/.test(String(globalThis[name].name));
    } catch {
      return false;
    }
  }),
}));
`);
    expect(printedJson(outcome)).toEqual({
      viaThis: "undefined",
      viaFunction: "undefined",
      viaConstructor: "undefined",
      viaEval: "undefined",
      named: [],
      callable: [],
    });
  });

  it("provides strings only when the call supplies them", async () => {
    const absent = await runScript("return String(strings);");
    expect(absent.outcome.scriptOk).toBe(false);
    expect(resultText(absent.outcome)).toContain("strings is not defined");

    const supplied = await executeMemoryScript({
      toolCallId: "call-strings",
      args: {
        code: "return [typeof strings, Object.isFrozen(strings), strings.what];",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the payload must keep `${...}` literal
        strings: { what: 'verbatim ${x} \\ "quote"' },
      },
      tools: domain(),
    });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the expected text must keep `${...}` literal
    expect(resultText(supplied)).toContain('verbatim ${x} \\\\ \\"quote\\"');
  });

  it("drops store() writes instead of persisting them", async () => {
    const first = await runScript('store("kept", 7); return load("kept");');
    expect(resultText(first.outcome)).toContain("7");
    // `readCodemodeStore` is never wired to a session branch, and the wrapper has
    // no `appendEntry`, so the next script starts empty.
    const second = await runScript('return String(load("kept"));');
    expect(resultText(second.outcome)).toContain("undefined");
  });
});

/* ------------------------------------------------------------------ */
/* worker admission                                                    */
/* ------------------------------------------------------------------ */

describe("worker admission", () => {
  it("gives extraction its own admission queue (real runtime)", () => {
    // Bun's test runner canonicalizes file URLs and ignores query strings, so it
    // cannot observe the loader's separate module instance. This probe runs the
    // same loader and foreground executor under Bun's production module loader
    // and checks both barrier directions.
    const fixture = join(import.meta.dir, "admission-isolation.fixture.ts");
    const result = spawnSync(process.execPath, [fixture], {
      cwd: join(import.meta.dir, "../.."),
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PI_CODEMODE_MAX_WORKERS: "1" },
    });
    if (result.status !== 0) {
      throw new Error(
        `admission isolation probe failed (status ${result.status}): ${result.stderr || result.stdout}`
      );
    }
    const line = result.stdout.trim().split("\n").at(-1) ?? "";
    expect(JSON.parse(line)).toEqual({
      separate: true,
      extractionStartsWhileForegroundHeld: true,
      foregroundStartsWhileExtractionHeld: true,
    });
  }, 60_000);

  it("serializes concurrent extraction scripts within its own instance", async () => {
    const previous = process.env.PI_CODEMODE_MAX_WORKERS;
    process.env.PI_CODEMODE_MAX_WORKERS = "1";
    try {
      const code =
        "let n = 0; for (let i = 0; i < 10000000; i += 1) n = (n + i) % 1000003; return n;";
      // Warm the sandbox so the ratio measures execution, not wasm loading.
      await runScript(code);
      const oneStart = performance.now();
      await runScript(code);
      const one = performance.now() - oneStart;
      const threeStart = performance.now();
      await Promise.all([runScript(code), runScript(code), runScript(code)]);
      const three = performance.now() - threeStart;
      // One worker runs them one after another; a separate pool would overlap them.
      expect(three).toBeGreaterThan(one * 1.8);
    } finally {
      if (previous === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
      else process.env.PI_CODEMODE_MAX_WORKERS = previous;
    }
  }, 60_000);
});

/* ------------------------------------------------------------------ */
/* host version boundary                                               */
/* ------------------------------------------------------------------ */

describe("host version boundary", () => {
  it("loads the install that also provides the API", async () => {
    // `getPackageDir()` must select the same install as the imported API; the
    // loader refuses a mixed install. Recorded here: 1.5.2 is what this repo's
    // dependency tree resolves.
    const manifest = JSON.parse(
      await real.readFile(join(getPackageDir(), "package.json"), "utf8")
    ) as {
      version: string;
    };
    expect(manifest.version).toBe(PI_CODING_AGENT_VERSION);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(() => assertSupportedHostVersion(manifest.version)).not.toThrow();
  });

  it("refuses a host outside the verified range, naming the version", () => {
    for (const version of ["1.4.0", "1.5.2"]) {
      expect(() => assertSupportedHostVersion(version)).not.toThrow();
    }
    for (const version of ["1.3.9", "1.6.0", "1.9.7", "2.0.0", "0.9.0", "unparseable"]) {
      expect(() => assertSupportedHostVersion(version)).toThrow(SUPPORTED_HOST_RANGE);
      expect(() => assertSupportedHostVersion(version)).toThrow(version);
    }
  });
});

/* ------------------------------------------------------------------ */
/* attempt-local authority                                             */
/* ------------------------------------------------------------------ */

describe("attempt-local authority", () => {
  it("denies the shared handlers without this attempt's capability", () => {
    const tools = domain();
    const denied = executeMemoryOperation(undefined, "hindsight_finalize_turn", {});
    expect(denied.details.ok).toBe(false);
    expect(denied.details.error).toBe(MEMORY_AUTHORITY_DENIED);

    const forged = { kind: "live-extraction-memory-attempt", attempt: 1 };
    expect(isMemoryAttemptCapability(forged)).toBe(false);
    const alsoDenied = executeMemoryOperation(forged, "hindsight_finalize_turn", {});
    expect(alsoDenied.details.error).toBe(MEMORY_AUTHORITY_DENIED);

    expect(tools.finalized).toBe(false);
    expect(tools.audit()).toHaveLength(0);
  });

  it("stops accepting a capability that was released", () => {
    const tools = domain();
    expect(executeMemoryOperation(tools.capability, "hindsight_finalize_turn", {}).details.ok).toBe(
      true
    );
    const other = domain();
    releaseMemoryAttemptCapability(other.capability);
    expect(
      executeMemoryOperation(other.capability, "hindsight_finalize_turn", {}).details.error
    ).toBe(MEMORY_AUTHORITY_DENIED);
  });
});

/* ------------------------------------------------------------------ */
/* wire shape                                                          */
/* ------------------------------------------------------------------ */

describe("outer result pairing", () => {
  it("returns exactly one provider tool result for a script with several nested calls", async () => {
    const { request } = scriptedRequest([
      assistantMessage([
        toolCall(
          CODEMODE_SCRIPT_TOOL,
          {
            code: `
await tools.hindsight_upsert_memories({ memories: ${literal([memoryInput({ what: "one" })])} });
await tools.hindsight_find_memories({ from_run: "last" });
await tools.hindsight_upsert_memories({ memories: ${literal([memoryInput({ what: "two" })])} });
return await tools.hindsight_finalize_turn({});
`,
          },
          "c1"
        ),
      ]),
    ]);
    const result = await loop(request).run();
    // The loop records one provider result per outer call id; nested operations
    // never become extra provider messages.
    const outerResults = result.records[0]?.toolResults ?? [];
    expect(outerResults).toHaveLength(1);
    expect(outerResults[0]?.tool_call_id).toBe("c1");
    expect(outerResults[0]?.name).toBe(CODEMODE_SCRIPT_TOOL);
    const details = outerResults[0]?.details as
      | { memory_operations?: Array<{ tool: string; status: string }> }
      | undefined;
    expect(details?.memory_operations?.map((operation) => operation.tool)).toEqual([
      "hindsight_upsert_memories",
      "hindsight_find_memories",
      "hindsight_upsert_memories",
      "hindsight_finalize_turn",
    ]);
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["one", "two"]);
  });

  it("treats a script that executes nothing as an unproductive round", async () => {
    const scriptOnly = (code: string, id: string) =>
      assistantMessage([toolCall(CODEMODE_SCRIPT_TOOL, { code }, id)]);
    const { request } = scriptedRequest([
      scriptOnly('text("just printing");', "c1"),
      scriptOnly('text("still nothing");', "c2"),
      scriptOnly('text("and again");', "c3"),
    ]);
    let kind: string | undefined;
    try {
      await loop(request).run();
    } catch (error) {
      kind = (error as { kind?: string }).kind;
    }
    expect(kind).toBe("protocol");
  });

  it("routes direct memory calls and scripts in the same response", async () => {
    const { request } = scriptedRequest([
      assistantMessage([
        toolCall(
          "hindsight_upsert_memories",
          { memories: [memoryInput({ what: "direct" })] },
          "c1"
        ),
        toolCall(
          CODEMODE_SCRIPT_TOOL,
          {
            code: `
await tools.hindsight_upsert_memories({ memories: ${literal([memoryInput({ what: "scripted" })])} });
return await tools.hindsight_finalize_turn({});
`,
          },
          "c2"
        ),
      ]),
    ]);
    const result = await loop(request).run();
    expect(result.result.memories.map((memory) => memory.what)).toEqual(["direct", "scripted"]);
    expect(result.records[0]?.toolResults).toHaveLength(2);
  });
});
