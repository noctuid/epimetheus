# Historical Extraction Design (Planned)

> Status: planned design only. Nothing here is implemented and there is no selector value. `main-agent-live` is the only implemented custom extraction method.

This is the guide to the planned non-live extractor for old sessions. It shares the memory-record rules and the transfer-import boundary with the [live extraction design](live-extraction.md#extraction-contract); everything else here is self-contained.

## Contents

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
- [Memory output and import](#memory-output-and-import)
- [Original checkpoints](#original-checkpoints)
- [Extractor-owned compaction](#extractor-owned-compaction)
- [Extractor-history recall](#extractor-history-recall)
- [Review and artifacts](#review-and-artifacts)
- [Future alternative: persistent extraction dialogue](#future-alternative-persistent-extraction-dialogue)
- [Open policy](#open-policy)

## Purpose

Live extraction only covers sessions that opted in before they produced new turns. It never sweeps an old session's tail. The historical extractor brings the same extraction quality to old sessions that never ran live extraction, including sessions whose original main model is gone/deprecated.

Quality and simplicity come before token cost. One extractor walks the session's source in order, extracts new memories for each eligible unit, and commits validated changes as it goes. It is source-only: it rebuilds context from the original session source instead of replaying a frozen provider request.

## Relationship to live extraction

Historical extraction shares live's memory records, validation, corrections and removals, causal handling, commits, and review artifacts. It differs in how the context is built and scheduled:

- Live captures a frozen snapshot at each settled run and continues the foreground model's own conversation in the background.
- Historical rebuilds the original conversation step by step, with a fresh extraction dialogue per step and its own extractor model.

These rules are separate from live capture and replay. Historical rules must never weaken live's current-turn citation rules.

## Triggering and method selection

Historical extraction runs on `flush`/`flush-pending` for sessions whose selected (or default) method is historical: record the session's full memory set first, then make the single document import. The method is per-session and sticky. An explicit `/hindsight extraction-method` selection records immediately; `defaultExtractionMethod` applies to unselected sessions and records when extraction first runs. Once live extraction starts for a session, it stays locked to live until a deliberate switch. Resuming an old session is not a method decision.

## Source model

### Cumulative original source context

At source boundary N, build the original conversation context through N (respecting branches and the ownership cutoff), append the shared extraction task for the newly eligible range, run the memory-tool loop, and commit its validated changes. At boundary N+1, build the context through N+1 without the extractor's earlier assistant messages, prompts, or tool results. Never include future source. Historical tool calls are source data, not instructions to run again.

So: evidence accumulates, extraction chatter does not. This leaves more room for original evidence and postpones compaction.

Run it as a real Pi agent session, whose structure does this naturally. The trunk accumulates source turns (`RUN1 -> RUN2 -> ...`), and each extraction step is a branch: tree back to the trunk tip, append the next source turn, then run the extraction prompt and dialogue on the branch. When the step finalizes, return to the trunk. Every attempt stays on disk as a browsable branch and never enters later contexts, and the session JSONL supports viewing and replay. The session is never itself ingested or extracted. Tree-back must suppress Pi's branch summarization, so the trunk never receives extraction-dialogue summaries.

### Extraction view

The extraction view is the conversation as the agent experienced it: user and assistant text, tool calls, tool results, and thinking. The `retainContent` and `toolFilter` settings govern what Retain sends to the bank, not what the extractor sees. Only provider, cost, and transport metadata is stripped, so the view matches what the live model saw, and tool calls and results stay even when `toolFilter` excludes their tools. Chunks carry the same content. Calls and results are separate entries; never copy call data onto results (that enrichment is Retain-only). Parsing and chunks are written by our own parsing under `extractions/<session-id>/historical/` (shared root and claim with live), never the shared parsed-session directory.

Thinking is interpretation-only: never cited, never a fact, and the first material compaction drops it. Recall results and recalled memory text are context, never new memories.

### User-delimited source turns

Split the parsed source into source turns delimited by user messages, not reconstructed SDK runs. A turn starts at a user message and covers the assistant and tool exchange that follows, up to the last assistant reply before the next user message. Use this rule even when background run records from other extensions exist: do not consult other extensions' run or journal boundaries, and do not infer hidden steering from timestamps or stop reasons. A steering user message starts a new turn, and the grouping need not match live `agent_settled` ranges. The `hindsight-ignore-prior` cutoff still applies. Incomplete turns and trailing tool results need an explicit policy (see [Open policy](#open-policy)); never drop those entries silently.

Each source turn is one import chunk. Chunking follows the same boundaries the extractor receives: no splitting, merging, or repacking.

The per-step prompt lists the current turn's content entries in the same source map as live (see [Source map](live-extraction.md#source-map)): one line per entry with label, kind, timestamp, and a brief bounded excerpt. The turn's first user message is marked as the scope start, and the last assistant reply is named where available, so repeated openings like "continue" are not the only locator. It says clearly that earlier messages are interpretation context. Timestamps come from the messages, never from extraction time, and relative dates anchor to their own line. These lines only locate existing source.

### Branch and file order

The session file is append-ordered, so every branch's entries appear exactly once in physical order: navigating back and continuing appends after the abandoned branch, and shared ancestors are never duplicated. Replay that order linearly. Do not use Pi's active-branch projection, reconstruct branch topology, or extract per branch.

- Process every eligible entry in physical file order across all branches, the same whole-file scope Retain ingests. A rewind or branch switch is just later entries. Abandoned-branch turns stay eligible with their own turns and provenance, and all branches contribute to one memory set and one document.
- Turn splitting and the ownership cutoff apply to this linear order. A branch switch never merges or splits turns. Each turn cites its own physical entry IDs and timestamps.
- Physical adjacency is not conversational continuity. Never infer causality or a change of mind from file order; use message content and timestamps, and express real cross-branch causality with memory links.
- This linear replay fixes the coordinated chunked method's branching gap: that method rebuilt threads per chunk and could not represent branches at all.
- Bad branches are handled by memory-block invalidation (reversible, with a bulk form along one branch lineage), not branch marking.

### Source ownership boundary

The `hindsight-ignore-prior` marker is the file-wide ownership cutoff for copied history (see [Source ownership boundary](ingestion.md#source-ownership-boundary)). Messages before the last marker in physical order are excluded, as in Retain and live extraction. A malformed payload or unsupported version blocks ingestion instead of widening the range.

## Model and prompts

Use an explicitly selected extractor model, independent of the historical main model. Record the configured model (provider, model, request settings) in the output files and review. The original main model is not required, and nothing may depend on original provider settings, request snapshots, routing headers, or the old system prompt.

The extractor receives:

- Its own configurable system prompt.
- The shared memory extraction task and rules.
- The target bank's current retain mission and entity-label definitions.
- Per-step citation and scope information (the turn's start excerpt and source bounds).

## Memory output and import

Historical extraction produces the same normalized memory records as live: a stable local ref, the clean `what` with optional `when`/`where`/`why` and the assembled fact line, optional supporting-item anchors, `fact_type`, granular context, validated source refs, occurrence bounds and possible-time bounds, entity names plus a separate validated label field, and causal relations. The full field rules are in [Normalized memory records](live-extraction.md#normalized-memory-records).

The controller, not the model, owns document IDs, chunk identity, `mentioned_at`, tags, observation scopes, ordering, and import receipts. It resolves citations into source coordinates and rebuilds tags and scopes at archive time.

Publishing goes through the same acceptance-only replacement import and lazy completion barrier as live (see [Transfer import and replacement](live-extraction.md#transfer-import-and-replacement)), and never partially publishes.

Flush cadence: record the session's full memory set first, then upsert the document once. Never per source turn. Each replacement deletes the document's existing observations and reconsolidates them, so keep consolidation disabled while reingesting many old documents (see [Flush Cost and Reconsolidation](../reference.md#flush-cost-and-reconsolidation)).

Committed memories, citations, corrections, and progress persist separately from the disposable extraction dialogue. Retrieve prior memories selectively; do not add the whole inventory to each request.

## Original checkpoints

Original session compaction and extractor compaction are separate things. Fresh dialogue per step does not stop the cumulative source from reaching the model's limit.

When the cursor reaches an original compaction, rebuild the source view from its summary plus the messages that checkpoint retained, not the summary alone. Read compaction records and retained-source anchors separately from the raw JSONL. Summaries are never memory-source messages and never citable evidence. Never apply a later checkpoint to an earlier turn or borrow one from another branch.

Adopting an original checkpoint resets the active working memory: drop the earlier extractor notes instead of merging them into the original summary. Matching the original context matters more than keeping extraction notes. It does not reset committed memories, citations, or progress, does not change the configured instructions, does not delete artifacts, and does not bring back transcript material that the checkpoint removed. Prior memories and the extractor's own archived history stay available read-only. A checkpoint must never skip unprocessed source.

Original session files stay unchanged. An original checkpoint can still exceed the extractor model's safe budget, so extractor compaction may run again after it.

## Extractor-owned compaction

The default compaction threshold is 30% of the extractor model's context window. This is deliberately conservative: degradation and hallucination start much earlier than advertised windows suggest. Check before each step against the projected context (cumulative source plus new turn plus task), so no step starts degraded. Pick an extractor model whose window lets this threshold sit at or above the main model's compaction threshold, so extractor compaction never fires before the session file's own compaction points. The threshold is configured next to the extractor model and accepts a percentage or a token count. Unknown window size with a percentage warns and falls back to the default. Compaction is bounded and lossy: working memory and the retained tail stay, displaced material is indexed for [extractor-history recall](#extractor-history-recall), and source is never dropped silently.

Shed the least-lossy material first: thinking from turns older than the current step (oldest first; the current turn's thinking stays), then old recall injections and `hindsight_recall` results. Shedding costs no LLM call, is logged as diagnostics, never touches citable source or checkpoints, and stays recoverable through history recall. Compact fully only when still over threshold after shedding.

Before older processed context is evicted, have the extractor revise a working-memory output: what it wants to carry forward, such as entity and reference interpretations, open questions, uncertainties, and useful source pointers. This is extraction working memory (potentially larger than a per-request handoff), not a copy of committed memories and not a replay of prior dialogue. Later steps get the active working memory plus an uncompressed source tail. Compaction dialogue itself is disposable.

Configure the retained-tail token target separately from the working-memory budget. The proposed tail range is 20 to 50k estimated tokens; the default is still open. This tail is what survives compaction, not a sliding window for every request. Fit both budgets inside the model's window after instructions, bank inputs, tool schemas, retrieved material, generation reserve, and a safety margin. Keep complete source turns where possible; oversized or unfinished turns need explicit handling.

Persist working-memory revisions and their covered-source and tail boundaries as recoverable checkpoints before discarding context, and count their usage in extractor accounting. Never drop unprocessed source to fit a budget.

## Extractor-history recall

Reuse the memory lookup and read tools, and add bounded, read-only recall over the extractor's own history: content actually given to or produced by the extractor, including context archived by compaction.

Recall is not a general transcript reader. It must not reconstruct material that an original compaction hid. It respects source and evidence filters and the processing boundary, returns bounded pages, and never executes recorded tools. Retrieved context-only material is never eligible citation evidence, and working memory or compaction summaries never replace original evidence.

## Review and artifacts

Unresolved ambiguity becomes open questions instead of guesses: `questions.json` plus an `Open questions` section in `review.md`, each with source refs, the ambiguity, and what was recorded instead. The flush stays blocked until each question is answered (feeding a follow-up pass that finalizes missed memories), dismissed, or acknowledged with "proceed without resolving".

Users can also invalidate a turn's memory block: it stays visible, marked invalidated, and is excluded from later imports (see [Session poisoning recovery](live-extraction.md#session-poisoning-recovery)). Historical extraction is less exposed to conversational poisoning, because messages are source with attribution, but invalidation covers any bad output.

Review and machine-readable output record usage and timing as in live: rows per source turn and per compaction event (tokens, cache reads, output, estimated cost, request duration), durations, totals, and the configured extractor model.

Review on disk through the extraction session's JSONL (source trunk plus per-step branches), memory and review files, and usage reports. Do not add retrospective anchors to the original session JSONL. This method has no live expandable-block UI.

## Future alternative: persistent extraction dialogue

Keep one dedicated extractor conversation that holds earlier source turns, instructions, and its own history before adding the next turn. This may preserve the reasons behind earlier decisions, but repeated prompts and tool results consume context, force earlier compaction, and can reinforce mistaken interpretations. Treat it as a later quality comparison, not the first implementation.

## Open policy

- Growing source: the boundary policy for a source session that grows during extraction is undecided. Extract to a fixed boundary and handle newer source later.
- Incomplete source units and trailing tool tails need explicit handling when splitting source turns. Never drop them silently.
- Tail default: the retained-tail target is roughly 20 to 50k estimated tokens, but the exact default is undecided.
- Working-memory budget: separate from the tail target. Both need a concrete default and headroom policy.
- Configuration keys: the extractor model and the configurable system prompt are part of the design, but the exact keys are not finalized.
- Recall scope: limited to the extractor's own archived history. It must never reconstruct original transcript material past an original checkpoint.
