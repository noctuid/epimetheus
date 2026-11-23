import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { flushAllPending } from "../src/commands/session";
import {
  claimCoveredPendingFlags,
  completeClaim,
  getOldestPendingCreatedAt,
  getPendingMarkerIds,
  getPendingMarkerIdsCreatedBefore,
  hasPendingFlag,
  restoreClaim,
  touchPendingFlag,
} from "../src/queue";
import { getPendingTokenPath } from "../src/queue-paths";
import {
  cleanupSession,
  createMockClient,
  createMockContext,
  setupTempAgentDir,
  testConfig,
} from "./fixtures";

setupTempAgentDir("extraction-pending");
const sessionIds = ["covered-markers", "pending-order-a", "pending-order-b"];
afterEach(() => {
  mock.restore();
  for (const id of sessionIds) cleanupSession(id);
});

function setCreatedAt(sessionId: string, markerId: string, createdAt: string): void {
  const path = getPendingTokenPath(sessionId, markerId);
  const marker = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...marker, createdAt }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("extraction-covered pending work", () => {
  it("claims covered markers without consuming a newer message", () => {
    const id = "covered-markers";
    touchPendingFlag(id);
    const covered = getPendingMarkerIds(id);
    touchPendingFlag(id);
    const claim = claimCoveredPendingFlags(id, covered);
    expect(claim).not.toBeNull();
    if (!claim) throw new Error("Expected covered claim");
    expect(claim.claimedFiles).toHaveLength(1);
    expect(getPendingMarkerIds(id)).toHaveLength(1);
    completeClaim(claim);
    expect(hasPendingFlag(id)).toBe(true);
  });

  it("restores rejected coverage without losing newer work", () => {
    const id = "covered-markers";
    touchPendingFlag(id);
    const covered = getPendingMarkerIds(id);
    const claim = claimCoveredPendingFlags(id, [...covered, ...covered, "../not-a-marker"]);
    if (!claim) throw new Error("Expected covered claim");
    touchPendingFlag(id);
    restoreClaim(claim);
    expect(getPendingMarkerIds(id)).toHaveLength(2);
    const coveredId = covered[0];
    if (!coveredId) throw new Error("Missing covered marker");
    expect(getPendingMarkerIds(id)).toContain(coveredId);
  });

  it("orders markers by their recorded creation times", () => {
    const id = "covered-markers";
    touchPendingFlag(id);
    const first = getPendingMarkerIds(id)[0];
    if (!first) throw new Error("Missing marker");
    setCreatedAt(id, first, "2026-01-02T00:00:00Z");
    touchPendingFlag(id);
    const second = getPendingMarkerIds(id).find((marker) => marker !== first);
    if (!second) throw new Error("Missing newer marker");
    setCreatedAt(id, second, "2026-01-01T00:00:00Z");
    expect(getOldestPendingCreatedAt(id)).toBe(Date.parse("2026-01-01T00:00:00Z"));
  });

  it("selects only markers created before an accepted archive cutoff", () => {
    const id = "covered-markers";
    touchPendingFlag(id);
    const older = getPendingMarkerIds(id)[0];
    if (!older) throw new Error("Missing marker");
    setCreatedAt(id, older, "2026-01-01T00:00:00Z");
    touchPendingFlag(id);
    const newer = getPendingMarkerIds(id).find((marker) => marker !== older);
    if (!newer) throw new Error("Missing newer marker");
    setCreatedAt(id, newer, "2026-02-01T00:00:00Z");
    expect(getPendingMarkerIdsCreatedBefore(id, Date.parse("2026-01-15T00:00:00Z"))).toEqual([
      older,
    ]);
  });
});

describe("pending session passes", () => {
  it("rejects overlapping passes without scheduling a follow-up", async () => {
    const ctx = createMockContext({ _sessionId: "pending-order-a" });
    const client = createMockClient();
    touchPendingFlag("pending-order-a");
    const discovery = deferred<Awaited<ReturnType<typeof SessionManager.listAll>>>();
    const list = spyOn(SessionManager, "listAll").mockImplementation(() => discovery.promise);
    const first = flushAllPending(testConfig, client, ctx);
    await flushAllPending(testConfig, client, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("Already flushing pending sessions", "info");
    expect(list).toHaveBeenCalledTimes(1);
    discovery.resolve([]);
    await first;
    expect(list).toHaveBeenCalledTimes(1);
    await flushAllPending(testConfig, client, ctx);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("releases the pass guard after discovery fails", async () => {
    const ctx = createMockContext({ _sessionId: "pending-order-a" });
    const client = createMockClient();
    touchPendingFlag("pending-order-a");
    const list = spyOn(SessionManager, "listAll").mockRejectedValue(new Error("Discovery failed"));
    await flushAllPending(testConfig, client, ctx);
    list.mockResolvedValue([]);
    await flushAllPending(testConfig, client, ctx);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("processes the oldest pending session first and awaits it before the next", async () => {
    const a = createMockContext({ _sessionId: "pending-order-a" });
    const b = createMockContext({ _sessionId: "pending-order-b" });
    for (const id of ["pending-order-a", "pending-order-b"]) touchPendingFlag(id);
    const markerA = getPendingMarkerIds("pending-order-a")[0];
    const markerB = getPendingMarkerIds("pending-order-b")[0];
    if (!markerA || !markerB) throw new Error("Missing markers");
    setCreatedAt("pending-order-a", markerA, "2026-01-02T00:00:00Z");
    setCreatedAt("pending-order-b", markerB, "2026-01-01T00:00:00Z");
    const info = (ctx: typeof a) => ({
      id: ctx.sessionManager.getSessionId(),
      path: ctx.sessionManager.getSessionFile()!,
      cwd: ctx.cwd,
      created: new Date("2026-01-01"),
      modified: new Date("2026-01-01"),
      messageCount: 1,
      firstMessage: "Hello",
      allMessagesText: "Hello",
    });
    spyOn(SessionManager, "listAll").mockResolvedValue([info(a), info(b)]);
    const client = createMockClient();
    const receipt = deferred<{ success: boolean }>();
    const started = deferred<void>();
    const retain = spyOn(client, "retain")
      .mockImplementationOnce(async () => {
        started.resolve();
        return receipt.promise;
      })
      .mockResolvedValue({ success: true });
    const pass = flushAllPending(testConfig, client, a);
    await started.promise;
    expect(retain).toHaveBeenCalledTimes(1);
    expect(retain.mock.calls[0]?.[0].documentId).toBe("pending-order-b");
    receipt.resolve({ success: true });
    await pass;
    expect(retain).toHaveBeenCalledTimes(2);
    expect(retain.mock.calls[1]?.[0].documentId).toBe("pending-order-a");
  });
});
