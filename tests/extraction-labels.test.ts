/**
 * Behavior tests for bank entity-label normalization, validation, and
 * tag projection.
 */

import { describe, expect, it } from "bun:test";
import {
  buildLabelsLookup,
  classifyEntity,
  labelTagKeys,
  mergeTags,
  normalizeEntityLabels,
  projectLabelTags,
  splitLabelTags,
  validateLabelNames,
} from "../src/extraction/labels";

function groupsFrom(raw: unknown) {
  const result = normalizeEntityLabels(raw);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("unexpected normalization failure");
  return result.groups;
}

const RAW_GROUPS = [
  {
    key: "sentiment",
    description: "Overall sentiment",
    type: "value",
    optional: false,
    tag: true,
    values: [{ value: "positive", description: "positive" }, { value: "negative" }],
  },
  { key: "topic", type: "text", tag: true },
  {
    key: "person",
    type: "map",
    fields: {
      name: { type: "text" },
      role: { type: "value", values: [{ value: "dev" }, { value: "ops" }] },
    },
  },
];

describe("normalizeEntityLabels", () => {
  it("treats a missing or empty vocabulary as valid", () => {
    expect(normalizeEntityLabels(undefined)).toEqual({ ok: true, groups: [] });
    expect(normalizeEntityLabels(null)).toEqual({ ok: true, groups: [] });
    expect(normalizeEntityLabels([])).toEqual({ ok: true, groups: [] });
  });

  it("normalizes a list of groups with defaults", () => {
    const groups = groupsFrom([
      { key: "sentiment", type: "value", values: [{ value: "positive" }] },
    ]);
    expect(groups).toEqual([
      {
        key: "sentiment",
        description: "",
        type: "value",
        optional: true,
        tag: false,
        values: [{ value: "positive", description: "" }],
        fields: {},
      },
    ]);
  });

  it("accepts the attributes object wrapper", () => {
    const groups = groupsFrom({ attributes: [{ key: "topic", type: "text" }] });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("topic");
  });

  it("migrates legacy free_values and multi_value flags", () => {
    const groups = groupsFrom([
      { key: "free", free_values: true },
      { key: "multi", multi_value: true },
    ]);
    expect(groups.map((group) => group.type)).toEqual(["text", "multi-values"]);
  });

  it("preserves explicit tag and optional flags", () => {
    const groups = groupsFrom([
      { key: "k", type: "value", optional: false, tag: true, values: [{ value: "v" }] },
    ]);
    expect(groups[0]?.optional).toBe(false);
    expect(groups[0]?.tag).toBe(true);
  });

  it("fails closed on malformed groups", () => {
    for (const raw of [
      "not-a-list",
      [{}],
      [{ key: "x", type: "bogus" }],
      [{ key: "x", values: [{ description: "missing value" }] }],
      [{ key: "x", optional: "yes" }],
      [{ key: "has:colon", type: "value" }],
    ]) {
      expect(normalizeEntityLabels(raw).ok).toBe(false);
    }
  });
});

describe("label classification", () => {
  const groups = groupsFrom(RAW_GROUPS);

  it("recognizes configured enum values case-insensitively", () => {
    expect(classifyEntity("sentiment:positive", groups)).toMatchObject({ kind: "label" });
    expect(classifyEntity("SENTIMENT:Positive", groups)).toMatchObject({ kind: "label" });
  });

  it("reports configured keys with unsupported enum values as invalid labels", () => {
    const result = classifyEntity("sentiment:whatever", groups);
    expect(result.kind).toBe("invalid-label");
    if (result.kind === "invalid-label") {
      expect(result.group.key).toBe("sentiment");
      expect(result.reason).toContain("whatever");
    }
  });

  it("accepts any value for text groups and validates map field values", () => {
    expect(classifyEntity("topic:algebra", groups)).toMatchObject({ kind: "label" });
    expect(classifyEntity("person:name:Alice", groups)).toMatchObject({ kind: "label" });
    expect(classifyEntity("person:role:dev", groups)).toMatchObject({ kind: "label" });
    expect(classifyEntity("person:role:ceo", groups).kind).toBe("invalid-label");
  });

  it("leaves free-form names regular", () => {
    expect(classifyEntity("Alice", groups)).toEqual({ kind: "regular" });
    expect(classifyEntity("other:value", groups)).toEqual({ kind: "regular" });
  });

  it("builds the lowercased enum lookup", () => {
    const lookup = buildLabelsLookup(groups);
    expect(lookup.has("sentiment:positive")).toBe(true);
    expect(lookup.has("sentiment:whatever")).toBe(false);
    expect(lookup.has("topic:algebra")).toBe(false);
  });
});

describe("validateLabelNames", () => {
  const groups = groupsFrom(RAW_GROUPS);

  it("accepts only configured label names", () => {
    const result = validateLabelNames(
      ["sentiment:positive", "topic:math", "person:role:dev"],
      groups
    );
    expect(result.valid).toEqual(["sentiment:positive", "topic:math", "person:role:dev"]);
    expect(result.invalid).toEqual([]);
  });

  it("reports unsupported enum values with their group", () => {
    const result = validateLabelNames(["sentiment:whatever"], groups);
    expect(result.valid).toEqual([]);
    expect(result.invalid).toHaveLength(1);
    expect(result.invalid[0]?.name).toBe("sentiment:whatever");
    expect(result.invalid[0]?.group).toBe("sentiment");
  });

  it("rejects ordinary names that are not configured labels", () => {
    const result = validateLabelNames(["Alice", "Kubernetes"], groups);
    expect(result.valid).toEqual([]);
    expect(result.invalid.map((entry) => entry.name)).toEqual(["Alice", "Kubernetes"]);
    expect(result.invalid[0]?.reason).toContain("not a configured label");
  });

  it("accepts an empty selection with no configured vocabulary", () => {
    expect(validateLabelNames([], [])).toEqual({ valid: [], invalid: [] });
  });

  it("rejects two values of the same single-value group on one record", () => {
    const result = validateLabelNames(["sentiment:positive", "sentiment:negative"], groups);
    expect(result.valid).toEqual(["sentiment:positive"]);
    expect(result.invalid.map((entry) => entry.name)).toEqual(["sentiment:negative"]);
    expect(result.invalid[0]?.reason).toContain("sentiment:positive");
    expect(result.invalid[0]?.reason).toContain("one value per record");
  });

  it("rejects two values of the same single-value map field on one record", () => {
    const result = validateLabelNames(["person:role:dev", "person:role:ops"], groups);
    expect(result.valid).toEqual(["person:role:dev"]);
    expect(result.invalid.map((entry) => entry.name)).toEqual(["person:role:ops"]);
  });

  it("keeps different fields of the same map group on one record", () => {
    const result = validateLabelNames(["person:role:dev", "person:name:Alice"], groups);
    expect(result.valid).toEqual(["person:role:dev", "person:name:Alice"]);
    expect(result.invalid).toEqual([]);
  });

  it("allows repeats for multi-valued groups and ignores exact repeats", () => {
    const multi = groupsFrom([
      { key: "topic", type: "multi-values", values: [{ value: "rust" }, { value: "web" }] },
    ]);
    const result = validateLabelNames(["topic:rust", "topic:web", "topic:rust"], multi);
    expect(result.valid).toEqual(["topic:rust", "topic:web"]);
    expect(result.invalid).toEqual([]);
  });
});

describe("label tag projection", () => {
  const groups = groupsFrom(RAW_GROUPS);

  it("projects only tag-enabled group labels, preserving spelling", () => {
    const entities = ["sentiment:Positive", "topic:Math", "person:name:Alice", "Alice"];
    expect(projectLabelTags(entities, groups)).toEqual(["sentiment:Positive", "topic:Math"]);
  });

  it("matches group keys case-insensitively", () => {
    expect(labelTagKeys(groups)).toEqual(new Set(["sentiment", "topic"]));
    expect(splitLabelTags(["SENTIMENT:x", "alice"], labelTagKeys(groups))).toEqual(["SENTIMENT:x"]);
  });

  it("merges base and derived tags without exact duplicates", () => {
    expect(
      mergeTags(["session:s1", "sentiment:positive"], ["sentiment:positive", "topic:x"])
    ).toEqual(["session:s1", "sentiment:positive", "topic:x"]);
  });

  it("projects nothing when no group is tag-enabled", () => {
    const plain = groupsFrom([{ key: "topic", type: "text" }]);
    expect(projectLabelTags(["topic:x"], plain)).toEqual([]);
  });
});

/**
 * Hindsight only builds an open string for an empty enum when that enum is a
 * *map leaf* (`_build_map_fields_model`). A top-level enum group with no values
 * is skipped up front, so only enumerated top-level entries are recognized.
 */
describe("empty enum groups", () => {
  const groups = groupsFrom([
    { key: "sentiment", type: "value", tag: true, values: [] },
    { key: "labels", type: "multi-values", values: [] },
    {
      key: "person",
      type: "map",
      fields: { nickname: { type: "value", values: [] } },
    },
  ]);

  it("does not accept arbitrary values for a top-level empty enum group", () => {
    const result = classifyEntity("sentiment:anything", groups);
    expect(result.kind).toBe("invalid-label");
    if (result.kind === "invalid-label") expect(result.group.key).toBe("sentiment");
    expect(classifyEntity("labels:whatever", groups).kind).toBe("invalid-label");
    expect(validateLabelNames(["sentiment:anything"], groups).valid).toEqual([]);
  });

  it("still accepts any value for an empty enum map leaf", () => {
    expect(classifyEntity("person:nickname:Al", groups)).toMatchObject({ kind: "label" });
    expect(validateLabelNames(["person:nickname:Al"], groups).valid).toEqual([
      "person:nickname:Al",
    ]);
  });

  it("projects no tag for a rejected top-level empty enum label", () => {
    const validation = validateLabelNames(["sentiment:anything"], groups);
    expect(projectLabelTags(validation.valid, groups)).toEqual([]);
  });
});
