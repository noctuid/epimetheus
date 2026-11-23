/** Extraction-method selection and validation; root config owns file/env loading. */

/** Supported extraction method identifiers. */
export const EXTRACTION_METHODS = ["retain", "main-agent-live"] as const;
export type ExtractionMethod = (typeof EXTRACTION_METHODS)[number];

/** Method used when a session has not recorded a selection. */
export const DEFAULT_EXTRACTION_METHOD: ExtractionMethod = "retain";

/**
 * Optional extraction fields integrated into the root `HindsightConfig`.
 * Kept structural so this module never needs to import the root config.
 */
export interface ExtractionConfigFields {
  defaultExtractionMethod?: ExtractionMethod;
}

/** Validate a raw extraction-method value. */
export function isValidExtractionMethod(value: unknown): value is ExtractionMethod {
  return typeof value === "string" && (EXTRACTION_METHODS as readonly string[]).includes(value);
}

/** Effective configured default extraction method. */
export function getDefaultExtractionMethod(
  config: Pick<ExtractionConfigFields, "defaultExtractionMethod">
): ExtractionMethod {
  return config.defaultExtractionMethod ?? DEFAULT_EXTRACTION_METHOD;
}

/**
 * Parse a config-file/env value for `defaultExtractionMethod`, keeping the
 * existing warn-and-reset behavior for the config-loading path.
 */
export function parseExtractionMethodConfigValue(value: unknown): {
  value: ExtractionMethod;
  warning?: string;
} {
  const str = typeof value === "string" ? value.trim() : "";
  if (isValidExtractionMethod(str)) return { value: str };
  return {
    value: DEFAULT_EXTRACTION_METHOD,
    warning: `Invalid defaultExtractionMethod ${JSON.stringify(value)}, expected one of: ${EXTRACTION_METHODS.join(", ")}. Using default: ${DEFAULT_EXTRACTION_METHOD}.`,
  };
}
