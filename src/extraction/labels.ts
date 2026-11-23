/**
 * Bank entity-label definitions: normalization, validation, and tag projection.
 *
 * Custom extraction fetches the target bank's `entity_labels` configuration and
 * supplies it to extractors. Extractors may only select labels the bank
 * defines; ordinary entity names stay free-form. This module mirrors Hindsight's
 * own label semantics (`engine/retain/entity_labels.py` at v0.10.1) so emitted
 * names are recognized at import and `tag: true` projection matches retain.
 *
 * The controller reuses stored entity strings across runs. Defining or changing
 * labels must therefore not rewrite or drop unchanged names; only new worker
 * selections are validated, and tag projection is recomputed at archive build
 * time from the current definitions.
 */

export type EntityLabelGroupType = "value" | "multi-values" | "text" | "multi-text" | "map";

export interface EntityLabelValue {
  value: string;
  description: string;
}

export interface EntityLabelField {
  type: EntityLabelGroupType;
  description: string;
  values: EntityLabelValue[];
  fields: Record<string, EntityLabelField>;
}

export interface EntityLabelGroup {
  key: string;
  description: string;
  type: EntityLabelGroupType;
  optional: boolean;
  tag: boolean;
  values: EntityLabelValue[];
  fields: Record<string, EntityLabelField>;
}

export interface NormalizedEntityLabels {
  ok: true;
  groups: EntityLabelGroup[];
}

export interface InvalidEntityLabels {
  ok: false;
  errors: string[];
}

export type EntityLabelNormalization = NormalizedEntityLabels | InvalidEntityLabels;

const LABEL_GROUP_TYPES = new Set<EntityLabelGroupType>([
  "value",
  "multi-values",
  "text",
  "multi-text",
  "map",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEnumType(type: EntityLabelGroupType): boolean {
  return type === "value" || type === "multi-values";
}

/**
 * Enum map leaves with no defined values are open strings. Hindsight builds an
 * unconstrained field for them (`_build_map_fields_model`), so rejecting every
 * value locally would fail labels the bank accepts. Top-level enum groups are
 * not open: Hindsight skips an empty top-level enum in `build_labels_model`, so
 * only enumerated values are recognized there.
 */
function isOpenMapLeaf(field: { type: EntityLabelGroupType; values: readonly unknown[] }): boolean {
  return isEnumType(field.type) && field.values.length === 0;
}

function asOptionalString(value: unknown, path: string, errors: string[], fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") {
    errors.push(`${path} must be a string`);
    return fallback;
  }
  return value;
}

function asOptionalBoolean(
  value: unknown,
  path: string,
  errors: string[],
  fallback: boolean
): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    errors.push(`${path} must be a boolean`);
    return fallback;
  }
  return value;
}

/**
 * Normalize a label group's `type` field, applying Hindsight's legacy
 * `free_values` / `multi_value` migration and its `"value"` default.
 */
function normalizeGroupType(
  raw: Record<string, unknown>,
  path: string,
  errors: string[]
): EntityLabelGroupType {
  if (raw.type !== undefined) {
    if (typeof raw.type !== "string" || !LABEL_GROUP_TYPES.has(raw.type as EntityLabelGroupType)) {
      errors.push(`${path}.type must be one of value, multi-values, text, multi-text, map`);
      return "value";
    }
    return raw.type as EntityLabelGroupType;
  }
  if (raw.free_values === true) return "text";
  if (raw.multi_value === true) return "multi-values";
  return "value";
}

function normalizeValues(raw: unknown, path: string, errors: string[]): EntityLabelValue[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${path} must be an array`);
    return [];
  }
  const values: EntityLabelValue[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const entryPath = `${path}[${index}]`;
    if (typeof entry === "string") {
      if (entry.length === 0) {
        errors.push(`${entryPath} must be a non-empty string`);
        continue;
      }
      values.push({ value: entry, description: "" });
      continue;
    }
    if (!isRecord(entry)) {
      errors.push(`${entryPath} must be an object with a value property`);
      continue;
    }
    if (typeof entry.value !== "string" || entry.value.length === 0) {
      errors.push(`${entryPath}.value must be a non-empty string`);
      continue;
    }
    values.push({
      value: entry.value,
      description: asOptionalString(entry.description, `${entryPath}.description`, errors),
    });
  }
  return values;
}

function normalizeFields(
  raw: unknown,
  path: string,
  errors: string[]
): Record<string, EntityLabelField> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object of field definitions`);
    return {};
  }
  const fields: Record<string, EntityLabelField> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name.length === 0) {
      errors.push(`${path} field names must be non-empty`);
      continue;
    }
    fields[name] = normalizeField(value, `${path}.${name}`, errors);
  }
  return fields;
}

function normalizeField(raw: unknown, path: string, errors: string[]): EntityLabelField {
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object`);
    return { type: "text", description: "", values: [], fields: {} };
  }
  let type: EntityLabelGroupType = "text";
  if (raw.type !== undefined) {
    if (typeof raw.type !== "string" || !LABEL_GROUP_TYPES.has(raw.type as EntityLabelGroupType)) {
      errors.push(`${path}.type must be one of value, multi-values, text, multi-text, map`);
    } else {
      type = raw.type as EntityLabelGroupType;
    }
  }
  return {
    type,
    description: asOptionalString(raw.description, `${path}.description`, errors),
    values: normalizeValues(raw.values, `${path}.values`, errors),
    fields: normalizeFields(raw.fields, `${path}.fields`, errors),
  };
}

function normalizeGroup(raw: unknown, path: string, errors: string[]): EntityLabelGroup | null {
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  if (typeof raw.key !== "string" || raw.key.length === 0) {
    errors.push(`${path}.key must be a non-empty string`);
    return null;
  }
  if (raw.key.includes(":")) {
    errors.push(`${path}.key must not contain ":"`);
    return null;
  }
  const type = normalizeGroupType(raw, path, errors);
  return {
    key: raw.key,
    description: asOptionalString(raw.description, `${path}.description`, errors),
    type,
    optional: asOptionalBoolean(raw.optional, `${path}.optional`, errors, true),
    tag: asOptionalBoolean(raw.tag, `${path}.tag`, errors, false),
    values: normalizeValues(raw.values, `${path}.values`, errors),
    fields: normalizeFields(raw.fields, `${path}.fields`, errors),
  };
}

/**
 * Parse and validate raw bank `entity_labels` into typed label groups.
 *
 * Accepts a list of groups or `{ attributes: [...] }`, both of which Hindsight
 * accepts. A missing/empty value is a valid empty vocabulary; malformed entries
 * collect actionable errors so the caller can fail closed.
 */
export function normalizeEntityLabels(raw: unknown): EntityLabelNormalization {
  const errors: string[] = [];
  if (raw === undefined || raw === null) return { ok: true, groups: [] };

  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isRecord(raw) && Array.isArray(raw.attributes)) {
    list = raw.attributes;
  } else {
    return {
      ok: false,
      errors: [
        "entity_labels must be a list of label groups or an object with an attributes array",
      ],
    };
  }

  const groups: EntityLabelGroup[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const group = normalizeGroup(list[index], `entity_labels[${index}]`, errors);
    if (group) groups.push(group);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, groups };
}

/**
 * Lowercased `key:value` names for every enum (value/multi-values) group.
 * Mirrors Hindsight's `build_labels_lookup`, which only resolves enum values;
 * text/multi-text/map names are matched by prefix instead.
 */
export function buildLabelsLookup(groups: readonly EntityLabelGroup[]): Set<string> {
  const lookup = new Set<string>();
  for (const group of groups) {
    if (!isEnumType(group.type)) continue;
    for (const value of group.values) {
      lookup.add(`${group.key}:${value.value}`.toLowerCase());
    }
  }
  return lookup;
}

/** Lowercased group keys whose values are projected into a fact's tags. */
export function labelTagKeys(groups: readonly EntityLabelGroup[]): Set<string> {
  const keys = new Set<string>();
  for (const group of groups) {
    if (group.tag) keys.add(group.key.toLowerCase());
  }
  return keys;
}

/** The label-derived subset of `tags` — entries whose first segment is a tag key. */
export function splitLabelTags(tags: readonly string[], keys: ReadonlySet<string>): string[] {
  return tags.filter((tag) => {
    const separator = tag.indexOf(":");
    return separator > 0 && keys.has(tag.slice(0, separator).toLowerCase());
  });
}

export type EntityClassification =
  | { kind: "regular" }
  | { kind: "label"; group: EntityLabelGroup }
  | { kind: "invalid-label"; group: EntityLabelGroup; reason: string };

function matchMapEntity(
  lowerName: string,
  group: EntityLabelGroup
): { matched: boolean; valid: boolean; reason?: string } {
  const parts = lowerName.split(":");
  if (parts.length < 3 || parts[0] !== group.key.toLowerCase()) {
    return { matched: false, valid: false };
  }
  let index = 1;
  let fields: Record<string, EntityLabelField> = group.fields;
  while (true) {
    const segment = parts[index];
    if (segment === undefined) return { matched: false, valid: false };
    const fieldName = Object.keys(fields).find((name) => name.toLowerCase() === segment);
    if (!fieldName) return { matched: false, valid: false };
    const field = fields[fieldName] as EntityLabelField;
    if (field.type === "map") {
      fields = field.fields;
      index += 1;
      continue;
    }
    const value = parts[index + 1];
    if (value === undefined) {
      return { matched: true, valid: false, reason: `missing value for field "${fieldName}"` };
    }
    if (isEnumType(field.type)) {
      // An enum leaf with no defined values is open, so any value is accepted.
      const allowed = new Set(field.values.map((entry) => entry.value.toLowerCase()));
      if (index + 2 !== parts.length) {
        return { matched: true, valid: false, reason: `unexpected path after "${fieldName}"` };
      }
      if (!isOpenMapLeaf(field) && !allowed.has(value)) {
        return {
          matched: true,
          valid: false,
          reason: `"${value}" is not an allowed value for "${fieldName}"`,
        };
      }
      return { matched: true, valid: true };
    }
    // text / multi-text leaf accepts any non-empty remainder
    const remainder = parts.slice(index + 1).join(":");
    if (remainder.length === 0) {
      return { matched: true, valid: false, reason: `missing value for field "${fieldName}"` };
    }
    return { matched: true, valid: true };
  }
}

/**
 * Classify one entity name against the bank's label vocabulary. Regular names
 * fall through untouched; names under a configured enum group with an
 * unsupported value are reported as invalid labels rather than silently
 * accepted or treated as free-form entities.
 */
export function classifyEntity(
  name: string,
  groups: readonly EntityLabelGroup[]
): EntityClassification {
  const lower = name.toLowerCase();
  const lookup = buildLabelsLookup(groups);
  if (lookup.has(lower)) {
    const group = groups.find(
      (candidate) =>
        isEnumType(candidate.type) &&
        candidate.values.some((value) => `${candidate.key}:${value.value}`.toLowerCase() === lower)
    );
    if (group) return { kind: "label", group };
  }
  for (const group of groups) {
    if (group.key.length === 0) continue;
    const prefix = `${group.key.toLowerCase()}:`;
    if (isEnumType(group.type)) {
      if (!lower.startsWith(prefix)) continue;
      // A top-level enum with no defined values is never recognized upstream:
      // only its enumerated entries are labels.
      return {
        kind: "invalid-label",
        group,
        reason: `"${name}" is not an allowed value for "${group.key}"`,
      };
    }
    if (group.type === "text" || group.type === "multi-text") {
      if (lower.startsWith(prefix)) return { kind: "label", group };
      continue;
    }
    const match = matchMapEntity(lower, group);
    if (match.matched) {
      return match.valid
        ? { kind: "label", group }
        : { kind: "invalid-label", group, reason: match.reason ?? "invalid map label" };
    }
  }
  return { kind: "regular" };
}

export interface LabelValidation {
  /** Names validated as configured labels. */
  valid: string[];
  /** Entries that do not match the configured vocabulary. */
  invalid: Array<{ name: string; group: string; reason: string }>;
}

/**
 * Validate a worker's separate `labels` selections against the bank's label
 * vocabulary. Every entry must be a configured label; ordinary entity names are
 * never checked here.
 */
export function validateLabelNames(
  labels: readonly string[],
  groups: readonly EntityLabelGroup[]
): LabelValidation {
  const valid: string[] = [];
  const invalid: LabelValidation["invalid"] = [];
  // A single-value group (and each map field) may be set only once per record;
  // multi-values/multi-text groups may repeat freely. Exact repeats are ignored.
  const singleValueFirst = new Map<string, string>();
  for (const name of labels) {
    const classification = classifyEntity(name, groups);
    if (classification.kind === "label") {
      if (valid.includes(name)) continue;
      const group = classification.group;
      if (group.type !== "multi-values" && group.type !== "multi-text") {
        const scope =
          group.type === "map"
            ? name.toLowerCase().split(":").slice(0, 2).join(":")
            : group.key.toLowerCase();
        const first = singleValueFirst.get(scope);
        if (first !== undefined) {
          invalid.push({
            name,
            group: group.key,
            reason:
              `"${first}" already sets "${scope}"; one value per record unless the ` +
              "group is multi-values or multi-text",
          });
          continue;
        }
        singleValueFirst.set(scope, name);
      }
      valid.push(name);
    } else if (classification.kind === "invalid-label") {
      invalid.push({ name, group: classification.group.key, reason: classification.reason });
    } else {
      invalid.push({ name, group: "", reason: "not a configured label name" });
    }
  }
  return { valid, invalid };
}

/**
 * Derive Hindsight's `tag: true` projections from validated label names.
 *
 * Mirrors `_inject_label_tags`: a label is projected when its first
 * colon-delimited segment case-insensitively matches a tag-enabled group key.
 * The tag keeps the label's exact spelling; callers deduplicate against base
 * tags (see {@link mergeTags}).
 */
export function projectLabelTags(
  labels: readonly string[],
  groups: readonly EntityLabelGroup[]
): string[] {
  return splitLabelTags(labels, labelTagKeys(groups));
}

/** Combine base and derived tags, deduplicating exact strings in first-seen order. */
export function mergeTags(baseTags: readonly string[], derivedTags: readonly string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const tag of [...baseTags, ...derivedTags]) {
    if (seen.has(tag)) continue;
    seen.add(tag);
    merged.push(tag);
  }
  return merged;
}
