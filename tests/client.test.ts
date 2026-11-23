/**
 * Unit tests for HindsightClientWrapper.
 * Covers healthCheck, retain, retainBatch, recall, reflect, withTimeout, and formatError.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { HindsightError } from "@vectorize-io/hindsight-client";
import { HindsightClientWrapper } from "../src/client";
import { testConfig } from "./fixtures";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = mock() as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/**
 * Helper: create a fetch mock that respects AbortSignal.
 */
function createAbortAwareFetch(resolveWith?: object) {
  return mock((_url: string, options?: { signal?: AbortSignal }) => {
    const signal = options?.signal;

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        reject(error);
        return;
      }

      if (signal) {
        const onAbort = () => {
          const error = new Error("The operation was aborted");
          error.name = "AbortError";
          reject(error);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (resolveWith) {
        resolve(resolveWith);
      }
    });
  });
}

/**
 * Helper: mock the internal HindsightClient methods on a wrapper instance.
 * Returns the original methods so they can be restored after the test.
 */
function mockSdkMethods(client: HindsightClientWrapper) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sdk = (client as any).client;
  const origGetVersion = sdk.getVersion.bind(sdk);
  const origRetainBatch = sdk.retainBatch.bind(sdk);
  const origRecall = sdk.recall.bind(sdk);
  const origReflect = sdk.reflect.bind(sdk);
  return { sdk, origGetVersion, origRetainBatch, origRecall, origReflect };
}

// ============================================
// healthCheck
// ============================================

describe("healthCheck", () => {
  it("returns { success: true } when server responds with OK", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockImplementationOnce(
      createAbortAwareFetch({ ok: true, status: 200 })
    );

    const client = new HindsightClientWrapper(testConfig);
    const result = await client.healthCheck();

    expect(result).toEqual({ success: true });
  });

  it("returns { success: false, error: 'HTTP 500' } for non-OK response", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockImplementationOnce(
      createAbortAwareFetch({ ok: false, status: 500 })
    );

    const client = new HindsightClientWrapper(testConfig);
    const result = await client.healthCheck();

    expect(result).toEqual({ success: false, error: "HTTP 500" });
  });

  it("returns { success: false, error: 'Operation timed out...' } when timeout fires", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockImplementationOnce(
      createAbortAwareFetch()
    );

    const client = new HindsightClientWrapper(testConfig);
    const result = await client.healthCheck(undefined, 100);

    expect(result).toEqual({ success: false, error: "Operation timed out after 100ms" });
  });

  it("returns { success: false, error: 'Operation cancelled' } when signal is aborted", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockImplementationOnce(
      createAbortAwareFetch()
    );

    const client = new HindsightClientWrapper(testConfig);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    const result = await client.healthCheck(controller.signal, 5000);
    expect(result).toEqual({ success: false, error: "Operation cancelled" });
  });

  it("returns { success: false, error: 'Operation cancelled' } when signal is already aborted", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockImplementationOnce(
      createAbortAwareFetch()
    );

    const client = new HindsightClientWrapper(testConfig);
    const controller = new AbortController();
    controller.abort();

    const result = await client.healthCheck(controller.signal, 5000);
    expect(result).toEqual({ success: false, error: "Operation cancelled" });
  });

  it("returns network error message on fetch failure", async () => {
    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockRejectedValueOnce(
      new TypeError("fetch failed")
    );

    const client = new HindsightClientWrapper(testConfig);
    const result = await client.healthCheck();

    expect(result.success).toBe(false);
    expect(result.error).toBe("fetch failed");
  });

  it("cleans up abort listener after success", async () => {
    const removeEventListenerSpy = mock();
    const signal = {
      aborted: false,
      addEventListener: mock(),
      removeEventListener: removeEventListenerSpy,
    } as unknown as AbortSignal;

    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockResolvedValueOnce({
      ok: true,
      status: 200,
    });

    const client = new HindsightClientWrapper(testConfig);
    await client.healthCheck(signal);

    expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
  });

  it("cleans up abort listener after error", async () => {
    const removeEventListenerSpy = mock();
    const signal = {
      aborted: false,
      addEventListener: mock(),
      removeEventListener: removeEventListenerSpy,
    } as unknown as AbortSignal;

    (globalThis.fetch as unknown as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error("network error")
    );

    const client = new HindsightClientWrapper(testConfig);
    await client.healthCheck(signal);

    expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
  });
});

// ============================================
// getServerVersion
// ============================================

/**
 * Helper: create a getVersion mock that rejects when the supplied abort signal
 * fires (mirroring how the real SDK cancels an in-flight request on abort).
 */
function createAbortableGetVersion(resolveWith?: { api_version: string }) {
  return mock((opts?: { signal?: AbortSignal }) => {
    const signal = opts?.signal;
    return new Promise<{ api_version: string }>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new HindsightError("getVersion failed", undefined, new Error("aborted")));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => reject(new HindsightError("getVersion failed", undefined, new Error("aborted"))),
        { once: true }
      );
      if (resolveWith) resolve(resolveWith);
    });
  });
}

describe("getServerVersion", () => {
  it("returns { success, version } when getVersion returns api_version", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origGetVersion } = mockSdkMethods(client);
    sdk.getVersion = mock(() => Promise.resolve({ api_version: "0.8.3" }));

    const result = await client.getServerVersion();

    expect(result).toEqual({ success: true, version: "0.8.3" });
    sdk.getVersion = origGetVersion;
  });

  it("returns error when api_version is missing from the response", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origGetVersion } = mockSdkMethods(client);
    sdk.getVersion = mock(() => Promise.resolve({} as { api_version: string }));

    const result = await client.getServerVersion();

    expect(result.success).toBe(false);
    expect(result.error).toBe("missing api_version");
    sdk.getVersion = origGetVersion;
  });

  it("returns formatted error when getVersion throws HindsightError", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origGetVersion } = mockSdkMethods(client);
    sdk.getVersion = mock(() => Promise.reject(new HindsightError("getVersion failed", 503)));

    const result = await client.getServerVersion();

    expect(result.success).toBe(false);
    expect(result.error).toContain("getVersion failed");
    expect(result.error).toContain("503");
    expect(result.error).toContain("test-bank");
    sdk.getVersion = origGetVersion;
  });

  it("returns { success: false, error: 'Operation timed out...' } when timeout fires", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origGetVersion } = mockSdkMethods(client);
    sdk.getVersion = createAbortableGetVersion();

    const result = await client.getServerVersion(undefined, 100);

    expect(result.success).toBe(false);
    expect(result.error).toBe("Operation timed out after 100ms");
    sdk.getVersion = origGetVersion;
  });

  it("returns { success: false, error: 'Operation cancelled' } when signal is aborted", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origGetVersion } = mockSdkMethods(client);
    // No resolveWith: the request hangs until the abort signal fires.
    sdk.getVersion = createAbortableGetVersion();

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    const result = await client.getServerVersion(controller.signal, 5000);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Operation cancelled");
    sdk.getVersion = origGetVersion;
  });

  it("returns formatted error on network failure", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origGetVersion } = mockSdkMethods(client);
    sdk.getVersion = mock(() =>
      Promise.reject(
        new HindsightError("getVersion failed", undefined, new TypeError("fetch failed"))
      )
    );

    const result = await client.getServerVersion();

    expect(result.success).toBe(false);
    expect(result.error).toContain("getVersion failed");
    expect(result.error).toContain("test-bank");
    sdk.getVersion = origGetVersion;
  });
});

// ============================================
// retain
// ============================================

describe("retain", () => {
  it("returns { success: true } on successful retain", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    sdk.retainBatch = mock(() =>
      Promise.resolve({ results: [{ documentId: "doc1", status: "ok" }] })
    );

    const result = await client.retain({
      content: "Test content",
      tags: ["test"],
      documentId: "test-doc",
      updateMode: "replace",
    });

    expect(result.success).toBe(true);
    expect(sdk.retainBatch).toHaveBeenCalled();
    sdk.retainBatch = origRetainBatch;
  });

  it("returns error on retain failure", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    sdk.retainBatch = mock(() => Promise.reject(new Error("retain failed")));

    const result = await client.retain({ content: "Test content" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("retain failed");
    sdk.retainBatch = origRetainBatch;
  });

  it("returns error on timeout", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    sdk.retainBatch = mock(() => new Promise(() => {}));

    const result = await client.retain({ content: "Test content" }, undefined, 50);

    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    sdk.retainBatch = origRetainBatch;
  });
});

// ============================================
// retainBatch
// ============================================

describe("retainBatch", () => {
  it("returns { success: true } on success", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    sdk.retainBatch = mock(() =>
      Promise.resolve({ results: [{ documentId: "doc1", status: "ok" }] })
    );

    const result = await client.retainBatch([]);

    expect(result.success).toBe(true);
    sdk.retainBatch = origRetainBatch;
  });

  it("returns error on failure", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    sdk.retainBatch = mock(() => Promise.reject(new Error("batch failed")));

    const result = await client.retainBatch([]);

    expect(result.success).toBe(false);
    expect(result.error).toContain("batch failed");
    sdk.retainBatch = origRetainBatch;
  });
});

// ============================================
// recall
// ============================================

describe("recall", () => {
  it("returns { success: true, response } on success", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    const mockResponse = { results: [{ id: "1", text: "Memory" }] };
    sdk.recall = mock(() => Promise.resolve(mockResponse));

    const result = await client.recall({ query: "test query" });

    expect(result.success).toBe(true);
    expect(result.response).toEqual(mockResponse);
    sdk.recall = origRecall;
  });

  it("passes config defaults for budget and maxTokens", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => Promise.resolve({ results: [] }));

    await client.recall({ query: "test" });

    expect(sdk.recall).toHaveBeenCalled();
    const callOpts = (sdk.recall as unknown as ReturnType<typeof mock>).mock.calls[0]![2];
    expect(callOpts.budget).toBe("mid");
    sdk.recall = origRecall;
  });

  it("returns error on failure", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => Promise.reject(new Error("recall failed")));

    const result = await client.recall({ query: "test" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("recall failed");
    sdk.recall = origRecall;
  });

  it("returns error on timeout", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => new Promise(() => {}));

    const result = await client.recall({ query: "test" }, undefined, 50);

    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    sdk.recall = origRecall;
  });

  it("returns error on abort", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => new Promise(() => {}));

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    const result = await client.recall({ query: "test" }, controller.signal, 5000);

    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    sdk.recall = origRecall;
  });

  it("times out using the configured recallTimeoutMs when no explicit timeout is passed", async () => {
    const client = new HindsightClientWrapper({ ...testConfig, recallTimeoutMs: 50 });
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => new Promise(() => {}));

    const result = await client.recall({ query: "test" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Operation timed out after 50ms");
    sdk.recall = origRecall;
  });

  it("succeeds when recall completes within the configured recallTimeoutMs", async () => {
    const client = new HindsightClientWrapper({ ...testConfig, recallTimeoutMs: 50 });
    const { sdk, origRecall } = mockSdkMethods(client);
    const mockResponse = { results: [{ id: "1", text: "Memory" }] };
    sdk.recall = mock(() => Promise.resolve(mockResponse));

    const result = await client.recall({ query: "test" });

    expect(result.success).toBe(true);
    expect(result.response).toEqual(mockResponse);
    sdk.recall = origRecall;
  });

  it("explicit timeoutMs argument overrides the configured recallTimeoutMs", async () => {
    const client = new HindsightClientWrapper({ ...testConfig, recallTimeoutMs: 10000 });
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => new Promise(() => {}));

    const result = await client.recall({ query: "test" }, undefined, 50);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Operation timed out after 50ms");
    sdk.recall = origRecall;
  });
});

// ============================================
// reflect
// ============================================

describe("reflect", () => {
  it("returns { success: true, response } on success", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origReflect } = mockSdkMethods(client);
    const mockResponse = { text: "Based on memories..." };
    sdk.reflect = mock(() => Promise.resolve(mockResponse));

    const result = await client.reflect({ query: "test query" });

    expect(result.success).toBe(true);
    expect(result.response).toEqual(mockResponse);
    sdk.reflect = origReflect;
  });

  it("does not override budget with config default (unlike recall)", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origReflect } = mockSdkMethods(client);
    sdk.reflect = mock(() => Promise.resolve({ text: "result" }));

    await client.reflect({ query: "test" });

    expect(sdk.reflect).toHaveBeenCalled();
    const callOpts = (sdk.reflect as unknown as ReturnType<typeof mock>).mock.calls[0]![2];
    expect(callOpts.budget).toBeUndefined();
    sdk.reflect = origReflect;
  });

  it("returns error on failure", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origReflect } = mockSdkMethods(client);
    sdk.reflect = mock(() => Promise.reject(new Error("reflect failed")));

    const result = await client.reflect({ query: "test" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("reflect failed");
    sdk.reflect = origReflect;
  });

  it("returns error on timeout", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origReflect } = mockSdkMethods(client);
    sdk.reflect = mock(() => new Promise(() => {}));

    const result = await client.reflect({ query: "test" }, undefined, 50);

    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    sdk.reflect = origReflect;
  });
});

// ============================================
// formatError (tested indirectly via failures above + directly here)
// ============================================

describe("formatError", () => {
  it("formats HindsightError with status code and bank info", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    const hindsightErr = new HindsightError("API error", 429);
    sdk.retainBatch = mock(() => Promise.reject(hindsightErr));

    const result = await client.retain({ content: "test" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("API error");
    expect(result.error).toContain("429");
    expect(result.error).toContain("test-bank");
    sdk.retainBatch = origRetainBatch;
  });

  it("formats non-Error values with bank info", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    sdk.retainBatch = mock(() => Promise.reject("string error"));

    const result = await client.retain({ content: "test" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("string error");
    expect(result.error).toContain("test-bank");
    sdk.retainBatch = origRetainBatch;
  });

  it("formats 'Operation aborted' as 'Operation cancelled'", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRetainBatch } = mockSdkMethods(client);
    sdk.retainBatch = mock(() => Promise.reject(new Error("Operation aborted")));

    const result = await client.retain({ content: "test" });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Operation cancelled");
    sdk.retainBatch = origRetainBatch;
  });
});

// ============================================
// withTimeout (tested indirectly via timeout tests above + directly here)
// ============================================

describe("withTimeout", () => {
  it("resolves before timeout", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => Promise.resolve({ results: [] }));

    const result = await client.recall({ query: "fast" }, undefined, 5000);

    expect(result.success).toBe(true);
    sdk.recall = origRecall;
  });

  it("rejects with timeout when promise hangs", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => new Promise(() => {}));

    const result = await client.recall({ query: "slow" }, undefined, 50);

    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    sdk.recall = origRecall;
  });

  it("rejects immediately when signal is already aborted", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const { sdk, origRecall } = mockSdkMethods(client);
    sdk.recall = mock(() => new Promise(() => {}));

    const controller = new AbortController();
    controller.abort();

    const result = await client.recall({ query: "test" }, controller.signal, 5000);

    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    sdk.recall = origRecall;
  });
});

// ============================================
// getBankExtractionInputs
// ============================================

/**
 * Helper: abortable getBankConfig mock that rejects when its signal fires,
 * mirroring how the real SDK cancels an in-flight request on abort.
 */
function createAbortableGetBankConfig(response?: {
  bank_id: string;
  config: Record<string, unknown>;
  overrides: Record<string, unknown>;
}) {
  return mock((_bankId: string, opts?: { signal?: AbortSignal }) => {
    const signal = opts?.signal;
    return new Promise((resolve, reject) => {
      const abort = () =>
        reject(new HindsightError("getBankConfig failed", undefined, new Error("aborted")));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
      if (response) resolve(response);
    });
  });
}

describe("getBankExtractionInputs", () => {
  it("returns the resolved mission and raw entity labels", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = mock(() =>
      Promise.resolve({
        bank_id: "test-bank",
        config: {
          retain_mission: "Extract decisions and constraints",
          entity_labels: [{ key: "topic", type: "text" }],
        },
        overrides: {},
      })
    );

    const result = await client.getBankExtractionInputs();

    expect(result).toEqual({
      success: true,
      inputs: {
        retainMission: "Extract decisions and constraints",
        entityLabels: [{ key: "topic", type: "text" }],
      },
    });
    sdk.getBankConfig = original;
  });

  it("treats a missing mission and labels as an empty vocabulary", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = mock(() =>
      Promise.resolve({ bank_id: "test-bank", config: {}, overrides: {} })
    );

    const result = await client.getBankExtractionInputs();

    expect(result).toEqual({ success: true, inputs: { retainMission: "", entityLabels: [] } });
    sdk.getBankConfig = original;
  });

  it("accepts the attributes object shape", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = mock(() =>
      Promise.resolve({
        bank_id: "test-bank",
        config: { entity_labels: { attributes: [{ key: "sentiment", type: "value" }] } },
        overrides: {},
      })
    );

    const result = await client.getBankExtractionInputs();

    expect(result.success).toBe(true);
    expect(result.inputs?.entityLabels).toEqual([{ key: "sentiment", type: "value" }]);
    sdk.getBankConfig = original;
  });

  it("fails closed on a malformed entity_labels value", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = mock(() =>
      Promise.resolve({
        bank_id: "test-bank",
        config: { entity_labels: "not-a-list" },
        overrides: {},
      })
    );

    const result = await client.getBankExtractionInputs();

    expect(result.success).toBe(false);
    expect(result.error).toContain("entity_labels");
    sdk.getBankConfig = original;
  });

  it("fails closed on a non-string retain_mission", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = mock(() =>
      Promise.resolve({
        bank_id: "test-bank",
        config: { retain_mission: 42 },
        overrides: {},
      })
    );

    const result = await client.getBankExtractionInputs();

    expect(result.success).toBe(false);
    expect(result.error).toContain("retain_mission");
    sdk.getBankConfig = original;
  });

  it("returns a formatted error on SDK failure", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = mock(() => Promise.reject(new HindsightError("getBankConfig failed", 404)));

    const result = await client.getBankExtractionInputs();

    expect(result.success).toBe(false);
    expect(result.error).toContain("404");
    expect(result.error).toContain("test-bank");
    sdk.getBankConfig = original;
  });

  it("times out when the request does not settle", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = createAbortableGetBankConfig();

    const result = await client.getBankExtractionInputs(undefined, 100);

    expect(result.success).toBe(false);
    expect(result.error).toBe("Operation timed out after 100ms");
    sdk.getBankConfig = original;
  });

  it("reports cancellation when the caller aborts", async () => {
    const client = new HindsightClientWrapper(testConfig);
    const sdk = (client as unknown as { client: { getBankConfig: unknown } }).client;
    const original = sdk.getBankConfig;
    sdk.getBankConfig = createAbortableGetBankConfig();

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);

    const result = await client.getBankExtractionInputs(controller.signal, 5000);

    expect(result.success).toBe(false);
    expect(result.error).toBe("Operation cancelled");
    sdk.getBankConfig = original;
  });
});

// ============================================
// importDocuments / getOperationStatus (HTTP boundary)
// ============================================

/**
 * Install a fetch stub at the HTTP boundary so the generated SDK and this
 * wrapper's unwrapping are both exercised for real. Returns the recorded calls.
 */
function stubHttp(json: unknown, status = 200) {
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = mock(async (input: Request | string, init?: RequestInit) => {
    const request = typeof input === "string" ? input : input.url;
    const method = init?.method ?? (typeof input === "string" ? "GET" : input.method);
    calls.push({ url: request, method });
    return new Response(JSON.stringify(json), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return calls;
}

describe("importDocuments", () => {
  it("returns the operation id from the server response", async () => {
    const calls = stubHttp({ operation_id: "op-1", status: "completed" });
    const client = new HindsightClientWrapper(testConfig);

    const result = await client.importDocuments(new Uint8Array([1, 2, 3]));

    expect(result).toEqual({ success: true, operationId: "op-1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain(`/banks/${testConfig.bankId}/document-transfer`);
    expect(calls[0]?.method).toBe("POST");
  });

  it("fails when the accepted response carries no operation id", async () => {
    stubHttp({ status: "pending" });
    const client = new HindsightClientWrapper(testConfig);

    const result = await client.importDocuments(new Uint8Array([1]));

    expect(result.success).toBe(false);
    expect(result.error).toBe("import response did not include an operation id");
  });
});

describe("getOperationStatus", () => {
  it("returns the reported status without waiting or polling", async () => {
    const calls = stubHttp({ operation_id: "op-1", status: "completed" });
    const client = new HindsightClientWrapper(testConfig);

    const result = await client.getOperationStatus("op-1");

    expect(result).toEqual({ success: true, status: "completed" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain(`/banks/${testConfig.bankId}/operations/op-1`);
  });

  it("fails when the response carries no status", async () => {
    stubHttp({ operation_id: "op-1" });
    const client = new HindsightClientWrapper(testConfig);

    const result = await client.getOperationStatus("op-1");

    expect(result.success).toBe(false);
    expect(result.error).toBe("operation status response is missing status");
  });
});
