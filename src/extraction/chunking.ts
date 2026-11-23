/**
 * Deterministic canonical serialization and hashing for extraction sources.
 *
 * Everything here is pure: hashes depend only on canonical content (never run
 * paths or positions), so a pure append reproduces the sealed prefix hashes.
 */

import { createHash } from "node:crypto";
import type { ExtractionSourceEntry } from "./types";

function canonicalize(value: unknown): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number": {
      if (!Number.isFinite(value)) {
        throw new Error("canonicalJson: non-finite number is not serializable");
      }
      return value;
    }
    case "bigint":
      return value.toString();
    case "object": {
      if (Array.isArray(value)) {
        return value.map((item) => canonicalize(item));
      }
      const obj = value as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(obj).sort()) {
        const child = obj[key];
        // Match JSON.stringify: omitted undefined object values.
        if (child === undefined) continue;
        sorted[key] = canonicalize(child);
      }
      return sorted;
    }
    default:
      throw new Error(`canonicalJson: unsupported value of type ${typeof value}`);
  }
}

/**
 * Deterministic JSON serialization: object keys are sorted recursively,
 * arrays keep their order, and there is no insignificant whitespace. Used for
 * all source/chunk hashing so hashes never depend on key insertion order.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * JSONL serialization of canonical entries, one entry per line. This is the
 * exact content written to `source.jsonl`.
 */
export function canonicalSourceJsonl(entries: readonly ExtractionSourceEntry[]): string {
  if (entries.length === 0) return "";
  return `${entries.map((entry) => canonicalJson(entry)).join("\n")}\n`;
}

/**
 * SHA-256 `sha256:<hex>` hash of the complete canonical source snapshot, taken
 * over the exact `source.jsonl` bytes produced by {@link canonicalSourceJsonl}.
 */
export function hashSource(entries: readonly ExtractionSourceEntry[]): string {
  return `sha256:${sha256Hex(canonicalSourceJsonl(entries))}`;
}
