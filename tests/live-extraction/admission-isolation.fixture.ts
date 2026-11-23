/**
 * Admission-isolation probe run by `bun` (not `bun test`).
 *
 * Bun's test runner canonicalizes file URLs and ignores query strings, so it
 * cannot observe the separate module instance the loader gets in the real
 * runtime. This script runs the same loader and the foreground executor under
 * the production module loader and proves both directions of the start barrier.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { HostExecuteCodemode } from "../../src/live-extraction/codemode-loader";
import { loadHostCodemode } from "../../src/live-extraction/codemode-loader";
import { executeMemoryScript } from "../../src/live-extraction/script-run";
import { createLiveMemoryTools } from "../../src/live-extraction/tools";
import type { LiveSourceChunk } from "../../src/live-extraction/types";

const timestamp = "2026-03-01T00:00:00.000Z";
const chunk: LiveSourceChunk = {
  chunk_id: `sha256:${"a".repeat(64)}`,
  content: [
    {
      entry_id: "e1",
      timestamp,
      message: { role: "user", content: [{ type: "text", text: "source" }] },
    },
  ],
  source_units: [{ message_index: 0 }],
  entry_ids: ["e1"],
  timestamps: [timestamp],
};

function domain() {
  return createLiveMemoryTools({
    priorMemories: [],
    sourceChunks: [chunk],
    currentChunk: chunk,
    committedBlocks: [],
    currentBankLabelGroups: [],
  });
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return true;
}

async function foregroundExecutor(): Promise<HostExecuteCodemode> {
  const lazyUrl = pathToFileURL(
    join(getPackageDir(), "dist/extensions/codemode/execute.lazy.js")
  ).href;
  const lazy = (await import(lazyUrl)) as {
    loadCodemodeExecutor: () => Promise<{ executeCodemode: HostExecuteCodemode }>;
  };
  return (await lazy.loadCodemodeExecutor()).executeCodemode;
}

function heldForeground(executeCodemode: HostExecuteCodemode): {
  run: (code: string) => ReturnType<HostExecuteCodemode>;
  started: Promise<void>;
  release: () => void;
} {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let begin!: () => void;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const ctx = {
    tools: [
      {
        name: "hold",
        label: "hold",
        description: "wait until the probe releases it",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
    executeTool: async () => {
      begin();
      await held;
      return {
        toolCall: { type: "toolCall", id: "nested:hold", name: "hold", arguments: {} },
        result: { content: [{ type: "text", text: "held" }], details: {} },
        isError: false,
      };
    },
    sessionManager: { getBranch: () => [] },
  };
  return {
    run: (code) =>
      executeCodemode("foreground-probe", { code }, undefined, undefined, ctx as never, {}),
    started,
    release,
  };
}

process.env.PI_CODEMODE_MAX_WORKERS = "1";

const foregroundExecute = await foregroundExecutor();
const ours = await loadHostCodemode();
assert.notEqual(ours, foregroundExecute, "loader did not get a separate module instance");
assert.equal(await loadHostCodemode(), ours, "loader did not cache its instance");

// Direction 1: a foreground script holds the only worker; an extraction script
// must still reach its own worker (the audit entry is the start barrier).
{
  const foreground = heldForeground(foregroundExecute);
  const foregroundRun = foreground.run('await tools.hold(); return "foreground done";');
  const tools = domain();
  let extraction: ReturnType<typeof executeMemoryScript> | undefined;
  try {
    await foreground.started;
    extraction = executeMemoryScript({
      toolCallId: "ours-while-foreground-held",
      args: {
        code: 'await tools.hindsight_find_memories({ from_run: "last" }); return "ours";',
      },
      tools,
    });
    assert.equal(
      await waitFor(() => tools.audit().length > 0),
      true,
      "extraction waited behind the foreground worker"
    );
    assert.equal((await extraction).scriptOk, true);
  } finally {
    foreground.release();
    await foregroundRun;
    if (extraction !== undefined) await extraction;
  }
}

// Direction 2: an extraction script is held inside its sandbox; a foreground
// call must still start (the hold tool call is the start barrier).
{
  const tools = domain();
  const controller = new AbortController();
  const extraction = executeMemoryScript({
    toolCallId: "ours-held",
    args: {
      code: 'await tools.hindsight_find_memories({ from_run: "last" }); await new Promise(() => {});',
    },
    tools,
    signal: controller.signal,
  });
  const foreground = heldForeground(foregroundExecute);
  const foregroundRun = foreground.run('await tools.hold(); return "foreground done";');
  try {
    assert.equal(await waitFor(() => tools.audit().length > 0), true, "extraction did not start");
    const startedWhileHeld = await Promise.race([
      foreground.started.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
    ]);
    assert.equal(startedWhileHeld, true, "foreground waited behind the extraction worker");
  } finally {
    controller.abort();
    await extraction;
    foreground.release();
    await foregroundRun;
  }
}

const report = JSON.stringify({
  separate: true,
  extractionStartsWhileForegroundHeld: true,
  foregroundStartsWhileExtractionHeld: true,
});
// The held script's worker can keep Bun's event loop alive for a shutdown grace
// period after the probe has its answer; the process has no other work.
console.log(report);
process.exit(0);
