import { describe, expect, it, mock } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { parseSessionFile } from "../src/document";
import { enrollSourceExtractionMethod } from "../src/extraction/enrollment";
import { getRecordedExtractionMethod } from "../src/meta";
import { createMockContext, setupTempAgentDir, testConfig } from "./fixtures";

setupTempAgentDir("extraction-enrollment");

describe("source extraction enrollment", () => {
  for (const finalNewline of [true, false]) {
    it(`enrolls a source ${finalNewline ? "with" : "without"} a final newline without malformed-line warnings`, () => {
      const sessionId = `enrollment-delimiter-${finalNewline}`;
      const ctx = createMockContext({ _sessionId: sessionId });
      const sessionPath = ctx.sessionManager.getSessionFile()!;
      if (!finalNewline) writeFileSync(sessionPath, readFileSync(sessionPath, "utf8").trimEnd());
      const before = readFileSync(sessionPath, "utf8");
      const warn = mock();
      const previousWarn = console.warn;
      console.warn = warn;
      try {
        enrollSourceExtractionMethod({
          ctx,
          sessionId,
          sessionPath,
          config: testConfig,
          expectedMethod: "retain",
        });
        const parsed = parseSessionFile(sessionPath);
        expect(getRecordedExtractionMethod(parsed.entries)).toBe("retain");
        expect(readFileSync(sessionPath, "utf8").startsWith(before)).toBe(true);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        console.warn = previousWarn;
      }
    });
  }

  it("appends the default selection without rewriting history or making a pending marker", () => {
    const ctx = createMockContext({
      _sessionId: "enrollment-source",
      _extraContext: "quoted fiction",
    });
    const sessionPath = ctx.sessionManager.getSessionFile()!;
    const before = readFileSync(sessionPath, "utf8");
    expect(
      enrollSourceExtractionMethod({
        ctx,
        sessionPath,
        sessionId: "enrollment-source",
        config: testConfig,
        expectedMethod: "retain",
      })
    ).toBe("retain");
    expect(readFileSync(sessionPath, "utf8").startsWith(before)).toBe(true);
    const { entries } = parseSessionFile(sessionPath);
    expect(getRecordedExtractionMethod(entries)).toBe("retain");
    expect(entries.at(-1)?.data).toMatchObject({
      retained: true,
      extraContext: "quoted fiction",
      extractionMethod: "retain",
    });
    const { hasPendingFlag } = require("../src/queue") as typeof import("../src/queue");
    expect(hasPendingFlag("enrollment-source")).toBe(false);
  });

  it("does not append another selection when the default changes", () => {
    const ctx = createMockContext({ _sessionId: "enrollment-sticky" });
    const sessionPath = ctx.sessionManager.getSessionFile()!;
    const options = {
      ctx,
      sessionPath,
      sessionId: "enrollment-sticky",
      config: testConfig,
      expectedMethod: "retain" as const,
    };
    enrollSourceExtractionMethod(options);
    const before = readFileSync(sessionPath, "utf8");
    expect(
      enrollSourceExtractionMethod({
        ...options,
        config: { ...testConfig, defaultExtractionMethod: "main-agent-live" },
      })
    ).toBe("retain");
    expect(readFileSync(sessionPath, "utf8")).toBe(before);
  });

  it("keeps a recorded selection across later unrelated metadata", () => {
    const ctx = createMockContext({ _sessionId: "enrollment-unrelated" });
    const sessionPath = ctx.sessionManager.getSessionFile()!;
    enrollSourceExtractionMethod({
      ctx,
      sessionPath,
      sessionId: "enrollment-unrelated",
      config: { ...testConfig, defaultExtractionMethod: "main-agent-live" },
      expectedMethod: "main-agent-live",
    });
    appendFileSync(
      sessionPath,
      `${JSON.stringify({ type: "custom", customType: "hindsight-meta", data: { tags: ["changed"] } })}\n`
    );
    const before = readFileSync(sessionPath, "utf8");
    expect(
      enrollSourceExtractionMethod({
        ctx,
        sessionPath,
        sessionId: "enrollment-unrelated",
        config: testConfig,
        expectedMethod: "main-agent-live",
      })
    ).toBe("main-agent-live");
    expect(readFileSync(sessionPath, "utf8")).toBe(before);
  });

  it("uses the foreground Pi writer only for the matching source session", () => {
    const ctx = createMockContext({ _sessionId: "enrollment-foreground" });
    const sessionPath = ctx.sessionManager.getSessionFile()!;
    const before = readFileSync(sessionPath, "utf8");
    const appendEntry = mock();
    enrollSourceExtractionMethod({
      ctx,
      sessionPath,
      sessionId: "enrollment-foreground",
      config: testConfig,
      expectedMethod: "retain",
      metadataWriter: { appendEntry },
    });
    expect(appendEntry).toHaveBeenCalledWith(
      "hindsight-meta",
      expect.objectContaining({ extractionMethod: "retain" })
    );
    expect(readFileSync(sessionPath, "utf8")).toBe(before);
  });

  it("does not enroll the active TUI while ingesting an inactive source", () => {
    const ctx = createMockContext({ _sessionId: "enrollment-active" });
    const source = createMockContext({ _sessionId: "enrollment-inactive" });
    const sessionPath = source.sessionManager.getSessionFile()!;
    const appendEntry = mock();
    enrollSourceExtractionMethod({
      ctx,
      sessionPath,
      sessionId: "enrollment-inactive",
      config: testConfig,
      expectedMethod: "retain",
      metadataWriter: { appendEntry },
    });
    expect(appendEntry).not.toHaveBeenCalled();
    expect(getRecordedExtractionMethod(parseSessionFile(sessionPath).entries)).toBe("retain");
    expect(
      getRecordedExtractionMethod(parseSessionFile(ctx.sessionManager.getSessionFile()!).entries)
    ).toBeUndefined();
  });

  it("rejects a selection or identity change without appending metadata", () => {
    const ctx = createMockContext({ _sessionId: "enrollment-change" });
    const sessionPath = ctx.sessionManager.getSessionFile()!;
    const before = readFileSync(sessionPath, "utf8");
    expect(() =>
      enrollSourceExtractionMethod({
        ctx,
        sessionPath,
        sessionId: "enrollment-change",
        config: { ...testConfig, defaultExtractionMethod: "main-agent-live" },
        expectedMethod: "retain",
      })
    ).toThrow("method changed");
    expect(() =>
      enrollSourceExtractionMethod({
        ctx,
        sessionPath,
        sessionId: "another-source",
        config: testConfig,
        expectedMethod: "retain",
      })
    ).toThrow("identity changed");
    expect(readFileSync(sessionPath, "utf8")).toBe(before);
  });

  it("never treats malformed recorded choices as ordinary Retain", () => {
    const ctx = createMockContext({ _sessionId: "enrollment-invalid" });
    const sessionPath = ctx.sessionManager.getSessionFile()!;
    appendFileSync(
      sessionPath,
      `${JSON.stringify({ type: "custom", customType: "hindsight-meta", data: { extractionMethod: "unknown-method" } })}\n`
    );
    const before = readFileSync(sessionPath, "utf8");
    expect(() =>
      enrollSourceExtractionMethod({
        ctx,
        sessionPath,
        sessionId: "enrollment-invalid",
        config: testConfig,
        expectedMethod: "retain",
      })
    ).toThrow("Invalid recorded extraction method");
    expect(readFileSync(sessionPath, "utf8")).toBe(before);
  });
});
