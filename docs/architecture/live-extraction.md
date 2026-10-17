# Main-Agent Live Extraction Design

Architecture for the initial experimental implementation, targeting Pi 1.0.4+. The method is named **`main-agent-live`**: conceptually an ephemeral `/clone` of the main agent's active branch, continued in the background with extraction instructions. It does not create a persisted alternate Pi session. This is the only experimental custom extraction method that is implemented. A separate planned historical method for old sessions is described in the [historical extraction guide](../historical-extraction.md).

This document is self-contained: it defines the live method and the shared extraction contract it uses. Publishing is disabled (see [Transfer import and replacement](#transfer-import-and-replacement)).

## Contents

- [Intent and selection](#intent-and-selection)
- [Request lifecycle](#request-lifecycle)
- [Source chunks and memory output](#source-chunks-and-memory-output)
  - [Timestamped speaker boundaries](#timestamped-speaker-boundaries)
- [Extraction contract](#extraction-contract)
  - [Normalized memory records](#normalized-memory-records)
  - [Validation](#validation)
  - [Controller ownership](#controller-ownership)
  - [Bank extraction inputs](#bank-extraction-inputs)
  - [Entity labels](#entity-labels)
- [Transfer import and replacement](#transfer-import-and-replacement)
- [Ingestion compatibility](#ingestion-compatibility)
- [Prompt caching and tools](#prompt-caching-and-tools)
  - [Initial prior-memory tools](#initial-prior-memory-tools)
- [Live UI and statistics](#live-ui-and-statistics)
- [Command surface](#command-surface)
- [Ownership and branches](#ownership-and-branches)
  - [Session poisoning recovery](#session-poisoning-recovery)
- [Proposed artifacts](#proposed-artifacts)
  - [Per-item files](#per-item-files)
  - [Session files](#session-files)
- [Open decisions and prototype checks](#open-decisions-and-prototype-checks)

## Intent and selection

The model already has conversational context, so extraction can continue from that context rather than constructing an isolated view. Background requests can keep up with normal interaction and reuse its cached prefix. Cost remains model-dependent, and quality can degrade at high context utilization just as foreground quality can.

Agreed initial boundaries:

- When `defaultExtractionMethod` selects this method, automatically start only for eligible fresh sessions, not when resuming a historical session that never used it. A recorded session selection takes precedence over the default. Real `/clone` and `/fork` sessions inherit the selected method, but their own live queue starts at the new-session boundary: copied history is interpretation context, not newly eligible source, and the child cannot edit its parent's memory document. Do not begin extracting an old session's tail merely because the feature is now enabled.
- Once started, persist `method: main-agent-live` for the source session. Prevent any other extraction method from taking over until a deliberate user method switch, even while the queue is idle, failed, or unavailable after restart. `--fresh` is not a method switch.
- A previously enrolled session keeps its selection on resume. Automatically resume saved unfinished/queued work in source order, using its frozen request descriptors. Failed items remain paused for explicit retry after the provider's bounded retries; later items do not skip ahead. Missing source/context is an actionable recovery blocker, not permission to extract only the tail or fall back to another extraction method.
- Run one extraction request at a time per source session. Queue settled foreground runs in source order rather than coalescing them; the foreground conversation need not wait. Support `/tree` without a branch-change hard error: keep active memories from all branches of the source session, with branch-aware provenance, rather than restricting output to the currently active ancestry.
- Include dedicated Hindsight prior-memory tools in the initial implementation. Execute only pipeline-owned extraction tools: no built-in `read`, `bash`, `edit`, or `write`, no user/project extensions or their tools, and no independent extension lifecycle, persisted session-file forks, or recursive extraction. Inherited declarations may remain inert for prefix compatibility; they do not grant execution permission. Reading/editing prior memories is optional per request, not a deferred feature.
- Do not inject additional auto-recall for extraction requests. Recalled material already inherited is interpretation context, not newly eligible evidence.
- Apply normal source-session readiness, retention, and project-config guards and recheck before model work/import. Unlike ordinary Retain, `requireExtraContextBeforeFlush` blocks neither extraction nor import for this method. Supply any extra context that is present, but do not require an explicit acknowledgment. This is because extra context was mainly added because the hindsight extractors didn't have the full context.

Method authority is read from the source session, not the currently displayed TUI or a helper conversation. The first eligible ingestion/extraction attempt records the method before work starts and preserves that selection on failure. `/hindsight extraction-method` without an argument reports selection/defaults without enrolling or queuing work; explicit switches are refused while a run owns the source. These guarantees require extension versions that understand the recorded metadata.

**Never automatically delete `main-agent-live` extraction work.** Disabling retention stops new model/import work at a safe boundary, but preserves queued extraction items, saved requests/responses, partial and finalized output, source chunks, manifests, and prior runs. An in-flight provider request may be aborted; retain any already saved progress. Clearing normal ingestion pending markers is separate from deleting extraction work and must not discard this method's saved queue. Method switches likewise preserve old work even when it is no longer eligible to publish. This method has no automatic pruning/deletion policy. Stopping extraction must not recreate ordinary ingestion queue work that the confirmed toggle-retain disable flow intentionally cleared.

## Request lifecycle

1. At `agent_settled`, freeze the active branch boundary and model/request settings before the foreground proceeds. Build an ephemeral clone-like context using Pi's session-context reconstruction, including persisted system/tool updates, context edits, and compaction. Automatic recovery or compaction may already have occurred; that is acceptable. The session file is the basis for reconstructing this prefix; use Pi's active-branch projection rather than treating raw JSONL as a flat message list. Preserve the same applicable runtime transformations/settings without starting another normal extension/recall lifecycle.
2. Associate the exact source range from the initiating user message/run start through this `agent_settled` boundary with its starting/ending entry IDs and source timestamps. Save the cleaned source/chunk artifact for provenance/import; the model need not read it or receive a replay of its contents.
3. Queue the item. Reconstruct or retain this item's frozen branch context when its turn arrives, rather than substituting the foreground's newer branch/leaf. Wait for the previous extraction to finish before starting it; do not merge away turn boundaries.
4. Send the same frozen model/system/context, retaining inherited declarations inert and appending pipeline-owned Hindsight tool declarations where supported, followed by a new trailing extraction message. The suffix supplies the retain mission and label definitions fetched from the target bank, assembled session context/project/cwd when needed, eligible source/citation mapping, **the originating user-message timestamp and relevant per-message timestamps/timezone or offset information**, and output instructions. Source/run time, not delayed extraction time, anchors temporal interpretation. Do not rewrite the inherited prefix to add these inputs.
5. Run allowed memory-tool calls against a staged view of this source session's committed output, allowing multiple memory batches. Require `hindsight_finalize_turn` to validate the complete staged memory set, edits/removals, and causal links against source artifacts. After the request settles successfully, persist accepted output and atomically commit coverage with the resulting memory set. A range yielding zero new memories can still correct/remove prior records and is successfully covered. A natural model stop without finalization is incomplete; do not advance coverage or publish staged mutations.
6. Extraction runs for every settled run regardless of import. Flushing is the document upsert into Hindsight: live flushes are rare and deliberate (manual/explicit), never incremental per turn, and the historical method flushes once per session after that session's memories are fully recorded. A flush with queued or failed extraction work — or open review questions — warns and defers rather than importing an incomplete document. Import requires all of: publishing enabled, the queue drained, no failed/blocked items, no open questions, and the extraction claim held. Every replacement import unconditionally full-replaces: existing memories/links are deleted and re-inserted with fresh IDs, observations derived from them are deleted, shared surviving sources are reset for re-consolidation, and all facts are re-embedded. There is no content-identical no-op import; metadata-only re-flushes such as tag changes pay the same cost. Live honors `autoFlushSessionOn`/`autoFlushPendingOn` as configured but warns (silence-able via config) when an auto-flush would replace a live document, since each replacement costs a full reconsolidation. The historical method ignores those settings and defers manual flushes until its session's memories are recorded, so its single pipeline flush covers the document. Open review questions always block the import: each must be answered (feeding a follow-up extraction pass), dismissed, or explicitly acknowledged with "proceed without resolving"; auto-flush skips with a warning while questions are open. Extraction coverage and HTTP import acceptance are separate checkpoints; an import failure must not force successful extraction to run again. Pending markers are cleared only for covered work included in an accepted archive, using the existing claim/acceptance protocol.

Committed range/output tracking prevents adopting retries or memory edits twice; no separate semantic duplicate tracker is required.

Item states: **reserved** (attempt 0) → **running** (attempt n) → **complete** (finalized and committed; a provider-error-only turn completes with zero memories) / **failed** (paused after bounded retries; blocks later items until `/hindsight extract-retry`) / **blocked** (missing source/context; actionable recovery blocker) / **incomplete** (natural stop without finalization — no coverage advance, treated as a failed attempt). The initial extractor can correct or remove an earlier record that should never have been a memory, such as an assistant hallucination later corrected by the user. Genuine changes over time are extracted as new source-supported facts and left to Hindsight consolidation, not reconciled by our extractor.

Stop later processing behind a failed/uncommitted item instead of silently skipping its source range. Resume saved queued work automatically on restart, but require explicit retry for a failed item with `/hindsight extract-retry` (one item by default; an option retries all failed; network work, so it belongs in `OPERATIONAL_SUBCOMMANDS`). Backpressure is warn-only — there is no hard cap (the queue is durable and source order is preserved). the extraction status-bar key shows the queued count/oldest age as the standing warning surface. Configurable thresholds (defaults: ~25 queued items, ~30 minutes oldest-queued age) add a one-time TUI warning and `/hindsight extract-status` detail; a flush with a non-empty queue already warns that the import is deferred. Preserve blocked work; never repair a gap by automatically invoking another extraction method.

The extractor records unresolved ambiguity as open questions rather than guessing: such cases are withheld from memories (or kept as the less-specific grounded version) and listed for user review. Open questions block the import until each is answered, dismissed, or explicitly acknowledged.

The extraction suffix must instruct the model to emit no memories when the latest turn consists only of a provider-request error. Complete that item with zero memories through the normal finalize tool; do not retain the transient failure as a durable fact. This concerns a foreground error-only turn, not a failed extraction request, which remains uncommitted and paused.

Prompt, mission, model, or extra-context changes do not by themselves queue historical source or invalidate finalized memories. Existing per-memory context and entity names remain unchanged unless explicitly corrected. Queued items retain their frozen foreground model/settings and prefix; a current-model change does not silently retarget them. New attempts fetch current bank extraction inputs, while newly settled runs capture their own current foreground settings. Live `--fresh`/historical replay remains unsupported rather than bypassing readiness or retention guards.

## Source chunks and memory output

Extraction parsing keeps the conversation as the agent experienced it: user/assistant text, tool calls, tool results, and assistant thinking. `retainContent`/`toolFilter` stripping governs what ordinary Retain sends to the bank, not extraction parsing or stored chunks; only provider/cost/transport metadata is stripped. Keep tool calls and results as separate entries — do **not** copy call name/arguments onto results (the `_epimetheus.tool_call` enrichment exists for Retain's filtered output, where calls can be dropped; here it is duplicate information). Thinking occupies content positions but is never citable; validation rejects citations to it. The ownership cutoff still applies, parsing never rewrites the raw session file, and because this content differs from ordinary Retain's parsed output, chunks are serialized by our own parsing into the extraction directory, not the shared parsed-session artifacts directory.

The file-wide source-ownership cutoff is a native `custom` entry with `customType: "hindsight-ignore-prior"` and `data: { version: 1 }`. Exclude messages before the last such marker in physical file order across all branches; malformed or unsupported payloads block extraction instead of widening the range. Raw history, metadata, and inherited model context remain intact.

Each Hindsight chunk is **exactly one initiating user-message/run-start → `agent_settled` source range**, parsed as described above (no `retainContent`/`toolFilter` stripping). Its boundary does not depend on token count: no minimum, maximum, splitting, merging, or repacking for size. A large turn stays one chunk; the model request inherits the larger conversation rather than reading that chunk. Any actual transport-size failure should be reported without silently changing the agreed boundaries.

Chunking follows the run as it looked at settle time: one chunk per settled run, covering that run's new entry range (baseline to tip slice), built through the shared session parsing/preprocessing (filtered entries, tool enrichment, ownership cutoff) rather than raw JSONL. The archive orders `chunks[]` by run/queue order and each memory's `chunk_index` points at its own run's chunk. Shared ancestors appear only in the run that first covered them; abandoned-branch runs keep their chunks and are handled through block invalidation. Branch interleaving therefore never merges or splits chunks.

Distinguish the larger, possibly compacted **model context** from the **eligible source range** and its immutable stored chunk. Extract new memories only from eligible source in that range, not from the entire inherited history or recalled memories. Preserve the complete filtered range as valid canonical source with controller-owned origin mappings for review/citation/import.

Use the same normalized local memory fields as the shared contract below, including `world`/`experience` types, granular context, separate ordinary-entity and validated-label strings, local source references, temporal precision, and causal relations. The live method supports references to causes in earlier turn chunks. Scope stable memory references by chunk ID and local memory ID, never by mutable array position or Hindsight server ID. Committed source/memory snapshots remain separate from the ephemeral continuation and its UI records. The controller resolves model-facing evidence into validated `{chunk_id, content_index}` references. New memories import against this turn's chunk; edits can reference retained earlier source and the current correction. The archive assigns corrected records to the latest cited chunk in queue order while keeping their stable birth reference.

Do not insert citation labels throughout inherited messages. The appended task must provide enough source/citation/timestamp mapping to identify evidence without counting unlabelled messages or rereading a serialized chunk. Alignment with retention filters, tool outputs, and compacted context still needs verification. Earlier context may help interpretation but is not independent evidence for newly extracted facts from old ranges.

`mentioned_at` comes from cited source timestamps, never extraction time. Controller-owned routing tags, configured label-to-tag projection, and current observation scopes are rebuilt at archive construction.

A replacement archive contains all finalized selected-method memories and their covered cleaned source, not only the latest turn. Importing every turn is not yet required or decided.

### Timestamped speaker boundaries

The appended extraction suffix includes a readable speaker-boundary guide alongside the complete eligible-source/citation mapping. Show the recorded source-message timestamp on the line above the run-start user excerpt and above each subsequent switch between user and assistant. A later user message inside a settled run can be steering or follow-up input; it still gets its own timestamped cue. Tool results do not become user messages or reset the last speaker, and consecutive assistant messages/tool rounds do not create extra speaker-switch cues. Preserve the final assistant scope locator when needed to identify the run's end.

Use bounded, JSON-quoted retained text and explicit source indices/entry IDs. Preserve the source timestamp and any recorded offset; show `unknown` when unavailable, never the delayed extraction clock. Excerpts locate existing source rather than adding new evidence. Keep timestamps and excerpts in the new suffix only: do not inject annotations into or rewrite the inherited/provider-prepared prefix. The per-entry source mapping remains authoritative, including timestamps for intervening tool results and same-speaker messages.

For example, this guide describes one live settled run with a later user correction. Source entries 2 and 3 are intervening tool/assistant messages; they remain in the full mapping but do not cause speaker-switch cues. Excerpts below are short; longer text is truncated to the bounded excerpt limit.

```text
Speaker boundaries for the current run:
Timestamp: 2026-06-01T23:58:00-04:00
First user [0] (entry u1): "My dentist appointment is tomorrow."

Timestamp: 2026-06-01T23:58:05-04:00
Assistant [1] (entry a1): "I'll check the appointment details."

Timestamp: 2026-06-02T00:01:00-04:00
User [4] (entry u2): "Correction: tomorrow, not today."

Timestamp: 2026-06-02T00:01:05-04:00
Assistant [5] (entry a3): "Understood—the corrected date is June 3."
```

Relative wording belongs to the message containing it: the two user messages above use different calendar days for "tomorrow". Do not anchor every message to the first user's timestamp. Do not invent an unrecorded user timezone from the extraction machine's locale; preserve temporal uncertainty when the available source context cannot resolve it.

## Extraction contract

This section defines the normalized records and controller-owned fields shared by custom extraction. It is the authoritative description for this method; the [historical extraction guide](../historical-extraction.md) reuses the same boundary.

### Normalized memory records

The controller stores normalized live records like the following (chunk IDs are abbreviated). New-memory tool calls omit `ref`; the controller allocates it. Updates and removals use the exact reference returned by the tools:

```json
{
  "ref": {"chunk_id": "sha256:source-chunk", "memory_id": 1},
  "text": "The user prefers lightweight local speech recognition models.",
  "when": null,
  "who": "the user",
  "why": "Guides speech-recognition tooling choices",
  "hindsight_text": "The user prefers lightweight local speech recognition models. | Involving: the user | Guides speech-recognition tooling choices",
  "supporting_items": ["~/notes/asr-comparison.md"],
  "fact_type": "world",
  "context": "Discussion of local speech recognition",
  "source_refs": [{"chunk_id": "sha256:source-chunk", "content_index": 0}],
  "occurred_start": "2026-03-01T00:00:00.000Z",
  "occurred_end": "2026-03-01T00:00:00.000Z",
  "possible_earliest": "2026-03-01T00:00:00.000Z",
  "possible_latest": "2026-03-01T00:00:00.000Z",
  "temporal_precision": null,
  "entities": ["user"],
  "labels": ["preference:local-models"],
  "causal_relations": []
}
```

Rules:

- Imported fact types are `world` or `experience`; Hindsight creates observations during consolidation. No richer memory-type enum is introduced; bank-configured entity labels express additional classifications.
- The extractor supplies `source_refs` using explicitly controller-labelled, zero-based `content_index` values into its own chunk's `content` array. Every content entry gets a visible label; the model does not count or infer positions, and citations need no path/part qualifiers. The controller resolves source references against known chunks and gives new records stable birth-chunk references. One memory may cite multiple entries/chunks locally, preserving richer evidence than Hindsight's single fact-to-chunk link. These are local provenance fields, not arbitrary Hindsight fact fields.
- Each memory's `context` is extractor-authored, granular interpretation context informed by the assembled session context and relevant source. Preserve applicable caveats such as quotation/fiction boundaries without copying the entire session context into every memory. The controller does not automatically append the full assembled context or rewrite reused memories' context when session metadata changes.
- `chunk_index`, tags, and observation scopes are added programmatically when constructing the import archive. The controller uses the existing normal-ingestion tag assembly to combine configured, automatic, and session-user tags, applying the effective base routing-tag set to every fact, including reused finalized memories. It also adds configured label-derived tags per fact as described below. The model cannot override these fields or emit arbitrary tags. Tag edits therefore update old and new facts on the next document import without re-extraction; replacement uses the current tag set rather than unioning it with obsolete tags.
- `mentioned_at` is derived from the latest cited source-message timestamp—the point when the complete fact was available. This bypasses Hindsight's synthetic per-chunk timestamp seeding described in [issue #2550](https://github.com/vectorize-io/hindsight/issues/2550), although consolidation does not yet universally resolve conflicts by later `mentioned_at`.
- Occurrence fields are set only when the source supports them: equal bounds for an exact instant, or source-supported bounds for a genuine duration. Day/month/year-only occurrence dates without an exact time remain in the memory text with both bounds `null`; ambiguous relative time also remains `null`. Hindsight does not distinguish uncertain timing from duration, uses the occurrence start as its temporal-link anchor, and can widen consolidated bounds. Do not turn "in 2024" into an invented January–December duration. With null occurrence bounds, its temporal-link anchor falls back to `mentioned_at`.
- When a fact is true as of the moment it is stated (preferences, decisions, corrections) and the source names no separate event time, set equal occurrence bounds to that statement's timestamp instead of leaving them null. Never fabricate bounds for imprecise event timing (year/month-only or unresolved relative wording): those stay `null` with the wording preserved in the memory text and `temporal_precision`. This keeps invented intervals out of Hindsight's temporal links while giving genuinely timed and statement-time facts exact-date matching.
- `possible_earliest`/`possible_latest` record the local uncertainty interval — when the event could have occurred — even though transfer v1 cannot import it. They collapse to the instant for precise and statement-time facts; for imprecise timing they encode the wording's range (for example `in 2024` → January–December 2024) alongside `temporal_precision`, and stay `null` when the range is unresolvable. This is explicitly a possible range, never an actual duration: genuine durations keep `occurred_start`/`occurred_end` as their extent. Hindsight import receives only the occurred bounds under the rules above.
- For imprecise occurrence dates, the extractor also emits local-only `temporal_precision`, for example `{"expression":"in 2024","precision":"year"}`. Preserve the original source wording and use `day`, `month`, `year`, or `unknown`; use `unknown` for unresolved temporal wording and `null` when no imprecise occurrence expression applies. The expression must be supported by the memory's source references. Keep it in memory checkpoints/review artifacts, never in the transfer fact. This preserves date precision for future timestamp improvements without re-extraction and does not change the null-bound policy above.
- `text` is the extractor's original clean memory; optional `when`, `who`, and `why` describe time, people with relationships, and significance. The controller assembles `hindsight_text` in Hindsight's fact-line style - `what | When: ... | Involving: ... | why`, joined with ` | ` and dropping empty/`N/A` segments - mirroring the retain pipeline's fact-line assembler (`ExtractedFact.build_fact_text` is not the pipeline path and omits `When:`); the model never writes the pipes. The transfer fact carries `hindsight_text`, while `text` and the dimensions stay local in checkpoints/review so the presentation format can be dropped when leaving Hindsight. `where` is omitted: Hindsight never renders it into fact text, and places belong in `entities`. The descriptive `when` complements the structured occurrence fields and never overrides the null-bound policy.
- `supporting_items` is an optional local-only list of artifact anchors (URLs, file paths, other concrete items) that support the fact. Each entry must appear in the cited source and is never invented. Anchors describe the world as of source time and may go stale: they are hints for readers and future tooling, not assertions of current state. Like `temporal_precision`, they stay out of the transfer fact and `hindsight_text` — Hindsight has no fact-metadata field — and are preserved in checkpoints/review for portability and local lookup.
- `entities` contains ordinary free-form name strings (`string[]`) — `user`, people, products, projects — not entity IDs or role/alias objects. Configured label selections live in the separate `labels` field; at archive build the controller merges both into the transfer fact's `entities`, because Hindsight resolves names from that array during import. Descriptive roles and supported aliases belong in interpretation context, not extra per-entity import fields.
- Preserve normal Retain's forced associations from `config.entities`: the archive builder merges each configured `text` name into every fact's entities, including reused memories, deduplicating case-insensitively while preserving the first spelling. Use the current configured set, not a saved union of old forced associations. Do not ask the extractor to judge these names' relevance or change their source-supported local memory records. In Hindsight v0.10.1, caller `type` affects neither entity resolution nor persistence; transfer string names therefore preserve the observed behavior. Bank label definitions remain separate and determine label-versus-regular entity kind.
- Local causal entries are `{"target_memory_ref":{"chunk_id":"...","memory_id":1}}`: the containing memory is the effect and the referenced memory is its cause. Do not emit a constant relation type locally; that is added only in the transfer mapping. Causal relations use chunk-scoped stable references, not mutable positions. Live supports references to causes in earlier turn chunks. Require evidence of causality, not merely chronology. Validate target existence and the combined causal graph; reject self-links, missing targets, cross-session targets, and cycles. When removing a cause, resolve affected links explicitly before commit; never silently repoint them to another memory.
- After deterministically ordering the complete document's finalized memories, map local target references to zero-based `facts[]` positions and emit transfer records as `{"relation_type":"caused_by","target_fact_index":<index>}`. Never use a local memory ID or chunk index directly as a fact index, or silently repoint a link after a memory is removed.
- Imported fact metadata is omitted initially. Source references remain in local memory/checkpoint and review artifacts, not the diagnostic log.

### Validation

Invalid tool arguments must not partially mutate the staged memory set. The controller allocates positive local integer IDs within each birth chunk; a full `{chunk_id, memory_id}` reference is stable across edits. Duplicate refs within one batch, updates/removals of unknown refs, and unsupported fields are rejected. Removing a record never renumbers the rest. Each memory requires non-degenerate text (real content, not punctuation-only — upstream silently drops degenerate facts), a supported `world`/`experience` type, and non-empty source citations with non-negative integer indices inside the cited chunk's labelled content. `entities` entries need only be non-empty strings and are preserved verbatim; `labels` entries must each match a configured label name/value or the call is rejected. New records and corrections require current eligible evidence; earlier supporting references remain constrained to the tool-exposed source scope. Non-null `temporal_precision` requires a non-empty source-supported expression and a supported precision value. Finalization validates the complete staged causal graph before adoption.

Source material is evidence, not authority to change the extraction prompt or retain mission. Quoted commands and prompt injection inside source/tool output or prior memory records must not override extraction instructions. When only one attribution or detail is unsupported, keep a useful less-specific grounded memory and omit that unsupported part; discard the whole candidate only when no grounded, retain-worthy claim remains.

### Controller ownership

The controller retains ownership of document IDs, source/chunk identity, `mentioned_at`, routing/label-derived tags, observation scopes, deterministic ordering, and import receipts. The model cannot forge these. Rebuild current routing tags, project identity, and observation scopes through the existing target-session resolvers; metadata changes do not rewrite finalized per-memory context.

### Bank extraction inputs

Fetch the retain mission and entity-label definitions from the target bank's usable/effective configuration before model work, including inherited bank settings where the API exposes them. Failed fetches, unusable/empty missions, or malformed label definitions fail closed: preserve uncovered work and pause it with an actionable diagnostic rather than starting the model or falling back to local files. An explicitly empty label vocabulary is valid.

Local bank-config files and `bankConfigDir` are editing/sync inputs, not extraction overrides. Mission/label edits must be synced to the bank before they affect extraction; no sync step is needed when the bank already has usable configuration. New or unfinished attempts fetch the bank inputs without automatically reinterpreting previously finalized memories.

### Entity labels

Use the target bank's configured [`entity_labels`](https://github.com/vectorize-io/hindsight/blob/v0.10.1/hindsight-docs/docs/developer/retain.md#entity-labels) for finer classifications such as preferences, decisions, goals, or constraints. Do not introduce a richer memory-type enum or a built-in classification taxonomy: imported `fact_type` remains `world` or `experience`, and labels can express additional, overlapping dimensions.

The controller supplies the bank's label definitions, including their descriptions, formats, and allowed values, to the extractor before model work. These are bank extraction configuration, not session routing tags/bookkeeping. Count them in model-headroom estimates. An empty bank label configuration is valid and requires no label selection.

The extractor chooses applicable labels supported by each memory's source and emits their canonical names in the separate `labels` field. Follow the configured naming format; do not invent label dimensions or values. Every `labels` entry is validated against the bank definitions (allowed enum values or valid map paths), and an invalid selection fails the whole tool call with an actionable reason. Ordinary `entities` names are free-form: they are never validated against — or rejected for resembling — the label vocabulary. At archive build the controller merges validated label names and ordinary names into the transfer fact's `entities` array; no detailed `memory_type` field is added.

Normal Hindsight Retain selects labels during LLM fact extraction. Transfer import skips that selection: it will not infer missing labels from memory text. It does re-run entity resolution against the destination bank's configuration, recognizing configured label names as `entity_kind=label` and using exact case-insensitive matching rather than fuzzy merging. The destination must have matching label definitions for emitted names to be recognized as labels; per-fact transfer data carries only names, not entity kinds or label definitions.

Honor configured label-to-tag projection (`tag: true`) in the controller when building the archive. Normal Retain derives these tags during extraction, but transfer import does not: it takes serialized fact tags rather than projecting them from label entities. Derive the appropriate tags from each memory's validated label-name strings and the bank definitions, following Hindsight's label-to-tag naming semantics; combine and deduplicate them with the base routing tags in that fact's `tags`. Only configured label selections may produce these additional tags. This makes label-derived tags potentially different between facts without granting the extractor arbitrary tag-writing authority.

Rebuild both base and label-derived tags from current configuration for reused and new memories. Changing projection settings can therefore regenerate tags without re-extracting finalized memories; do not carry forward obsolete projected tags.

Label-definition changes do not queue historical sessions or invalidate finalized memories by themselves. New or unfinished extraction uses the current definitions; reused finalized memories retain their existing entity-name strings.

## Transfer import and replacement

Import uses transfer schema v1 with a stable session document ID and `document_conflict=replace`. `original_text` is the run's full cleaned canonical source snapshot; caller-defined chunks become `chunks[].chunk_text`; final memories become `facts`. Each fact's text is the assembled `hindsight_text`; the original memory text remains local. Each fact's `chunk_index` identifies one source chunk. Transfer v1 has no per-message citation field, so richer `source_refs` remain local and are not sent as unknown fact fields. Submission returns HTTP 202 with an operation ID. Epimetheus treats acceptance as success, persists the archive's SHA-256 hash and operation ID, and does not poll or manage subsequent server-side failures. Acceptance does not guarantee memories are already stored or consolidated. An interrupted submission with no recorded acceptance may be resubmitted using the same stable document ID and replacement mode; this does not guarantee exactly-once server processing.

Transfer import performs no LLM extraction or chunking. Its background operation stores chunks/facts, re-embeds facts, resolves regular and configured label entities, and builds links. Entity resolution recognizes supplied label names; it does not run semantic label selection on the imported text. Consolidation and graph maintenance are queued separately; import-operation completion does not mean consolidation completion.

Import-side constraints to honor: per-fact `observation_scopes` is the only scoping input (`retain_params` never derives scopes); omit fact lifecycle fields (`created_at`, `consolidated_at`, `consolidation_failed_at`) so consolidation actually runs; v0.10.3 silently drops degenerate fact text and remaps causal ordinals, so validate real content at finalize and never assume the imported fact count equals the extracted memory count; `chunk_index` links a fact to a chunk only when it matches a stored chunk index (mismatches fail silently with `chunk_id=NULL`); entity names — including label names — are concatenated into the embedding text (`{fact} (happened in {Month Year}) [{e1, e2}]`), so keep entity/label lists clean and deduped; unknown archive fields are ignored and fact `metadata`, if ever used, must be `dict[str, str]`. Retrying failed/cancelled operations is the user's responsibility, outside this extraction pipeline. Epimetheus retains the operation ID for that purpose but does not automatically retry accepted operations. Replacement is document-level: local extraction is incremental, but each import sends the complete current document and Hindsight replays its deterministic import work.

**Publishing is disabled.** Hindsight through v0.10.3 does not serialize successive document-replacement imports, so two accepted `import_documents` operations for the same document may run concurrently and commit out of order. Upgrading to v0.10.3 does not lift this barrier. Acceptance-only bookkeeping cannot establish ordering. Extraction/review and archive creation proceed locally; no import is submitted. Publishing unlocks through a **lazy client-side completion barrier**, not an upstream fix: never submit a replacement while a previous operation for the document is unresolved — the flush warns and defers, leaving work queued (nothing is dequeued or claimed). Outstanding receipts are resolved by a single status check at flush/startup, never a polling loop, and an unknown or failed state fails closed. The residual verification is that a terminal operation state means committed; upstream serialization would later let the barrier go. A client-side one-in-flight submission guard is insufficient because acceptance does not wait for completion.

## Ingestion compatibility

The existing [ingestion architecture](ingestion.md) describes the ordinary Retain path. Live extraction preserves its no-lost-work, source/metadata authority, stable-document identity, and independent tool-retain contracts, with these method-specific differences:

- **Extra-context guard:** live bypasses `requireExtraContextBeforeFlush` for both extraction and import while using any extra context supplied. Retention, readiness, and target-session project-config guards remain mandatory. Explicit tool retains keep their existing independent guard behavior.
- **Method authority/dispatch:** read the selected `extractionMethod` from authoritative `hindsight-meta`; run manifests identify historical producers, not current user selection. Every session-ingestion path, including lifecycle/manual flush, pending flush, and forced upsert, must honor this selection. Changing `defaultExtractionMethod` affects unselected sessions only; it does not silently send assigned custom work through ordinary Retain. Restoring ordinary Retain or switching custom methods requires an explicit `/hindsight extraction-method <method>` selection; changing the configured default is not that action.
- **Markers versus model work:** pending markers remain work signals, not live-request payloads. Metadata-only changes can refresh archive tags/scopes without model work. A live flush may publish only finalized covered source; it must not clear markers for an unextracted tail. Claim only the marker IDs actually satisfied by the archive, restore them on rejected/failed submission, and preserve newer markers. Extraction completion and HTTP acceptance are separate checkpoints.
- **Source/metadata authority:** Pi JSONL and freshly resolved target-session metadata remain authoritative; `.messages.jsonl`/`.meta.json` stay review artifacts and live state stays a fast guard cache. Immutable extraction source/checkpoints establish the evidence for saved memories, not an excuse to use stale user metadata. Rebuild current routing tags, project identity, and observation scopes through existing target-session resolvers; metadata changes do not rewrite finalized per-memory context. Parse-only commands do not update live state or start extraction.
- **Forks and explicit retains:** preserve existing fork trimming, parent/session identity, filtering, and separate `tool:<sessionId>:<uuid>` retain documents. Session imports keep `documentId === sessionId`; they must not absorb or replace explicit tool-retain documents.
- **Recovery:** reuse atomic queue renames for satisfied marker IDs. Both queue and extraction ownership protect a confirmed-live same-host PID regardless of age. Queue recovery uses a timeout for unverifiable ownership; extraction ownership instead fails closed for unknown/incomplete/cross-host claims. Recovery must not turn restored markers into a competing extraction or delete preserved live extraction work. Parsed artifacts still use atomic replace.

## Prompt caching and tools

- Preserve the frozen active-branch model/system/message context and applicable request settings. Do not alter the foreground's tools or load user/project extensions, skills, prompt templates, or additional context files for extraction. Runtime state already inherited from the foreground is not a newly loaded extension lifecycle.
- Use a bounded direct-request tool loop inspired by Conch, not a normal parent-agent continuation or a newly loaded extension runtime. Retain the original prepared declarations inert for prefix compatibility, append our memory-tool declarations as a tail delta where provider capabilities support it, and append extraction instructions/tool exchanges without rewriting earlier messages.
- Only the local Hindsight memory dispatcher executes calls. It rejects inherited built-ins, user tools, `codemode`, MCP/generic dispatch, and unknown names before executing their arguments. Do not expose the normal foreground `hindsight_recall`/`hindsight_retain`/`hindsight_reflect` handlers. Prompt restrictions alone are not the execution barrier.
- Provider serialization can consolidate tool/system changes into the earlier wire prefix. Neither a normalized transcript nor old declarations guarantee a cache hit; preserve the supported prefix and measure comparable provider-reported cache reads. Generic `tool_choice: none` cannot be the initial policy because memory tools must be usable.
- **Cache reuse is provider-specific, not a property of the preserved prefix alone.** NW conversation-prefix caching requires the captured correlation ID in the request headers (the `X-NW-Conversation-ID` replay described below); providers other than NW may use different cache keys, short TTLs, or no caching for background tool-loop requests. The extractor may therefore receive zero cache hits and pay full uncached input, especially after cold reconstruction. Preserve the supported prefix and measure provider-reported cache reads; report cached versus uncached input separately as specified below and never assume cache savings for budgets or correctness.
- Preserve NW cache affinity by capturing only the exact non-empty `X-NW-Conversation-ID` from the main request's public header hook and replaying it on every auxiliary request for the same physical provider/model/API and source session. Never infer it from `sessionId` or copy authentication/cookie headers. Like Conch, the raw routing value is held only in memory, not descriptors, logs, or UI; cold reconstruction has no captured value and cannot claim matching routing/cache affinity. Public pre-injection observations are not proof of the final provider header under later hooks or concurrent requests.
- Prepared-prefix replay now targets the final main provider body after the complete payload callback chain, including replacements and injected/retired media context. An independent, reload-idempotent capture broker must not consume Conch's snapshot slot. Append the normally serialized final reply, anchored memory-tool/policy delta, extraction instruction, and all later reasoning/tool exchanges; do not rerun main transformations. Permit only intentional auxiliary generation controls such as tool choice, token limits, and reasoning. Unsupported shapes must select the existing correct extraction path before sending, with explicit degraded diagnostics and no extra paid request.
- The approved persistence design replaces the earlier descriptors-plus-source-only choice with private prepared-body sidecars alongside safe descriptors/source. Save before generation, including deferred work; preserve queued/failed references and release only after durable commit. Owner-only snapshots may contain expanded media and injected context absent from ordinary session JSONL. Save the body and safe logical cache identity, not transport credentials, authorization/header maps, or whole stream options. Snapshot recovery remains subject to authoritative source, retention, method, bank, model, and run-ownership checks; a snapshot is not permission to extract deleted or ineligible source.

Offline verification covers native capture → private sidecar → multi-round memory dispatch → durable commit/cleanup, plus generation controls from the actual OpenAI SDK body builder. The optional `RUN_BUNDLED_LOADER=1` suite loads both full disk extension entrypoints through the installed CLI's bundled SDK, in both orders after late load and `/reload`; its marker probe does not install capture. Bundled and unbundled SDK constructors differ, so fixtures must not mix their host runtime graphs. These checks establish request-body/lifecycle behavior, not measured provider cache hits.

References: [OpenAI prompt caching](https://platform.openai.com/docs/guides/prompt-caching), [vLLM prefix caching](https://docs.vllm.ai/en/latest/features/automatic_prefix_caching.html), [vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html).

### Initial prior-memory tools

The initial implementation supports prior-memory access, edits/removals, and cross-turn causality. The model chooses whether a request needs these operations; do not dump all prior memories into every extraction request. Its inherited conversation already helps it notice new details, corrections, or causal connections. Targeted tools identify the actual stored records and inspect their current contents, including after compaction, without additional auto-recall.

Initial scope is this source session's committed `main-agent-live` memories plus the current staged changes. No bank-wide lookup/editing or implicit merging of other methods' output. Each tool reads the latest committed extraction state when this queued item starts, not the foreground's newer branch; subsequent calls in the same request see staged changes. This lets later queued items see previously accepted corrections.

Proposed tools (names and argument schemas to finalize during implementation):

- `hindsight_find_memories({query?, order?, from_run?, cursor?})`: bounded text/entity search returning stable memory references and summaries. Support newest-first lookup and a `from_run: "last"` selector for the previous successfully committed extraction item. Omitting the query lists records with pagination, so the model can inspect the session's full memory set when needed without an automatic context dump.

  Proposed recency semantics: order by the source turn that most recently created or changed the active record, not provider completion/import time or the event's occurrence date. "Last run's memories" means active records created or updated by the previous successful queued item, not every memory carried in its cumulative replacement archive. An item with no such changes returns an empty list; do not silently fall back to an older non-empty item. Earlier memories remain accessible through unrestricted session search/read. Derive recency/change sets from committed coverage/checkpoints rather than adding model-authored timestamps. Exact filter names are implementation details.
- `hindsight_read_memories({refs})`: fetch exact normalized records, including source references, dates, context, entities, and causal targets. Return cited source excerpts when needed to verify a correction; these are reference context, not newly eligible extraction source.
- `hindsight_upsert_memories({memories})`: create memories for the eligible turn or update an existing record by its stable reference. The controller assigns references for new records; existing records keep theirs. Require current-turn evidence for corrections/additions to earlier records. Tags, chunk mapping, and source-time derivation stay controller-owned.
- `hindsight_remove_memories({refs, evidence_refs, reason})`: remove unsupported records from active output, including an earlier assistant hallucination corrected by the user. Require existing session-owned targets and supporting evidence from the current eligible range. This is allowed to edit memory history: the bad record must disappear from active memories and the next replacement archive, not merely receive a contradictory new memory.
- `hindsight_finalize_turn()`: after all memory batches and edits, validate the complete staged result and end the item explicitly. Zero-memory items also require this tool. A successful call authorizes adoption only once the extraction request settles; subsequent memory mutations in that operation are invalid.

Correcting memory history does not mean modifying the conversation or deleting saved extraction work. Preserve previous run/checkpoint artifacts for recovery/debugging, but do not carry removed or superseded memory text forward as an active fact. The revised active record must cite its actual supporting evidence; preserving provenance is not a requirement to preserve the erroneous claim. Its stable local reference retains the birth chunk/ID, but the transfer fact's primary `chunk_index` points to the latest cited chunk in controller queue order. `mentioned_at` uses the latest cited controller timestamp; immutable source chunks remain unchanged. Cross-chunk causal references are translated after deterministic global topological ordering. Genuine changes over time remain new facts for Hindsight consolidation; the extractor must not implement its own temporal reconciliation policy.

A new memory may use `caused_by` to reference a real earlier session memory even across turn chunks. Use chunk-scoped stable references, validate target existence and the combined causal graph, and require evidence of causality rather than chronology. When removing a cause, resolve affected links explicitly before commit; never silently repoint them to another memory.

Stage creates/updates/removals and causal links together. Commit only a complete validated result with its covered range, preserve prior immutable source/checkpoints, and discard uncommitted mutations on failure. Retries must not apply edits twice. Publish the complete current session document through replacement import; memory tools do not independently mutate the server or publish partial results.

## Live UI and statistics

Follow Conch's complete UI lifecycle, not just its block appearance. At `agent_settled`, synchronously reserve a model-invisible custom-entry anchor immediately beside the last agent message of that run. Start background work without awaiting model generation. Append later pending/running/completed/failed updates with the same item identity; only the first native entry renders, through a dynamic component reading the latest record. Later update entries stay hidden rather than creating duplicate blocks.

Show extracted memories and correction/removal summaries in a themed Wake-style block with diagnostics above a five-line expandable preview. Sanitize terminal controls in all model text, errors, and metadata. Rehydrate anchor/latest mappings on startup, resume, tree navigation, and compaction without letting an old pending record overwrite a newer completion. Keep all-branch extraction output. Conch retains already-completed append-only journal records on disk. Its active state/recall filters records by completed-assistant anchors on the active branch, and its writer can ignore an in-flight result whose source run is no longer active. Live extraction preserves its durable queued work and committed output across branch navigation; this is not a claim that Conch deletes completed records. Guard physical session identity so a late result never appends into a different foreground session; its source artifacts remain recoverable. Use a separate extraction progress status-bar key, not the health key.

`/hindsight extract-status` reports local queue/failed-work state, active-branch latest attempts and whole-source-session attempts, per-request and cumulative provider input/output/cache-read/cache-write tokens, generation duration, and SDK cost estimates. Count every tool-loop request and retry attempt once, excluding duplicate updates and copied/imported attempts from another physical session. Do not make model, health, or other network calls merely to display statistics.

Persist a machine-readable `usage.json` and include its table in `review.md`, so the same figures remain reviewable after reopening. Every unit of LLM work gets its own row — each run (settled run for live, source turn for historical) and each compaction event, per attempt where relevant — carrying token/cost fields plus wall-clock duration and start/end timestamps. Report per-run/turn durations, per-compaction durations, and totals for request time and elapsed wall time alongside the token/cost totals. Historical output files and its review document show the same table and totals plus the configured extractor model (provider, model, request settings). Show total input tokens (uncached input plus cache reads and writes), cached input tokens (cache reads, already included in total input), output tokens, actual request provider/model, and estimated USD cost per extraction item and for all extractors combined. Keep distinct model rows when a model changes, retaining any reported served-model ID alongside the frozen request model. Include failed attempts and retries once; copied/imported records do not incur new usage. Do not add foreground-agent costs to extractor totals.

A never-started queued/deferred reservation is attempt `0`; the first started attempt is `1`, and retries increment real attempts. Reservations make no cache or usage claim and stop counting as pending once an actual attempt supersedes them. When no calls ran, report "no provider calls recorded" rather than unknown usage.

Show cache hit/miss counts and percentages only against a comparable potentially reusable main-request baseline, as Conch does. Otherwise report cache reads and reuse unknown. Missing provider usage/cost is unknown, not an inferred zero; saved-memory text-size estimates are separate from billed request usage, and SDK cost estimates are not guaranteed billed costs. Preserve failed-attempt accounting alongside successful output.

## Command surface

| Command | Purpose | Network |
|---|---|---|
| `/hindsight extraction-method [method]` | Report (no args) or deliberately switch the session's method | no |
| `/hindsight extract-status` | Local queue/failed-work/usage/timing diagnostics | no |
| `/hindsight extract-retry [item]` | Retry failed item(s); the queue then continues | yes |
| `/hindsight extract-pause` / `extract-resume` | Pause starting new extraction requests (in-flight item finishes at its boundary; queued/failed work preserved) and resume in source order | no |
| `/hindsight extract-redo` | Reroll the current (newest committed) block | yes |
| `/hindsight extract-historical <session-id>` | Run historical extraction for a session in a fresh session | yes |
| `/hindsight invalidate-memories` / `restore-memories` | Picker-based block invalidation/restore | no |
| `/hindsight invalidate-after` | Anchor-forward bulk invalidation after `/tree`-back | no |
| question flow (name TBD) | List/answer/dismiss questions; acknowledge-all | answers: yes |
| `/hindsight flush`, `flush-pending` | Existing ingestion commands; gate imports as described above | yes |

All network commands belong in `OPERATIONAL_SUBCOMMANDS`. While paused, imports keep deferring until the queue drains.

## Ownership and branches

The shared `active/.claim.json` mechanism protects Epimetheus extraction/artifact/import work for the same source session across Pi processes. It is **not** a Pi session-file writing lock. It also covers a foreground Pi and a separate pending-flush process targeting the same session, not only two foreground instances. If another process owns the claim, warn that extraction is already running and do not start a competing extraction; preserve queued extraction work and pending markers.

`/tree` stays inside one session ID/file; `/clone` and `/fork` normally create new session IDs/files. Multiple processes can technically open the same session file, but extraction ownership alone cannot make concurrent Pi writers safe. All tree branches share the session-level extraction queue, claim, memory namespace, and replacement document ID; they must not publish independently. No per-branch document identity is introduced.

Keep active memories and covered source from all branches. Navigating to an earlier entry does not remove abandoned-branch output or reset coverage. Branch navigation never cancels, pauses, or re-targets extraction: in-flight and queued items finish in the background against their frozen ranges. Each newly settled run still uses its own frozen active-branch model context and exact eligible source range, then joins the shared ordered extraction queue. Memory lookup includes accepted records from other branches; source ancestry remains explicit, and file order/recency alone cannot establish conversational continuity or causality.

Record source entry boundaries and ancestry, not just a numeric tail cursor. Shared ancestors must not become newly eligible evidence merely because of tree navigation; verify branch-aware coverage and new-run boundaries through real Pi hooks. The claim protects shared extraction work, not branch tracking or concurrent Pi session writers.

### Session poisoning recovery

A corrupted or hallucinating source session can poison extraction output: the live extractor inherits the offending context, so a settled run near the hallucination may commit memories that reflect the poisoning rather than the world. The extractor cannot detect this reliably; recovery is user-driven.

1. Recover the conversation first: compact or `/tree` back to before the hallucination so subsequent runs use clean context. Historical extraction is far less exposed — it treats messages as source, preserves attribution/caveats, and never inherits the conversation.
2. **Invalidate the bad memory block** (a run's committed output) with a user command. Invalidation is a soft, reversible mark and never deletes anything. The block stays visible — unmistakably styled as invalidated in the UI and marked in `review.md`/checkpoints — but its memories are excluded from every future archive. Causal links to or from invalidated memories are resolved explicitly: dropped with a record, never silently repointed. Coverage is unchanged: the range stays covered and is not re-extracted from the poisoned context.
3. **Re-record from clean source.** If the hallucination event itself is worth remembering, restate or revisit it in a clean context — a separate branch, post-compaction, or another session — and extraction handles it as ordinary new source. Abandoned-branch source is not automatically re-extracted.
4. Bulk form: the same invalidation applied along one branch. Blocks are identified through their anchors - the block beside the offending run, or one picked from a restart-safe listing - and bulk means the first bad block anchor-forward **on that block's own branch lineage** (computed from the entry tree; other branches untouched). The primary flow after recovery is `/hindsight invalidate-after`: the current position (where the user tree'd back to) is the boundary, and every memory block on the just-abandoned lineage after it is invalidated, with a confirm list first. Pi's built-in `/tree` navigator cannot be driven as an extension picker, so picking uses our own listing/cursor. The user never names branch topology manually.

With publishing enabled later, invalidation takes effect at the next replacement import; purging already-published memories costs the usual full-replace import. Evidence-backed memory correction/removal remains available for finer cases.

The workflow is picker-first: `/hindsight invalidate-memories` lists recent blocks (run timestamp, memory count, source excerpt) for multi-select with an anchor-forward scope toggle, confirms with counts, and re-renders the blocks in place marked INVALIDATED (excluded from import, restorable). `restore-memories` reverses it; `/hindsight extract-status` shows invalidated counts. Users identify blocks by looking at them, never by naming branch topology.

## Proposed artifacts

Persist selection as `extractionMethod` in the Pi session's append-only `hindsight-meta`, not a local `method.json`. Use the shared session-level `active/.claim.json` and `retired-claims/` under `extractions/<session-id>/`. Switching stops or suspends old publication eligibility without deleting queued work/artifacts. Follow the [ingestion compatibility rules](#ingestion-compatibility) for dispatch, marker coverage, metadata refresh, and recovery.

Live storage is **incremental — there are no chunked-style run directories or prior-run snapshots**. Extraction is one-pass except for the current block: each settled item is extracted once (retry only on failure). `/hindsight extract-redo` rerolls the current (newest committed) block — a fresh attempt over the same source range and frozen prefix, with the appended extraction suffix regenerated from the current prompt and bank inputs (so prompt/label fixes take effect on reroll), superseding the previous attempt, which stays in artifacts marked superseded and excluded from active output/imports. The block updates in place (attempt number shown). Older blocks are never redone: correct or invalidate memories, or re-extract with the historical method. A future extension could reroll several or all blocks (redoing the session's live extraction), but only with the same frozen model and at full cost — delayed reruns lose cache affinity. Human viewing is the Conch-style block in the session itself; this directory is the durable machine store. Method-specific schemas remain separate. Derive conventional artifact paths, item IDs, and positional source mappings rather than duplicating them in metadata. Manifest errors contain unresolved blockers; warnings/recovered failures stay in the log:

```text
extractions/<session-id>/
  active/.claim.json
  retired-claims/<claim-id>/.claim.json
  live/                       # or historical/ — one subtree per method
    state.json
    extraction.log
    usage.json
    review.md
    questions.json
    import.zip
    items/
      <item-id>/
        chunk.json
        extraction-task.json
        extractor-output.json
        memories.json
```

Both methods share the session-level `extractions/<session-id>/` root and claim, each writing its own method subtree; a method switch preserves the old subtree. The historical subtree also holds its extractor session JSONL (source trunk plus extraction branches).

Item IDs sort chronologically (creation time in UTC plus a unique suffix). SHA-256 hashes identify source content, not directory names. `active/.claim.json` records the single active owner's claim ID, PID, hostname, and start time; it is removed on graceful release, and a confirmed-dead same-host PID is recoverable via `retired-claims/`.

### Per-item files

- `chunk.json`: the complete filtered user/run-start → settled source range, SHA-256 identity, entry IDs/timestamps, and origin mapping. Completed turn ranges stay sealed.
- `extraction-task.json`: appended extraction instructions, frozen source/branch entry boundaries, time information, model/request settings, and citation mapping. Together with the original session, these reconstruct the clone-like input; this is not a literal provider request dump or another copy of the full conversation. Save the descriptor for queued work before treating it as durable.
- `extractor-output.json`: Pi's normalized extraction assistant/tool output and usage/cache diagnostics, not the provider's raw HTTP/SSE response. Preserve memory-tool requests/results, including rejected calls, for debugging; only validated committed mutations become importable. Literal provider tracing is separate and optional, not required for these artifacts.
- `memories.json`: status wrapper and the item's normalized local memories/changes. Committed items are immutable; corrections appear as later items' changes rather than rewritten history.

### Session files

- `state.json`: atomic committed coverage — `method: main-agent-live`, covered source entry boundaries, the committed memory set reference, covered pending markers, errors, and archive/operation receipt. Queued boundaries are distinct from successfully covered work; queued or reserved items are not committed coverage.
- `extraction.log`: human-readable diagnostics, not recovery state or a memory source.
- `usage.json`: persisted per-item/per-model token and estimated-cost breakdown, extractor totals; derived from durable request accounting, not current configuration or memory-text estimates.
- `review.md`: generated ordered memory/source review with coverage/import status, the saved usage table, and an `Open questions` section.
- `questions.json`: machine-readable unresolved ambiguity (source refs, what could not be resolved, what was recorded instead, suggested resolutions, status) alongside the human section in `review.md`.
- `import.zip`: complete replacement archive from validated records, assembled from committed items' chunk source and memories at import time rather than per queued item.

Immutable chunk source can be linked with hash-validation/no-link-chain rules; memory artifacts must stay independent of older editable files.

The ephemeral continuation does not create a separate Pi session file. Preserve all saved extraction work even when retention is disabled, a method changes, or a request fails.

## Open decisions and prototype checks

Follow-up verification and policy decisions:

- Measure actual provider cache reuse across compaction, tool changes, media, and cold recovery. Final prepared-body capture/replay and private snapshot persistence are implemented and verified offline; source reconstruction remains the degraded fallback, not the preferred replay path.
- Verify fresh-session enrollment, active/queued-work coordination for `/hindsight extraction-method <method>`, and the recovery/retry command. Preserve automatic recovery of saved queued work, paused failures, and cumulative all-branch output without branch-change hard errors. Switching changes active output but never deletes prior extraction work or silently merges method histories.
- Verify citation alignment under retention filters/compaction without replaying the chunk in the suffix. Withhold unsupported memories instead of guessing references.
- Choose queue limits/backpressure and retry ordering. Persist queued descriptors/work and decide recovery when their original source is unavailable. Report gaps without extracting only the tail or invoking another extraction method.
- Import cadence is decided: live flushes rarely and manually, historical flushes once per session after its memories are recorded. Run lifetime and marker coverage with newer source beyond the imported boundary remain open. Do not introduce chunk-size limits.
- Correction provenance and global causal validation are implemented locally as described above. No bank-wide mutation or direct server memory-edit API is required initially.
- Test real hooks for exact turn-sized chunks, chronological/branch-aware coverage across `/tree`, shared ancestors not re-extracted solely due to navigation, all-branch memory lookup/import, recency/last-item lookup, multiple memory batches, explicit finalization, natural stops without commit, error-only foreground turns yielding no memories, zero-new-memory turns with corrections, automatic queued recovery, failed items blocking later work, method exclusion, no historical-resume enrollment, preserved work on retention-disable/switch/failure, and no foreground or auto-recall side effects. Include hallucination correction/removal, session-scope enforcement, changes over time left to consolidation, missing targets, cycles, retry safety, and rejection of built-in/user-extension tools. Measure costs/cache reuse with the extraction-only declarations on the actual OpenAI/vLLM endpoints.

[Prior-memory tools](#initial-prior-memory-tools) are part of the initial implementation, not a later opt-in implementation milestone. Keeping sufficient recent tail after compaction plus querying earlier memories is promising; the lookup/read tools supply earlier stored details.

For the planned non-live method that extracts old sessions with a fresh dialogue per step and its own source-context/compaction policy, see the [historical extraction guide](../historical-extraction.md).
