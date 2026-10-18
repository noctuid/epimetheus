# Main-Agent Live Extraction Design

This document describes the `main-agent-live` extraction method. The method continues the main agent's own conversation in the background with extraction instructions. It works like an ephemeral `/clone` of the active branch, but it does not create a persisted Pi session. The non-live method for old sessions has its own [historical extraction design](historical-extraction.md).

A run is one user message (or a run start) through `agent_settled`, when the agent finishes its reply. Each run becomes one queued extraction. A block is one run's committed memories as shown in the session. (The historical method splits old sessions into user-delimited turns instead.)

## Contents

- [Summary](#summary)
- [Intent and Selection](#intent-and-selection)
- [Request lifecycle](#request-lifecycle)
- [Source chunks and memory output](#source-chunks-and-memory-output)
  - [Source map](#source-map)
- [Extraction contract](#extraction-contract)
  - [Normalized memory records](#normalized-memory-records)
  - [Validation](#validation)
  - [Controller ownership](#controller-ownership)
  - [Bank extraction inputs](#bank-extraction-inputs)
  - [Entity labels](#entity-labels)
- [Transfer import and replacement](#transfer-import-and-replacement)
- [Ingestion compatibility](#ingestion-compatibility)
- [Prompt caching and tools](#prompt-caching-and-tools)
  - [Prior-memory tools](#prior-memory-tools)
- [Live UI and statistics](#live-ui-and-statistics)
- [Command surface](#command-surface)
- [Ownership and branches](#ownership-and-branches)
  - [Session poisoning recovery](#session-poisoning-recovery)
- [Artifacts](#artifacts)
  - [Per-run files](#per-run-files)
  - [Session files](#session-files)

## Summary

Extraction continues the model's own conversation in the background rather than chunking and extraction memories in parallel. The focus is on accurate memory extraction over speed or cost, but they are also considered. A basic multi-agent design results in constant misattribution and incorrect memories (or missed memories if the model is conservative).

It requires far more complex coordination to resolve ambiguities resulting from chunking, so the initial design for that system was abandoned.

Pros of main agent extraction:
- The main agent has the full picture/context
  - No issues with misattribution or ambiguity (any ambiguity would already need to be resolved by the user in the main session or the main session is incorrect and will inevitably give incorrect memories no matter how it's extracted)
  - Much easier to distinguish new vs. previously stored information
  - No need to think about chunk sizes, splitting large messages but keeping relevant json fields (like timestamp), or other complications
- Handles session branches simply
- Doesn’t *need* parallelism because it runs as the session runs; a summary/memory extraction request will generally be simpler and cost fewer tokens than any request that requires web search or code implementation, for example
- 100% cached prefix if implemented correctly
- Uses a larger model
- Works on plans that offer more limited concurrency

Cons:
- Generally uses a more costly model, BUT can take advantage of the main session's prefix caching to mitigate the cost
- Will degrade at higher context, but so will the main agent
- Needs an alternate method for extraction from old sessions, e.g. model is no longer available. Rather than trying to use a different model's reasoning, there is a separate design for [historical extraction design](historical-extraction.md)

## Intent and Selection

- When `defaultExtractionMethod` selects this method, auto-start only for eligible fresh sessions. Do not start when the user resumes an old session. A recorded session selection beats the default.
- Real `/clone` and `/fork` children inherit the method. Their live queue starts at the new-session boundary: copied history is interpretation context, not new source, and the child cannot edit its parent's memory document.
- Once started, persist `method: main-agent-live` for the source session in the `hindsight-meta` entry. No other method takes over until the user deliberately switches. Idle queues, failures, and restarts keep the selection. `--fresh` is not a method switch.
- A resumed enrolled session keeps its selection and automatically resumes saved queued work in source order with its frozen request descriptors. Failed runs stay paused for `/hindsight extract-retry` after the provider's bounded retries; later runs never skip ahead.
- One extraction request runs at a time per source session. Settled runs queue in source order and are not coalesced, because turn boundaries must survive. The foreground never waits.
- `/tree` works without a hard error: keep active memories from all branches with branch-aware provenance, not only the active ancestry. It does not cancel running extraction.
- The extractor gets dedicated tools for working with memories from previous turns. Only pipeline-owned extraction tools run. No built-in `read`/`bash`/`edit`/`write`, no user or project extensions or their tools, no independent extension lifecycle, no session forks, and no recursive extraction. Inherited tool declarations stay inert for prefix compatibility and grant no execution permission.
- Do not add auto-recall to extraction requests.
- Apply the normal readiness, retention, and project-config guards, and recheck them before model work and import. Exception: `requireExtraContextBeforeFlush` blocks neither extraction nor import here. It exists because the extraction lacked full context before. Supply any extra context that is present, without requiring it.

The first eligible attempt records the method before work starts and keeps it on failure. `/hindsight extraction-method` without an argument reports selection and defaults without enrolling or queuing. Switches are refused while a run owns the source.

Never delete `main-agent-live` extraction work automatically. Disabling retention stops new model and import work at a safe boundary, but keeps the queue, saved requests and responses, partial and finalized output, source chunks, manifests, and prior runs. An in-flight provider request finishes, but no new requests start. Clearing ordinary ingestion pending markers is separate and must not discard this queue. Method switches preserve old work even when it is no longer eligible to publish. This method has no pruning policy. Stopping extraction must not recreate ingestion queue work that the confirmed toggle-retain disable flow cleared.

## Request lifecycle

1. At `agent_settled`, freeze the active branch boundary and the model and request settings. The extraction request must keep the foreground's prefix so the provider can reuse its cache. Use the captured provider request as that prefix when one exists. Otherwise rebuild the same frozen context from the session file, through the active-branch projection rather than raw JSONL. Either way the extractor gets the foreground's model, system, messages, and settings, and no new extension or recall lifecycle starts.
2. Record the exact source range: from the initiating user message (or run start) to this `agent_settled` boundary, with its entry IDs and timestamps. Save the cleaned source chunk for provenance and import. The extractor does not read it, because the content is already in the conversation.
3. Queue the run's extraction. It carries the run's source range and frozen request. When the queue reaches it, it uses that frozen request, not the foreground's newer branch or leaf. Start it only after the previous extraction finishes. Do not merge run boundaries.
4. Append a new trailing extraction message after the frozen prefix. Keep inherited declarations inert and append the pipeline-owned memory-tool declarations after them; if the provider cannot accept appended declarations, fail the request with a clear diagnostic. The suffix carries the retain mission and label definitions from the target bank, assembled session context, project, and cwd when needed, the source map (see [Source map](#source-map)), and output instructions. All timestamps come from the messages, never from when extraction runs.
5. The model creates, updates, and removes memories and links through the allowed tools. The staged set stays uncommitted until `hindsight_finalize_turn` validates it. When the request settles successfully, persist the accepted output and atomically mark its source range as extracted in `state.json`, together with the resulting memory set. Zero new memories still marks the range extracted, and corrections or removals alone can satisfy it. A natural stop without finalization is a failure: do not mark the range extracted and drop the staged mutations.
6. Extraction runs for every settled run regardless of import. A flush is the document upsert into Hindsight. Live flushes are rare and deliberate (manual), never per turn. A flush with queued or failed work, or open review questions, warns and skips the import (the work stays queued) instead of importing an incomplete document.

Import gate: the queue is drained, no queued extraction is failed or blocked, no question is open, and the extraction claim is held.

Every replacement import fully replaces the document: existing memories and links are deleted and reinserted with fresh IDs, observations from them are deleted, shared surviving sources are reset for re-consolidation, and all facts are re-embedded. Even a metadata-only re-flush, such as a tag change, pays the same full-replacement cost. Live honors `autoFlushSessionOn` and `autoFlushPendingOn`, but warns (silence-able in config) when an auto-flush would replace a live document, because each replacement costs a full reconsolidation.

Open questions block the import. When the extractor cannot resolve something from the source, it records an open question instead of guessing: the affected detail is withheld from memories (or kept as the less-specific grounded version) and listed for review. Each question must be answered (which feeds a follow-up extraction pass), dismissed, or acknowledged with "proceed without resolving". Auto-flush skips with a warning while questions are open.

Marking a range extracted and clearing its ingestion pending marker are two separate steps. The marker clears only when an accepted archive includes that range, through the existing claim and acceptance protocol, and an import failure never re-runs successful extraction. The records in `state.json` also prevent a retry or an edit from being applied twice.

Queued run extraction states:

- reserved: queued; no request sent yet (attempt 0).
- running: a request is in flight (attempt n).
- complete: the model finalized the run and its memories are committed (0 memories is acceptable if no new content)
- failed: the request failed after the provider's bounded retries, or the model stopped without finalizing. Nothing is recorded; it waits until `/hindsight extract-retry`.
- blocked: on recovery, the run's saved source or frozen request is missing or unusable. It waits for an actionable recovery.

The extractor can also fix its own earlier mistakes. If a record should never have been a memory, like an assistant hallucination the user later corrects, the extractor removes it. Real changes over time are new facts, left to Hindsight's consolidation; the extractor does not reconcile time itself.

A failed or uncommitted run stops everything behind it; its source range is never skipped. Saved queued work resumes on restart. A failed run needs `/hindsight extract-retry`, which retries all failed runs in old-to-new order.

Backpressure is warn-only; there is no hard cap. The queue is durable and keeps source order, so a cap would only leave gaps in coverage. The extraction status-bar key shows the queued count as the standing warning.

If a run's assistant reply fails with a provider error, do not seal the run. Extend it: keep the run open and fold the next content into its source range, even when that content arrives without a new user message. Extract when the run has real content. If the session ends while the run is still open, extract it as it stands. Never store the error itself as a fact. A failed extraction request is different: it stays uncommitted and paused.

Changing the prompt, mission, model, or extra context does not queue old source and does not invalidate finalized memories. Queued runs keep the frozen model and prefix they were queued with. New attempts use the current bank inputs, and new runs capture whatever settings the foreground has at that time. Live `--fresh` and historical replay of old sessions stay unsupported.

## Source chunks and memory output

What extraction sees is the conversation as the agent experienced it: user and assistant text, tool calls, tool results, and assistant thinking. The `retainContent` and `toolFilter` settings decide what the ordinary Retain method sends to the bank; they do not apply here. Stripping thinking or tool calls does not save token usage. The `strip` fields are honored, as they remove actual noise that isn't related to the content and the model never saw. Keep tool calls and results as separate entries, and never copy call data onto results (that enrichment is Retain's insurance for filtered output). Thinking sits in the content but is never citable: the controller knows which labels point at thinking and refuses citations to them. Parsing never rewrites the session file. Because this content differs from what Retain parses, chunks are written by our own parsing into the extraction directory, not the shared parsed-session directory.

Copied history is excluded by the file-wide ownership cutoff: the `hindsight-ignore-prior` marker that session rotation writes (see [Session Rotation](../../README.md#session-rotation) and [Source ownership boundary](ingestion.md#source-ownership-boundary)). Everything before the last marker in physical file order is out of scope, across all branches. A malformed or unsupported payload blocks extraction rather than widening the range.

One chunk is one settled run's source range, from the initiating user message (or run start) to `agent_settled`. Its content is a list of content entries: one per user or assistant message, tool call, tool result, or thinking block. Token count never changes that: no minimum, no maximum, no splitting or merging. A large turn stays one chunk, and the request carries the larger conversation instead of reading the chunk. If the transport rejects the size, report it; do not change the boundaries.

Chunks follow the run as it looked at settle time (its new entry range, baseline to tip). The archive orders `chunks[]` by run and queue order, and each memory's `chunk_index` points at its own run's chunk. Shared ancestors are recorded only in the run that first covered them. Abandoned-branch runs keep their chunks; block invalidation handles bad ones. Branch interleaving never merges or splits chunks.

The model's context is larger than the run's extractable source: it includes the whole inherited conversation and any compaction. Only the current run's source range can produce new memories. Inherited history and recalled memories can inform interpretation, but they have already had memories extracted and should not be considered for new ones.

Memories use the normalized fields described in [Normalized memory records](#normalized-memory-records): `world`/`experience` types, granular context, separate entity and label strings, source references, possible-time bounds, and causal relations. References are stable `chunk_id`/`memory_id` pairs, never array positions or server IDs. A new memory can name any earlier memory as its cause. The controller resolves the model's evidence into validated `{chunk_id, content_index}` references. New memories import against their own run's chunk.

The conversation itself carries no citation labels, because we never touch the prefix. Instead the suffix lists the run's source entries in the source map below, one line each with a label, kind, timestamp, and brief excerpt, and the model copies those labels. If a reference cannot be matched to a real entry with confidence, the model withholds it instead of guessing.

`mentioned_at` uses the cited message timestamps, never extraction time. Routing tags and observation scopes are rebuilt at archive time (see [Controller ownership](#controller-ownership)).

### Source map

The suffix lists every source entry of the run in one map, so the model can cite evidence without counting positions:

```text
Source map for the current run:
[0]  user        2026-06-01T23:58:00-04:00  "My dentist appointment is tomorrow."
[1]  thinking    2026-06-01T23:58:04-04:00  "The user wants the appointment checked."
[2]  assistant   2026-06-01T23:58:05-04:00  "I'll check the appointment details."
[3]  tool-call   2026-06-01T23:58:06-04:00  "check_calendar({\"date\": \"2026-06-02\", ...})"
[4]  tool-result 2026-06-01T23:58:07-04:00  "Appointment: June 3, 10:..."
[5]  user        2026-06-02T00:01:00-04:00  "Correction: tomorrow, not today."
[6]  assistant   2026-06-02T00:01:05-04:00  "Understood, the corrected date is June 3."
```

Each line carries the entry's label, kind, timestamp, and a brief bounded excerpt. Columns are fixed and space-separated: label, kind, timestamp, then the JSON-quoted excerpt as the last field. Kinds are `user`, `thinking`, `assistant`, `tool-call`, and `tool-result`. Excerpts are JSON-quoted and truncated; a long tool call truncates to its call name plus a bounded argument summary. The model matches entries by content and copies the label; it never counts positions. Timestamps come from the messages, with offsets where recorded and `unknown` when missing, never from extraction time.

Relative wording anchors to its own line's timestamp: the two user messages above use different calendar days for "tomorrow". Do not invent a timezone from the machine's locale. Thinking has its own kind and is never citable; validation refuses citations to it. Excerpts only locate existing source; they add no evidence. The map lives in the suffix only and never annotates the inherited prefix.

## Extraction contract

These rules cover the normalized records and the fields the controller owns. Both methods use them; the [historical extraction design](historical-extraction.md) links here.

### Normalized memory records

The controller stores normalized records like the example below (chunk IDs are abbreviated). Comments mark the optional fields:

```jsonc
{
  // controller: stable reference (local)
  "ref": {"chunk_id": "sha256:source-chunk", "memory_id": 1},
  // local: the clean memory; its content is folded into hindsight_text
  "text": "The user prefers lightweight local speech recognition models.",
  // optional, local: time and people (folded into hindsight_text)
  "when": "2026-03-01",
  "who": "the user",
  // optional, local: why it matters - context/significance, emotions, motivations (folded into hindsight_text)
  "why": "Guides speech-recognition tooling choices",
  // controller: assembled Hindsight fact line (sent as the fact text)
  "hindsight_text": "The user prefers lightweight local speech recognition models. | When: 2026-03-01 | Involving: the user | Guides speech-recognition tooling choices",
  // optional, local: source-supported artifact anchors
  "supporting_items": ["~/notes/asr-comparison.md"],
  // world or experience
  "fact_type": "world",
  // local: interpretation context
  "context": "Discussion of local speech recognition",
  // local: citation coordinates into the chunk's content
  "source_refs": [{"chunk_id": "sha256:source-chunk", "content_index": 0}],
  // occurrence bounds: Hindsight-style equal bounds at the finest known point
  // (stated time or the date); real bounds for a duration; null when coarser
  "occurred_start": "2026-03-01T15:20:00.000Z",
  "occurred_end": "2026-03-01T15:20:00.000Z",
  // optional, local: plausible window when the exact time is unknown;
  // null when we know it exactly (timestamp or duration)
  "possible_earliest": null,
  "possible_latest": null,
  // plain names; labels and forced associations merge in at archive
  "entities": ["user"],
  // optional, local: canonical label names (see Entity labels); names merge into entities
  "labels": ["preference:local-models"],
  // optional, local: causes as stable refs; only target indices are sent
  "causal_relations": []
}
```

Field notes, in record order:

- `ref`: controller-assigned. New-memory tool calls omit it, and updates and removals use the exact ref that the tools return. Refs are stable `chunk_id`/`memory_id` pairs, never array positions or server IDs.
- `text`, `when`, `who`, `why`: `text` is the extractor's clean memory. The optional `when`, `who`, and `why` describe time, people with relationships, and significance. The fields stay local, but their content reaches Hindsight inside the assembled `hindsight_text`. The descriptive `when` never overrides the null-bound policy.
- `hindsight_text`: the controller assembles it in Hindsight's fact-line style (`what | When: ... | Involving: ... | why`, joined with ` | `, empty or `N/A` dropped), matching the retain pipeline's assembler (not `ExtractedFact.build_fact_text`, which drops `When:`). The `When:` segment carries the `when` text when set, otherwise the known statement or event date; it is dropped only when no date is known. The last segment is significance: Hindsight describes it as context and significance if important ("N/A" if obvious) and as "why it matters" with emotional, contextual, and motivational details. It is a reason, a mood, or a reflection, not necessarily a cause. The model never writes the pipes. The transfer fact carries `hindsight_text`, while `text` and the dimensions stay local, so the presentation format can be dropped when leaving Hindsight. There is no `where`: Hindsight never renders it, and places belong in `entities`.
- `supporting_items`: optional concrete anchors (URLs, file paths) that support the fact. Each must appear in the cited source. Anchors describe source-time reality and can go stale; they are hints, not current-state claims. They stay out of the transfer fact and `hindsight_text`, and are kept in checkpoints and review.
- `fact_type`: `world` or `experience`. Hindsight builds observations from them during consolidation. Finer classification is what labels are for.
- `context`: the extractor's own short interpretation, informed by the session context and source. Keep caveats like quotation or fiction boundaries, but do not paste the whole session context into each memory. The controller neither appends the session's full context (session name + extra context) nor rewrites a reused memory's context when metadata changes.
- `source_refs`: cite content entries by index inside the memory's own chunk. The controller labels every content entry, so the model never counts positions. One memory can cite several entries or chunks; that is richer than Hindsight's single fact-to-chunk link. These fields stay local.
- `occurred_start`/`occurred_end`: set them whenever the source names a calendar day or better, following Hindsight's own guidance: equal bounds at the finest known point (the stated time, or the date itself when no time is given), and real bounds for a genuine duration. A fact that is true as of when it is stated (a preference, a decision, a correction) gets equal bounds at the statement's timestamp. Month-only, year-only, and unresolved relative time keep both bounds `null`, with the wording kept in the memory text. Never turn "in 2024" into a January-to-December duration: Hindsight cannot tell uncertain timing from duration, anchors temporal links at the start, and can widen bounds. With null bounds the anchor falls back to `mentioned_at`.
- `possible_earliest`/`possible_latest`: optional and local-only (transfer v1 cannot import them): the plausible window when the exact time is unknown. A known day without a time gets the whole day. Partial-day wording spans from the start of the day up to the mentioned boundary ("this morning" becomes midnight to noon) or up to the current time. Coarser timing gets the wording's range ("in 2024" becomes January to December 2024), with the occurred bounds left `null`. Leave both `null` when the timing is known exactly (an exact timestamp or a genuine duration) or when nothing resolves. The source wording stays in the memory text. This is a possible range, never a duration.
- `entities`: plain names (`string[]`): `user`, people, products, projects. No entity IDs or role objects. Roles and aliases belong in `context`.
- `labels`: optional canonical label names, validated against the bank's label vocabulary (see [Entity labels](#entity-labels)). The archive merges validated label names and ordinary `entities` names into the transfer fact's `entities`, because Hindsight resolves names from that array.
- `causal_relations`: optional. Each entry is `{"target_memory_ref":{"chunk_id":"...","memory_id":1}}`: the containing memory is the effect and the target is its cause. No relation type locally; the transfer mapping adds it. The model copies the target's stable ref as the memory tools return it; it never invents chunk IDs, and the controller resolves and validates the link. The target can be any earlier memory, including from earlier runs. Require evidence of causality (not just chronology), validate targets and the whole graph, and reject self-links, missing targets, cross-session targets, and cycles. When a cause is removed, resolve the affected links explicitly; never silently repoint them.

Other rules:

- `chunk_index`, tags, and observation scopes are added when the archive is built. Tags come from the normal ingestion tag assembly (configured, automatic, and session-user tags, plus the base routing set on every fact). The model cannot set these fields (other than indirectly by setting entity labels that create tags). Tag edits therefore show up on old and new facts at the next import, and obsolete tags are dropped rather than merged.
- Forced associations from `config.entities` still apply: the archive merges each configured `text` name into every fact's entities (including reused memories), deduplicated case-insensitively and keeping the first spelling. Use the current configured set. The extractor does not judge these names. In Hindsight v0.10.1 caller `type` changes nothing, so plain strings preserve observed behavior.
- `mentioned_at` is the timestamp of the latest cited message: the point where the whole fact became known. This avoids Hindsight's synthetic per-chunk seeding ([issue #2550](https://github.com/vectorize-io/hindsight/issues/2550)). Consolidation does not currently explicitly prefer the later `mentioned_at` in conflicts, but a user's observation mission can instruct the model to prefer later `mentioned_at` for conflicting information.
- At import, the controller orders all finalized memories deterministically and emits `{"relation_type":"caused_by","target_fact_index":<index>}` with zero-based `facts[]` positions for causal targets. Never use a memory ID or chunk index as a fact index.
- Hindsight receives only the assembled `hindsight_text`, `chunk_index`, merged `entities` names (including labels and forced associations), `tags`, `occurred_start`/`occurred_end`, `observation_scopes`, and causal target indices. Everything else stays local. For `text`, `when`, `who`, and `why` the content still reaches Hindsight inside `hindsight_text`. For `ref`, `context`, `source_refs`, `supporting_items`, `possible_earliest`, `possible_latest`, and `labels` as a separate field, nothing is sent at all.
- Fact metadata is omitted from import. Source references stay in local records, checkpoints, and review.

### Validation

Invalid tool calls must not change anything staged. The controller hands out positive integer IDs within each birth chunk. An update keeps the record's existing ref, so citations and causal links to it stay valid. Reject duplicate refs in one batch, unknown refs, and unsupported fields. Removing a record never renumbers the rest.

Each memory needs real text (upstream silently drops degenerate facts), a `world`/`experience` type, and non-empty citations whose indices fall inside the cited chunk's labeled content. `entities` entries are non-empty strings kept verbatim. Each `labels` entry must match the bank's label definition, or the whole call fails. New records and corrections need current eligible evidence. Possible bounds must be source-supported. `hindsight_finalize_turn` validates the whole staged causal graph.



### Controller ownership

The controller owns document IDs, chunk identity, `mentioned_at`, tags, observation scopes, ordering, and import receipts. The model cannot forge them. Tags, project identity, and scopes are rebuilt from current session metadata at archive time; metadata changes never rewrite finalized memory context.

### Bank extraction inputs

Fetch the retain mission and the entity-label definitions that effectively apply to the target bank before model work, including inherited defaults where the API provides them. If the fetch fails, the mission is empty or unusable, or the label definitions are malformed, stop: keep the uncovered work and pause it with an actionable message. Do not fall back to local files. An empty label vocabulary is fine.

Local bank-config files and `bankConfigDir` are editing and sync inputs, not extraction overrides; sync mission or label edits to the bank before extraction uses them. New attempts use current bank inputs and never reinterpret finalized memories.

### Entity labels

Labels ([entity_labels](https://github.com/vectorize-io/hindsight/blob/v0.10.1/hindsight-docs/docs/developer/retain.md#entity-labels)) give finer classification: preferences, decisions, goals, constraints. `fact_type` stays `world` or `experience`; there is no richer built-in taxonomy. The controller passes the bank's label definitions (descriptions, formats, allowed values) to the extractor before model work, and they count toward headroom. An empty label config is valid.

The extractor picks labels its source supports and writes their canonical names in `labels`, following the configured naming format. Every entry is checked against the definitions; one bad entry fails the whole tool call with a clear reason. Ordinary `entities` names are never checked against the label vocabulary. At archive build the controller merges validated label names and ordinary names into the transfer fact's `entities`.

Transfer import does not select labels (it will not infer them from text), but it re-runs entity resolution and recognizes configured label names as `entity_kind=label` with exact case-insensitive matching. The destination must have the same label definitions to treat those names as labels, because the fact carries names only.

Label-to-tag projection (`tag: true`) is applied by the controller at archive build: derive each fact's label tags from its validated label names and the bank definitions (following Hindsight's naming semantics), then combine and dedupe them with the base routing tags. Import takes the serialized tags as they are. Both tag sets are rebuilt from current configuration for reused and new memories. If you change which labels project into tags, the next import updates the tags on every memory without re-extraction. Label-definition changes do not queue old sessions or invalidate memories: new work uses current definitions, and reused memories keep their entity names.

## Transfer import and replacement

Import uses transfer schema v1 with a stable session document ID and `document_conflict=replace`. The archive carries the full cleaned source snapshot as `original_text`, the chunks as `chunks[].chunk_text`, and the memories as `facts`: each fact is the assembled `hindsight_text` with its `chunk_index`. The original `text` and the richer `source_refs` stay local, because transfer v1 has no per-message citation field. This is a whole-document replacement: extraction is incremental locally, but every import sends the complete current document.

What we must do on our side is small:

- Set `observation_scopes` to the same value on every fact. Scopes are stored per fact, but consolidation only honors the first memory's scope per tag group and applies it to the whole group, so per-fact differences are unreliable. Per-fact scoping is not supported: for example, we do not carry entity labels into observation scopes.
- Leave the fact lifecycle fields (`created_at`, `consolidated_at`, `consolidation_failed_at`) unset; setting them can silently skip consolidation.
- Keep entity and label names clean and deduplicated: they are concatenated into the fact's embedding text (`{fact} (happened in {Month Year}) [{e1, e2}]`).

Submission returns 202 with an operation ID. Acceptance counts as success for us: record the archive's SHA-256 and the operation ID, and do not manage server-side failures. The completion barrier below checks that receipt before submitting again. If a submission was interrupted before acceptance, resubmitting with the same document ID and replace mode is allowed; it is not exactly-once. Retrying failed or cancelled operations is the user's job: we keep the operation ID and never auto-retry.

Publishing goes through a lazy completion barrier. Hindsight through v0.10.3 does not queue replacement imports for one document: two accepted operations can commit out of order, the older snapshot can win, and acceptance records cannot order them. The barrier closes that gap on our side.

Never submit a replacement while a previous operation for the document is unresolved. The flush warns and skips the import, leaving work queued, and one status check at flush (whenever the flush configuration runs it) resolves outstanding receipts. Unknown or failed states stop us. A one-in-flight guard is not enough, because acceptance does not wait for completion and an accepted operation can still commit after the next one. The remaining check is that a terminal operation state means committed. If upstream ever serializes imports, the barrier can go.

## Ingestion compatibility

The [ingestion architecture](ingestion.md) covers the ordinary Retain path. Live extraction keeps its guarantees (no lost work, source and metadata authority, stable document identity, separate tool-retain documents) with these differences:

- Extra-context guard: `requireExtraContextBeforeFlush` does not block extraction or import here, and any supplied extra context is still used. Retention, readiness, and project-config guards stay mandatory. Explicit tool retains keep their own guard behavior.
- Dispatch: the selected `extractionMethod` is read from `hindsight-meta`, and every ingestion path (lifecycle and manual flush, pending flush, forced upsert) honors it. Changing `defaultExtractionMethod` affects only unselected sessions. Restoring Retain or switching methods takes an explicit `/hindsight extraction-method <method>`.
- Markers versus model work: pending markers are work signals, not request payloads. Metadata-only changes refresh tags and scopes without model work. A flush publishes only finalized extracted ranges and never clears markers for an unextracted tail. Claim only the markers the archive satisfies, restore them if submission is rejected or fails, and keep newer markers.
- Authority: Pi JSONL and fresh target-session metadata are authoritative. `.messages.jsonl` and `.meta.json` are review artifacts, and live state is only a fast guard cache. Parse-only commands do not update state or start extraction.
- Forks and explicit retains: fork trimming, identity, filtering, and separate `tool:<sessionId>:<uuid>` documents all stay as they are. Session imports keep `documentId === sessionId` and never absorb tool-retain documents.
- Recovery: use atomic queue renames for satisfied marker IDs. Both queue and extraction ownership protect a confirmed-live same-host PID at any age. Queue recovery times out on unverifiable ownership; extraction ownership fails closed for unknown, incomplete, or cross-host claims. Recovery must not start a competing extraction or delete preserved work.

## Prompt caching and tools

The extractor continues the frozen foreground context (model, system, messages, request settings), so the request keeps one stable prefix and the provider can reuse its cache. Capture the finalized request as that prefix and fall back to rebuilding it from the session when capture yields nothing. Do not change the foreground's tools, and do not load extensions, skills, prompt templates, or extra context files.

The extractor runs as a bounded direct-request tool loop, not as a normal agent continuation. The original tool declarations stay inert for prefix compatibility, and the memory-tool declarations are appended after them. If the provider cannot accept appended declarations, or the request shape is unsupported, fail the request with a clear diagnostic instead of sending a degraded request.

Only the local Hindsight memory dispatcher executes calls. Prompt the model to use only these tools; every other tool call fails.

Cache caveats:

- Cache reuse depends on the provider, not on the preserved prefix alone. The extractor can get zero cache hits and pay full uncached input, especially after a cold start. Report cache reads and uncached input separately, and never assume savings.
- Some providers need a cache-affinity hint: the conversation id captured from the main request is replayed on auxiliary requests for the same provider, model, and session. For NeuralWatt that hint is the `X-NW-Conversation-ID` request header. The value stays in memory only (never in descriptors, logs, or UI), and a cold start has no captured value.
- Providers can re-serialize tool and system changes into the earlier wire prefix, so old declarations guarantee nothing. `tool_choice: none` cannot be the starting policy because the memory tools must be usable.

References: [OpenAI prompt caching](https://platform.openai.com/docs/guides/prompt-caching), [vLLM prefix caching](https://docs.vllm.ai/en/latest/features/automatic_prefix_caching.html), [vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html).

### Prior-memory tools

The extractor can work with the memories it stored earlier: read them, fix them, remove them, and link causes across runs. It decides per request whether it needs these tools; earlier memories are not dumped into every request. The conversation already shows what changed, and the tools find the stored records, including after compaction, without extra auto-recall.

The scope is this session's committed `main-agent-live` memories plus the current staged changes. No bank-wide lookup or editing, and no merging with other methods' output. Tools read the state committed when its run started (not the foreground's newer work) and see the current staged changes, so later runs see accepted corrections.

Tool names and schemas are implementation details:

- `hindsight_find_memories({query?, order?, from_run?, cursor?})`: search or list the session's memories.
  - `query`: free text, matched against memory text and entity names. Omit it to list records instead of searching.
  - `order`: sort direction. `"recent"` (default) sorts by the source turn that last created or changed the record, newest first. Not completion time, not the event date. `"oldest"` is the same key reversed.
  - `from_run`: limit results to one committed run. `"last"` selects the previous successful run, and returns an empty list when that run created or updated nothing (it never falls back to older runs). A run id selects that specific run instead. Run ids are not guessable: the model only knows them because we supplied one, in this tool's results or in the extraction suffix. Use `"last"` otherwise.
  - `cursor`: pagination token from a previous response; pass it back to get the next page. Results are a bounded page of `{ref, summary}` entries.
- `hindsight_read_memories({refs})`: fetch exact records.
  - `refs`: array of `{chunk_id, memory_id}` references, as returned by find or upsert.
  - Returns each record in full: `text`, `hindsight_text`, `when`/`who`/`why`, `context`, `entities`, `labels`, `source_refs`, occurred and possible bounds, and causal targets. Cited source excerpts come on request as reference context only.
- `hindsight_upsert_memories({memories})`: create or update records.
  - `memories`: array of record objects (the fields in [Normalized memory records](#normalized-memory-records), minus `ref` for new records).
  - A new record omits `ref`; the controller assigns one and returns it. An existing record sends its `ref` to update in place; the ref does not change.
  - Corrections and additions to earlier records need current-turn evidence. Tags, chunk mapping, and source time stay controller-owned.
- `hindsight_remove_memories({refs, evidence_refs, reason})`: remove records that should never have been stored, including a hallucination the user corrected.
  - `refs`: the `{chunk_id, memory_id}` references to remove. Must be session-owned records.
  - `evidence_refs`: a separate list of citations into the current eligible range, the same `{chunk_id, content_index}` shape as `source_refs`. It justifies the removal as a whole and is not paired one-to-one with `refs`. Required.
  - `reason`: short human-readable explanation, kept in the artifacts.
  - This edits history: the record leaves the active set and the next archive. Old artifacts keep it on disk.
- `hindsight_finalize_turn()`: validate the whole staged result and end the run's extraction. Takes no arguments. Zero-memory runs call it too. Adoption happens only after the request settles; later changes in the same request are invalid.

Fixing history never edits the conversation and never deletes saved work. Old run and checkpoint artifacts stay for recovery and debugging, but removed or superseded text is not carried forward as an active fact. The corrected record cites its real evidence. Its ref keeps the birth chunk and ID, while the transfer fact's `chunk_index` points at the latest cited chunk and `mentioned_at` uses the latest cited timestamp.

New memories can cite earlier memories as causes, across runs. Causal refs are chunk-scoped and validated (see [Validation](#validation)); removing a cause resolves its links explicitly.

Stage creates, updates, removals, and links together. Commit only a complete validated result with its extracted range, and drop uncommitted work on failure. Retries never apply an edit twice. Publishing is always the full document import; the tools never touch the server.

## Live UI and statistics

At `agent_settled`, reserve a model-invisible anchor entry beside the last agent message, before anything else. Background work starts without waiting for the model. Later updates (pending, running, completed, failed) append under the same identity: only the first entry renders, through a component that reads the latest record, so there are no duplicate blocks.

Show extracted memories and any corrections or removals in a themed expandable block, with diagnostics above a five-line preview. Sanitize terminal controls in all model text, errors, and metadata. Anchor and latest-record mappings rehydrate on startup, resume, tree navigation, and compaction, and an old pending record never overwrites a newer completion. Extraction output survives branch navigation. A late result never appends to a different session. Use a separate extraction progress status-bar key, not the health key.

`/hindsight extract-status` reports the local queue and failed work, attempts per run and for the whole session, per-request and cumulative token counts (input, output, cache read/write), generation duration, and estimated SDK cost. Each tool-loop request and retry counts once. Attempts copied in through session rotation or another import do not count; they belong to the work that already counted them. It never makes network calls just to show numbers.

Every unit of LLM work gets a row in `usage.json` and the `review.md` table: each run (a settled run for live, a source turn for historical) and each compaction event, per attempt, with tokens, cost, duration, and start/end timestamps. Totals cover request time and wall time. Historical output shows the same table plus its configured extractor model. Show total input (uncached input plus cache reads and writes), cached input (already inside total input), output tokens, the actual provider and model used, and estimated USD per run and combined. Keep separate rows per model when a model changes, and keep any served-model ID next to the frozen request model. Failed attempts count once; copied/imported records add no usage; foreground costs stay out.

A reservation that never started is attempt `0`; the first started attempt is `1`; retries increment. Reservations claim nothing and stop counting as pending once a real attempt replaces them. With no calls, report "no provider calls recorded".

Cache hit/miss percentages are shown only against a comparable reusable main-request baseline; otherwise report cache reads and mark reuse unknown. Missing usage or cost is unknown, never zero. Memory-text size estimates are not billed usage, and SDK cost estimates are not guaranteed billed costs.

## Command surface

| Command | Purpose | Network |
|---|---|---|
| `/hindsight extraction-method [method]` | Report (no args) or deliberately switch the session's method | no |
| `/hindsight extract-status` | Local queue, failed-work, usage, and timing diagnostics | no |
| `/hindsight extract-retry` | Retry all failed runs, oldest first; the queue then continues | yes |
| `/hindsight extract-pause` / `extract-resume` | Pause starting new extraction requests (the in-flight request finishes at its boundary; queued and failed work is preserved) and resume in source order | no |
| `/hindsight extract-redo` | Reroll the current (newest committed) block | yes |
| `/hindsight invalidate-after` | Anchor-forward bulk invalidation after `/tree`-back | no |
| `/hindsight flush`, `flush-pending` | Existing ingestion commands; gate imports as described above | yes |

All network commands belong in `OPERATIONAL_SUBCOMMANDS`. A flush with queued memory extraction work skips the import until the queue is empty. Pause is controlled only by the `extraction-pause` setting and the two commands above.

Open questions are answered by editing `questions.json` on disk, then running `/hindsight flush`.

## Ownership and branches

`active/.claim.json` is a single-writer marker on extraction work for one source session: whichever Pi process holds it owns the queue, artifacts, and import for that session. It guards against a second extraction starting alongside the first, nothing else. If another process holds the claim, warn and do not start a second extraction; keep the queued work and markers.

`/tree` stays within one session file, while `/clone` and `/fork` create new ones. Opening the same file in two processes is still unsafe, and the claim cannot fix that. All branches share one queue, claim, memory namespace, and document ID, and never publish separately.

Memories and extracted ranges from all branches are kept. Navigating to an earlier entry does not remove output and does not un-extract anything, and it never cancels or re-targets extraction: queued and running extractions finish against their frozen ranges. Each new run joins the shared queue with its own frozen context and range. Lookup includes accepted records from other branches. That one run happened to sit next to another in the file does not mean they are one conversation, and it does not mean one caused the other.

Record each run's source range as start and end entry IDs, not as a single "done up to here" cursor. A cursor alone would mark shared earlier entries as extracted again whenever a branch navigates back over them, and tree navigation would make them eligible a second time. The stored boundaries make each entry eligible exactly once. The claim protects shared extraction work only; it does not track branches or make concurrent writers safe.

### Session poisoning recovery

A poisoned session (a hallucination the model keeps building on) can produce bad memories: the live extractor inherits the context, so runs near the poisoning can commit memories about the hallucination instead of the world. The extractor cannot detect this reliably, so the user drives recovery. Historical extraction has the same blind spot: it reads the poisoning as source and may not flag it either. Attribution and caveats keep it from spreading, but a user correction is still the trigger.

1. Recover the conversation first: compact or `/tree` back to before the hallucination, so later runs use clean context.
2. Invalidate the memory blocks on the just-abandoned branch with `/hindsight invalidate-after`. The current position after `/tree`-back is the boundary: every block on the abandoned lineage after it is invalidated, with a confirm list first. The blocks stay visible (marked INVALIDATED in the UI and in `review.md` and checkpoints) but leave every future archive. Invalidation is a soft, reversible mark and deletes nothing. Causal links to or from an invalidated memory are resolved explicitly, never silently repointed. The affected ranges stay extracted and are not re-extracted from the poisoned context.
3. Re-record from clean source. If the event is worth remembering, revisit it in a clean context (a new branch, after compaction, or another session), and extraction treats it as ordinary new source.

Invalidation takes effect at the next hindsight import; purging already-imported memories costs a full replace. Evidence-backed correction and removal stay available for finer cases, and `/hindsight extract-status` shows invalidated counts.

## Artifacts

Selection is stored as `extractionMethod` in the session's append-only `hindsight-meta`. Extraction state lives under `extractions/<session-id>/`, with a shared `active/.claim.json` and `retired-claims/`. Switching methods suspends the old method's publishing without deleting its work. Dispatch, markers, metadata refresh, and recovery follow the [ingestion compatibility rules](#ingestion-compatibility).

Storage is incremental: no run directories and no prior-run snapshots. Each settled run is extracted once, with retry only on failure. `/hindsight extract-redo` rerolls the current (newest) block: a fresh attempt over the same range and frozen prefix, with the extraction suffix rebuilt from the current prompt and bank inputs so prompt and label fixes take effect. The superseded attempt stays in artifacts, marked superseded and excluded from output and imports, and the block updates in place with the attempt number shown. Older blocks are never redone: correct or invalidate memories, or use the historical method. A future extension could reroll several or all blocks, but only with the same frozen model and at full cost, since delayed reruns lose cache affinity. The UI block is the human view; this directory is the durable store. Manifest errors hold unresolved blockers; warnings and recovered failures stay in the log:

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

Both live and historical extraction methods share the root and claim and write separate method subtrees; a switch preserves the old subtree. The historical subtree also holds its extractor session JSONL. The `items/` folder names sort chronologically (UTC creation time plus a unique suffix), and SHA-256 hashes identify content. `active/.claim.json` records the owner's claim ID, PID, hostname, and start time. Graceful release removes it; an ungraceful exit leaves it behind, and `retired-claims/` holds those stale claims once they are confirmed dead. Recovery takes the work back from the stale claim, it does not revive one.

### Session files

- `state.json`: atomic record of what is extracted: `method: main-agent-live`, extracted source boundaries, the memory set reference, cleared pending markers, errors, and the archive/operation receipt. Queued or reserved runs are not extracted ranges.
- `extraction.log`: human-readable diagnostics (not recovery state).
- `usage.json`: per-run and per-model token and estimated-cost breakdown with totals, from durable request accounting.
- `review.md`: the full ordered review of every memory and its source, with coverage and import status, the usage table, and an `Open questions` section. It lists all memories, not only the ones that need attention.
- `questions.json`: machine-readable open questions (source refs, what could not be resolved, what was recorded instead, suggested resolutions, status).
- `import.zip`: the complete replacement archive, assembled from committed runs at import time.

Immutable chunk source can be linked with hash validation and no link chains; memory artifacts stay independent of older editable files. The extractor creates no Pi session file. All saved extraction work survives retention disable, method switches, and failures.

For the planned non-live method for old sessions, see the [historical extraction design](historical-extraction.md).

### Per-run files

Each run's extraction gets one `items/<item-id>/` folder:

- `chunk.json`: the filtered run's source range, SHA-256 identity, entry IDs and timestamps, and origin mapping. Completed ranges stay sealed.
- `extraction-task.json`: the appended extraction instructions, frozen boundaries, time information, model and request settings, and citation mapping. With the original session this reconstructs the input; it is not another copy of the conversation. Save it before treating queued work as durable.
- `extractor-output.json`: the normalized extraction output plus usage and cache diagnostics (not the raw provider response). Memory-tool requests and results, including rejected calls, stay for debugging; only validated committed changes become importable.
- `memories.json`: the status wrapper and normalized memories and changes. Committed records are immutable; later corrections appear as later runs' changes.
