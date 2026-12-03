import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { CustomEntry, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtractionMethod, HindsightConfig } from "../config";
import { parseSessionFile } from "../document";
import {
  enrollExtractionMethod,
  getRecordedExtractionMethod,
  resolveExtractionMethod,
} from "../meta";

export type ExtractionMetadataWriter = Pick<ExtensionAPI, "appendEntry">;

/** Enroll only at actual ingestion, after checking the current source selection. */
export function enrollSourceExtractionMethod(options: {
  sessionPath: string;
  sessionId: string;
  config: HindsightConfig;
  ctx: ExtensionContext;
  expectedMethod: ExtractionMethod;
  metadataWriter?: ExtractionMetadataWriter;
}): ExtractionMethod {
  const { header, entries } = parseSessionFile(options.sessionPath);
  if (header.id !== options.sessionId)
    throw new Error("Source session identity changed before extraction");
  const resolution = resolveExtractionMethod(entries, options.config);
  if (resolution.status === "invalid") {
    throw new Error(
      "Invalid recorded extraction method; repair it with /hindsight extraction-method"
    );
  }
  const method = resolution.method;
  if (method !== options.expectedMethod) {
    throw new Error(`Extraction method changed to ${method}; rerun using the selected method`);
  }
  if (getRecordedExtractionMethod(entries) !== undefined) return method;

  const foregroundWriter =
    options.ctx.sessionManager.getSessionId() === options.sessionId
      ? options.metadataWriter
      : undefined;
  const writer: ExtractionMetadataWriter = foregroundWriter ?? {
    appendEntry(customType, data) {
      // An inactive source has no ExtensionAPI writer. Append one native custom
      // entry without opening/migrating or rewriting the authoritative history.
      const lastEntry = entries[entries.length - 1];
      const entry: CustomEntry = {
        type: "custom",
        id: randomUUID(),
        parentId: typeof lastEntry?.id === "string" ? lastEntry.id : null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      };
      // Delimit even a missing final LF; both parsers ignore empty lines. This
      // append does not lock other Pi source writers (claims cover extraction).
      appendFileSync(options.sessionPath, `\n${JSON.stringify(entry)}\n`, "utf8");
    },
  };
  const enrolled = enrollExtractionMethod(writer, entries, options.config);
  if (enrolled.status === "invalid") throw new Error("Invalid recorded extraction method");
  return enrolled.method;
}
