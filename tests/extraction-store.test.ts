/**
 * Shared extraction store tests.
 *
 * These exercise the real filesystem store inside an isolated temp agent
 * directory. No model or network calls are made.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { getDataDir } from "../src/data-dir";
import {
  acquireClaim,
  atomicWriteFileSync,
  atomicWriteJsonSync,
  createExtractionId,
  getActiveClaimDir,
  getActiveClaimPath,
  getExtractionsDir,
  getRetiredClaimDir,
  getSessionExtractionDir,
  inspectClaim,
  isSafePathSegment,
  isValidExtractionId,
  readActiveClaim,
  releaseClaim,
  writeImmutableFileSync,
} from "../src/extraction/store";
import { setupTempAgentDir } from "./fixtures";

setupTempAgentDir("extraction-store");

function newExtractionId(suffix: string, when = new Date("2026-09-02T01:00:00.000Z")): string {
  return createExtractionId(when, suffix);
}

describe("extraction store paths", () => {
  it("lays session artifacts under the data dir", () => {
    expect(getExtractionsDir()).toBe(join(getDataDir(), "extractions"));
    expect(getSessionExtractionDir("session-1")).toBe(
      join(getDataDir(), "extractions", "session-1")
    );
    expect(getActiveClaimPath("session-1")).toBe(
      join(getDataDir(), "extractions", "session-1", "active", ".claim.json")
    );
  });

  it("rejects unsafe path segments", () => {
    expect(isSafePathSegment("abc-123_X")).toBe(true);
    expect(isSafePathSegment("..")).toBe(false);
    expect(isSafePathSegment("a/b")).toBe(false);
    expect(() => getSessionExtractionDir("../escape")).toThrow();
  });
});

describe("extraction ids", () => {
  it("creates chronologically sortable extraction ids", () => {
    const earlier = createExtractionId(new Date("2026-09-02T01:00:00.000Z"), "aaaa");
    const later = createExtractionId(new Date("2026-09-02T01:00:01.000Z"), "bbbb");
    expect(earlier < later).toBe(true);
    expect(isValidExtractionId(earlier)).toBe(true);
    expect(isValidExtractionId("not-a-run")).toBe(false);
  });
});

describe("atomic and immutable writes", () => {
  it("writes JSON atomically", () => {
    const path = join(getDataDir(), "writes", "x.json");
    atomicWriteJsonSync(path, { ok: true });
    expect(readFileSync(path, "utf8")).toBe('{"ok":true}\n');
  });

  it("creates, no-ops, and refuses to overwrite immutable content", () => {
    const path = join(getDataDir(), "writes", "immutable.txt");
    writeImmutableFileSync(path, "one");
    expect(readFileSync(path, "utf8")).toBe("one");
    writeImmutableFileSync(path, "one");
    expect(() => writeImmutableFileSync(path, "two")).toThrow(/immutable/);
    expect(readFileSync(path, "utf8")).toBe("one");
  });

  it("replaces existing content atomically", () => {
    const path = join(getDataDir(), "writes", "replace.txt");
    atomicWriteFileSync(path, "first");
    atomicWriteFileSync(path, "second");
    expect(readFileSync(path, "utf8")).toBe("second");
  });
});

describe("single-owner claims", () => {
  it("grants exactly one owner and only releases its own claim", () => {
    const session = "claim-basic";
    const extractionId = newExtractionId("aaaa");
    const first = acquireClaim(session, extractionId);
    expect(first.status).toBe("acquired");
    if (first.status !== "acquired") throw new Error("expected acquisition");

    const second = acquireClaim(session, extractionId);
    expect(second.status).toBe("busy");

    expect(() => releaseClaim(session, { ...first.claim, claimId: "claim-other" })).toThrow();
    expect(existsSync(getActiveClaimDir(session))).toBe(true);

    releaseClaim(session, first.claim);
    expect(existsSync(getActiveClaimDir(session))).toBe(false);
    expect(acquireClaim(session, newExtractionId("bbbb")).status).toBe("acquired");
  });

  it("retires a confirmed-dead same-host claim instead of adopting it", () => {
    const session = "claim-stale";
    const activeDir = getActiveClaimDir(session);
    mkdirSync(activeDir, { recursive: true });
    const deadRun = newExtractionId("dead");
    writeFileSync(
      join(activeDir, ".claim.json"),
      JSON.stringify({
        claimId: "claim-dead",
        pid: 999_999_999,
        hostname: hostname(),
        extractionId: deadRun,
        startedAt: new Date(0).toISOString(),
      })
    );

    const result = acquireClaim(session, newExtractionId("new"));
    expect(result.status).toBe("acquired");
    expect(existsSync(getRetiredClaimDir(session, "claim-dead"))).toBe(true);
    expect(
      readFileSync(join(getRetiredClaimDir(session, "claim-dead"), ".claim.json"), "utf8")
    ).toContain("claim-dead");
  });

  it("fails closed for cross-host or incomplete claims", () => {
    const crossHost = "claim-cross-host";
    const crossDir = getActiveClaimDir(crossHost);
    mkdirSync(crossDir, { recursive: true });
    writeFileSync(
      join(crossDir, ".claim.json"),
      JSON.stringify({
        claimId: "claim-remote",
        pid: process.pid,
        hostname: "another-host",
        extractionId: newExtractionId("remote"),
        startedAt: new Date().toISOString(),
      })
    );
    const blocked = acquireClaim(crossHost, newExtractionId("mine"));
    expect(blocked.status).toBe("blocked");
    expect(readActiveClaim(crossHost)?.claimId).toBe("claim-remote");

    const incomplete = "claim-incomplete";
    mkdirSync(getActiveClaimDir(incomplete), { recursive: true });
    const incompleteResult = acquireClaim(incomplete, newExtractionId("mine"));
    expect(incompleteResult.status).toBe("blocked");
    expect(inspectClaim(readActiveClaim(incomplete))).toBe("invalid");
  });

  it("never displaces an old but live owner and classifies ownership states", () => {
    const session = "claim-live-old";
    const activeDir = getActiveClaimDir(session);
    mkdirSync(activeDir, { recursive: true });
    writeFileSync(
      join(activeDir, ".claim.json"),
      JSON.stringify({
        claimId: "claim-live",
        pid: process.pid,
        hostname: hostname(),
        extractionId: newExtractionId("live"),
        startedAt: new Date(0).toISOString(),
      })
    );
    expect(inspectClaim(readActiveClaim(session))).toBe("live");
    expect(acquireClaim(session, newExtractionId("mine")).status).toBe("busy");

    const base = {
      claimId: "claim-x",
      pid: process.pid,
      hostname: hostname(),
      extractionId: newExtractionId("base"),
      startedAt: new Date().toISOString(),
    };
    expect(inspectClaim({ ...base, pid: 999_999_999 })).toBe("dead");
    expect(inspectClaim({ ...base, hostname: "remote" })).toBe("cross-host");
    expect(inspectClaim({ ...base, pid: 0 })).toBe("invalid");
    expect(inspectClaim({ ...base, extractionId: "not-a-run" })).toBe("invalid");
    expect(inspectClaim(null)).toBe("invalid");
    expect(inspectClaim(undefined)).toBe("invalid");
  });
});
