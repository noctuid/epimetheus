# Historical Extraction (Planned)

> **Status: planned design only.** This document describes an agreed future
> method for extracting memories from old sessions. It is **not implemented**
> and has **no selector value**: nothing here runs in the current extension.
> Live extraction (`main-agent-live`) is the only experimental custom method
> that exists today.

This is the standalone guide to the planned non-live ("historical") extractor.
It is self-contained: you do not need the live architecture or any other
extraction document to understand the intended behavior, source model, and
open policy. The [live extraction architecture](architecture/live-extraction.md)
is a shared general reference for the normalized memory-record field rules and
the transfer-import boundary, but it is not required for this method's core
contract.

# Contents
- [Purpose](#purpose)
- [Relationship to live extraction](#relationship-to-live-extraction)
- [Triggering and method selection](#triggering-and-method-selection)
- [Source model](#source-model)
  - [Cumulative original source context](#cumulative-original-source-context)
  - [Extraction view](#extraction-view)
  - [User-delimited source turns](#user-delimited-source-turns)
  - [Branch and file order](#branch-and-file-order)
  - [Source ownership boundary](#source-ownership-boundary)
- [Model and prompts](#model-and-prompts)
- [Memory output and import contract](#memory-output-and-import-contract)
- [Original checkpoints](#original-checkpoints)
- [Extractor-owned compaction](#extractor-owned-compaction)
- [Extractor-history recall](#extractor-history-recall)
- [Review and artifacts](#review-and-artifacts)
- [Future alternative: persistent extraction dialogue](#future-alternative-persistent-extraction-dialogue)
- [Open policy and decisions](#open-policy-and-decisions)

# Purpose

Live extraction only covers sessions that opt in before they produce new turns.
It never sweeps a historical session's existing tail. The planned historical
extractor exists to bring the same local extraction quality to **old sessions
that never ran live extraction**, including sessions whose original main model
is no longer available.

The design priority is extraction quality and simplicity, not minimizing token
cost. It is a single extractor that walks a session's source in order, extracts
new memories for each eligible unit, and commits validated changes as it goes.
It is deliberately source-only: it reconstructs context from the original
session source rather than replaying a frozen provider request.

# Relationship to live extraction

The historical method shares the live method's normalized memory records,
validation, corrections/removals, causal/reference handling, commits, and
review/usage artifacts where practical. It differs in how source context is
built and scheduled:

- **Live** captures a frozen active-branch snapshot at each settled foreground
  run and continues the foreground model's own conversation in the background.
- **Historical** reconstructs the original conversation context itself, step by
  step, with a fresh extraction dialogue per step and an independently selected
  extractor model.

Historical source-context construction and scheduling are separate from live
foreground capture/replay. Evidence eligibility must stay explicit rather than
accidentally weakening live current-turn citation rules.

# Triggering and method selection

Historical extraction runs on `flush`/`flush-pending` for sessions whose
selected (or default) method is historical: record the session's full memory
set first, then perform the single document import. The method is per-session
and sticky. An explicit `/hindsight extraction-method` selection is recorded
immediately; `defaultExtractionMethod` applies to unselected sessions and is
recorded when extraction first runs. Once live extraction has started for a
session it stays locked to live until a deliberate method switch. Merely
resuming an old session is not a method decision: the method is recorded when
extraction first runs, then stays sticky.

# Source model

## Cumulative original source context

At source boundary N, construct the original conversation context through that
boundary, respecting branches and source-ownership cutoffs, then append the
shared extraction task for the newly eligible range. Run the memory-tool loop
and commit its validated changes. For boundary N+1, reconstruct source context
through N+1 **without** carrying forward the extractor's previous assistant
messages, extraction prompts, or tool-call results. Never include future source.
Historical tool calls are source data, not instructions to re-execute those
tools.

This is "cumulative original source context with fresh extraction dialogue per
step": the evidence accumulates, but the model's own prior extraction chatter
does not. Keeping previous extraction dialogue out of subsequent requests leaves
more context for original evidence and should postpone compaction.

Run this as a real Pi agent session whose structure realizes the rule
naturally: a trunk accumulates source turns (`RUN1 -> RUN2 -> ...`), and each
extraction step is a **branch** - tree back to the trunk tip, append the next
source turn, then the extraction prompt and dialogue on the branch. When the
step finalizes, return to the trunk. Every extraction attempt stays on disk as
a browsable branch while never entering later contexts, and the genuine
session JSONL supports viewing/replay (including live, later). The session is
never itself ingested or extracted. Programmatic tree-back must suppress Pi's
branch summarization so the trunk never receives extraction-dialogue summaries.

## Extraction view

The extraction view shows the conversation as the agent experienced it:
user/assistant text, tool calls, tool results, and assistant thinking.
`retainContent`/`toolFilter` govern what ordinary Retain sends to the bank,
not what the extractor sees - field-level stripping (provider/cost/transport
metadata) still applies so the view matches what the live model would have
seen, but tool calls/results are kept even when `toolFilter` excludes their
tools. Chunks carry the same rich content as the view (tool calls, results, thinking) with only provider/cost/transport metadata stripped - `retainContent`/`toolFilter` do not apply. Tool calls and results stay separate entries; never copy call data onto results (that enrichment exists only for Retain's filtered output). Parsing and chunk serialization use our own output under `extractions/<session-id>/historical/` (shared session root and claim with live, one subtree per method, including the extractor session JSONL) - never the shared parsed-session artifacts directory.

Thinking is interpretation-only: never cited, never extracted as fact, and the
first material compaction drops. `hindsight_recall` results and recalled memory
text are useful context but must never be re-retained as new memories.

## User-delimited source turns

Split the parsed source into **user-delimited source turns**, not reconstructed
SDK runs: a turn starts at a user message and covers its following
assistant/tool exchange through the last assistant reply before the next user
message. Use this rule consistently even when Conch run records are present.

- Do **not** consult `conch-run`/journal boundaries or infer hidden
  steering/follow-up delivery from timestamps and stop reasons.
- A steering user message therefore begins a new source turn for this method;
  the grouping intentionally need not match live `agent_settled` ranges.
- The separate `hindsight-ignore-prior` source-ownership cutoff still applies.
- Incomplete turns and trailing tool-result outcomes need an explicit handling
  policy before implementation; never silently discard those entries while
  splitting.

Each user-delimited source turn is one import chunk: chunking follows the same
boundaries the extractor receives, with no splitting, merging, or repacking.

Like Conch's boundary description, the per-step extraction prompt must
explicitly identify the current source turn's start with a bounded, JSON-quoted
visible-text excerpt of its first user message. Include authoritative source
range/citation information, and identify the last assistant reply where
available, so repeated excerpts such as "continue" are not the sole locator.
Clearly say that earlier messages are interpretation context, not newly eligible
material to extract. The excerpt is a scope cue, not another source message, and
provider-transformed message counts are not authoritative boundaries.

Put the source message timestamp directly above the starting excerpt and above
each subsequent user/assistant speaker-switch excerpt within the source turn.
Use the same timestamped scope-cue format as the live method: recorded ISO
timestamps with their available offsets, explicit `unknown` when absent,
JSON-quoted bounded text, and authoritative source references. Tool results do
not count as a switch to the user, and consecutive assistant/tool exchanges do
not introduce extra speaker boundaries. Interpret relative dates against the
message that contains them, not extraction time or a single timestamp for the
whole conversation. These cues only locate existing source, not new evidence.

## Branch and file order

The session file is append-ordered, so every branch's entries appear exactly
once in physical order: navigating to an earlier entry and continuing appends
the new branch after the abandoned one, and shared ancestors are never
duplicated. Replay that order linearly. Do not use Pi's active-branch
projection, reconstruct branch topology, or run per-branch extraction.

- Process every eligible entry in physical file order across all branches, the
  same whole-file scope ordinary Retain ingests. A rewind or branch switch is
  just later entries; abandoned-branch turns remain eligible source with their
  own turns and provenance, and all branches contribute to one session memory
  set and one replacement document.
- Apply user-delimited turn splitting and the source-ownership cutoff to this
  linear order. A branch switch never merges or splits turns beyond the
  user-message rule, and each turn cites its own physical entry IDs/timestamps.
- Physical adjacency is not conversational continuity. A later entry may
  continue an older turn on another branch, so never infer causality, topic
  continuity, or a change of mind from file order alone; use message content
  and timestamps, and express real cross-branch causality with explicit memory
  links as elsewhere.
- This linear replay is the fix for the coordinated chunked method's branching
  gap: that method reconstructed threads per chunk and could not represent
  branches at all. Historical extraction needs no such reconstruction.
- Bad-branch handling is covered by memory-block invalidation (reversible,
  with a bulk form along one branch lineage) rather than branch marking;
  extraction covers all branches' content.

## Source ownership boundary

The `hindsight-ignore-prior` marker (see [Session Rotation](../README.md#session-rotation))
defines the file-wide source-ownership cutoff for copied history. Messages
before the last marker in physical JSONL order are excluded from this method's
eligible source, exactly as they are for ordinary Retain and live extraction.
The marker is respected independently of the user-delimited turn rule. It is a
native `custom` entry with `customType: "hindsight-ignore-prior"` and
`data: { version: 1 }`; malformed payloads or unsupported versions block
ingestion rather than silently widening the eligible source.

# Model and prompts

Use an explicitly selected available extractor model, independently of the
historical main model. The configured extractor model (provider, model, request settings) is recorded in the output files and the review document. The original main model is not required, and the method
must not depend on original provider settings, prepared request snapshots,
routing headers, or the historical coding-agent system prompt to execute
extraction.

The extractor receives:

- A **separately configurable extraction-specific system prompt**.
- The **shared live-memory extraction task/rules**.
- The target bank's current **retain mission** and **entity-label
  definitions**.
- Per-step **citation/scope information**, including the current turn's start
  excerpt and source bounds.

# Memory output and import contract

The historical extractor produces the same normalized local memory records as
live extraction. At minimum each record carries a stable local reference, the
original memory text plus optional `when`/`who`/`why` dimensions and the
assembled Hindsight-format fact line, optional supporting-item anchors, a supported `fact_type` (`world` or `experience`), granular
interpretation context, validated source references, occurrence bounds and
temporal precision, ordinary entity-name strings and a separate validated
entity-label field, and causal relations.

The controller — not the model — owns document IDs, source/chunk identity,
`mentioned_at`, routing/label-derived tags, observation scopes, deterministic
ordering, and import receipts. The controller resolves model-facing citations
into validated source coordinates and rebuilds current tags/scopes when building
the archive. See [Extraction contract](architecture/live-extraction.md#extraction-contract)
for the full field-by-field rules; that is a shared general reference, not a
dependency for the behavior described here.

Publishing is **disabled** for all custom extraction. Even after publishing is
enabled, the historical method would import through the same acceptance-only
Hindsight transfer import that replaces the stable session document, and would
never partially publish. Until then, historical results stay local.

Flush cadence: record the session's full memory set first, then upsert its
document once — never per source turn. Each replacement import deletes the
document's existing observations and reconsolidates them; while reingesting many
old documents, consolidation should stay disabled until all are reingested (see
[Flushing and Reconsolidation](../README.md#flushing-and-reconsolidation)).

Committed memories, source citations, corrections/removals, and processing
progress persist separately from the disposable extraction dialogue. Retrieve
prior memories selectively rather than adding the entire memory inventory to
every request.

# Original checkpoints

Keep original session compaction and extractor-owned compaction separate. Fresh
extraction dialogue per step does not prevent the cumulative source context from
reaching the selected model's limit.

When the historical cursor reaches an applicable original compaction, rebuild
the source-context view from its **summary plus the messages retained by that
checkpoint**, not the summary alone. Read compaction records and their
retained-source anchors separately from the raw session JSONL; do not add
summaries to the parsed memory-source messages or make them citable evidence.
Never apply a later checkpoint to an earlier source turn or borrow one from an
unrelated branch.

Adopting an original checkpoint **resets our active working memory**. Discard
the previous extractor notes from subsequent context rather than merging or
rebasing them into the original summary. This intentionally favors matching the
original context over retaining extraction-specific notes. It does **not**:

- reset committed memories, source citations, or processing progress;
- change the configured extractor system/task instructions;
- delete earlier artifacts; or
- authorize recovering arbitrary original-session transcript material that an
  original checkpoint removed from the context supplied to the extractor.

Prior memories and the non-live extractor's own archived history remain
available through read-only lookup. A checkpoint must never cause unprocessed
source to be silently skipped.

Original session files remain unchanged. Original checkpoints can still exceed
the selected extractor model's safe budget, so the extractor-owned compaction
policy below may be needed again after an original reset.

# Extractor-owned compaction

Default to a low compaction threshold - **30%** of the configured extractor
model's context window (conservative on purpose: degradation and hallucination
begin much earlier than advertised windows suggest) - checked before each step
against the projected context (cumulative source + new turn + task), so no
extraction step starts in a degraded regime. Choose an extractor model whose
window lets this threshold sit at or above your main model's compaction
threshold, so extractor compaction never fires before the session file's own
compaction points; and set your main model's compaction percentage lower than
you think it needs. The threshold is configured alongside the
extractor model and accepts either a percentage or an absolute token count
(like Conch). Unknown window size with a percentage warns and falls back to
the default. Compaction is bounded lossy: working memory and the retained tail
stay, displaced material is indexed for extractor-history recall, and source
is never silently dropped.

Before compacting, shed the least-lossy material first: assistant thinking
from turns older than the current step (oldest first; the current turn's
thinking stays), then old recall injections and `hindsight_recall` results.
Shedding is free - no LLM call - is logged as diagnostics, never touches
citable source or checkpoints, and remains recoverable through the bounded
history lookup. Run a full compaction only when the context is still over
threshold after shedding.

Before older processed context is evicted for budget pressure, have the
extractor revise a separate **working-memory output**. Preserve context it
judges relevant going forward: entity/reference interpretations, unresolved
questions, uncertainties, and useful source pointers. This is an
extraction-oriented working memory, potentially larger than a per-request handoff,
not a copy of all committed memories or a persistent replay of prior extraction
dialogue. Subsequent steps receive the active working memory plus an
uncompressed source tail; compaction-tool dialogue itself is disposable.

Configure the **retained-tail token target separately from the working-memory
budget**. The proposed tail range is roughly 20–50k estimated tokens, with an
exact default still to be chosen. This is the tail kept after our compaction,
not a requirement to truncate every request to a fixed sliding window. Fit both
budgets within the selected model's context window after system/task
instructions, bank inputs, tool schemas, retrieved material, generation reserve,
and a safety margin. Keep complete source turns where possible; oversized or
unfinished turns need explicit handling rather than silently dropping source.

Persist working-memory revisions and their covered-source/tail boundaries as
recoverable checkpoints before discarding context, and include their model usage
in extractor accounting. Do not silently drop future or unprocessed source to
fit a budget.

# Extractor-history recall

Reuse the memory lookup/read tools and add bounded, read-only recall over the
non-live extractor's **own history**, analogous to `conch_recall`. The recall
corpus is content actually supplied to or produced by the extractor, including
context archived when its own compaction removes it from the active window.

Recall is **not** an unrestricted original-session transcript reader and must
not independently reconstruct material hidden by an original compaction. It
respects source/evidence filters and the processing boundary, returns bounded
chunks or pages, and never executes recorded tools. Retrieval does not make
context-only material eligible citation evidence. Working memory and original
compaction summaries are interpretation context, never substitutes for original
citation evidence.

# Review and artifacts

Unresolved ambiguity is recorded as open questions rather than guessed:
`questions.json` plus an `Open questions` section in `review.md`, each item
with source refs, the ambiguity, and what was recorded instead. The session's
flush stays blocked until every question is answered (feeding a follow-up
extraction pass that finalizes missed memories), dismissed, or explicitly
acknowledged with "proceed without resolving".

Users can likewise invalidate a recorded turn's memory block: it stays
visible, clearly marked invalidated, and is excluded from later imports (see
[Session poisoning recovery](architecture/live-extraction.md#session-poisoning-recovery)).
This extractor is less exposed to conversational poisoning — messages are
source with attribution preserved — but invalidation covers any bad output.

The review document and machine-readable output also record usage and
timing: per source turn and per compaction event rows (tokens, cache reads,
output, estimated cost, request duration), turn and compaction durations,
total request and elapsed time, and the configured extractor model.

Historical results are reviewed **on disk** through the extraction session's
genuine JSONL (source trunk plus per-step extraction branches), memory/review
files, and machine-readable usage reports. Do not insert retrospective transcript anchors
or rewrite the original session JSONL to add inline UI blocks. This method has
no live expandable-block UI.

# Future alternative: persistent extraction dialogue

Retain one dedicated extractor conversation containing earlier source turns,
extraction instructions, and its own assistant/tool history before adding the
next source turn. This may preserve reasons for earlier decisions and unresolved
questions, but repeated extraction prompts/tool results consume context, can
cause earlier compaction, and may reinforce mistaken interpretations. Consider
it as a later quality comparison, **not** the initial implementation or a
requirement for historical extraction.

# Open policy and decisions

- TODO: boundary policy when the source session grows during extraction
  (extract to a fixed boundary; newer source handled later).



- **Incomplete source units and trailing tool tails** remain an explicit open
  policy. They must be handled deliberately when splitting source turns; they
  are never silently discarded.
- **Tail default**: the retained-tail target is roughly 20–50k estimated tokens,
  but the exact default is still undecided.
- **Working-memory budget** is separate from the tail target; both need a
  concrete default and headroom policy.
- **Selected extractor model** and **configurable system prompt** are part of
  the design, but the exact configuration keys are not finalized.
- **Recall scope** is limited to the extractor's own archived history. It must
  never reconstruct original transcript material past an original checkpoint.
- **Publishing** stays disabled until Hindsight serializes successive
  document-replacement imports (or a completion barrier is explicitly
  approved); historical extraction remains local-only.
