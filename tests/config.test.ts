/**
 * Unit tests for config loading and validation.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getDefaultExtractionMethod,
  type HindsightConfig,
  loadConfig,
  type ObservationScopes,
  type ToolFilterMode,
  type ToolName,
  validateConfig,
} from "../src/config";
import { HINDSIGHT_ENV_KEYS, saveEnvKeys } from "./fixtures";

// Config for validateConfig tests — may differ from runtime defaults since
// these tests exercise validation logic, not runtime behavior.
const validConfig: HindsightConfig = {
  enabled: true,
  apiUrl: "https://test.vectorize.io",
  apiKey: "test-key",
  bankId: "test-bank",
  toolsEnabled: true,
  autoRecallEnabled: true,
  autoRecallBudget: "mid",
  autoRetainEnabled: true,
  hindsightContextPrefix: "pi: ",
  hindsightContextMaxLength: 100,
  maxRecallTokens: null,
  recallTimeoutMs: 10000,
  recallPromptPreamble: "Test",
  autoRecallShowDateTime: true,
  autoRecallDisplay: false,
  autoRecallPersist: false,
  autoRecallRole: "user",
  recallMaxQueryChars: 800,
  autoRecallTypes: ["observation"] as ("world" | "experience" | "observation")[] | null,
  autoRecallTags: null,
  autoRecallTagsMatch: "any",
  autoRecallTagGroups: null,
  constantTags: ["test"],
  retainContent: {
    assistant: ["text"],
    user: ["text"],
    toolResult: [],
  },
  strip: {
    topLevel: ["type"],
    message: ["api"],
  },
  toolFilter: {},
  entities: [],
  observationScopes: [["{session}"]] as string[][],
  statusHealthy: "🧠",
  retainSessionsByDefault: true,
  requireExtraContextBeforeFlush: false,
  extractionPause: false,
  shortenedPrefixFraction: 0.3,
  statusUnhealthy: "🤯",
  debug: false,
  autoFlushSessionOn: ["switch", "fork", "reload"],
  autoFlushPendingOn: ["quit"],
};

// Per-test temp directory for file-loading tests. Recreated fresh in beforeEach
// so tests never share state, and removed in afterEach. (Tests that need
// agent-dir semantics use setupTempAgentDir() from fixtures instead.)
let TEST_DIR = mkdtempSync(join(tmpdir(), "epimetheus-config-test-"));

let restoreEnv: () => void;

beforeEach(() => {
  restoreEnv = saveEnvKeys(HINDSIGHT_ENV_KEYS);

  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true, force: true });
  }
  TEST_DIR = mkdtempSync(join(tmpdir(), "epimetheus-config-test-"));
});

afterEach(() => {
  restoreEnv();

  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true, force: true });
  }
});

describe("validateConfig", () => {
  it("returns valid for correct config", () => {
    const result = validateConfig(validConfig);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("warns when quit is in both autoFlushSessionOn and autoFlushPendingOn", () => {
    const config: HindsightConfig = {
      ...validConfig,
      autoFlushSessionOn: ["switch", "fork", "reload", "quit"],
      autoFlushPendingOn: ["quit"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(
      result.warnings.some((w) =>
        w.includes('"quit" is present in both autoFlushSessionOn and autoFlushPendingOn')
      )
    ).toBe(true);
  });

  it("accepts tree in autoFlushSessionOn without warning", () => {
    const config: HindsightConfig = {
      ...validConfig,
      autoFlushSessionOn: ["switch", "fork", "reload", "tree"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes("autoFlushSessionOn"))).toBe(false);
  });

  it("deduplicates tree in autoFlushSessionOn", () => {
    const config: HindsightConfig = {
      ...validConfig,
      autoFlushSessionOn: ["switch", "tree", "tree"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes("duplicate values"))).toBe(true);
    expect(config.autoFlushSessionOn.filter((e) => e === "tree").length).toBe(1);
  });

  it("errors when apiUrl is missing", () => {
    const config = { ...validConfig, apiUrl: "" };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "epimetheus: apiUrl is required (set in config.json or HINDSIGHT_API_URL env var)"
    );
  });

  it("errors when apiKey is missing", () => {
    const config = { ...validConfig, apiKey: "" };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "epimetheus: apiKey is required (set in config.json or HINDSIGHT_API_KEY env var)"
    );
  });

  it("errors when bankId is missing", () => {
    const config = { ...validConfig, bankId: "" };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "epimetheus: bankId is required (set in config.json or EPIMETHEUS_BANK_ID env var)"
    );
  });

  it("warns when toolsEnabled array contains invalid tool names", () => {
    const config = {
      ...validConfig,
      toolsEnabled: ["retain", "invalid"] as ToolName[],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes("invalid values"))).toBe(true);
  });

  it("accepts toolsEnabled as empty array (no tools, equivalent to false)", () => {
    const config = { ...validConfig, toolsEnabled: [] as ToolName[] };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
  });

  it("warns when toolsEnabled array has duplicates", () => {
    const config = {
      ...validConfig,
      toolsEnabled: ["retain", "retain"] as ToolName[],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes("duplicate values"))).toBe(true);
  });

  it("accepts toolsEnabled as boolean true", () => {
    const config = { ...validConfig, toolsEnabled: true };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
  });

  it("accepts toolsEnabled as valid array", () => {
    const config = { ...validConfig, toolsEnabled: ["retain", "reflect"] as ["retain", "reflect"] };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
  });

  it("errors when retainContent.user is empty", () => {
    const config = {
      ...validConfig,
      retainContent: { ...validConfig.retainContent, user: [] as ("text" | "image")[] },
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      'epimetheus: retainContent.user cannot be empty. Using default: ["text"].'
    );
    expect(config.retainContent.user).toEqual(["text"]);
  });

  it("errors when retainContent.assistant is empty", () => {
    const config = {
      ...validConfig,
      retainContent: {
        ...validConfig.retainContent,
        assistant: [] as ("text" | "thinking" | "toolCall")[],
      },
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(
      result.errors.some((e) =>
        e.includes("retainContent.assistant cannot be empty. Using default:")
      )
    ).toBe(true);
    expect(config.retainContent.assistant).toEqual(["text", "thinking", "toolCall"]);
  });

  it("allows empty retainContent.toolResult", () => {
    const config = {
      ...validConfig,
      retainContent: { ...validConfig.retainContent, toolResult: [] },
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
  });

  it("warns when autoRecallDisplay is true but autoRecallPersist is false", () => {
    const config = { ...validConfig, autoRecallDisplay: true, autoRecallPersist: false };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain(
      "epimetheus: autoRecallDisplay: true will not show new recall messages when autoRecallPersist: false (new recalls are ephemeral and not added to chat; only the most recent is available via /hindsight popup). However, autoRecallDisplay still affects rendering of previously persisted recall messages in session files (e.g. when enabled: false)."
    );
  });

  it("does not warn when autoRecallDisplay is true and autoRecallPersist is true", () => {
    const config = { ...validConfig, autoRecallDisplay: true, autoRecallPersist: true };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toHaveLength(0);
  });

  it("errors when hindsightContextMaxLength is negative", () => {
    const config = { ...validConfig, hindsightContextMaxLength: -1 };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "epimetheus: hindsightContextMaxLength must be a non-negative number. Using default: 100."
    );
    expect(config.hindsightContextMaxLength).toBe(100);
  });

  it("allows empty string for hindsightContextPrefix", () => {
    const config = { ...validConfig, hindsightContextPrefix: "" };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it("allows hindsightContextMaxLength of 0", () => {
    const config = { ...validConfig, hindsightContextMaxLength: 0 };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
  });

  it("warns when recallMaxQueryChars is less than 1", () => {
    const config = { ...validConfig, recallMaxQueryChars: 0 };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain(
      "epimetheus: recallMaxQueryChars must be >= 1. Using default: 800."
    );
    expect(config.recallMaxQueryChars).toBe(800);
  });

  it("warns when recallTimeoutMs is less than 1", () => {
    const config = { ...validConfig, recallTimeoutMs: 0 };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain(
      "epimetheus: recallTimeoutMs must be an integer between 1 and 2147483647. Using default: 10000."
    );
    expect(config.recallTimeoutMs).toBe(10000);
  });

  it("warns when retainContent has duplicates", () => {
    const config = {
      ...validConfig,
      retainContent: {
        assistant: ["text", "text"] as ("text" | "thinking" | "toolCall")[],
        user: ["text"] as ("text" | "image")[],
        toolResult: [],
      },
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain(
      "epimetheus: retainContent.assistant contains duplicate values. Using deduplicated value."
    );
    expect(config.retainContent.assistant).toEqual(["text"]);
  });

  it("warns when retainContent.toolResult has duplicates (the only valid value)", () => {
    // toolResult's only valid value is "text", so ["text", "text"] is the
    // natural duplicate case — it must warn and deduplicate, NOT error.
    const config = {
      ...validConfig,
      retainContent: {
        assistant: ["text"] as ("text" | "thinking" | "toolCall")[],
        user: ["text"] as ("text" | "image")[],
        toolResult: ["text", "text"] as "text"[],
      },
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain(
      "epimetheus: retainContent.toolResult contains duplicate values. Using deduplicated value."
    );
    expect(config.retainContent.toolResult).toEqual(["text"]);
  });

  it("warns when strip has duplicates", () => {
    const config = {
      ...validConfig,
      strip: {
        topLevel: ["type", "type"],
        message: ["api"],
      },
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain(
      "epimetheus: strip.topLevel contains duplicate values. Using deduplicated value."
    );
    expect(config.strip.topLevel).toEqual(["type"]);
    expect(result.errors).toHaveLength(0);
  });

  it("warns when autoRecallTypes has duplicates", () => {
    const config = {
      ...validConfig,
      autoRecallTypes: ["observation", "observation"] as
        | ("world" | "experience" | "observation")[]
        | null,
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain(
      "epimetheus: autoRecallTypes contains duplicate values. Using deduplicated value."
    );
    expect(config.autoRecallTypes).toEqual(["observation"]);
  });

  it("allows null autoRecallTypes (means all types)", () => {
    const config = {
      ...validConfig,
      autoRecallTypes: null,
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
  });
});

describe("validateConfig resets invalid values to defaults", () => {
  it("hindsightContextMaxLength -5 → reset to 100", () => {
    const config = { ...validConfig, hindsightContextMaxLength: -5 };
    const { errors } = validateConfig(config);
    expect(config.hindsightContextMaxLength).toBe(100);
    expect(errors.some((e) => e.includes("Using default"))).toBe(true);
  });

  it("recallMaxQueryChars 0 → reset to 800", () => {
    const config = { ...validConfig, recallMaxQueryChars: 0 };
    const { warnings } = validateConfig(config);
    expect(config.recallMaxQueryChars).toBe(800);
    expect(warnings.some((w) => w.includes("Using default"))).toBe(true);
  });

  it("recallTimeoutMs 0 → reset to 10000", () => {
    const config = { ...validConfig, recallTimeoutMs: 0 };
    const { warnings } = validateConfig(config);
    expect(config.recallTimeoutMs).toBe(10000);
    expect(warnings.some((w) => w.includes("Using default"))).toBe(true);
  });

  it("recallTimeoutMs non-number → reset to 10000", () => {
    const config = { ...validConfig, recallTimeoutMs: "5000" as unknown as number };
    const { warnings } = validateConfig(config);
    expect(config.recallTimeoutMs).toBe(10000);
    expect(warnings.some((w) => w.includes("Using default"))).toBe(true);
  });

  it("recallTimeoutMs fractional value → reset to 10000", () => {
    const config = { ...validConfig, recallTimeoutMs: 1.5 };
    const { warnings } = validateConfig(config);
    expect(config.recallTimeoutMs).toBe(10000);
    expect(warnings.some((w) => w.includes("Using default"))).toBe(true);
  });

  it("recallTimeoutMs above the timer limit → reset to 10000", () => {
    const config = { ...validConfig, recallTimeoutMs: 2_147_483_648 };
    const { warnings } = validateConfig(config);
    expect(config.recallTimeoutMs).toBe(10000);
    expect(warnings.some((w) => w.includes("Using default"))).toBe(true);
  });

  it('retainContent.user [] → reset to ["text"]', () => {
    const config = {
      ...validConfig,
      retainContent: { ...validConfig.retainContent, user: [] as ("text" | "image")[] },
    };
    const { errors } = validateConfig(config);
    expect(config.retainContent.user).toEqual(["text"]);
    expect(errors.some((e) => e.includes("Using default"))).toBe(true);
  });

  it("retainContent.assistant [] → reset to default", () => {
    const config = {
      ...validConfig,
      retainContent: {
        ...validConfig.retainContent,
        assistant: [] as ("text" | "thinking" | "toolCall")[],
      },
    };
    const { errors } = validateConfig(config);
    expect(config.retainContent.assistant).toEqual(["text", "thinking", "toolCall"]);
    expect(errors.some((e) => e.includes("Using default"))).toBe(true);
  });

  it('retainContent.assistant ["text", "text"] → deduplicated to ["text"]', () => {
    const config = {
      ...validConfig,
      retainContent: {
        ...validConfig.retainContent,
        assistant: ["text", "text"] as ("text" | "thinking" | "toolCall")[],
      },
    };
    const { warnings } = validateConfig(config);
    expect(config.retainContent.assistant).toEqual(["text"]);
    expect(warnings.some((w) => w.includes("Using deduplicated value"))).toBe(true);
  });

  it('strip.topLevel ["type", "type"] → deduplicated to ["type"]', () => {
    const config = {
      ...validConfig,
      strip: { ...validConfig.strip, topLevel: ["type", "type"] },
    };
    const { warnings } = validateConfig(config);
    expect(config.strip.topLevel).toEqual(["type"]);
    expect(warnings.some((w) => w.includes("Using deduplicated value"))).toBe(true);
  });

  it("toolFilter.toolCall { include: [] } → reset to default", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: { toolCall: { include: [] } },
    };
    const { errors } = validateConfig(config);
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
    expect(errors.some((e) => e.includes("Using default"))).toBe(true);
  });

  it("toolFilter.toolCall both include+exclude → reset to default", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: {
        toolCall: { include: ["bash"], exclude: ["read"] } as unknown as ToolFilterMode,
      },
    };
    const { errors } = validateConfig(config);
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
    expect(errors.some((e) => e.includes("Using default"))).toBe(true);
  });

  it('autoRecallTypes ["observation", "observation"] → deduplicated', () => {
    const config = {
      ...validConfig,
      autoRecallTypes: ["observation", "observation"] as ("world" | "experience" | "observation")[],
    };
    const { warnings } = validateConfig(config);
    expect(config.autoRecallTypes).toEqual(["observation"]);
    expect(warnings.some((w) => w.includes("Using deduplicated value"))).toBe(true);
  });

  it('autoRecallTagsMatch "invalid" → reset to "any"', () => {
    const config = {
      ...validConfig,
      autoRecallTags: ["project:myapp"],
      autoRecallTagsMatch: "invalid" as unknown as import("../src/config").TagsMatch,
    };
    const { warnings } = validateConfig(config);
    expect(config.autoRecallTagsMatch).toBe("any");
    expect(warnings.some((w) => w.includes("Using default"))).toBe(true);
  });

  it('autoRecallTagsMatch "exact" is accepted', () => {
    const config = {
      ...validConfig,
      autoRecallTags: ["project:myapp"],
      autoRecallTagsMatch: "exact" as import("../src/config").TagsMatch,
    };
    const { valid, warnings } = validateConfig(config);
    expect(valid).toBe(true);
    expect(config.autoRecallTagsMatch).toBe("exact");
    expect(warnings.some((w) => w.includes("autoRecallTagsMatch"))).toBe(false);
  });

  it('observationScopes "invalid_preset" → reset to null → error', () => {
    const config = {
      ...validConfig,
      observationScopes: "invalid_preset" as unknown as HindsightConfig["observationScopes"],
    };
    const { errors } = validateConfig(config);
    expect(config.observationScopes).toBeNull();
    expect(
      errors.some((e) => e.includes("Using default (null)") && e.includes("invalid preset"))
    ).toBe(true);
  });

  it("observationScopes [] → reset to null → error", () => {
    const config = {
      ...validConfig,
      observationScopes: [] as HindsightConfig["observationScopes"],
    };
    const { errors } = validateConfig(config);
    expect(config.observationScopes).toBeNull();
    expect(
      errors.some(
        (e) => e.includes("Using default (null)") && e.includes("array must not be empty")
      )
    ).toBe(true);
  });

  it('observationScopes [["valid"], []] → reset to null → error', () => {
    const config = {
      ...validConfig,
      observationScopes: [["valid"], []] as HindsightConfig["observationScopes"],
    };
    const { errors } = validateConfig(config);
    expect(config.observationScopes).toBeNull();
    expect(
      errors.some((e) => e.includes("Using default (null)") && e.includes("must not be empty"))
    ).toBe(true);
  });

  it("retainContent with missing user property → reset to default", () => {
    const config = {
      ...validConfig,
      retainContent: { assistant: ["text"] as ("text" | "thinking" | "toolCall")[] },
    } as unknown as HindsightConfig;
    const { errors } = validateConfig(config);
    expect(config.retainContent.user).toEqual(["text"]);
    expect(
      errors.some((e) => e.includes("retainContent.user") && e.includes("Using default"))
    ).toBe(true);
  });

  it("retainContent with missing assistant property → reset to default", () => {
    const config = {
      ...validConfig,
      retainContent: { user: ["text"] as ("text" | "image")[] },
    } as unknown as HindsightConfig;
    const { errors } = validateConfig(config);
    expect(config.retainContent.assistant).toEqual(["text", "thinking", "toolCall"]);
    expect(
      errors.some((e) => e.includes("retainContent.assistant") && e.includes("Using default"))
    ).toBe(true);
  });

  it("strip with missing topLevel property → fails closed", () => {
    const config = {
      ...validConfig,
      strip: { message: ["api"] },
    } as unknown as HindsightConfig;
    const { valid, errors } = validateConfig(config);
    expect(valid).toBe(false);
    expect(errors.some((e) => e.includes("strip.topLevel") && e.includes("not an array"))).toBe(
      true
    );
  });

  it("autoRecallTypes with invalid type values → reset to default", () => {
    const config = {
      ...validConfig,
      autoRecallTypes: ["observation", "invalid_type"] as (
        | "world"
        | "experience"
        | "observation"
      )[],
    };
    const { warnings } = validateConfig(config);
    expect(config.autoRecallTypes).toEqual(["observation"]);
    expect(warnings.some((w) => w.includes("autoRecallTypes") && w.includes("Using default"))).toBe(
      true
    );
  });

  it("retainContent.user as object (not array) → reset to default", () => {
    const config = {
      ...validConfig,
      retainContent: {
        user: {} as unknown as ("text" | "image")[],
        assistant: ["text"] as ("text" | "thinking" | "toolCall")[],
        toolResult: [] as "text"[],
      },
    };
    const { errors } = validateConfig(config);
    expect(config.retainContent.user).toEqual(["text"]);
    expect(errors.some((e) => e.includes("retainContent.user") && e.includes("not an array"))).toBe(
      true
    );
  });

  it('retainContent.toolResult as string "text" (not array) → reset to default', () => {
    // A scalar where an array is expected is structural malformation of a
    // retain-affecting field, so it must fail closed (error), not warn.
    const config = {
      ...validConfig,
      retainContent: {
        user: ["text"] as ("text" | "image")[],
        assistant: ["text"] as ("text" | "thinking" | "toolCall")[],
        toolResult: "text" as unknown as "text"[],
      },
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(config.retainContent.toolResult).toEqual(["text"]);
    expect(
      result.errors.some(
        (e) => e.includes("retainContent.toolResult") && e.includes("not an array")
      )
    ).toBe(true);
  });

  it("strip.topLevel as string (not array) → reset to default", () => {
    const config = {
      ...validConfig,
      strip: {
        topLevel: "type" as unknown as string[],
        message: ["api"],
      },
    };
    const { errors } = validateConfig(config);
    expect(config.strip.topLevel).toEqual(["type", "id", "parentId"]);
    expect(errors.some((e) => e.includes("strip.topLevel") && e.includes("not an array"))).toBe(
      true
    );
  });

  it("toolFilter.toolCall as number (not object) → reset to default", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: { toolCall: 42 as unknown as import("../src/config").ToolFilterMode },
    };
    const { errors } = validateConfig(config);
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
    expect(
      errors.some((e) => e.includes("toolFilter.toolCall") && e.includes("must be an object"))
    ).toBe(true);
  });

  it("toolFilter.toolCall include as number (not array) → reset to default", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: { toolCall: { include: 42 as unknown as string[] } },
    };
    const { errors } = validateConfig(config);
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
    expect(
      errors.some(
        (e) => e.includes("toolFilter.toolCall.include") && e.includes("must be a string array")
      )
    ).toBe(true);
  });

  it('retainContent.user ["bogus"] → reset to default', () => {
    const config = {
      ...validConfig,
      retainContent: {
        user: ["bogus"] as unknown as ("text" | "image")[],
        assistant: ["text"] as ("text" | "thinking" | "toolCall")[],
        toolResult: [] as "text"[],
      },
    };
    const { errors } = validateConfig(config);
    expect(config.retainContent.user).toEqual(["text"]);
    expect(
      errors.some((e) => e.includes("retainContent.user") && e.includes("invalid values"))
    ).toBe(true);
  });

  it("toolFilter.toolCall include: [42] → reset to default", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: { toolCall: { include: [42] as unknown as string[] } },
    };
    const { errors } = validateConfig(config);
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
    expect(
      errors.some(
        (e) => e.includes("toolFilter.toolCall.include") && e.includes("must contain only strings")
      )
    ).toBe(true);
  });

  it("strip.topLevel: [42] → reset to default", () => {
    const config = {
      ...validConfig,
      strip: { topLevel: [42] as unknown as string[], message: ["api"] },
    };
    const { errors } = validateConfig(config);
    expect(config.strip.topLevel).toEqual(["type", "id", "parentId"]);
    expect(errors.some((e) => e.includes("strip.topLevel") && e.includes("non-string"))).toBe(true);
  });

  it("toolFilter: { toolCall: null } → reset to default", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: { toolCall: null as unknown as import("../src/config").ToolFilterMode },
    };
    const { errors } = validateConfig(config);
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
    expect(
      errors.some((e) => e.includes("toolFilter.toolCall") && e.includes("must be an object"))
    ).toBe(true);
  });
});

describe("loadConfig", () => {
  it("loads from .json file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://from-json.test",
        apiKey: "json-key",
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.apiUrl).toBe("https://from-json.test");
    expect(config.apiKey).toBe("json-key");
  });

  it("loads from .jsonc file with comments and trailing commas", () => {
    const jsoncContent = `{
			// API configuration
			"apiUrl": "https://from-jsonc.test",
			"apiKey": "jsonc-key", /* inline comment */
			"bankId": "test-bank",
		}`;
    writeFileSync(join(TEST_DIR, "config.jsonc"), jsoncContent);

    const { config } = loadConfig(TEST_DIR);
    expect(config.apiUrl).toBe("https://from-jsonc.test");
    expect(config.apiKey).toBe("jsonc-key");
    expect(config.bankId).toBe("test-bank");
  });

  it("prefers .jsonc over .json", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://from-json.test",
        apiKey: "json-key",
      })
    );

    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://from-jsonc.test",
        apiKey: "jsonc-key",
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.apiUrl).toBe("https://from-jsonc.test");
    expect(config.apiKey).toBe("jsonc-key");
  });

  it("returns warning for malformed JSONC", () => {
    writeFileSync(join(TEST_DIR, "config.jsonc"), "{ invalid json }");

    const { warning } = loadConfig(TEST_DIR);
    expect(warning).toBeDefined();
    expect(warning).toContain("epimetheus: Failed to parse config file");
    expect(warning).toContain("parse error(s)");
    expect(warning).toContain("Details:");
    expect(warning).toMatch(/line \d+, character \d+: \w+/);
  });

  it("returns warning for unknown config keys", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        unknownKey: "value",
      })
    );

    const { warning } = loadConfig(TEST_DIR);
    expect(warning).toContain("epimetheus: Unknown config key in file: unknownKey");
    expect(warning).toContain('(value: "value")');
  });

  it("rejects projectName in global config file (project-local setting only)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        projectName: "my-project",
      })
    );

    const { warning } = loadConfig(TEST_DIR);
    expect(warning).toContain("epimetheus: Unknown config key in file: projectName");
    expect(warning).toContain('(value: "my-project")');
  });

  it("uses defaults when no config file exists", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.apiUrl).toBe("");
    expect(config.apiKey).toBe("");
    expect(config.bankId).toBe("");
    expect(config.enabled).toBe(true);
  });

  it("autoRecallDisplay defaults to false", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallDisplay).toBe(false);
  });

  it("autoRecallDisplay can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallDisplay: true,
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallDisplay).toBe(true);
  });

  it("autoRecallDisplay falls back to legacy PI_HINDSIGHT_AUTO_RECALL_DISPLAY env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_DISPLAY = "true";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallDisplay).toBe(true);
  });

  it("autoRecallPersist defaults to false", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallPersist).toBe(false);
  });

  it("autoRecallPersist can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallPersist: true,
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallPersist).toBe(true);
  });

  it("autoRecallPersist falls back to legacy PI_HINDSIGHT_AUTO_RECALL_PERSIST env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_PERSIST = "true";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallPersist).toBe(true);
  });

  // ============================================
  // autoRecallRole tests
  // ============================================

  it("autoRecallRole defaults to user", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallRole).toBe("user");
  });

  it("autoRecallRole can be set to assistant via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallRole: "assistant",
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallRole).toBe("assistant");
  });

  it("autoRecallRole falls back to legacy PI_HINDSIGHT_AUTO_RECALL_ROLE env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_ROLE = "assistant";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallRole).toBe("assistant");
  });

  it("autoRecallRole warns and resets to default on invalid value", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallRole: "invalid",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallRole).toBe("user");
    expect(warning).toContain("autoRecallRole");
  });

  it("autoRecallRole validation warns and resets on invalid value", () => {
    const config = { ...validConfig, autoRecallRole: "invalid" as "user" | "assistant" };
    const result = validateConfig(config);
    expect(result.valid).toBe(true); // not a blocking error
    expect(result.warnings.some((w) => w.includes("autoRecallRole"))).toBe(true);
    expect(config.autoRecallRole).toBe("user");
  });

  it("autoRecallRole is case-insensitive", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_ROLE = "ASSISTANT";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallRole).toBe("assistant");
  });

  // ============================================
  // toolsEnabled tests
  // ============================================

  it("toolsEnabled defaults to true", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.toolsEnabled).toBe(true);
  });

  it("toolsEnabled can be set to false via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        toolsEnabled: false,
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.toolsEnabled).toBe(false);
  });

  it("toolsEnabled can be set to array of tool names via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        toolsEnabled: ["retain", "recall"],
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.toolsEnabled).toEqual(["retain", "recall"]);
  });

  it("toolsEnabled accepts an array via legacy PI_HINDSIGHT_TOOLS_ENABLED env var", () => {
    process.env.PI_HINDSIGHT_TOOLS_ENABLED = '["retain"]';

    const { config } = loadConfig(TEST_DIR);
    expect(config.toolsEnabled).toEqual(["retain"]);
  });

  it("toolsEnabled env var supports boolean string", () => {
    process.env.PI_HINDSIGHT_TOOLS_ENABLED = "false";

    const { config } = loadConfig(TEST_DIR);
    expect(config.toolsEnabled).toBe(false);
  });

  it("warns on invalid tool names in toolsEnabled array via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        toolsEnabled: ["retain", "invalid"],
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(warning).toContain("invalid tool names");
    expect(config.toolsEnabled).toBe(true); // falls back to default
  });

  it("warns on invalid toolsEnabled env var JSON", () => {
    process.env.PI_HINDSIGHT_TOOLS_ENABLED = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(warning).toContain("invalid JSON");
    expect(config.toolsEnabled).toBe(true); // falls back to default
  });

  it("warns on empty string toolsEnabled env var", () => {
    process.env.PI_HINDSIGHT_TOOLS_ENABLED = "";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(warning).toBeDefined();
    expect(config.toolsEnabled).toBe(true); // falls back to default
  });

  it("toolsEnabled env var empty array is equivalent to false", () => {
    process.env.PI_HINDSIGHT_TOOLS_ENABLED = "[]";

    const { config } = loadConfig(TEST_DIR);
    expect(config.toolsEnabled).toEqual([]);
  });

  it("toolsEnabled config file null falls back to default with warning", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        toolsEnabled: null,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(warning).toBeDefined();
    expect(config.toolsEnabled).toBe(true); // falls back to default
  });

  it('autoRecallTypes defaults to ["observation"]', () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["observation"]);
  });

  it("autoRecallTypes can be set to null via config file (means all types)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTypes: null,
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toBeNull();
  });

  it("autoRecallTypes empty array via config file (means all types)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTypes: [],
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toBeNull();
  });

  it("warns on invalid autoRecallTypes in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTypes: ["invalid", "observation"],
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["observation"]); // Falls back to default
    expect(warning).toContain("autoRecallTypes contains invalid values");
  });

  it("autoRecallTypes can be set to null via env var (means all types)", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = "null";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toBeNull();
  });

  it("autoRecallTypes empty array means all types (via env var)", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = "[]";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toBeNull();
  });

  it("autoRecallTypes can be set to an array via env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = '["world","experience"]';

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["world", "experience"]);
  });

  it("warns on invalid autoRecallTypes values", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = '["invalid", "observation"]';

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["observation"]); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("autoRecallTypes contains invalid values");
  });

  // Backward compatibility: old config file key names should still work
  it("falls back to old config file key recallTypes", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallTypes: ["world"],
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["world"]);
    expect(warning).toBeUndefined();
  });

  it("falls back to old config file key recallShowDateTime", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallShowDateTime: false,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallShowDateTime).toBe(false);
    expect(warning).toBeUndefined();
  });

  it("prioritizes new config key over old config key when both are present", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallTypes: ["world"],
        autoRecallTypes: ["experience"],
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["experience"]);
  });

  // Backward compatibility: old env var names should still work
  it("falls back to legacy PI_HINDSIGHT_RECALL_TYPES (oldest fallback)", () => {
    process.env.PI_HINDSIGHT_RECALL_TYPES = '["world", "experience"]';

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["world", "experience"]);
  });

  it("falls back to legacy PI_HINDSIGHT_RECALL_SHOW_DATETIME (oldest fallback)", () => {
    process.env.PI_HINDSIGHT_RECALL_SHOW_DATETIME = "false";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallShowDateTime).toBe(false);
  });

  it("prioritizes legacy PI_HINDSIGHT_AUTO_RECALL_TYPES over the older PI_HINDSIGHT_RECALL_TYPES", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = '["world"]';
    process.env.PI_HINDSIGHT_RECALL_TYPES = '["experience"]';

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["world"]);
  });

  it("prioritizes legacy PI_HINDSIGHT_AUTO_RECALL_SHOW_DATETIME over the older PI_HINDSIGHT_RECALL_SHOW_DATETIME", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_SHOW_DATETIME = "true";
    process.env.PI_HINDSIGHT_RECALL_SHOW_DATETIME = "false";

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallShowDateTime).toBe(true);
  });

  it("prioritizes new config key autoRecallShowDateTime over old recallShowDateTime", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallShowDateTime: false,
        autoRecallShowDateTime: true,
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallShowDateTime).toBe(true);
  });

  it("includes old env var name in envVars when old env var is used", () => {
    process.env.PI_HINDSIGHT_RECALL_TYPES = '["world"]';

    const { envVars } = loadConfig(TEST_DIR);
    expect(envVars).toContain("PI_HINDSIGHT_RECALL_TYPES");
  });

  it("includes old env var name but not new when only old is set", () => {
    process.env.PI_HINDSIGHT_RECALL_SHOW_DATETIME = "false";

    const { envVars } = loadConfig(TEST_DIR);
    expect(envVars).toContain("PI_HINDSIGHT_RECALL_SHOW_DATETIME");
    expect(envVars).not.toContain("PI_HINDSIGHT_AUTO_RECALL_SHOW_DATETIME");
  });

  // EPIMETHEUS_* rename: new preferred names take effect and are reported in
  // envVars; old PI_HINDSIGHT_* names still work as legacy fallbacks.
  it("reads a value from the new EPIMETHEUS_* env var", () => {
    process.env.EPIMETHEUS_BANK_ID = "new-bank";
    expect(loadConfig(TEST_DIR).config.bankId).toBe("new-bank");
  });

  it("reports the new EPIMETHEUS_* name in envVars when it is used", () => {
    process.env.EPIMETHEUS_AUTO_RECALL_DISPLAY = "true";
    const { envVars } = loadConfig(TEST_DIR);
    expect(envVars).toContain("EPIMETHEUS_AUTO_RECALL_DISPLAY");
    // Legacy name is NOT reported when only the new one is set.
    expect(envVars).not.toContain("PI_HINDSIGHT_AUTO_RECALL_DISPLAY");
  });

  it("preserves the official HINDSIGHT_API_URL name (not renamed, no PI_ fallback)", () => {
    process.env.HINDSIGHT_API_URL = "https://official.example";
    const { config, envVars } = loadConfig(TEST_DIR);
    expect(config.apiUrl).toBe("https://official.example");
    expect(envVars).toContain("HINDSIGHT_API_URL");
    // No EPIMETHEUS_/PI_ alias exists for the official API vars.
    expect(envVars).not.toContain("EPIMETHEUS_API_URL");
    expect(envVars).not.toContain("PI_HINDSIGHT_API_URL");
  });

  it("prioritizes EPIMETHEUS_* over the legacy PI_HINDSIGHT_* fallback", () => {
    process.env.EPIMETHEUS_AUTO_RECALL_TYPES = '["world"]';
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = '["experience"]';
    process.env.PI_HINDSIGHT_RECALL_TYPES = '["observation"]';

    const { config, envVars } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["world"]);
    expect(envVars).toContain("EPIMETHEUS_AUTO_RECALL_TYPES");
    // Legacy fallbacks were not used, so they are not reported.
    expect(envVars).not.toContain("PI_HINDSIGHT_AUTO_RECALL_TYPES");
    expect(envVars).not.toContain("PI_HINDSIGHT_RECALL_TYPES");
  });

  it("falls back through legacy chain: EPIMETHEUS unset → PI_HINDSIGHT_AUTO_RECALL_* → PI_HINDSIGHT_RECALL_*", () => {
    // EPIMETHEUS_AUTO_RECALL_SHOW_DATETIME unset; the renamed legacy form is
    // absent too, so the oldest fallback (PI_HINDSIGHT_RECALL_SHOW_DATETIME) is used.
    process.env.PI_HINDSIGHT_RECALL_SHOW_DATETIME = "false";
    const { config, envVars } = loadConfig(TEST_DIR);
    expect(config.autoRecallShowDateTime).toBe(false);
    expect(envVars).toContain("PI_HINDSIGHT_RECALL_SHOW_DATETIME");
    expect(envVars).not.toContain("EPIMETHEUS_AUTO_RECALL_SHOW_DATETIME");
    expect(envVars).not.toContain("PI_HINDSIGHT_AUTO_RECALL_SHOW_DATETIME");
  });

  it("warns on invalid recallTypes value through backward compat config file key", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallTypes: ["invalid", "observation"],
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["observation"]); // Falls back to default
    expect(warning).toContain("autoRecallTypes contains invalid values");
  });

  it("warns on invalid recallShowDateTime value through backward compat config file key", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallShowDateTime: "yes",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallShowDateTime).toBe(true); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid boolean value");
  });

  it("warns on invalid PI_HINDSIGHT_RECALL_TYPES value through backward compat", () => {
    process.env.PI_HINDSIGHT_RECALL_TYPES = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["observation"]); // Falls back to default
    expect(warning).toContain("autoRecallTypes contains invalid JSON");
  });

  it("warns on invalid PI_HINDSIGHT_RECALL_SHOW_DATETIME value through backward compat", () => {
    process.env.PI_HINDSIGHT_RECALL_SHOW_DATETIME = "yes";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallShowDateTime).toBe(true); // Falls back to default
    expect(warning).toContain("Invalid boolean value");
  });

  it("old env var overrides old config file key (env vars always override files)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallTypes: ["world"],
      })
    );
    process.env.PI_HINDSIGHT_RECALL_TYPES = '["experience"]';

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["experience"]);
  });

  it("old env var overrides new config file key (env vars always override files)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTypes: ["world"],
      })
    );
    process.env.PI_HINDSIGHT_RECALL_TYPES = '["experience"]';

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["experience"]);
  });

  it("new env var overrides old config file key (env vars always override files)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallTypes: ["world"],
      })
    );
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = '["experience"]';

    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["experience"]);
  });

  // Boolean fallback warning tests
  it("warns on invalid boolean value via env var", () => {
    process.env.PI_HINDSIGHT_ENABLED = "yes";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.enabled).toBe(true); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid boolean value");
    expect(warning).toContain('expected "true" or "false"');
  });

  it("warns on invalid boolean value in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        enabled: "yes",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.enabled).toBe(true); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid boolean value");
  });

  it("does not warn on valid boolean false", () => {
    process.env.PI_HINDSIGHT_ENABLED = "false";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.enabled).toBe(false);
    expect(warning).toBeUndefined();
  });

  it("does not warn on valid boolean true", () => {
    process.env.PI_HINDSIGHT_ENABLED = "true";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.enabled).toBe(true);
    expect(warning).toBeUndefined();
  });

  // Budget fallback warning tests
  it("warns on invalid budget value via env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_BUDGET = "extreme";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallBudget).toBe("mid"); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid budget");
    expect(warning).toContain('expected "low", "mid", or "high"');
  });

  it("warns on invalid budget value in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallBudget: "extreme",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallBudget).toBe("mid"); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid budget");
  });

  it("does not warn on valid budget values", () => {
    for (const budget of ["low", "mid", "high"] as const) {
      process.env.PI_HINDSIGHT_AUTO_RECALL_BUDGET = budget;

      const { config, warning } = loadConfig(TEST_DIR);
      expect(config.autoRecallBudget).toBe(budget);
      expect(warning).toBeUndefined();

      delete process.env.PI_HINDSIGHT_AUTO_RECALL_BUDGET;
    }
  });

  // Number fallback warning tests
  it("warns on invalid number value via env var", () => {
    process.env.PI_HINDSIGHT_CONTEXT_MAX_LENGTH = "abc";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.hindsightContextMaxLength).toBe(100); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid number for hindsightContextMaxLength");
  });

  it("warns on invalid number value in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        hindsightContextMaxLength: "not-a-number",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.hindsightContextMaxLength).toBe(100); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid number for hindsightContextMaxLength");
  });

  it("warns on invalid maxRecallTokens value", () => {
    process.env.PI_HINDSIGHT_MAX_RECALL_TOKENS = "invalid";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.maxRecallTokens).toBeNull(); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid number for maxRecallTokens");
  });

  it("recallTimeoutMs defaults to 10000", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.recallTimeoutMs).toBe(10000);
  });

  it("recallTimeoutMs can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallTimeoutMs: 30000,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.recallTimeoutMs).toBe(30000);
    expect(warning).toBeUndefined();
  });

  it("recallTimeoutMs can be set via env var", () => {
    process.env.EPIMETHEUS_RECALL_TIMEOUT_MS = "30000";

    const { config, envVars } = loadConfig(TEST_DIR);
    expect(config.recallTimeoutMs).toBe(30000);
    expect(envVars).toContain("EPIMETHEUS_RECALL_TIMEOUT_MS");
  });

  it("recallTimeoutMs falls back to legacy PI_HINDSIGHT_RECALL_TIMEOUT_MS env var", () => {
    process.env.PI_HINDSIGHT_RECALL_TIMEOUT_MS = "30000";

    const { config, envVars } = loadConfig(TEST_DIR);
    expect(config.recallTimeoutMs).toBe(30000);
    expect(envVars).toContain("PI_HINDSIGHT_RECALL_TIMEOUT_MS");
  });

  it("accepts the maximum timer-supported recallTimeoutMs", () => {
    process.env.EPIMETHEUS_RECALL_TIMEOUT_MS = "2147483647";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.recallTimeoutMs).toBe(2_147_483_647);
    expect(warning).toBeUndefined();
  });

  it("warns on recallTimeoutMs env values outside the timer-supported integer range", () => {
    for (const value of ["10000ms", "30seconds", "", "Infinity", "1.5", "2147483648"]) {
      process.env.EPIMETHEUS_RECALL_TIMEOUT_MS = value;

      const { config, warning } = loadConfig(TEST_DIR);
      expect(config.recallTimeoutMs).toBe(10000); // Falls back to default
      expect(warning).toBeDefined();
      expect(warning).toContain("Invalid number for recallTimeoutMs");
    }
  });

  it("warns on out-of-range recallTimeoutMs in the config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        recallTimeoutMs: 2_147_483_648,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.recallTimeoutMs).toBe(10000); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid number for recallTimeoutMs");
  });

  it("does not warn on valid number", () => {
    process.env.PI_HINDSIGHT_CONTEXT_MAX_LENGTH = "200";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.hindsightContextMaxLength).toBe(200);
    expect(warning).toBeUndefined();
  });

  it("hindsightContextPrefix can be set to empty string via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        hindsightContextPrefix: "",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.hindsightContextPrefix).toBe("");
    expect(warning).toBeUndefined();
  });

  it("hindsightContextPrefix can be set to empty string via env var", () => {
    process.env.PI_HINDSIGHT_CONTEXT_PREFIX = "";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.hindsightContextPrefix).toBe("");
    expect(warning).toBeUndefined();
  });

  // JsonArray fallback warning tests
  it("errors on invalid JSON in constantTags via env var", () => {
    process.env.PI_HINDSIGHT_CONSTANT_TAGS = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("constantTags must be a string array"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.constantTags).toEqual(["harness:pi"]);
  });

  it("errors on non-array JSON in constantTags via env var", () => {
    process.env.PI_HINDSIGHT_CONSTANT_TAGS = '"not-an-array"';

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the parsed value raw (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("constantTags must be a string array"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.constantTags).toEqual(["harness:pi"]);
  });

  it("errors on invalid JSON in constantTags in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        constantTags: "not-json",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("constantTags must be a string array"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.constantTags).toEqual(["harness:pi"]);
  });

  it("does not warn on valid JSON array for constantTags", () => {
    process.env.PI_HINDSIGHT_CONSTANT_TAGS = '["tag1", "tag2"]';

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.constantTags).toEqual(["tag1", "tag2"]);
    expect(warning).toBeUndefined();
  });

  // autoRecallTypes JSON parsing warning tests
  it("warns on invalid JSON in autoRecallTypes via env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["observation"]); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("autoRecallTypes contains invalid JSON");
  });

  it("warns on non-array JSON in autoRecallTypes via env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TYPES = '"not-an-array"';

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTypes).toEqual(["observation"]); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("autoRecallTypes must be a JSON array");
  });

  // entities env var warning tests
  it("errors on invalid JSON in entities via env var", () => {
    process.env.PI_HINDSIGHT_ENTITIES = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("entities must be an array"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.entities).toEqual([]);
  });

  it("errors on non-array JSON in entities via env var", () => {
    process.env.PI_HINDSIGHT_ENTITIES = '"not-an-array"';

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the parsed value raw (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("entities must be an array"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.entities).toEqual([]);
  });

  it("does not warn on valid JSON array for entities", () => {
    process.env.PI_HINDSIGHT_ENTITIES = '[{"text": "John", "type": "PERSON"}]';

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.entities).toEqual([{ text: "John", type: "PERSON" }]);
    expect(warning).toBeUndefined();
  });

  // retainContent warning tests
  it("errors on non-object retainContent in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        retainContent: "invalid",
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("retainContent must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.retainContent).toEqual({
      assistant: ["text", "thinking", "toolCall"],
      user: ["text"],
      toolResult: ["text"],
    });
  });

  it("does not warn on null retainContent (might be intentional)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        retainContent: null,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    // null is ignored, keeps default
    expect(config.retainContent).toEqual({
      assistant: ["text", "thinking", "toolCall"],
      user: ["text"],
      toolResult: ["text"],
    });
    expect(warning).toBeUndefined();
  });

  it("does not warn on valid retainContent object", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        retainContent: {
          assistant: ["text"],
          user: ["text", "image"],
          toolResult: [],
        },
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.retainContent).toEqual({
      assistant: ["text"],
      user: ["text", "image"],
      toolResult: [],
    });
    expect(warning).toBeUndefined();
  });

  // strip warning tests
  it("errors on non-object strip in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        strip: ["invalid"],
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw value (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("strip must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.strip).toEqual({
      topLevel: ["type", "id", "parentId"],
      message: [
        "api",
        "provider",
        "model",
        "usage",
        "cost",
        "stopReason",
        "timestamp",
        "responseId",
      ],
    });
  });

  it("does not warn on null strip (might be intentional)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        strip: null,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    // null is ignored, keeps default
    expect(config.strip).toEqual({
      topLevel: ["type", "id", "parentId"],
      message: [
        "api",
        "provider",
        "model",
        "usage",
        "cost",
        "stopReason",
        "timestamp",
        "responseId",
      ],
    });
    expect(warning).toBeUndefined();
  });

  it("does not warn on valid strip object", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        strip: {
          topLevel: ["type"],
          message: ["api"],
        },
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.strip).toEqual({
      topLevel: ["type"],
      message: ["api"],
    });
    expect(warning).toBeUndefined();
  });

  // retainContent env var tests
  it("retainContent falls back to legacy PI_HINDSIGHT_RETAIN_CONTENT env var as JSON string", () => {
    process.env.PI_HINDSIGHT_RETAIN_CONTENT =
      '{"assistant":["text"],"user":["text","image"],"toolResult":[]}';

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.retainContent).toEqual({
      assistant: ["text"],
      user: ["text", "image"],
      toolResult: [],
    });
    expect(warning).toBeUndefined();
  });

  it("errors on invalid JSON in legacy PI_HINDSIGHT_RETAIN_CONTENT env var", () => {
    process.env.PI_HINDSIGHT_RETAIN_CONTENT = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("retainContent must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.retainContent).toEqual({
      assistant: ["text", "thinking", "toolCall"],
      user: ["text"],
      toolResult: ["text"],
    });
  });

  it("errors on non-object JSON in legacy PI_HINDSIGHT_RETAIN_CONTENT env var", () => {
    process.env.PI_HINDSIGHT_RETAIN_CONTENT = '["not-an-object"]';

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the parsed value raw (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("retainContent must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.retainContent).toEqual({
      assistant: ["text", "thinking", "toolCall"],
      user: ["text"],
      toolResult: ["text"],
    });
  });

  it("errors on null JSON in legacy PI_HINDSIGHT_RETAIN_CONTENT env var", () => {
    process.env.PI_HINDSIGHT_RETAIN_CONTENT = "null";

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the parsed null raw (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("retainContent must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.retainContent).toEqual({
      assistant: ["text", "thinking", "toolCall"],
      user: ["text"],
      toolResult: ["text"],
    });
  });

  it("env var overrides config file for retainContent", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        retainContent: {
          assistant: ["text"],
          user: ["text"],
          toolResult: [],
        },
      })
    );
    process.env.PI_HINDSIGHT_RETAIN_CONTENT =
      '{"assistant":["text","thinking"],"user":["text"],"toolResult":["text"]}';

    const { config } = loadConfig(TEST_DIR);
    expect(config.retainContent).toEqual({
      assistant: ["text", "thinking"],
      user: ["text"],
      toolResult: ["text"],
    });
  });

  // strip env var tests
  it("strip falls back to legacy PI_HINDSIGHT_STRIP env var as JSON string", () => {
    process.env.PI_HINDSIGHT_STRIP = '{"topLevel":[],"message":["toolCallId"]}';

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.strip).toEqual({
      topLevel: [],
      message: ["toolCallId"],
    });
    expect(warning).toBeUndefined();
  });

  it("errors on invalid JSON in legacy PI_HINDSIGHT_STRIP env var", () => {
    process.env.PI_HINDSIGHT_STRIP = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("strip must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.strip).toEqual({
      topLevel: ["type", "id", "parentId"],
      message: [
        "api",
        "provider",
        "model",
        "usage",
        "cost",
        "stopReason",
        "timestamp",
        "responseId",
      ],
    });
  });

  it("errors on non-object JSON in legacy PI_HINDSIGHT_STRIP env var", () => {
    process.env.PI_HINDSIGHT_STRIP = "42";

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the parsed value raw (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("strip must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect(config.strip).toEqual({
      topLevel: ["type", "id", "parentId"],
      message: [
        "api",
        "provider",
        "model",
        "usage",
        "cost",
        "stopReason",
        "timestamp",
        "responseId",
      ],
    });
  });

  it("env var overrides config file for strip", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        strip: {
          topLevel: ["type"],
          message: ["api"],
        },
      })
    );
    process.env.PI_HINDSIGHT_STRIP = '{"topLevel":[],"message":[]}';

    const { config } = loadConfig(TEST_DIR);
    expect(config.strip).toEqual({
      topLevel: [],
      message: [],
    });
  });

  // Return shape tests: configPath and envVars
  it("returns configPath when config file exists", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
      })
    );

    const { configPath } = loadConfig(TEST_DIR);
    expect(configPath).toBe(join(TEST_DIR, "config.json"));
  });

  it("returns configPath: undefined when no config file exists", () => {
    const { configPath } = loadConfig(TEST_DIR);
    expect(configPath).toBeUndefined();
  });

  it("returns envVars listing env vars that are set", () => {
    process.env.HINDSIGHT_API_URL = "https://env.test";
    process.env.HINDSIGHT_API_KEY = "env-key";

    const { envVars } = loadConfig(TEST_DIR);
    expect(envVars).toContain("HINDSIGHT_API_URL");
    expect(envVars).toContain("HINDSIGHT_API_KEY");
  });

  it("returns envVars: [] when no env vars are set", () => {
    const { envVars } = loadConfig(TEST_DIR);
    expect(envVars).toEqual([]);
  });

  it("returns configPath and envVars together correctly", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
      })
    );
    process.env.HINDSIGHT_API_URL = "https://override.test";

    const { configPath, envVars, config } = loadConfig(TEST_DIR);
    expect(configPath).toBe(join(TEST_DIR, "config.json"));
    expect(envVars).toContain("HINDSIGHT_API_URL");
    expect(config.apiUrl).toBe("https://override.test"); // env overrides file
  });

  // statusHealthy / statusUnhealthy config tests
  it("statusHealthy defaults to 🧠", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.statusHealthy).toBe("🧠");
  });

  it("statusUnhealthy defaults to 🤯", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.statusUnhealthy).toBe("🤯");
  });

  it("statusHealthy can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        statusHealthy: "✅",
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.statusHealthy).toBe("✅");
  });

  it("statusUnhealthy can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        retainSessionsByDefault: true,
        statusUnhealthy: "❌",
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.statusUnhealthy).toBe("❌");
  });

  it("statusHealthy falls back to legacy PI_HINDSIGHT_STATUS_HEALTHY env var", () => {
    process.env.PI_HINDSIGHT_STATUS_HEALTHY = "✅";

    const { config } = loadConfig(TEST_DIR);
    expect(config.statusHealthy).toBe("✅");
  });

  it("statusUnhealthy falls back to legacy PI_HINDSIGHT_STATUS_UNHEALTHY env var", () => {
    process.env.PI_HINDSIGHT_STATUS_UNHEALTHY = "❌";

    const { config } = loadConfig(TEST_DIR);
    expect(config.statusUnhealthy).toBe("❌");
  });

  // retainSessionsByDefault tests
  it("retainSessionsByDefault defaults to true", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.retainSessionsByDefault).toBe(true);
  });

  it("retainSessionsByDefault can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        retainSessionsByDefault: false,
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.retainSessionsByDefault).toBe(false);
  });

  it("retainSessionsByDefault falls back to legacy PI_HINDSIGHT_RETAIN_SESSIONS_BY_DEFAULT env var", () => {
    process.env.PI_HINDSIGHT_RETAIN_SESSIONS_BY_DEFAULT = "false";

    const { config } = loadConfig(TEST_DIR);
    expect(config.retainSessionsByDefault).toBe(false);
  });

  it("warns on invalid boolean value for retainSessionsByDefault via env var", () => {
    process.env.PI_HINDSIGHT_RETAIN_SESSIONS_BY_DEFAULT = "yes";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.retainSessionsByDefault).toBe(true); // Falls back to default
    expect(warning).toContain("Invalid boolean value");
  });

  // requireExtraContextBeforeFlush tests
  it("requireExtraContextBeforeFlush defaults to false", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.requireExtraContextBeforeFlush).toBe(false);
  });

  it("requireExtraContextBeforeFlush can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({ requireExtraContextBeforeFlush: true })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.requireExtraContextBeforeFlush).toBe(true);
  });

  it("requireExtraContextBeforeFlush falls back to legacy PI_HINDSIGHT_REQUIRE_EXTRA_CONTEXT_BEFORE_FLUSH env var", () => {
    process.env.PI_HINDSIGHT_REQUIRE_EXTRA_CONTEXT_BEFORE_FLUSH = "true";

    const { config } = loadConfig(TEST_DIR);
    expect(config.requireExtraContextBeforeFlush).toBe(true);
  });

  // extractionPause tests
  it("extractionPause defaults to false", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.extractionPause).toBe(false);
  });

  it("extractionPause can be set via config file", () => {
    writeFileSync(join(TEST_DIR, "config.jsonc"), JSON.stringify({ extractionPause: true }));

    const { config } = loadConfig(TEST_DIR);
    expect(config.extractionPause).toBe(true);
  });

  it("extractionPause can be set via EPIMETHEUS_EXTRACTION_PAUSE env var", () => {
    process.env.EPIMETHEUS_EXTRACTION_PAUSE = "true";

    const { config } = loadConfig(TEST_DIR);
    expect(config.extractionPause).toBe(true);
  });

  // suppressAutoFlushCostWarning tests
  it("suppressAutoFlushCostWarning defaults to false", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.suppressAutoFlushCostWarning).toBe(false);
  });

  it("suppressAutoFlushCostWarning can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({ suppressAutoFlushCostWarning: true })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.suppressAutoFlushCostWarning).toBe(true);
  });

  it("suppressAutoFlushCostWarning can be set via its env var", () => {
    process.env.EPIMETHEUS_SUPPRESS_AUTO_FLUSH_COST_WARNING = "true";

    const { config } = loadConfig(TEST_DIR);
    expect(config.suppressAutoFlushCostWarning).toBe(true);
  });

  // debug tests
  it("debug defaults to false", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.debug).toBe(false);
  });

  it("debug can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        debug: true,
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.debug).toBe(true);
  });

  it("debug falls back to legacy PI_HINDSIGHT_DEBUG env var", () => {
    process.env.PI_HINDSIGHT_DEBUG = "true";

    const { config } = loadConfig(TEST_DIR);
    expect(config.debug).toBe(true);
  });

  it("does not warn on valid boolean false for legacy PI_HINDSIGHT_DEBUG env var", () => {
    process.env.PI_HINDSIGHT_DEBUG = "false";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.debug).toBe(false);
    expect(warning).toBeUndefined();
  });

  it("warns on invalid boolean value for legacy PI_HINDSIGHT_DEBUG env var", () => {
    process.env.PI_HINDSIGHT_DEBUG = "yes";

    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.debug).toBe(false); // Falls back to default
    expect(warning).toBeDefined();
    expect(warning).toContain("Invalid boolean value");
    expect(warning).toContain('expected "true" or "false"');
  });

  // toolFilter tests
  it("toolFilter defaults to conservative exclude lists", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.toolFilter).toBeDefined();
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
    expect(config.toolFilter.toolResult).toEqual({
      exclude: [
        "grep",
        "find",
        "ls",
        "write",
        "edit",
        "hindsight_retain",
        "hindsight_recall",
        "hindsight_reflect",
      ],
    });
  });

  it("toolFilter can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        toolFilter: {
          toolCall: { include: ["hindsight_retain"] },
          toolResult: { exclude: ["bash"] },
        },
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.toolFilter.toolCall).toEqual({ include: ["hindsight_retain"] });
    expect(config.toolFilter.toolResult).toEqual({ exclude: ["bash"] });
  });

  it("toolFilter falls back to legacy PI_HINDSIGHT_TOOL_FILTER env var", () => {
    process.env.PI_HINDSIGHT_TOOL_FILTER = JSON.stringify({
      toolCall: { exclude: ["bash"] },
    });

    const { config } = loadConfig(TEST_DIR);
    expect(config.toolFilter.toolCall).toEqual({ exclude: ["bash"] });
  });

  it("errors on invalid JSON for toolFilter env var", () => {
    process.env.PI_HINDSIGHT_TOOL_FILTER = "not-json";

    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("toolFilter must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect((config.toolFilter.toolCall as { exclude: string[] }).exclude).toContain("grep");
    expect((config.toolFilter.toolResult as { exclude: string[] }).exclude).toContain("grep");
  });

  it("toolFilter with both include and exclude is a validation error", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: {
        toolCall: { include: ["bash"], exclude: ["read"] } as unknown as ToolFilterMode,
      },
    };

    const { errors } = validateConfig(config);
    expect(errors).toContain(
      'epimetheus: toolFilter.toolCall cannot have both \'include\' and \'exclude\'. Using default: {"exclude":["grep","find","ls","read","hindsight_retain"]}.'
    );
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
  });

  it("toolFilter with empty include list is a validation error", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: {
        toolCall: { include: [] },
      },
    };

    const { errors } = validateConfig(config);
    expect(errors).toContain(
      'epimetheus: toolFilter.toolCall.include cannot be empty. Using default: {"exclude":["grep","find","ls","read","hindsight_retain"]}.'
    );
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
  });

  it("toolFilter with empty exclude list is a validation error", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: {
        toolResult: { exclude: [] },
      },
    };

    const { errors } = validateConfig(config);
    expect(errors).toContain(
      'epimetheus: toolFilter.toolResult.exclude cannot be empty. Using default: {"exclude":["grep","find","ls","write","edit","hindsight_retain","hindsight_recall","hindsight_reflect"]}.'
    );
    expect(config.toolFilter.toolResult).toEqual({
      exclude: [
        "grep",
        "find",
        "ls",
        "write",
        "edit",
        "hindsight_retain",
        "hindsight_recall",
        "hindsight_reflect",
      ],
    });
  });

  it("toolFilter with unknown keys is a validation error", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: {
        toolCall: { blocklist: ["bash"] } as unknown as ToolFilterMode,
      },
    };

    const { errors } = validateConfig(config);
    expect(errors).toContain(
      'epimetheus: toolFilter.toolCall has unknown key \'blocklist\'. Using default: {"exclude":["grep","find","ls","read","hindsight_retain"]}.'
    );
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
  });

  it("toolFilter sub-object without include or exclude is a validation error", () => {
    const config: HindsightConfig = {
      ...validConfig,
      toolFilter: {
        toolCall: {} as unknown as ToolFilterMode,
      },
    };

    const { errors } = validateConfig(config);
    expect(errors).toContain(
      'epimetheus: toolFilter.toolCall must have either \'include\' or \'exclude\'. Using default: {"exclude":["grep","find","ls","read","hindsight_retain"]}.'
    );
    expect(config.toolFilter.toolCall).toEqual({
      exclude: ["grep", "find", "ls", "read", "hindsight_retain"],
    });
  });

  it("errors on invalid toolFilter type in config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        toolFilter: 42,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    // Raw malformed value applied by loadConfig (not reset + warned).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("toolFilter must be an object"))).toBe(true);
    // validateConfig reset the malformed value to default so it is not used.
    expect((config.toolFilter.toolCall as { exclude: string[] }).exclude).toContain("grep");
    expect((config.toolFilter.toolResult as { exclude: string[] }).exclude).toContain("grep");
  });

  it("does not warn on null toolFilter (might be intentional)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        toolFilter: null,
      })
    );

    const { config, warning } = loadConfig(TEST_DIR);
    // null is ignored, keeps default
    expect((config.toolFilter.toolCall as { exclude: string[] }).exclude).toContain("grep");
    // null should not produce a warning (consistent with retainContent/strip)
    // If warning is defined, it must not mention toolFilter
    if (warning) {
      expect(warning).not.toContain("toolFilter");
    }
  });

  it("empty toolFilter means no filtering", () => {
    loadConfig(TEST_DIR);
    // Default has values; test empty override
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        bankId: "test-bank",
        observationScopes: [["{session}"]],
        toolFilter: {},
      })
    );

    const configResult = loadConfig(TEST_DIR);
    expect(configResult.config.toolFilter).toEqual({});
    const { valid } = validateConfig(configResult.config);
    expect(valid).toBe(true);
  });
});

describe("observationScopes", () => {
  it("defaults to null (valid — defers to the bank's default_observation_scopes)", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe(null);
    const { errors } = validateConfig(config);
    expect(errors.filter((e) => e.includes("observationScopes"))).toEqual([]);
  });

  it("accepts preset string from config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: "per_tag",
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe("per_tag");
  });

  it('accepts "shared" preset from config file', () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: "shared",
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe("shared");
  });

  it("accepts array of tag arrays from config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: [["session:abc", "user:alice"], ["project:foo"]],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toEqual([["session:abc", "user:alice"], ["project:foo"]]);
  });

  it("accepts null from config file (defers to the bank's default_observation_scopes)", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        bankId: "test-bank",
        observationScopes: null,
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe(null);
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.filter((e) => e.includes("observationScopes"))).toEqual([]);
  });

  it("accepts preset string from env var", () => {
    process.env.PI_HINDSIGHT_OBSERVATION_SCOPES = "combined";
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe("combined");
  });

  it('accepts "shared" preset from env var', () => {
    process.env.PI_HINDSIGHT_OBSERVATION_SCOPES = "shared";
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe("shared");
  });

  it("accepts JSON array from env var", () => {
    process.env.PI_HINDSIGHT_OBSERVATION_SCOPES = JSON.stringify([["session:abc"]]);
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toEqual([["session:abc"]]);
  });

  it("accepts null from env var (defers to the bank's default_observation_scopes)", () => {
    process.env.PI_HINDSIGHT_OBSERVATION_SCOPES = "null";
    process.env.HINDSIGHT_API_URL = "https://test.test";
    process.env.HINDSIGHT_API_KEY = "test-key";
    process.env.PI_HINDSIGHT_BANK_ID = "test-bank";
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe(null);
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.filter((e) => e.includes("observationScopes"))).toEqual([]);
  });

  it("errors on invalid env var (validateConfig catches)", () => {
    process.env.PI_HINDSIGHT_OBSERVATION_SCOPES = "invalid_value";
    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw string (not a preset, not parseable JSON).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("invalid preset") && e.includes("invalid_value"))).toBe(
      true
    );
    expect(config.observationScopes).toBeNull(); // reset by validateConfig
  });

  it("supports placeholder syntax in arrays", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: [["{session}", "{parent}"], ["user:alice"]],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    // Placeholders are stored as-is in config, expanded at retain time
    expect(config.observationScopes).toEqual([["{session}", "{parent}"], ["user:alice"]]);
  });

  it("env var overrides config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: "per_tag",
      })
    );
    process.env.PI_HINDSIGHT_OBSERVATION_SCOPES = "combined";
    const { config } = loadConfig(TEST_DIR);
    expect(config.observationScopes).toBe("combined");
  });

  it("rejects empty top-level array (validateConfig resets)", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: [],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw array (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("array must not be empty"))).toBe(true);
    expect(config.observationScopes).toBeNull(); // reset by validateConfig
  });

  it("rejects empty inner array (validateConfig resets)", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: [["session:abc"], []],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("must not be empty"))).toBe(true);
    expect(config.observationScopes).toBeNull(); // reset by validateConfig
  });

  it("rejects non-array inner values (validateConfig resets)", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: ["not-an-array"],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    // loadConfig applies the raw array (no longer resets + warns).
    expect(warning).toBeUndefined();
    const { errors } = validateConfig(config);
    expect(errors.some((e) => e.includes("must be an array of strings"))).toBe(true);
    expect(config.observationScopes).toBeNull(); // reset by validateConfig
  });

  it("warns on non-exact placeholder in tag string", () => {
    writeFileSync(
      join(TEST_DIR, "config.jsonc"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        observationScopes: [["{session}:extra", "user:alice"]],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    // Config value is accepted without warning from loadConfig
    expect(config.observationScopes).toEqual([["{session}:extra", "user:alice"]]);
    // Warning comes from validateConfig
    const { warnings } = validateConfig(config);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain("{session}");
    expect(warnings[0]).toContain("standalone");
  });
});

describe("validateConfig for observationScopes", () => {
  it("accepts preset string observationScopes", () => {
    for (const preset of ["per_tag", "combined", "all_combinations", "shared"]) {
      const result = validateConfig({
        ...validConfig,
        observationScopes: preset as ObservationScopes,
      });
      expect(result.valid).toBe(true);
    }
  });

  it("accepts valid array observationScopes", () => {
    const result = validateConfig({
      ...validConfig,
      observationScopes: [["session:abc", "user:alice"], ["project:foo"]],
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("accepts null observationScopes (defers to the bank's default_observation_scopes)", () => {
    const result = validateConfig({
      ...validConfig,
      observationScopes: null,
    });
    expect(result.valid).toBe(true);
    expect(result.errors.filter((e) => e.includes("observationScopes"))).toEqual([]);
  });

  it("errors on empty top-level array", () => {
    const config = {
      ...validConfig,
      observationScopes: [] as HindsightConfig["observationScopes"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "epimetheus: observationScopes: array must not be empty. Using default (null)."
    );
    expect(config.observationScopes).toBeNull();
  });

  it("errors on empty inner array", () => {
    const config = {
      ...validConfig,
      observationScopes: [["session:abc"], []] as HindsightConfig["observationScopes"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(
      result.errors.some(
        (e) => e.includes("Using default (null)") && e.includes("must not be empty")
      )
    ).toBe(true);
    expect(config.observationScopes).toBeNull();
  });

  it("errors on invalid preset string", () => {
    const config = {
      ...validConfig,
      observationScopes: "invalid" as unknown as HindsightConfig["observationScopes"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(
      result.errors.some((e) => e.includes("Using default (null)") && e.includes("invalid preset"))
    ).toBe(true);
    expect(config.observationScopes).toBeNull();
  });

  it("errors on non-string/array value", () => {
    const config = {
      ...validConfig,
      observationScopes: 42 as unknown as HindsightConfig["observationScopes"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(
      result.errors.some(
        (e) =>
          e.includes("Using default (null)") && e.includes("must be a preset string or an array")
      )
    ).toBe(true);
    expect(config.observationScopes).toBeNull();
  });

  it("warns on non-exact placeholder in tag string", () => {
    const result = validateConfig({
      ...validConfig,
      observationScopes: [["{session}:extra", "user:alice"]],
    });
    expect(result.valid).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings[0]).toContain("{session}");
    expect(result.warnings[0]).toContain("standalone");
  });
});

describe("expandScopePlaceholders", () => {
  it("returns null unchanged", () => {
    const { expandScopePlaceholders } = require("../src/config");
    expect(expandScopePlaceholders(null, { sessionId: "abc-123" })).toBe(null);
  });

  it("returns preset strings unchanged", () => {
    const { expandScopePlaceholders } = require("../src/config");
    expect(expandScopePlaceholders("per_tag", { sessionId: "abc-123" })).toBe("per_tag");
    expect(expandScopePlaceholders("combined", { sessionId: "abc-123" })).toBe("combined");
    expect(expandScopePlaceholders("all_combinations", { sessionId: "abc-123" })).toBe(
      "all_combinations"
    );
  });

  it("expands {session} placeholder", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}"]], { sessionId: "abc-123" });
    expect(result).toEqual([["session:abc-123"]]);
  });

  it("expands {parent} placeholder", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{parent}"]], {
      sessionId: "abc-123",
      parentSessionId: "parent-456",
    });
    expect(result).toEqual([["parent:parent-456"]]);
  });

  it("falls back to session ID when parent is not available", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{parent}"]], { sessionId: "abc-123" });
    expect(result).toEqual([["parent:abc-123"]]);
  });

  it("expands both {session} and {parent} in the same group", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}", "{parent}"]], {
      sessionId: "abc-123",
      parentSessionId: "parent-456",
    });
    expect(result).toEqual([["session:abc-123", "parent:parent-456"]]);
  });

  it("expands placeholders across multiple groups", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}"], ["{parent}", "user:alice"]], {
      sessionId: "abc-123",
      parentSessionId: "parent-456",
    });
    expect(result).toEqual([["session:abc-123"], ["parent:parent-456", "user:alice"]]);
  });

  it("preserves non-placeholder tags unchanged", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["user:alice", "project:foo"]], {
      sessionId: "abc-123",
    });
    expect(result).toEqual([["user:alice", "project:foo"]]);
  });

  it("handles mixed placeholder and non-placeholder tags", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}", "topic:billing"]], {
      sessionId: "abc-123",
    });
    expect(result).toEqual([["session:abc-123", "topic:billing"]]);
  });

  it("does not expand partial placeholder in a tag string", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}:extra"]], { sessionId: "abc-123" });
    expect(result).toEqual([["{session}:extra"]]);
  });

  it("does not expand non-exact placeholder like {session}:{parent}", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}:{parent}"]], {
      sessionId: "abc-123",
      parentSessionId: "parent-456",
    });
    expect(result).toEqual([["{session}:{parent}"]]);
  });

  it("expands {cwd} placeholder", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{cwd}"]], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/project",
    });
    expect(result).toEqual([["cwd:/home/user/project"]]);
  });

  it("preserves {cwd} when sessionCwd is not provided", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{cwd}"]], {
      sessionId: "abc-123",
    });
    expect(result).toEqual([["{cwd}"]]);
  });

  it("expands {cwd} alongside other placeholders", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}", "{cwd}"]], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/project",
    });
    expect(result).toEqual([["session:abc-123", "cwd:/home/user/project"]]);
  });

  it("expands {basedir} placeholder", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{basedir}"]], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual([["basedir:myapp"]]);
  });

  it("preserves {basedir} when sessionCwd is not provided", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{basedir}"]], {
      sessionId: "abc-123",
    });
    expect(result).toEqual([["{basedir}"]]);
  });

  it("expands {project} placeholder with projectName", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{project}"]], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
      projectName: "custom-project",
    });
    expect(result).toEqual([["project:custom-project"]]);
  });

  it("expands {project} placeholder falling back to cwd basename when projectName is not provided", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{project}"]], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual([["project:myapp"]]);
  });

  it("preserves {project} when neither projectName nor sessionCwd is provided", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{project}"]], {
      sessionId: "abc-123",
    });
    expect(result).toEqual([["{project}"]]);
  });

  it("expands {basedir} and {project} alongside other placeholders", () => {
    const { expandScopePlaceholders } = require("../src/config");
    const result = expandScopePlaceholders([["{session}", "{basedir}", "{project}"]], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
      projectName: "custom-project",
    });
    expect(result).toEqual([["session:abc-123", "basedir:myapp", "project:custom-project"]]);
  });
});

describe("autoRecallTags", () => {
  it("defaults to null (no recall tag filtering)", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
  });

  it("autoRecallTagsMatch defaults to 'any'", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagsMatch).toBe("any");
  });

  it("autoRecallTags can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: ["project:myapp", "user:alice"],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toEqual(["project:myapp", "user:alice"]);
  });

  it("autoRecallTags can include placeholders", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: ["{project}", "user:alice"],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toEqual(["{project}", "user:alice"]);
  });

  it("autoRecallTags null from config file means no filtering", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: null,
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
  });

  it("autoRecallTags empty array means no filtering", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: [],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
  });

  it("autoRecallTags falls back to legacy PI_HINDSIGHT_AUTO_RECALL_TAGS env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS = '["{project}","user:alice"]';
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toEqual(["{project}", "user:alice"]);
  });

  it("autoRecallTags null via env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS = "null";
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
  });

  it("autoRecallTags empty array via env var means no filtering", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS = "[]";
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
  });

  it("warns on invalid JSON in autoRecallTags env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS = "not-json";
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
    expect(warning).toContain("autoRecallTags contains invalid JSON");
  });

  it("warns on non-array autoRecallTags env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS = '"not-array"';
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
    expect(warning).toContain("autoRecallTags must be a JSON array");
  });

  it("autoRecallTagsMatch can be set via config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: ["project:myapp"],
        autoRecallTagsMatch: "all_strict",
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagsMatch).toBe("all_strict");
  });

  it("autoRecallTagsMatch falls back to legacy PI_HINDSIGHT_AUTO_RECALL_TAGS_MATCH env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS_MATCH = "any_strict";
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagsMatch).toBe("any_strict");
  });

  it("warns on invalid autoRecallTagsMatch", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS_MATCH = "invalid";
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagsMatch).toBe("any"); // falls back to default
    expect(warning).toContain("Invalid autoRecallTagsMatch");
  });

  it("env var overrides config file for autoRecallTags", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: ["project:old"],
      })
    );
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAGS = '["project:new"]';
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toEqual(["project:new"]);
  });

  it("validates autoRecallTags with non-exact placeholder usage", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: ["{project}:extra", "user:alice"],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toEqual(["{project}:extra", "user:alice"]);
    const { warnings } = validateConfig(config);
    const tagWarning = warnings.find((w) => w.includes("autoRecallTags"));
    expect(tagWarning).toBeDefined();
    expect(tagWarning!).toContain("{project}");
    expect(tagWarning!).toContain("standalone");
  });

  it("warns on non-string items in autoRecallTags config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: ["project:myapp", 42],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTags).toBe(null);
    expect(warning).toContain("epimetheus: autoRecallTags must be a JSON array of strings");
  });

  it("validateConfig warns on invalid autoRecallTagsMatch", () => {
    const config = {
      ...validConfig,
      autoRecallTags: ["project:myapp"],
      autoRecallTagsMatch: "invalid" as unknown as import("../src/config").TagsMatch,
    };
    const { warnings } = validateConfig(config);
    expect(warnings).toContain(
      'epimetheus: autoRecallTagsMatch: invalid value "invalid". Expected one of: any, all, any_strict, all_strict, exact. Using default: any.'
    );
    expect(config.autoRecallTagsMatch).toBe("any");
  });
});

describe("expandAutoRecallTags", () => {
  it("returns null unchanged", () => {
    const { expandAutoRecallTags } = require("../src/config");
    expect(expandAutoRecallTags(null, { sessionId: "abc-123" })).toBe(null);
  });

  it("expands {project} placeholder", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{project}"], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual(["project:myapp"]);
  });

  it("expands {project} with explicit projectName", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{project}"], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
      projectName: "custom-project",
    });
    expect(result).toEqual(["project:custom-project"]);
  });

  it("expands {cwd} placeholder", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{cwd}"], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual(["cwd:/home/user/myapp"]);
  });

  it("expands {basedir} placeholder", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{basedir}"], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual(["basedir:myapp"]);
  });

  it("expands {session} placeholder", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{session}"], {
      sessionId: "abc-123",
    });
    expect(result).toEqual(["session:abc-123"]);
  });

  it("expands multiple placeholders and literal tags", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{project}", "user:alice", "{cwd}"], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual(["project:myapp", "user:alice", "cwd:/home/user/myapp"]);
  });

  it("leaves literal tags unchanged", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["project:myapp", "user:alice"], {
      sessionId: "abc-123",
    });
    expect(result).toEqual(["project:myapp", "user:alice"]);
  });

  it("keeps unresolvable placeholders as-is", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{cwd}", "{project}"], {
      sessionId: "abc-123",
      // no sessionCwd
    });
    expect(result).toEqual(["{cwd}", "{project}"]);
  });

  it("expands {parent} placeholder", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{parent}"], {
      sessionId: "abc-123",
      parentSessionId: "parent-456",
    });
    expect(result).toEqual(["parent:parent-456"]);
  });

  it("{parent} falls back to session ID", () => {
    const { expandAutoRecallTags } = require("../src/config");
    const result = expandAutoRecallTags(["{parent}"], {
      sessionId: "abc-123",
    });
    expect(result).toEqual(["parent:abc-123"]);
  });
});

describe("autoRecallTagGroups", () => {
  it("defaults to null (no tag group filtering)", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
  });

  it("can be set via config file with leaf groups", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [
          { tags: ["project:myapp"], match: "any_strict" },
          { tags: ["user:alice"], match: "all" },
        ],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([
      { tags: ["project:myapp"], match: "any_strict" },
      { tags: ["user:alice"], match: "all" },
    ]);
  });

  it('accepts "exact" match in auto-recall tag groups', () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["project:myapp"], match: "exact" }],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([{ tags: ["project:myapp"], match: "exact" }]);
  });

  it('accepts empty tags with "exact" match in auto-recall tag groups', () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: [], match: "exact" }],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([{ tags: [], match: "exact" }]);
  });

  it("can be set via config file with nested and/or/not", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [
          {
            or: [
              { tags: ["project:myapp"], match: "any_strict" },
              { tags: ["user:alice"], match: "any_strict" },
            ],
          },
          { not: { tags: ["session:abc-123"], match: "any_strict" } },
        ],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([
      {
        or: [
          { tags: ["project:myapp"], match: "any_strict" },
          { tags: ["user:alice"], match: "any_strict" },
        ],
      },
      { not: { tags: ["session:abc-123"], match: "any_strict" } },
    ]);
  });

  it("can include placeholders", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [
          { tags: ["{project}"], match: "any_strict" },
          { not: { tags: ["{session}"], match: "any_strict" } },
        ],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([
      { tags: ["{project}"], match: "any_strict" },
      { not: { tags: ["{session}"], match: "any_strict" } },
    ]);
  });

  it("null from config file means no filtering", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: null,
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
  });

  it("empty array means no filtering", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
  });

  it("autoRecallTagGroups falls back to legacy PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS =
      '[{"tags":["project:myapp"],"match":"any_strict"}]';
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([{ tags: ["project:myapp"], match: "any_strict" }]);
  });

  it("null via env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS = "null";
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
  });

  it("empty array via env var means no filtering", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS = "[]";
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
  });

  it("warns on invalid JSON in env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS = "not-json";
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups contains invalid JSON");
  });

  it("warns on non-array JSON in env var", () => {
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS = '"not-array"';
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be a JSON array");
  });

  it("warns on non-array value from config file (e.g. bare object)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: { tags: ["a"] },
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on invalid tag group structure", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ invalid: true }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on non-array tags in leaf", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: "not-an-array" }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on non-string items in tags array", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["valid", 42] }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on invalid match value in leaf", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["valid"], match: "invalid" }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it('warns on empty tags without "exact" match in leaf', () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: [], match: "any" }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on empty and/or arrays in compound groups", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ and: [] }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on invalid child in compound group", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ and: [{ invalid: true }] }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("env var overrides config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["old"] }],
      })
    );
    process.env.PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS = '[{"tags":["new"],"match":"any_strict"}]';
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([{ tags: ["new"], match: "any_strict" }]);
  });

  it("validates non-exact placeholder usage in tag groups", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["{project}:extra"] }],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([{ tags: ["{project}:extra"] }]);
    const { warnings } = validateConfig(config);
    const tagWarning = warnings.find((w) => w.includes("autoRecallTagGroups"));
    expect(tagWarning).toBeDefined();
    expect(tagWarning!).toContain("{project}");
    expect(tagWarning!).toContain("standalone");
  });

  it("validates non-exact placeholder in nested not group", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ not: { tags: ["{session}:extra"] } }],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    const { warnings } = validateConfig(config);
    const tagWarning = warnings.find((w) => w.includes("autoRecallTagGroups"));
    expect(tagWarning).toBeDefined();
    expect(tagWarning!).toContain("{session}");
  });

  it("warns when both autoRecallTags and autoRecallTagGroups are set", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTags: ["project:myapp"],
        autoRecallTagGroups: [{ tags: ["project:myapp"], match: "any_strict" }],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    const { warnings } = validateConfig(config);
    expect(
      warnings.some((w) => w.includes("Both autoRecallTags and autoRecallTagGroups are set"))
    ).toBe(true);
  });

  it("no warning when only autoRecallTagGroups is set", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["project:myapp"], match: "any_strict" }],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    const { warnings } = validateConfig(config);
    expect(
      warnings.some((w) => w.includes("Both autoRecallTags and autoRecallTagGroups are set"))
    ).toBe(false);
  });

  it("accepts leaf without match field (match is optional)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["project:myapp"] }],
      })
    );
    const { config } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toEqual([{ tags: ["project:myapp"] }]);
  });

  it("warns on extra keys in leaf", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: ["valid"], extra: true }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on empty tags array in leaf", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ tags: [] }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });

  it("warns on mixed compound keys (and + or)", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        autoRecallTagGroups: [{ and: [{ tags: ["a"] }], or: [{ tags: ["b"] }] }],
      })
    );
    const { config, warning } = loadConfig(TEST_DIR);
    expect(config.autoRecallTagGroups).toBe(null);
    expect(warning).toContain("autoRecallTagGroups must be an array of tag group objects");
  });
});

describe("expandAutoRecallTagGroups", () => {
  it("returns null unchanged", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    expect(expandAutoRecallTagGroups(null, { sessionId: "abc-123" })).toBe(null);
  });

  it("expands {project} in leaf tags", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups([{ tags: ["{project}"], match: "any_strict" }], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual([{ tags: ["project:myapp"], match: "any_strict" }]);
  });

  it("expands {session} in nested not group", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups(
      [{ not: { tags: ["{session}"], match: "any_strict" } }],
      { sessionId: "abc-123" }
    );
    expect(result).toEqual([{ not: { tags: ["session:abc-123"], match: "any_strict" } }]);
  });

  it("expands {project} with explicit projectName", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups([{ tags: ["{project}"], match: "any_strict" }], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
      projectName: "custom-project",
    });
    expect(result).toEqual([{ tags: ["project:custom-project"], match: "any_strict" }]);
  });

  it("expands placeholders in or group", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups(
      [
        {
          or: [
            { tags: ["{project}"], match: "any_strict" },
            { tags: ["{cwd}"], match: "any_strict" },
          ],
        },
      ],
      { sessionId: "abc-123", sessionCwd: "/home/user/myapp" }
    );
    expect(result).toEqual([
      {
        or: [
          { tags: ["project:myapp"], match: "any_strict" },
          { tags: ["cwd:/home/user/myapp"], match: "any_strict" },
        ],
      },
    ]);
  });

  it("expands placeholders in and group", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups(
      [
        {
          and: [
            { tags: ["{project}"], match: "any_strict" },
            { not: { tags: ["{session}"], match: "any_strict" } },
          ],
        },
      ],
      { sessionId: "abc-123", sessionCwd: "/home/user/myapp" }
    );
    expect(result).toEqual([
      {
        and: [
          { tags: ["project:myapp"], match: "any_strict" },
          { not: { tags: ["session:abc-123"], match: "any_strict" } },
        ],
      },
    ]);
  });

  it("leaves literal tags unchanged", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups(
      [{ tags: ["project:myapp", "user:alice"], match: "any" }],
      { sessionId: "abc-123" }
    );
    expect(result).toEqual([{ tags: ["project:myapp", "user:alice"], match: "any" }]);
  });

  it("keeps unresolvable placeholders as-is", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups([{ tags: ["{cwd}", "{project}"], match: "any" }], {
      sessionId: "abc-123",
    });
    expect(result).toEqual([{ tags: ["{cwd}", "{project}"], match: "any" }]);
  });

  it("expands {parent} placeholder", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups([{ tags: ["{parent}"], match: "any_strict" }], {
      sessionId: "abc-123",
      parentSessionId: "parent-456",
    });
    expect(result).toEqual([{ tags: ["parent:parent-456"], match: "any_strict" }]);
  });

  it("expands {basedir} placeholder", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups([{ tags: ["{basedir}"], match: "any_strict" }], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual([{ tags: ["basedir:myapp"], match: "any_strict" }]);
  });

  it("preserves match field during expansion", () => {
    const { expandAutoRecallTagGroups } = require("../src/config");
    const result = expandAutoRecallTagGroups([{ tags: ["{project}"], match: "all_strict" }], {
      sessionId: "abc-123",
      sessionCwd: "/home/user/myapp",
    });
    expect(result).toEqual([{ tags: ["project:myapp"], match: "all_strict" }]);
  });
});

describe("extraction method configuration", () => {
  it("defaults defaultExtractionMethod to retain", () => {
    const { config } = loadConfig(TEST_DIR);
    expect(config.defaultExtractionMethod).toBe("retain");
    expect(getDefaultExtractionMethod(config)).toBe("retain");
  });

  it("loads an explicit main-agent-live method from the config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({
        apiUrl: "https://test.test",
        apiKey: "test-key",
        defaultExtractionMethod: "main-agent-live",
      })
    );

    const { config } = loadConfig(TEST_DIR);
    expect(config.defaultExtractionMethod).toBe("main-agent-live");
  });

  it("prefers the extraction env override over the config file", () => {
    writeFileSync(
      join(TEST_DIR, "config.json"),
      JSON.stringify({ defaultExtractionMethod: "retain" })
    );
    process.env.EPIMETHEUS_DEFAULT_EXTRACTION_METHOD = "main-agent-live";
    try {
      const { config, envVars } = loadConfig(TEST_DIR);
      expect(config.defaultExtractionMethod).toBe("main-agent-live");
      expect(envVars).toContain("EPIMETHEUS_DEFAULT_EXTRACTION_METHOD");
    } finally {
      delete process.env.EPIMETHEUS_DEFAULT_EXTRACTION_METHOD;
    }
  });

  it("fails configuration for an invalid defaultExtractionMethod", () => {
    const config: HindsightConfig = {
      ...validConfig,
      defaultExtractionMethod: "bogus" as unknown as HindsightConfig["defaultExtractionMethod"],
    };
    const result = validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("defaultExtractionMethod"))).toBe(true);
    expect(config.defaultExtractionMethod).toBe("retain");
  });

  it("keeps default retain valid", () => {
    const config: HindsightConfig = { ...validConfig, defaultExtractionMethod: "retain" };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("keeps main-agent-live valid", () => {
    const config: HindsightConfig = { ...validConfig, defaultExtractionMethod: "main-agent-live" };
    const result = validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });
});
