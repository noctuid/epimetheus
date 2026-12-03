import { afterEach, beforeEach, expect, it } from "bun:test";
import { appendFileSync } from "node:fs";
import { assertLiveSourceReady } from "../../src/live-extraction/guards";
import { markStartupReady, resetRuntimeState } from "../../src/runtime-state";
import { createMockContext, setupTempAgentDir, testConfig } from "../fixtures";

setupTempAgentDir("live-guards");
let sequence = 0;
beforeEach(() => {
  resetRuntimeState();
  markStartupReady();
});
afterEach(() => resetRuntimeState());

function source(method: unknown = "main-agent-live") {
  const sessionId = `live-guard-${++sequence}`;
  const ctx = createMockContext({ _sessionId: sessionId });
  const sessionPath = ctx.sessionManager.getSessionFile()!;
  appendFileSync(
    sessionPath,
    `${JSON.stringify({ type: "custom", customType: "hindsight-meta", data: { retained: true, extractionMethod: method } })}\n`
  );
  return { sessionPath, sessionId, frozenBankId: testConfig.bankId, config: testConfig };
}

it("live extraction does not require an extra-context acknowledgment", () => {
  const options = source();
  expect(
    assertLiveSourceReady({
      ...options,
      config: { ...testConfig, requireExtraContextBeforeFlush: true },
    }).header.id
  ).toBe(options.sessionId);
});

it("disabling retention stops later model work without modifying source history", () => {
  const options = source();
  expect(() => assertLiveSourceReady(options)).not.toThrow();
  appendFileSync(
    options.sessionPath,
    `${JSON.stringify({ type: "custom", customType: "hindsight-meta", data: { retained: false } })}\n`
  );
  expect(() => assertLiveSourceReady(options)).toThrow("does not allow retention");
});

it("switching methods prevents adopting a late live result", () => {
  const options = source();
  expect(() => assertLiveSourceReady(options)).not.toThrow();
  appendFileSync(
    options.sessionPath,
    `${JSON.stringify({ type: "custom", customType: "hindsight-meta", data: { extractionMethod: "retain" } })}\n`
  );
  expect(() => assertLiveSourceReady(options)).toThrow("no longer selects main-agent-live");
});

it("an invalid recorded method never falls back to the configured live default", () => {
  const options = source("unknown-method");
  expect(() =>
    assertLiveSourceReady({
      ...options,
      config: { ...testConfig, defaultExtractionMethod: "main-agent-live" },
    })
  ).toThrow("no longer selects main-agent-live");
});

it("a changed bank blocks saved work before model calls", () => {
  const options = source();
  expect(() =>
    assertLiveSourceReady({ ...options, config: { ...testConfig, bankId: "another-bank" } })
  ).toThrow("target bank changed");
});

it("an interrupted extraction cannot adopt staged mutations", () => {
  const options = source();
  const abort = new AbortController();
  abort.abort();
  expect(() => assertLiveSourceReady({ ...options, signal: abort.signal })).toThrow("interrupted");
});

it("degraded startup blocks extraction without changing the session selection", () => {
  const options = source();
  resetRuntimeState();
  expect(() => assertLiveSourceReady(options)).toThrow("readiness has not completed");
  markStartupReady();
  expect(() => assertLiveSourceReady(options)).not.toThrow();
});
