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
  - [Temporal derivation](#temporal-derivation)
  - [Validation](#validation)
  - [Controller ownership](#controller-ownership)
  - [Bank extraction inputs](#bank-extraction-inputs)
  - [Entity labels](#entity-labels)
- [Transfer import and replacement](#transfer-import-and-replacement)
- [Ingestion compatibility](#ingestion-compatibility)
- [Prompt caching and tools](#prompt-caching-and-tools)
  - [Routing capture boundary](#routing-capture-boundary)
  - [Prior-memory tools](#prior-memory-tools)
  - [Extraction scripts](#extraction-scripts)
- [Live UI and statistics](#live-ui-and-statistics)
- [Command surface](#command-surface)
- [Ownership and branches](#ownership-and-branches)
  - [Session poisoning recovery](#session-poisoning-recovery)
- [Artifacts](#artifacts)
  - [Per-run files](#per-run-files)
  - [Session files](#session-files)
  - [Artifact ownership](#artifact-ownership)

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
- Real `/clone` and `/fork` children inherit the method. Their live queue starts at the new-session boundary: copied history is interpretation context, not new source, and the child cannot edit its parent's memory document. The boundary is the id of the last copied entry, persisted under `live/fork-baseline.json` so a reload or new process keeps the same ownership. Ownership follows that entry's position in the physical session file, so navigating to copied branches never makes copied history newly owned.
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
4. Append a new trailing extraction message after the frozen prefix. Keep inherited declarations inert and append the pipeline-owned memory-tool declarations after them; if the provider cannot accept appended declarations, fail the request with a clear diagnostic. The suffix carries the retain mission and label definitions from the target bank, assembled session context, project, and cwd when needed, the source map (see [Source map](#source-map)), and output instructions. All timestamps come from the messages, never from when extraction runs; they are rendered in the machine's local time with the UTC offset (see [Source map](#source-map)).
5. The model creates, updates, and removes memories and links through the allowed tools. The staged set stays uncommitted until `hindsight_finalize_turn` validates it. When the request settles successfully, persist the accepted output and atomically mark its source range as extracted in `state.json`, together with the resulting memory set. Zero new memories still marks the range extracted, and corrections or removals alone can satisfy it. A natural stop without finalization is a failure: do not mark the range extracted and drop the staged mutations.
6. Extraction runs for every settled run regardless of import. A flush is the document upsert into Hindsight. Live flushes are rare and deliberate (manual), never per turn. A flush with queued or failed work warns and skips the import (the work stays queued) instead of importing an incomplete document.

**Temporal bounds are derived in code:** the extractor gives `start`/`end` (see [Temporal derivation](#temporal-derivation)) and `when`/`occurred_*`/`possible_*` follow from them; unresolvable wording stays as free text with all bounds null.

Import gate: the queue is drained, no queued extraction is failed or blocked, and the extraction claim is held.

Every replacement import fully replaces the document: existing memories and links are deleted and reinserted with fresh IDs, observations from them are deleted, shared surviving sources are reset for re-consolidation, and all facts are re-embedded. Even a metadata-only re-flush, such as a tag change, pays the same full-replacement cost. Scope-only changes are the exception: Hindsight can PATCH a document's observation scopes, and only memories whose scopes actually move get rebuilt. Live honors `autoFlushSessionOn` and `autoFlushPendingOn`, but warns (silence-able in config) when an auto-flush would replace a live document, because each replacement costs a full reconsolidation.

Live extraction records no questions, so nothing question-related gates the import. The next turn is the arbitrator: when an unresolved contradiction or missing detail matters, the user's next message usually settles it, and extraction re-runs every turn, so a recorded question would sit stale with its answer already two turns further on. When the source cannot resolve a material detail, the extractor records the less-specific grounded version instead of guessing, and details absent from the session are never recorded as evidence. `questions.json` and its `review.md` section stay in the format for the historical method, which keeps the question mechanism.

Marking a range extracted and clearing its ingestion pending marker are two separate steps. The marker clears only when an accepted archive includes that range, through the existing claim and acceptance protocol, and an import failure never re-runs successful extraction. The records in `state.json` also prevent a retry or an edit from being applied twice.

Queued run extraction states:

- reserved: queued; no request sent yet (attempt 0).
- running: a request is in flight (attempt n).
- complete: the model finalized the run and its memories are committed (0 memories is acceptable if no new content)
- failed: the request failed after the provider's bounded retries, or the model stopped without finalizing. Nothing is recorded; it waits until `/hindsight extract-retry`.
- blocked: on recovery, the run's saved source or frozen request is missing or unusable. It waits for an actionable recovery.

Every submission resolves exactly one operation mode — `extract` (a fresh run), `reroll` (replace a committed block's result), or `recover-accepted` (a crash left the commit accepted: run the attempt but adopt nothing) — at the boundary that submits it, and carries it through the guards, the model loop, and the commit. Lower layers validate that mode against durable state and fail closed on a mismatch; they never infer it again from flags. A block whose range is already accepted can therefore never adopt a second result. A recovery completion displays the accepted attempt's records, rebuilt from committed history when no UI copy was ever published, so it never presents its own discarded result as the document.

The extractor can also fix its own earlier mistakes. If a record should never have been a memory, like an assistant hallucination the user later corrects, the extractor removes it. Real changes over time are new facts, left to Hindsight's consolidation; the extractor does not reconcile time itself.

Normal runs are baseline-bounded and never extract turns from before live extraction activated. Extraction also only starts from the beginning of the session's own history: a settled run never enqueues while earlier citable turns are neither extracted nor queued, so a session that activated mid-history waits for `/hindsight extract-backfill` instead of quietly leaving a gap before its first block. The rule applies whenever extraction was not on record from the session's first entry (a later explicit selection included); a session live from birth has no earlier history and extracts as it goes. A fork's copied pre-fork history belongs to the parent session and never gates (or joins) its own turns. `/hindsight extract-backfill` is the opt-in recovery. When nothing is extracted yet, the next settled run absorbs the uncovered history into its own block — the run's captured prefix carries it. When history is partially covered (a merge would overlap extracted ranges), the history is queued as a separate block whose prefix is rebuilt from source. Either way it excludes covered ranges and everything before the `hindsight-ignore-prior` boundary. A failed or uncommitted run stops everything behind it; its source range is never skipped. Saved queued work resumes on restart. A settled run that cannot be enqueued yet — extraction ownership is held by an import — is preserved durably and queued at the next scheduling pass instead of being dropped, and an import never commits while preserved work awaits extraction. A failed run needs `/hindsight extract-retry`, which retries all failed runs in old-to-new order. `--shortened` retries them with the older prefix context dropped after a confirmation; see the frozen-prefix section for what is kept and what the degradation costs.

Backpressure is warn-only; there is no hard cap. The queue is durable and keeps source order, so a cap would only leave gaps in coverage. Queued and failed counts are always visible in `/hindsight extract-status`; extraction never writes to pi's status bar.

If a run's assistant reply fails with a provider error, do not seal the run. Extend it: keep the run open and fold the next content into its source range, even when that content arrives without a new user message. A user abort works the same way: an aborted turn never triggers extraction on its own — the run stays open and its content folds into the next content. Extract when the run has real content. If the session ends while the run is still open, extract it as it stands. Never store the error itself as a fact. A failed extraction request is different: it stays uncommitted and paused.

Changing the prompt, mission, model, or extra context does not queue old source and does not invalidate finalized memories. Queued runs keep the frozen model and prefix they were queued with. New attempts use the current bank inputs, and new runs capture whatever settings the foreground has at that time. Live `--fresh` and historical replay of old sessions stay unsupported.

## Source chunks and memory output

What extraction sees is the conversation as the agent experienced it: user and assistant text, tool calls, tool results, and assistant thinking. The `retainContent` and `toolFilter` settings decide what the ordinary Retain method sends to the bank; they do not apply here. Stripping thinking or tool calls does not save token usage. The `strip` fields are honored, as they remove actual noise that isn't related to the content and the model never saw. Keep tool calls and results as separate entries, and never copy call data onto results (that enrichment is Retain's insurance for filtered output). Thinking sits in the content but is never citable: the controller knows which labels point at thinking and refuses citations to them. Parsing never rewrites the session file. Because this content differs from what Retain parses, chunks are written by our own parsing into the extraction directory, not the shared parsed-session directory.

Copied history is excluded by the file-wide ownership cutoff: the `hindsight-ignore-prior` marker that session rotation writes (see [Session Rotation Marker](../reference.md#session-rotation-marker) and [Source ownership boundary](ingestion.md#source-ownership-boundary)). Everything before the last marker in physical file order is out of scope, across all branches. A malformed or unsupported payload blocks extraction rather than widening the range.

One chunk is one settled run's source range, from the initiating user message (or run start) to `agent_settled`. Its content is a list of content entries: one per user or assistant message, tool call, tool result, or thinking block. Token count never changes that: no minimum, no maximum, no splitting or merging. A large turn stays one chunk, and the request carries the larger conversation instead of reading the chunk. If the transport rejects the size, report it; do not change the boundaries.

Chunks follow the run as it looked at settle time (its new entry range, baseline to tip). The archive orders `chunks[]` by run and queue order, and each memory's `chunk_index` points at its own run's chunk. Shared ancestors are recorded only in the run that first covered them. Abandoned-branch runs keep their chunks; block invalidation handles bad ones. Branch interleaving never merges or splits chunks.

The model's context is larger than the run's extractable source: it includes the whole inherited conversation and any compaction. Only the current run's source range can produce new memories. Inherited history and recalled memories can inform interpretation, but they have already had memories extracted and should not be considered for new ones.

Memories use the normalized fields described in [Normalized memory records](#normalized-memory-records): `world`/`experience` types, granular context, separate entity and label strings, source references, possible-time bounds, and causal relations. References are stable `chunk_id`/`memory_id` pairs, never array positions or server IDs. A new memory can name any other memory in this session as its cause, often an earlier one but sometimes one the conversation mentions later. The controller resolves the model's evidence into validated `{chunk_id, content_index}` references. New memories import against their own run's chunk.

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

Each line carries the entry's label, kind, timestamp, and a brief bounded excerpt. Columns are fixed and space-separated: label, kind, timestamp, then the JSON-quoted excerpt as the last field. Kinds are `user`, `thinking`, `assistant`, `tool-call`, and `tool-result`. Excerpts are JSON-quoted and truncated; a long tool call truncates to its call name plus a bounded argument summary. The model matches entries by content and copies the label; it never counts positions.

**Time zones.** Every timestamp in the prompt is the message's instant rendered in the machine's **local time as ISO 8601 with its UTC offset** (`2026-06-01T23:58:00-04:00`). pi stores messages as ISO-8601 UTC; the rendering converts them so relative-date wording ("yesterday", "this morning", "tomorrow") resolves against the user's own calendar days — a 21:00 local message is stored as the next day in UTC, and resolving against that would mis-date the fact. The offset is always present, so the instant stays unambiguous, and the map's timestamps are exactly the shape temporal bounds are submitted in (validation requires the offset). That matters at import: Hindsight stores `occurred_*`/`mentioned_at` as `timestamp with time zone` and parses ISO strings with offsets, so an offset-bearing value is kept as an exact instant, while an offset-less value would be misread as the server's timezone. `unknown` stays `unknown` for undated content — never invent a time. The recorded instants are unchanged everywhere else: the stored chunk timestamps and the JSON fields keep the exact recorded values, never the rendered text or the extraction clock. There is no separate run timestamp: pi stamps every entry, so the map's own first line is the run's first moment and relative wording anchors to each line.

Relative wording anchors to its own line's timestamp: the two user messages above use different calendar days for "tomorrow". Thinking has its own kind and is never citable; validation refuses citations to it. Excerpts only locate existing source; they add no evidence. The map lives in the suffix only and never annotates the inherited prefix.

## Extraction contract

These rules cover the normalized records and the fields the controller owns. Both methods use them; the [historical extraction design](historical-extraction.md) links here.

### Normalized memory records

The controller stores normalized records like the example below (chunk IDs are abbreviated). Comments mark the optional fields:

```jsonc
{
  // controller: stable reference (local)
  "ref": {"chunk_id": "sha256:source-chunk", "memory_id": 1},
  // local: the clean memory; its content is folded into hindsight_text
  "what": "The user prefers lightweight local speech recognition models.",
  // derived, local: time text (see Temporal derivation; folded into hindsight_text)
  "when": "March 1, 2026 at 3:20pm",
  // optional, local: place (folded into hindsight_text); send `null` when unknown
  "where": null,
  // optional, local: why it matters - significance, emotions, motivations (folded into hindsight_text)
  "significance": "Guides speech-recognition tooling choices",
  // controller: assembled Hindsight fact line (sent as the fact text)
  "hindsight_text": "The user prefers lightweight local speech recognition models. | When: March 1, 2026 at 3:20pm | Guides speech-recognition tooling choices",
  // optional, local: concrete anchors (a URL, an absolute path, or `~/…`)
  "supporting_items": ["/notes/asr-comparison.md"],
  // world or experience
  "fact_type": "world",
  // local: interpretation context
  "context": "Discussion of local speech recognition",
  // local: citation coordinates into the chunk's content
  "source_refs": [{"chunk_id": "sha256:source-chunk", "content_index": 0}],
  // extractor: timing at the finest form the source supports
  // (see Temporal derivation); source of truth for the fields below
  "start": "2026-03-01T15:20:00-04:00",
  "end": "2026-03-01T15:20:00-04:00",
  // derived: equal bounds at the finest known point (Hindsight-style);
  // real bounds for a duration; the only bound fields Hindsight receives
  "occurred_start": "2026-03-01T15:20:00-04:00",
  "occurred_end": "2026-03-01T15:20:00-04:00",
  // derived, local-only: plausible window when the exact time is unknown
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
- `what`, `when`, `who`, `where`, `significance`: `what` is Hindsight's core-fact field and the extractor's clean memory; an in-world claim carries ` (fiction)` in `what` (with the work or setting in `context`) so the marker survives anywhere the memory body is shown. The optional `when`, `where`, and `significance` describe time, place (a physical location, or a file path where work happened), and why it matters (one short clause: the user's (`world`) or the assistant's (`experience`) own stated or plainly implied take; a third party's reason or feeling is `what` content). The fields stay local, but their content reaches Hindsight inside the assembled `hindsight_text`. The descriptive `when` never overrides the null-bound policy.
- `hindsight_text`: the controller assembles it in Hindsight's fact-line style (`what | When: ... | Where: ... | significance`, joined with ` | `, empty or `N/A` dropped), matching the retain pipeline's assembler (not `ExtractedFact.build_fact_text`, which drops `When:`). **Intentional divergence from Hindsight:** the assembled line never emits `Involving:` — the `who` dimension is dropped (in real banks it degenerates to names already in `what`); the fact text itself names the involved parties. The `When:` segment carries the `when` text when set, otherwise the known statement or event date; it is dropped only when no date is known. The last segment is significance: Hindsight describes it as context and significance if important ("N/A" if obvious) and as "why it matters" with emotional, contextual, and motivational details. It is a reason, a mood, or a reflection, not necessarily a cause. The model never writes the pipes. The transfer fact carries `hindsight_text`, while `what`, `when`, `where`, and `significance` stay local, so the presentation format can be dropped when leaving Hindsight. Hindsight's transfer schema has no `where` field, so a stated location reaches it only through the `Where:` segment.
- `supporting_items`: optional concrete anchors: a URL (with a scheme, e.g. `https://…`, `file://…`), an absolute path (starts with `/`), or a home-relative path (starts with `~/`), such as the file a tool call wrote. The anchor need not appear in the cited source, so there is no provenance check (an invented absolute path is accepted). Bare relative paths are not anchors and are rejected. Anchors describe source-time reality and can go stale; they are hints, not current-state claims. They stay out of the transfer fact and `hindsight_text`, and are kept in checkpoints and review.
- `fact_type`: `world` or `experience`. Hindsight builds observations from them during consolidation. The record is the asserted proposition in plain fact form — a self-report is a fact about its subject, never a report-of-speech ("the user said ..."), and the source's own framing and time verbs stay ("started working at" is an event; "works at" is an ongoing state). It is never the generalized state consolidation derives ("Susan works at SomeCorp") — the extractor does not pre-consolidate. Finer classification is what labels are for.
- `context`: the extractor's own short interpretation, informed by the session context and source. Keep caveats like quotation or fiction boundaries, but do not paste the whole session context into each memory. The controller neither appends the session's full context (session name + extra context) nor rewrites a reused memory's context when metadata changes. It is sent as the transfer fact's `context` and becomes the memory's context in Hindsight (whose own default there is the retain/document context, copied onto every fact).
- `source_refs`: cite content entries by index inside the memory's own chunk. The controller labels every content entry, so the model never counts positions. One memory can cite several entries or chunks; that is richer than Hindsight's single fact-to-chunk link. These fields stay local.
- `start`/`end`, `when`, `occurred_start`/`occurred_end`, `possible_earliest`/`possible_latest`: the extractor supplies the timing as `start`/`end` at the finest form the source supports, and the controller derives `when` and the bounds from the pair (see [Temporal derivation](#temporal-derivation)). The derived `when`/`possible_*` stay local, and only `occurred_*` transfers to Hindsight, where it plays the roles Hindsight's own guidance names: equal bounds at the finest known point for a concluded occurrence, real bounds for a genuine duration, a start-only bound for an ongoing state, and `null` for a standing state or timing coarser than a day (Hindsight cannot tell uncertain timing from duration, anchors temporal links at the start, and can widen bounds — with null bounds the anchor falls back to `mentioned_at`).
- `entities`: plain names (`string[]`): `user`, people, products, projects. No entity IDs or role objects. Roles and aliases belong in `context`.
- `labels`: optional canonical label names, validated against the bank's label vocabulary (see [Entity labels](#entity-labels)). The archive merges validated label names and ordinary `entities` names into the transfer fact's `entities`, because Hindsight resolves names from that array.
- `causal_relations`: optional. Each entry is `{"target_memory_ref":{"chunk_id":"...","memory_id":1}}`: the containing memory is the effect and the target is its cause. No relation type locally; the transfer mapping adds it. The model copies the target's stable ref as the memory tools return it; it never invents chunk IDs, and the controller resolves and validates the link. The target can be any memory in the session, including from earlier runs and including one the conversation mentions later than its effect. Require evidence of causality (not just chronology), validate targets and the whole graph's acyclicity, and reject self-links, missing targets, cross-session targets, and cycles. When a cause is removed, resolve the affected links explicitly; never silently repoint them.

Other rules:

- `chunk_index`, tags, and observation scopes are added when the archive is built. Tags come from the normal ingestion tag assembly (configured, automatic, and session-user tags, plus the base routing set on every fact). The model cannot set these fields (other than indirectly by setting entity labels that create tags). Tag edits therefore show up on old and new facts at the next import, and obsolete tags are dropped rather than merged.
- Forced associations from `config.entities` still apply: the archive merges each configured `text` name into every fact's entities (including reused memories), deduplicated case-insensitively and keeping the first spelling. Use the current configured set. The extractor does not judge these names. In Hindsight v0.10.1 caller `type` changes nothing, so plain strings preserve observed behavior.
- `mentioned_at` is the timestamp of the latest cited message: the point where the whole fact became known. This avoids Hindsight's synthetic per-chunk seeding ([issue #2550](https://github.com/vectorize-io/hindsight/issues/2550)). Consolidation does not currently explicitly prefer the later `mentioned_at` in conflicts, but a user's observation mission can instruct the model to prefer later `mentioned_at` for conflicting information.
- At import, the controller orders all finalized memories deterministically and emits `{"relation_type":"caused_by","target_fact_index":<index>}` with zero-based `facts[]` positions for causal targets. Never use a memory ID or chunk index as a fact index. The ready-node scan in that sort is quadratic: profile first at large scale, since sessions are expected to hold hundreds of memories today and a future infinite-session mode could change that.
- Hindsight receives only the assembled `hindsight_text`, `context`, `chunk_index`, merged `entities` names (including labels and forced associations), `tags`, `occurred_start`/`occurred_end`, `observation_scopes`, and causal target indices. Everything else stays local. For `what`, `when`, `where`, and `significance` the content still reaches Hindsight inside `hindsight_text`. For `ref`, `source_refs`, `supporting_items`, `possible_earliest`, `possible_latest`, and `labels` as a separate field, nothing is sent at all.
- Fact metadata is omitted from import. Source references stay in local records, checkpoints, and review.

### Temporal derivation

The extractor never writes ISO bounds. It gives each record's timing as two values, `start` and `end`, each at the finest form the source supports: an exact timestamp with minutes (`2026-04-04T15:20:41`; unknown seconds are `0` — there is no second- or minute-level window, a value with minutes is a point), an hour (`2026-04-04T15`), a day (`2026-04-04`), a month (`2026-04`), a year (`2026`), any of those under an "X of" qualifier (`"evening of 2026-04-04"`), free text (`"in my childhood"`), or `null` (unknown, or an unknown/ongoing end). Values are the user's local wall-clock time (the machine's local zone, exactly as the source map renders its timestamps); any offset written in a value is ignored, and a source time stated in another zone is converted to local before it is written. The controller derives `when`, `occurred_*`, and `possible_*` from the pair and the cited message timestamps. Per side:

| value form | `occurred_(start|end)` | `possible_(earliest|latest)` |
|---|---|---|
| exact timestamp `T` | `T` | `null` |
| hour `H` | `H:00:00` (hour anchor) | start side `H:00:00`, end side `H:59:59` |
| day `D` | `D 00:00:00` (day anchor) | start side `D 00:00:00`, end side `D 23:59:59` |
| month `M` / year `Y` | `null` | period start / period end |
| "X of …" | as its date-ish part | as its date-ish part |
| free text / `null` | `null` | `null` |
| any non-null `possible_latest` | — | `min(above, the latest cited message's timestamp)` — always the minimum, a no-op for past dates |

A value whose seconds are unknown (absent or `00`) that matches a cited message timestamp to the minute takes that message's seconds — the fact's time is the message time. Real seconds and qualified values are never rewritten. Every derived timestamp carries the user's local UTC offset at the boundary's own date (DST-correct) — the values never carry one. Midnight is a day anchor and `:00` an hour anchor, never an observed clock time. Any words-only qualifier prefix ("evening of", "circa", "the first week of") is kept in `when` and **intentionally ignored** for derivation — we never guess what it means: the window is the named unit's full extent, so "evening of June 10" is the whole day and "around 3pm" is the 15:00 hour. A prefix carrying its own date content ("May 3 to") is not a qualifier, and such a value stays free text. The fields cannot contradict by construction: an exact side sets no possible bound, a month/year side sets no occurred bound, a text/`null` side sets nothing.

`when` derives from the same pair: each side in its natural form ("April 4, 2026", "April 2026", "2014", "April 4, 2026 at 3pm"), qualifier text preserved ("evening of April 4, 2026"). Sides naming one occurrence read as the point itself — equal values, or the same instant written in different forms (the coarser wording wins) — and sides within one calendar day state the date once and range the clocks ("April 4, 2026, 3:20pm to 6:00pm", "April 4, 2026, until 9:14:48pm"). One side reads "from X" (open end) or "to Y" (open start); differing sides in different periods read "from X to Y". Free text is kept as written; nothing known leaves `when` `null`.

Storage: the record keeps `start`/`end` as the source of truth and the derived fields alongside, so a correction just re-derives. Only `occurred_*` transfers to Hindsight; `possible_*`, `start`, and `end` stay local (transfer v1 cannot import `possible_*`). Imported records keep their existing fields untouched.

Worked cases:

- `start` = `end` = `2026-04-04` → `occurred_start`/`occurred_end` = `2026-04-04T00:00:00-04:00`, `possible_earliest`/`possible_latest` = the day range, `when`: "April 4, 2026".
- `start` = `2026-04-04`, `end` = `2026-04-04T21:14:48-04:00` (the message's exact time) → `occurred_start` = `2026-04-04T00:00:00-04:00`, `occurred_end` = `2026-04-04T21:14:48-04:00`, `possible_earliest` = `2026-04-04T00:00:00-04:00`, `possible_latest` = `null`.
- `start` = `2026`, `end` = `null` → `occurred_*` `null`, `possible_earliest` = `2026-01-01T00:00:00-05:00`, `possible_latest` = `null`, `when`: "from 2026".
- `start` = `end` = `"evening of 2026-04-04"` → day anchors and the day range as above, `when`: "evening of April 4, 2026".
- `start` = `"in my childhood"`, `end` = `null` → everything `null`, `when`: "in my childhood".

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

Import uses transfer schema v1 with a stable session document ID and `document_conflict=replace`. The archive carries the full cleaned source snapshot as `original_text`, the chunks as `chunks[].chunk_text`, and the memories as `facts`: each fact is the assembled `hindsight_text` with its `chunk_index`. The original `what` and the richer `source_refs` stay local, because transfer v1 has no per-message citation field. This is a whole-document replacement: extraction is incremental locally, but every import sends the complete current document.

What we must do on our side is small:

- Set `observation_scopes` to the same value on every fact; per-memory grouping needs no per-fact values. Scope tags may be globs (`[["topic:*"]]`), and Hindsight expands them per memory against the tags it carries — so the entity labels we merge into tags at archive time assign observation scopes automatically. Literal per-fact differences stay unreliable: consolidation has honored only the first memory's scope per tag group.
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

The extractor continues the frozen foreground context (model, system, messages, request settings), so the request keeps one stable prefix and the provider can reuse its cache. Capture the finalized request as that prefix and fall back to rebuilding it from the session when capture yields nothing.

The prepared-body capture is retained only while its block can still need an exact replay: a block keeps it while queued, failed, or owed a redo, and a committed block keeps it through a two-block grace window, so the newest blocks and a replay right after coverage stay exact. Older committed blocks are never redone, so their captures expire silently — expiry deletes only the file and writes nothing. A later replay reads a missing capture as an expected absence and reconstructs quietly; a malformed or unreadable capture is a real fault and warns before the same fallback.

When one run cannot fit as a single request — the prefix plus the suffix exceeds the extraction model's context window — the provider's error is surfaced as-is and the run waits. Nothing compacts, trims, or splits the extraction request automatically. `/hindsight extract-retry --shortened` is the explicit recovery: after a confirmation naming the costs, it keeps the head (system prompt, tool declarations, session context) and the run's own source in full, plus whole prior runs newest-first while they fit `shortenedPrefixFraction` (default 0.3) of the model's context window, and drops everything older. The costs are a guaranteed cache miss at full input price and interpretations that can no longer use the dropped context. The block records the shortened mode as provenance and `extract-status` shows it. The warning names the real remedy: compact earlier. Do not change the foreground's tools, and do not load extensions, skills, prompt templates, or extra context files.

The extractor runs as a bounded direct-request tool loop, not as a normal agent continuation. The original tool declarations stay inert for prefix compatibility, and the memory-tool declarations are appended after them. If the provider cannot accept appended declarations, or the request shape is unsupported, fail the request with a clear diagnostic instead of sending a degraded request.

Only the local Hindsight memory dispatcher executes calls; the `codemode` executor ([Extraction scripts](#extraction-scripts)) is the one additional entry point and itself reaches nothing but that dispatcher. Prompt the model to use only these; every other tool call fails.

Cache caveats:

- Cache reuse depends on the provider, not on the preserved prefix alone. The extractor can get zero cache hits and pay full uncached input, especially after a cold start. Report cache reads and uncached input separately, and never assume savings.
- Some providers need a cache-affinity hint: the conversation id captured from the main request is replayed on auxiliary requests for the same provider, model, and session. For NeuralWatt that hint is the `X-NW-Conversation-ID` request header. The capture keeps a reference to the shared header map only between the header and payload hooks so a later handler's injection is visible; the map is never cloned, spread, or serialized, and only the allowlisted key is ever read, so credential headers and their getters are never touched. The observed value is persisted beside the block (`routing.json`) at settlement, so it survives reloads and prepared-sidecar expiry; replay looks in RAM, then the block's routing record, then the prepared sidecar. Neither the header dict nor the value ever reaches descriptors, logs, `attempt.md`, `usage.json`, or the UI.
- Providers can re-serialize tool and system changes into the earlier wire prefix, so old declarations guarantee nothing. `tool_choice: none` cannot be the starting policy because the memory tools must be usable.
- Cache misses are diagnosed per request: `attempt.md` gets a `## Cache debug` section with one compact line per provider request, and `usage.json` carries the same fields per request in `cacheDebug` — the prefix mode, whether the header was ever observed for the run (`routing_observed`), routing-header presence and replay source (`ram`/`disk`/`sidecar`/`none`), the silent gates as booleans only (capture-time `headers_hook`/`header_at_hook`/`header_at_pairing`/`model_at_hook`/`session_at_hook`/`paired` and replay-time `session_match`/`model_match`; `n/a` where a cold process observed nothing), `prompt_cache_key`/session-id presence, the sha256 of the outgoing item array plus the body's byte length, and the provider usage with a reported flag. `header_at_hook` means our own `before_provider_headers` handler saw the header; `header_at_pairing` means the final assembled map carried it at the payload stage, so a value injected by a later handler reports `header_at_hook=no · header_at_pairing=yes`. Never prompt text, header values, or the conversation id. The record cannot tell an absent cache count from a real zero: the SDK defaults every usage field to `0` and maps a missing `prompt_tokens_details.cached_tokens` to `0`, so a reported `cacheRead: 0` also covers a provider that sent no usage at all (`reported` only says the SDK produced a usage object).

### Routing capture boundary

The capture observes the `before_provider_headers` dispatch and reads the final shared map at the payload stage, so every header handler that ran in that dispatch is reflected. It does not follow the headers past that point: the provider client later copies and merges them into a new object before the wire, so additions made to that copy, and header injection done by a custom provider after `onPayload`, are **not** observable here and are explicitly unsupported rather than claimed as captured.

Prepared capture assumes it owns the outgoing request hook. When a third-party extension wraps the same provider hook, the wrapper is opaque and cannot be unwrapped, so warm-request and main-body attribution can be wrong; the supported setup is pi's SDK without foreign request-hook wrappers.

The capture is also not request-correlated. The public hooks carry no request identity, so with concurrent interleaved header and payload stages an observation can be lost or attributed to the wrong request. A request identity would be required to make it exact; until then, the last headered observation in a turn wins.

References: [OpenAI prompt caching](https://platform.openai.com/docs/guides/prompt-caching), [vLLM prefix caching](https://docs.vllm.ai/en/latest/features/automatic_prefix_caching.html), [vLLM tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html).

### Prior-memory tools

The extractor can work with the memories it stored earlier: read them, fix them, remove them, and link causes across runs. It decides per request whether it needs these tools; earlier memories are not dumped into every request. The conversation already shows what changed, and the tools find the stored records, including after compaction, without extra auto-recall.

The scope is this session's committed `main-agent-live` memories plus the current staged changes. No bank-wide lookup or editing, and no merging with other methods' output. Tools read the state committed when its run started (not the foreground's newer work) and see the current staged changes, so later runs see accepted corrections.

Tool names and schemas are implementation details:

- `hindsight_find_memories({order?, from_run?, window?, cursor?})`: list the session's memories, scoped to finding a record to edit or correct. No text query for now: listing by recency and run covers the in-run needs, and history-hunting for duplicates is out of scope — a fact stated again later is new evidence and must be recorded.
  - `order`: sort direction. `"recent"` (default) sorts by the source turn that last created or changed the record, newest first. Not completion time, not the event date. `"oldest"` is the same key reversed.
  - `from_run`: limit results to committed runs. A negative integer walks back turn by turn: `-1` is the previous successful run (identical to `"last"`), `-2` the one before it, and so on. `0` and positive offsets are rejected because the current run is still being extracted. A run id selects that specific run instead. Run ids are not guessable: the model only knows them because we supplied one, in this tool's results or in the extraction suffix. A run with no changes returns an empty list and never falls back to older runs, and an offset past the oldest committed run returns an empty list with `run_id: null`.
  - `window`: boolean, default `false`, and accepted only with a negative `from_run`. `false` returns just that run's memories; `true` returns that run through `-1` (the last N runs) as one combined result, so the last few runs' records can be reviewed in a single call. The selected ordering still applies across the combined set. `window: true` with `"last"`, a run id, or no `from_run` is rejected.
  - `cursor`: pagination token from a previous response; pass it back to get the next page. Results are a bounded page of `{ref, summary}` entries.
- `hindsight_read_memories({refs})`: fetch exact records.
  - `refs`: array of `{chunk_id, memory_id}` references, as returned by find or upsert.
  - Returns each record in full: `what`, `hindsight_text`, `when`/`where`/`significance`, `context`, `entities`, `labels`, `source_refs`, occurred and possible bounds, and causal targets. Cited source excerpts come on request as reference context only.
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

There is no question-recording tool. Unresolvable details become the less-specific grounded version of the memory, never a question: the next turn arbitrates, and anything absent from the session is not evidence.

Fixing history never edits the conversation and never deletes saved work. Old run and checkpoint artifacts stay for recovery and debugging, but removed or superseded text is not carried forward as an active fact. The corrected record cites its real evidence. Its ref keeps the birth chunk and ID, while the transfer fact's `chunk_index` points at the latest cited chunk and `mentioned_at` uses the latest cited timestamp.

New memories can cite other memories as causes, across runs; mention order is not causal order, so the conversation may name a cause later than its effect. Causal refs are chunk-scoped and validated (see [Validation](#validation)); removing a cause resolves its links explicitly.

Stage creates, updates, removals, and links together. Commit only a complete validated result with its extracted range, and drop uncommitted work on failure. Retries never apply an edit twice. Publishing is always the full document import; the tools never touch the server.

### Extraction scripts

`codemode` is a second route to the same five handlers, for batching several operations in one response. The extraction prompt does not teach this route (user decision): the model either knows `codemode` from the captured conversation or will not try it, the appended policy only allows direct named memory-tool calls, and the executor's own errors carry the TypeScript and unknown-helper boundaries. Its envelope is `{ "code": string, "strings"?: Record<string, string> }`, plain JavaScript only: TypeScript, module syntax, and decorators fail inside the sandbox (it has no loader, so there is nothing to import), while quoted module-like prose in memory data is ordinary data. Failures are classified by phase, never by error name or printed text: only a preflight rejection may say the script did not run, and a failure inside the sandbox is reported as a runtime failure that keeps any operations completed before it. `strings` is injected as a one-line frozen `const strings = Object.freeze(JSON.parse(...))` prologue, so quote-heavy or `${...}`-bearing text reaches the script byte-exact, a `__proto__` key stays an own property, a guest's own `strings` cannot collide with it, and its bytes count against the caps below.

The script's only capability is this attempt's memory domain: `tools.*` and `ALL_TOOLS` list exactly the five memory tools, and Pi's discovery globals see only those. The real domain validators decide every call; the sandbox's rendered declarations are documentation. There is no registry, no `read`/`bash`, no memory index, no `models.*`, no `image()`, no network, no `codemode` (so no nested scripts), and no persistence: `store()`/`load()` start empty and `storeWrites` are dropped. The attempt-local capability is the authorization — a handler without it denies the call, foreground paths included.

Scripts share the direct route's state and rules. The attempt audit records every operation the domain actually executed, so a `catch`ed script error cannot hide a real failure, and script output is never authority. Each mutating operation also records the refs and bounded counts its handler really returned in an independent bounded mutation-evidence store, and the outer result summarizes them from that store: a script that upserts successfully and then errors still discloses the staged refs, and read/rejection rows rolling through the audit cannot evict them. The response-scoped failure ledger spans both routes and both rejection layers: a failed mutation, an unknown tool, or a cap rejection of a mutating call blocks a later finalize in the same response, whether the script caught it or not, and the next response clears it. Read-only rejections stay exempt. Only a real successful finalizer locks the ledger, once; later mutations reject, and a script that errors after finalization has that error reported separately instead of failing accepted memory work. The provider sees exactly one tool result for the outer `codemode` call; nested calls stay in the audit.

Caps: a 60 s wall-clock deadline per script, including its nested calls; Pi's own 256 MiB sandbox heap and arrival-order worker admission queue reused as-is. The loader imports its own fixed module instance, so an extraction script and a foreground codemode script have independent admission queues; each instance is bounded by `PI_CODEMODE_MAX_WORKERS`, so the process-wide worst case is twice that bound while both routes run. Also 64 attempted memory calls per script (executed or bridge-rejected), 256 KiB per call's serialized arguments, and 1 MiB per script; exhausting the call or total-byte budget aborts the sandbox so a script cannot keep catching rejections. Plus 256 KiB of `strings`; and 10,000 characters of rendered output. A script's `// @options:` line may only narrow the timeout and how much of its own output is rendered. Spill output has a strict zero-writes guarantee: the host's output-truncation threshold is raised above anything the sandbox can produce, so it never writes a spill temp file. Images are a separate, accepted boundary (user decision): `image()` is shadowed so accidental image use fails before the host saves anything, while a deliberate `globalThis.image` escape reaches the host's non-writable global and can make the wrapper save one or more distinct image temp files (one per distinct image item). No cleanup is attempted for those image files because no result path is provably host-generated. Model-printed text can never authorize a deletion — none is removed. Both routes reach Pi's packaged codemode executor through one loader; a Pi without that module, an unreadable or corrupt selected `package.json`, or a version outside the audited `>=1.4.0 <1.6.0` minors (1.4.0 and 1.5.2) fails the block loudly instead of guessing from the imported API or falling back to a private pipeline.

## Live UI and statistics

At `agent_settled`, reserve a model-invisible anchor entry beside the last agent message, before anything else. Background work starts without waiting for the model. Later updates (pending, running, completed, failed) append under the same identity: only the first entry renders, through a component that reads the latest record, so there are no duplicate blocks.

Show extracted memories and any corrections or removals in a themed expandable block, with diagnostics above a five-line preview. Sanitize terminal controls in all model text, errors, and metadata. Anchor and latest-record mappings rehydrate on startup, resume, tree navigation, and compaction, and an old pending record never overwrites a newer completion. Extraction output survives branch navigation. A late result never appends to a different session.


`/hindsight extract-status` reports the local queue and failed work, attempts per run and for the whole session, and cumulative token counts (input, output, cache read/write), generation duration, and estimated SDK cost. Per-request rows live in `attempt.md`/`review.md`, never in the chat report. A `Coverage:` line names any earlier turns that are neither extracted or queued — listing up to five as `entry id · local time · role · excerpt` with a count for the rest — and points at `/hindsight extract-backfill`, so the status and the session-start warning can never disagree (they read the same coverage accounting). Each tool-loop request and retry counts once. Attempts copied in through session rotation or another import do not count; they belong to the work that already counted them. It never makes network calls just to show numbers.

Every unit of LLM work gets a row in `usage.json` and the `review.md` table: each run (a settled run for live, a source turn for historical) and each compaction event, per attempt, with tokens, cost, duration, and start/end timestamps. Totals cover request time and wall time. Historical output shows the same table plus its configured extractor model. Show total input (uncached input plus cache reads and writes), cached input (already inside total input), output tokens, the actual provider and model used, and estimated USD per run and combined. Keep separate rows per model when a model changes, and keep any served-model ID next to the frozen request model. Failed attempts count once; copied/imported records add no usage; foreground costs stay out.

A reservation that never started is attempt `0`; the first started attempt is `1`; retries increment. Reservations claim nothing and stop counting as pending once a real attempt replaces them. With no calls, report "no provider calls recorded".

Cache hit/miss percentages are shown only against a comparable reusable main-request baseline; otherwise report cache reads and mark reuse unknown. Missing usage or cost is unknown, never zero. Memory-text size estimates are not billed usage, and SDK cost estimates are not guaranteed billed costs.

## Command surface

| Command | Purpose | Network |
|---|---|---|
| `/hindsight extraction-method [method]` | Report (no args) or deliberately switch the session's method | no |
| `/hindsight extract-status` | Local queue, failed-work, usage, and timing diagnostics | no |
| `/hindsight extract-backfill` | Queue the session's eligible uncovered history as one backfill block (opt-in recovery for pre-activation turns) | yes |
| `/hindsight extract-retry [--shortened]` | Retry all failed runs, oldest first; `--shortened` drops the older prefix context after a confirmation | yes |
| `/hindsight extract-pause` / `extract-resume` | Pause starting new extraction requests (the in-flight request finishes at its boundary; queued and failed work is preserved) and resume in source order. The pause survives reloads; an explicit `extract-redo`/`extract-step` still runs while paused | no |
| `/hindsight extract-redo` / `extract-step` | Run exactly one block per command — the shared handler behind both names. With a target (block id, or the `#N` shown on the UI block) both do the same work: a block holding committed memories is rerolled and replaced, an unextracted run is extracted once. The defaults differ: `extract-redo` takes the newest extracted block, `extract-step` the oldest unextracted run (the rest stays queued and paused). Both refuse a block that has earlier unextracted runs — extraction stays in source order — and run even while extraction is paused | yes |
| `/hindsight extract-invalidate-after` | Anchor-forward bulk invalidation after `/tree`-back | no |
| `/hindsight flush`, `flush-pending` | Existing ingestion commands; gate imports as described above | yes |

All network commands belong in `OPERATIONAL_SUBCOMMANDS`. A flush with queued memory extraction work skips the import until the queue is empty. Pause is controlled only by the `extraction-pause` setting and the two commands above.

Live extraction records no questions, so a live flush has nothing question-related to resolve before importing. The `questions.json` answer/dismiss/acknowledge flow belongs to the historical method, which reuses the same artifact and review section; see the [review questions plan](review-questions.md).

## Ownership and branches

`active/.claim.json` is a single-writer marker on extraction work for one source session: whichever Pi process holds it owns the queue, artifacts, and import for that session. It guards against a second extraction starting alongside the first, nothing else. If another process holds the claim, warn and do not start a second extraction; keep the queued work and markers.

`/tree` stays within one session file, while `/clone` and `/fork` create new ones. Opening the same file in two processes is still unsafe, and the claim cannot fix that. All branches share one queue, claim, memory namespace, and document ID, and never publish separately.

Memories and extracted ranges from all branches are kept. Navigating to an earlier entry does not remove output and does not un-extract anything, and it never cancels or re-targets extraction: queued and running extractions finish against their frozen ranges. Each new run joins the shared queue with its own frozen context and range. Lookup includes accepted records from other branches. That one run happened to sit next to another in the file does not mean they are one conversation, and it does not mean one caused the other.

Record each run's source range as start and end entry IDs, not as a single "done up to here" cursor. A cursor alone would mark shared earlier entries as extracted again whenever a branch navigates back over them, and tree navigation would make them eligible a second time. The stored boundaries make each entry eligible exactly once. The claim protects shared extraction work only; it does not track branches or make concurrent writers safe.

### Session poisoning recovery

A poisoned session (a hallucination the model keeps building on) can produce bad memories: the live extractor inherits the context, so runs near the poisoning can commit memories about the hallucination instead of the world. The extractor cannot detect this reliably, so the user drives recovery. Historical extraction has the same blind spot: it reads the poisoning as source and may not flag it either. Attribution and caveats keep it from spreading, but a user correction is still the trigger.

1. Recover the conversation first: compact or `/tree` back to before the hallucination, so later runs use clean context.
2. Invalidate the memory blocks on the just-abandoned branch with `/hindsight extract-invalidate-after`. The current position after `/tree`-back is the boundary: every block on the abandoned lineage after it is invalidated, with a confirm list first. The blocks stay visible (marked INVALIDATED in the UI and in `review.md` and checkpoints) but leave every future archive. Invalidation is a soft, reversible mark and deletes nothing. Causal links to or from an invalidated memory are resolved explicitly, never silently repointed. The affected ranges stay extracted and are not re-extracted from the poisoned context.
   Invalidation is bookkeeping on an already committed result, never a failure state: it does not change the block's queue status, so an invalidated block keeps `complete` and gates neither the import nor later extraction on the branch. A run that is `failed`/`blocked` still gates both; invalidating it does not launder the failure.
3. Re-record from clean source. If the event is worth remembering, revisit it in a clean context (a new branch, after compaction, or another session), and extraction treats it as ordinary new source.

Invalidation takes effect at the next hindsight import; purging already-imported memories costs a full replace. Evidence-backed correction and removal stay available for finer cases, and `/hindsight extract-status` shows invalidated counts.

## Artifacts

Selection is stored as `extractionMethod` in the session's append-only `hindsight-meta`. Extraction state lives under `extractions/<session-id>/`, with a shared `active/.claim.json` and `retired-claims/`. The live subtree's `extraction_id` is the lifetime id of that session's live-extraction state: it is minted when the state is created and stamped on `state.json`, the queue index, prepared-snapshot descriptors, and committed snapshots (snake_case), and on the claim file and the `usage.json` report (`extractionId`); `extract-status` shows it as the `Extraction:` line. Switching methods suspends the old method's publishing without deleting its work. Dispatch, markers, metadata refresh, and recovery follow the [ingestion compatibility rules](#ingestion-compatibility).

Storage is incremental: no run directories and no prior-run snapshots. Each settled run is extracted once, with retry only on failure. `/hindsight extract-redo` rerolls one block at a time (the newest by default) and `/hindsight extract-step` extracts a queued run one at a time: a fresh attempt over the same range and frozen prefix, with the extraction suffix rebuilt from the current prompt and bank inputs so prompt and label fixes take effect. The superseded attempt stays in artifacts, marked superseded and excluded from output and imports, and the block updates in place with the attempt number shown. Older blocks are never redone: correct or invalidate memories, or use the historical method. A future extension could reroll several or all blocks, but only with the same frozen model and at full cost, since delayed reruns lose cache affinity. The UI block is the human view; this directory is the durable store. Manifest errors hold unresolved blockers; warnings and recovered failures stay in the log:

```text
extractions/<session-id>/
  active/.claim.json
  retired-claims/<claim-id>/.claim.json
  display-records/            # durable copies of the UI block records (rehydration)
  live/                       # or historical/ — one subtree per method
    state.json
    extraction.log
    usage.json
    review.md
    questions.json
    pending/<block-id>.json
    fork-baseline.json
    import.zip
    blocks/
      <block-id>/
        descriptor.json
        chunk.json
        extraction-task.json
        extractor-output.json
        memories.json
        routing.json
        prepared-body.json
        attempts/<attempt>/
          attempt.json
          output.json
          attempt.md
          failure.json
```

Both live and historical extraction methods share the root and claim and write separate method subtrees; a switch preserves the old subtree. The historical subtree also holds its extractor session JSONL. The `blocks/` folder names sort chronologically (local creation time plus a unique suffix, matching wall-clock time; the exact instant stays in the JSON fields as ISO-8601 UTC), and SHA-256 hashes identify content. `active/.claim.json` records the owner's claim ID, PID, hostname, and start time. Graceful release removes it; an ungraceful exit leaves it behind, and `retired-claims/` holds those stale claims once they are confirmed dead. Recovery takes the work back from the stale claim, it does not revive one.

### Session files

- `state.json`: atomic record of what is extracted: `method: main-agent-live`, extracted source boundaries, the full active memories array, cleared pending markers, errors, and the archive/operation receipt. Queued or reserved runs are not extracted ranges.
- `extraction.log`: human-readable diagnostics (not recovery state).
- `usage.json`: per-run and per-model token and estimated-cost breakdown with totals. Its per-request rows are durable accounting, persisted as each request completes, so a failed attempt can have rows without any `output.json`; only its totals are derived from those rows. Each request keeps its `cacheDebug` wire facts (prefix mode, routing-header observation/presence/source, cache-key and session-id flags, item-array sha256, body bytes) for prompt-cache diagnosis.
- `review.md`: the full ordered review of every memory and its source, with coverage and import status, the usage table, and an `Open questions` section. It lists all memories, not only the ones that need attention.
- `questions.json`: machine-readable open questions (source refs, what could not be resolved, what was recorded instead, suggested resolutions, status). Live extraction records none (the next turn arbitrates); the file and its shape stay for the historical method.
- `pending/<block-id>.json`: settled blocks preserved while extraction ownership is held (for example by an import), awaiting enqueue at the next scheduling pass — one file per waiting block. A stash writes only that block's file, so two processes on the same session file (two `pi --continue` terminals) interleaving a stash and a drain cannot lose a preserved run the way a shared read-modify-rename list could. Draining enqueues a file's block and then deletes that file, so the file's existence is the pending marker; a re-stash replaces that block's file with the newest snapshot. Files can embed the full prepared provider body, so they stay in the private live root and are never exported or displayed. A missing `pending/` directory means no preserved work; a pending path that exists but cannot be listed or read (including a `pending` that is a file) fails closed, and an unreadable or corrupt block file is reported and kept (never deleted, never read as absent) where it stands in the drain order: the drain enqueues the files before it and stops there, so nothing stashed later can jump a block that is still awaiting repair. A pre-directory `pending-queue.json` list is migrated once into this directory, in list order, the first time pending work is read; the list is deleted only after every valid entry is durable, a partial migration resumes by skipping the ids already written, and an entry never replaces a file that already exists (a newer stash of that block wins). Because the migration runs from reads, a read may upgrade legacy storage in place (owned setup lane semantics), so "read-only" callers still perform the one-time migration.
- `fork-baseline.json`: a forked session's copy boundary — the id of the last entry copied from its parent (null when the fork copied nothing) — written once at fork time and restored on reload/resume, so copied history cannot become this fork's source. Ownership is decided by the boundary entry's position in the physical session file (everything at or before it is copied), never by the active branch or entry timestamps, so tree navigation cannot widen it. The stored record is the only source of truth: a record that is unreadable or corrupt, a fork with no record, and a recorded id that is gone from a rebuilt file all stay blocked (logged as an error, warned once) instead of being inferred from timestamps or claimed as this session's history, and the writer never replaces a record it cannot read.
- `import.zip`: the complete replacement archive, assembled from committed runs at import time.
- `display-records/`: a durable cache of the UI blocks — one display record per block with the exact text, status, and stats shown in the session. The block is the human view; this cache repaints it after a reload or a new process.
- `blocks/<block-id>/attempts/<attempt>/`: one directory per extraction attempt, never overwritten. `attempt.json` is an immutable *start* marker — its existence records that the attempt began and its `started_at` when; a restarted process adopts it instead of inventing a start. It carries no status: live status lives in `state.json`. `output.json` is the immutable result of that attempt (the block's `committed` record names which attempt is the committed one), `attempt.md` the human-readable attempt transcript (with its `## Stats` section), and `failure.json` the immutable failure record.

Immutable chunk source can be linked with hash validation and no link chains; memory artifacts stay independent of older editable files. The extractor creates no Pi session file. All saved extraction work survives retention disable, method switches, and failures.

For the planned non-live method for old sessions, see the [historical extraction design](historical-extraction.md).

### Per-run files

Each run's extraction gets one `blocks/<block-id>/` folder:

- `descriptor.json`: the frozen block descriptor — the block's identity: source session id and file, entry boundaries and native entry ids, cwd and bank id, the request metadata (model, provider, api, and the opaque request state), and the source chunk reference. Written when the block is queued; recovery validates it against the recovered source session before touching the work.
- `chunk.json`: the filtered run's source range, SHA-256 identity, and entry IDs and timestamps. The positional `source_units` map is not persisted; the stored entry ids and timestamps are the provenance. Completed ranges stay sealed.
- `extraction-task.json`: the appended extraction instructions, time information, model and request settings, and citation mapping. Its boundaries are frozen, but `updateLiveExtractionTask` rewrites the attempt-specific `instructions`/`prompt` fields — a redo rebuilds them from the current prompt and bank inputs. With the original session this reconstructs the input; it is not another copy of the conversation. Save it before treating queued work as durable.
- `extractor-output.json`: the normalized extraction output plus usage and cache diagnostics (not the raw provider response). The extraction model's thinking is kept verbatim per request — never discarded or truncated. Memory-tool requests and results, including rejected calls, stay for debugging; only validated committed changes become importable.
- `attempt.md`: a human-readable transcript of the attempt. It opens with an `## Extraction task` section (the frozen instructions, and the `### Reprompt` when one was recorded) so what was asked is visible before what the model produced — then thinking, tool calls with full arguments, tool results, and the resulting records with their source refs. A `## Stats` section mirrors the UI block's own lines: requests/tool calls, total time, mean ttft, decode rate, and the token/context/cost accounting. A `## Cache debug` section gives one compact line per provider request (prefix mode, routing-header observation/replay source `ram`/`disk`/`sidecar`/`none`, the capture-time and replay-time routing gates as booleans, cache-key and session flags, body digest and byte length, usage and whether it was reported). Rewritten for the latest attempt (failed attempts too), so the block's `Attempt:` link always shows what the model did and why. It is also rewritten after every provider request while the attempt runs, marked `Attempt: N · in progress`, so a crash mid-attempt keeps the thinking and tool calls up to the last request; the settlement write (complete/failed/blocked) replaces that partial file.
- `routing.json`: the only durable copy of the observed allowlisted cache-routing value — the value, its source session id, and the physical model scope, so replay keeps the same prompt-cache namespace after a reload or a new process. Never deleted by sidecar expiry.
- `memories.json`: a derived view of the block's committed delta: the status wrapper plus the block's normalized memories and changes. It is not the authority on committed history. Committed reads select the immutable `attempts/<attempt>/output.json` named by the block's `committed` record in `state.json`, so an interrupted redo can never expose its uncommitted records before the state write advances. A legacy block's committed delta is anchored into immutable attempt output before anything can overwrite this view: a redo or recommit anchors it into an attempt, records `committed.attempt`, and registers the attempt pointer. This view is consulted only for a block that has never been anchored. Later corrections appear as later runs' changes.

### Artifact ownership

The artifacts fall into five roles:

- Current authority: `state.json` (queue, coverage, active memories, receipts) and preserved pending work (`pending/<block-id>.json`).
- Immutable evidence: the block descriptor, `chunk.json`, and the immutable per-attempt JSON records under `attempts/` (`attempt.json`, `output.json`, `failure.json`). Written once, never overwritten.
- Replay inputs: `prepared-body.json` and `routing.json`, kept so a later attempt can reproduce the exact request and its provider cache namespace.
- Derived views: the block `memories.json`, `display-records/`, `review.md`, the `usage.json` totals, and the per-attempt Markdown transcripts (`attempt.md`). The per-request `usage.json` rows are durable accounting, not a rebuildable view.
- Export: `import.zip`, assembled from committed state at import time.

The persistence footprint extends beyond the extraction subtree: native session JSONL entries carry the display/history record and the method selection, and the global `<data>/extraction-paused` marker records the pause across sessions.
