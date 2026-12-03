/**
 * Behavior tests for deterministic canonical source serialization and hashing.
 */

import { describe, expect, it } from "bun:test";
import { canonicalJson, canonicalSourceJsonl, hashSource } from "../src/extraction/chunking";
import type { ExtractionSourceEntry } from "../src/extraction/types";

function userEntry(text: string, index = 0): ExtractionSourceEntry {
  return {
    timestamp: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

describe("canonicalJson", () => {
  it("sorts object keys recursively while preserving array order", () => {
    const value = { b: 1, a: { d: [3, 1, 2], c: 2 } };
    expect(canonicalJson(value)).toBe('{"a":{"c":2,"d":[3,1,2]},"b":1}');
  });

  it("produces the same bytes for equal content regardless of key order", () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it("rejects non-finite numbers", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  });
});

describe("hashSource", () => {
  it("hashes the canonical source deterministically with a sha256 prefix", () => {
    const entries = [userEntry("hello"), userEntry("world", 1)];
    expect(hashSource(entries)).toBe(hashSource(entries));
    expect(hashSource(entries)).toStartWith("sha256:");
  });

  it("changes when cleaned content changes", () => {
    expect(hashSource([userEntry("a")])).not.toBe(hashSource([userEntry("b")]));
  });

  it("does not depend on object key insertion order", () => {
    const first = { timestamp: "t", message: { role: "user", content: [] } };
    const second = { message: { content: [], role: "user" }, timestamp: "t" };
    expect(hashSource([first])).toBe(hashSource([second]));
  });
});

describe("canonicalSourceJsonl", () => {
  it("writes one canonical entry per line", () => {
    const entries = [userEntry("a"), userEntry("b", 1)];
    const lines = canonicalSourceJsonl(entries).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(canonicalJson(entries[0]));
  });

  it("returns an empty string for no entries", () => {
    expect(canonicalSourceJsonl([])).toBe("");
  });
});
