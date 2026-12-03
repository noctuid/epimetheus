/** Sticky source-session method selection and first-extraction enrollment. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildMetaUpdate, getHindsightMeta } from "../meta";
import {
  type ExtractionConfigFields,
  type ExtractionMethod,
  getDefaultExtractionMethod,
  isValidExtractionMethod,
} from "./config";

type MetaEntry = { type: string; customType?: string; data?: unknown };

/** Validation of the raw recorded session extraction method. */
export type RecordedExtractionMethod =
  | { status: "unset" }
  | { status: "valid"; method: ExtractionMethod }
  | { status: "invalid"; value: unknown };

/**
 * Read and validate the recorded session extraction method.
 *
 * Scans backwards for the most recent `hindsight-meta` entry that explicitly
 * contains `extractionMethod`. A later tags-only entry does not erase an
 * earlier sticky choice, and there is no unset operation: an explicit selection
 * is the only override. A malformed explicit value is returned as `invalid`
 * rather than skipped or treated as absent, so callers never silently fall back
 * to ordinary Retain.
 */
export function getRecordedExtractionMethodResult(entries: MetaEntry[]): RecordedExtractionMethod {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (
      !entry ||
      entry.type !== "custom" ||
      entry.customType !== "hindsight-meta" ||
      typeof entry.data !== "object" ||
      entry.data === null
    ) {
      continue;
    }
    const data = entry.data as Record<string, unknown>;
    if (!("extractionMethod" in data) || data.extractionMethod === undefined) {
      continue;
    }
    return isValidExtractionMethod(data.extractionMethod)
      ? { status: "valid", method: data.extractionMethod }
      : { status: "invalid", value: data.extractionMethod };
  }
  return { status: "unset" };
}

/**
 * Convenience accessor returning only a valid recorded method (or undefined
 * when unset/invalid). Use {@link getRecordedExtractionMethodResult} when a
 * malformed value must be distinguished from "unset".
 */
export function getRecordedExtractionMethod(entries: MetaEntry[]): ExtractionMethod | undefined {
  const result = getRecordedExtractionMethodResult(entries);
  return result.status === "valid" ? result.method : undefined;
}

/** Resolution of the effective session extraction method. */
export type ExtractionMethodResolution =
  | { status: "resolved"; method: ExtractionMethod; source: "recorded" | "default" }
  | { status: "invalid"; value: unknown };

/**
 * Effective extraction method: the recorded selection, or the configured
 * default for a session that has not been enrolled yet. A malformed recorded
 * value resolves to `invalid` so ingestion must fail explicitly.
 */
export function resolveExtractionMethod(
  entries: MetaEntry[],
  config: Pick<ExtractionConfigFields, "defaultExtractionMethod">
): ExtractionMethodResolution {
  const recorded = getRecordedExtractionMethodResult(entries);
  if (recorded.status === "invalid") return recorded;
  if (recorded.status === "valid") {
    return { status: "resolved", method: recorded.method, source: "recorded" };
  }
  return { status: "resolved", method: getDefaultExtractionMethod(config), source: "default" };
}

/**
 * Persist the applicable method before the first eligible extraction attempt.
 *
 * When the session has no recorded selection, the configured default is
 * appended as a new `hindsight-meta` entry without creating pending work. A
 * malformed recorded value is returned as `invalid` and is never overwritten
 * or enrolled. Resuming a session, changing the default, or merely viewing the
 * method must never call this.
 */
export function enrollExtractionMethod(
  pi: Pick<ExtensionAPI, "appendEntry">,
  entries: MetaEntry[],
  config: Pick<ExtractionConfigFields, "defaultExtractionMethod">
): ExtractionMethodResolution {
  const resolution = resolveExtractionMethod(entries, config);
  if (resolution.status === "invalid") return resolution;
  if (resolution.source === "default") {
    const existingMeta = getHindsightMeta(entries);
    pi.appendEntry(
      "hindsight-meta",
      buildMetaUpdate(existingMeta, { extractionMethod: resolution.method })
    );
  }
  return resolution;
}
