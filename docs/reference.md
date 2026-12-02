# Reference

Detailed configuration, tools, commands, and operational details for epimetheus. For getting started, see the [main README](../README.md).

# Table of Contents
- [Configuration](#configuration)
  - [General Settings](#general-settings)
    - [Disabled Mode](#disabled-mode)
    - [Debug Mode](#debug-mode)
  - [Auto-Flush Events](#auto-flush-events)
    - [Overlap: `quit` in both lists](#overlap-quit-in-both-lists)
    - [Flush Cost and Reconsolidation](#flush-cost-and-reconsolidation)
  - [Experimental Live Extraction Settings](#experimental-live-extraction-settings)
    - [Invalidation](#invalidation)
  - [Historical Extraction Settings](#historical-extraction-settings)
    - [Questions](#questions)
  - [Auto-Recall Settings](#auto-recall-settings)
    - [autoRecallPersist Tradeoffs](#autorecallpersist-tradeoffs)
  - [Status Bar Indicator](#status-bar-indicator)
  - [Session Retention Control](#session-retention-control)
  - [Extra Context & Flush Guard](#extra-context--flush-guard)
    - [Flush Guard](#flush-guard)
  - [Content Retention & Stripping Settings](#content-retention--stripping-settings)
    - [retainContent](#retaincontent)
    - [strip](#strip)
    - [toolFilter](#toolfilter)
    - [entities](#entities)
    - [observationScopes](#observationscopes)
      - [What Observation Scopes Are](#what-observation-scopes-are)
      - [Placeholder Expansion](#placeholder-expansion)
      - [Tag globs](#tag-globs)
      - [Choosing array scopes](#choosing-array-scopes)
    - [Project scope for relocatable projects](#project-scope-for-relocatable-projects)
  - [Project-local Settings](#project-local-settings)
    - [autoRecallTags](#autorecalltags)
    - [Project-specific Recall and Storage](#project-specific-recall-and-storage)
  - [Environment Variables](#environment-variables)
- [Additional Details](#additional-details)
  - [Session Rotation Marker](#session-rotation-marker)
  - [Memory Fencing](#memory-fencing)
  - [Failure Modes](#failure-modes)
- [Tools](#tools)
- [Slash Commands](#slash-commands)
  - [Local commands (diagnostic, display, recovery)](#local-commands-diagnostic-display-recovery)
  - [Operational commands (blocked in degraded mode)](#operational-commands-blocked-in-degraded-mode)
  - [Live extraction commands (`main-agent-live` sessions)](#live-extraction-commands-main-agent-live-sessions)
  - [Historical extraction commands (`retain` sessions)](#historical-extraction-commands-retain-sessions)
  - [Debug-only commands](#debug-only-commands)
- [Known Extension Interactions](#known-extension-interactions)
  - [Canonical Hindsight tool names](#canonical-hindsight-tool-names)
  - [subagents](#subagents)

# Configuration
Configuration is stored in `<getAgentDir()>/epimetheus/config.json` or `config.jsonc` (JSONC has precedence). See the [Example Configuration](../README.md#example-configuration) in the main README for a practical starting point.

## General Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable or disable the extension. When `false`, the extension runs in a lightweight disabled mode (see [Disabled Mode](#disabled-mode)). |
| `toolsEnabled` | `true` | Which tools to register: `true` (all), `false` (none), or array of tool names (`"retain"`, `"recall"`, `"reflect"`, `"set_extra_context"`, `"get_extra_context"`) |
| `autoRecallEnabled` | `true` | Automatically recall relevant memories before each LLM call |
| `autoRetainEnabled` | `true` | Automatically queue messages for retention on `message_end` (see [Session Retention Control](#session-retention-control)) |
| `autoRecallBudget` | `"mid"` | Recall retrieval budget. One of `"low"`, `"mid"`, `"high"`. Controls how many results Hindsight returns. |
| `hindsightContextPrefix` | `"pi: "` | Prefix prepended to the session name or first message when building the `context` field for retained documents |
| `hindsightContextMaxLength` | `100` | Maximum character length for the `context` field (including prefix) when the session name is auto-derived from the first user message. Manually set session names are preserved as-is and may exceed this length. |
| `maxRecallTokens` | `null` | Maximum tokens for recalled content. When `null`, uses Hindsight's default (4096). See [max tokens context window size](https://hindsight.vectorize.io/developer/retrieval#max-tokens-context-window-size) for details. |
| `recallMaxQueryChars` | `800` | Maximum characters from the user's message to use as the recall query |
| `recallTimeoutMs` | `10000` | Timeout in milliseconds for recall requests. Applies to both auto-recall and the `hindsight_recall` tool. Increase if recall regularly times out on large memory banks (e.g. `30000`). |
| `recallPromptPreamble` | *(see defaults)* | The system note text inside `<hindsight_memories>` fences that instructs the LLM how to use recalled memories |
| `constantTags` | `["harness:pi"]` | Tags included on every retained document (useful for filtering in Hindsight) |
| `autoFlushSessionOn` | `["switch", "fork", "reload"]` | Auto-flush the current session when these lifecycle events occur. Options: `"switch"` (`/new`, `/resume`), `"fork"` (`/fork`, `/clone`), `"reload"`, `"compact"`, `"quit"` (active-session only; skipped if `"quit"` is also in `autoFlushPendingOn`), `"tree"`. See [Auto-Flush Events](#auto-flush-events). |
| `autoFlushPendingOn` | `["quit"]` | Run the `/hindsight flush-pending`-equivalent flow on these events. Options: `"quit"`, `"startup"`. See [Auto-Flush Events](#auto-flush-events). |
| `requireExtraContextBeforeFlush` | `false` | Block automatic flush until extra context is set via `/hindsight set-extra-context` or the `hindsight_set_extra_context` tool. Helps prevent incorrect extraction for sessions involving satire, fiction, external blog posts, or other content that could be misclassified. See [Extra Context & Flush Guard](#extra-context--flush-guard). |
| `debug` | `false` | Enable verbose diagnostics. Parse timings and session-start phase failures are written to `<agentdir>/epimetheus/debug.log` and mirrored to the console; auto-flush block notifications otherwise suppressed are shown. See [Debug Mode](#debug-mode). |

### Disabled Mode
When `enabled: false`, epimetheus runs in a lightweight disabled mode. No tools, commands, API client, auto-recall, auto-retain, or status indicator are registered. This functionality is still supported:

1. **Context filtering**: legacy `hindsight-recall` `custom_message` entries are filtered from the LLM context, preventing stale recall data from being sent to the model. This only matters when resuming old sessions where `autoRecallPersist` was enabled (the default is false) on older epimetheus versions. Recalls persisted by Epimetheus 0.7.0+ on Pi 0.80.5+ are stored as `custom` entries (see [Auto-Recall Settings](#auto-recall-settings)), which pi never projects into LLM context, so they need no filtering.

2. **Recall renderers**: On supported Pi versions, both the legacy `custom_message` renderer and the `custom` entry renderer for `hindsight-recall` are registered based on `autoRecallDisplay`:
   - **`autoRecallDisplay: true`** — Persisted recall renders with its formatted content (collapsed/expanded), so it displays nicely in the TUI even though the extension is disabled.
   - **`autoRecallDisplay: false`** (default) — The renderers hide recall from the chat (return empty lines), preventing raw recall data from appearing.

> **Note:** When disabled, the `/hindsight toggle-display` command is not available, so `autoRecallDisplay` can only be controlled via the config file or `EPIMETHEUS_AUTO_RECALL_DISPLAY` environment variable.

If you have only used epimetheus 0.7.0+ and don't care about UI display, you can just completely uninstall it if you stop using it.

**If you stop using Epimetheus entirely** and have sessions with persisted recall entries:
- For **legacy sessions** containing recall stored by Epimetheus 0.6.1 or earlier as `custom_message` entries, you have two options:
  1. Keep epimetheus installed with `enabled: false` (this disabled mode) — those legacy `custom_message` entries will continue to be filtered from context and rendered/hidden in the UI.
  2. Uninstall epimetheus and manually remove all legacy `hindsight-recall` `custom_message` entries from session files you want to reuse — without the extension, `custom_message` entries would otherwise be sent to the LLM as regular user messages.
- For **sessions whose persisted recalls were all created by epimetheus 0.7.0+ on Pi 0.80.5+**, you can just uninstall epimetheus.

The current development build requires **Pi 1.5.2+**. Released Epimetheus 0.7.0 historically entered a restricted legacy-filtering/rendering mode on Pi older than 0.80.5; that is not a supported SDK compatibility path for this build.

> Pi sessions are append-only, so epimetheus does not automatically delete or rewrite old entries; legacy `custom_message` recall entries created by Epimetheus 0.6.1 or earlier are still filtered and rendered for backward compatibility.

### Debug Mode

When `debug: true` (or `EPIMETHEUS_DEBUG=true`), epimetheus enables additional diagnostic output:

- **Persistent diagnostic log**: Epimetheus console output is mirrored to `<agentdir>/epimetheus/debug.log` with timestamps and levels because Pi's interactive TUI may swallow console output. Warnings and errors are persisted even when debug mode is off; verbose informational diagnostics remain debug-gated. The active file rotates at 5 MiB with two backups (`debug.log.1` and `.2`), bounding normal retained output to roughly 15 MiB; individual entries are capped at 64 KiB. Writes are synchronous, best-effort, and never throw.
- **Parse pipeline timing**: Logs `performance.now()` timing for session parsing to the persistent log and console.
- **Malformed-session warnings**: Malformed JSON lines skipped while parsing a session file are reported as a single aggregated warning per parse (showing up to five line numbers, then an ellipsis) rather than one warning per bad line.
- **Session-start phase failures**: Logs the precise setup phase and stack trace when `session_start` throws.
- **Auto-flush block notifications**: Block notifications ("Session does not allow retention", "extra context not set") are suppressed during most auto-flushes since they are transient and not useful. In debug mode, these are always shown. The one exception is `/quit` (the final chance before exit):
  - **`/quit`** always shows block notifications regardless of debug mode, so when you finally exit there will be persistent warnings if anything wasn't flushed due to missing extra context. For the default `autoFlushPendingOn: ["quit"]`, these are also mirrored to `console.warn`/`console.error` because the TUI is already gone (see [Auto-Flush Events](#auto-flush-events)).
- **`/hindsight active-tools`**: Only available in debug mode. Shows currently active tool names plus a registration-focused breakdown (`pi.getAllTools()`) that classifies each Hindsight tool as registered-and-active, registered-but-inactive (degraded-mode hiding or narrowed active-tool selection), or not-registered-at-all (config disabled, lazy registration has not run, or Pi excluded it before building `getAllTools()`). Runtime-state-versus-`getAllTools()` mismatches and `sourceInfo` help identify Pi-level exclusion or registration issues.

## Auto-Flush Events

Two settings control which session lifecycle events automatically flush pending work:

- **`autoFlushSessionOn`** (default `["switch", "fork", "reload"]`): auto-flush the *current active session* when these events fire.
  - `"switch"` — `session_before_switch`, triggered by `/new` and `/resume`.
  - `"fork"` — `session_before_fork`, triggered by `/fork` and `/clone`.
  - `"reload"` — `session_shutdown` triggered by `/reload`.
  - `"compact"` — `session_compact` triggered by compaction.
  - `"tree"` — `session_before_tree` triggered by `/tree`.
  - `"quit"` — `session_shutdown` with reason `quit`.
- **`autoFlushPendingOn`** (default `["quit"]`): run the `/hindsight flush-pending`-equivalent flow (flush all sessions with pending markers and/or tool queues) when these events fire.
  - `"quit"` — `session_shutdown` with reason `quit`.
  - `"startup"` — `session_start` with reason `startup`. Runs after the client is ready and the health check.

### Overlap: `"quit"` in both lists

`"quit"` may appear in either or both lists. If it is in **both**, the pending flush (`autoFlushPendingOn`) takes precedence and the active-session quit flush is skipped to avoid duplicate work. `validateConfig` emits a warning in that case. The recommended default (`autoFlushPendingOn: ["quit"]`, `"quit"` absent from `autoFlushSessionOn`) flushes all pending sessions on `/quit`.

### Flush Cost and Reconsolidation

Flush cost depends on the extraction method.

For the default retain method, a flush is a delta upsert: Hindsight hashes each chunk, keeps the extracted memories of every chunk whose text is unchanged, and re-extracts only changed or new chunks — for an append-only session, just the growing tail (chunking is kept deliberately stable so this works; changing the chunk size or strategy re-extracts once). Tags, document metadata, and observation scopes are applied to the surviving memories in place with no extraction, though any memory whose tag set or scopes actually move has its observations rebuilt; a re-flush that changes nothing writes nothing. Session context, timestamps, and the mission are extraction inputs: a change to them reaches only re-extracted chunks, so applying them everywhere requires re-extracting the document (reprocess or re-ingest) — prefer configuring them correctly before bulk ingestion (see [Recommended User Best Practices](../README.md#recommended-user-best-practices)).

Custom extraction methods (`main-agent-live`, historical) flush by REPLACING the session document in Hindsight. That is a full-replace delete-and-rebuild even when the content did not change: the document's memories and links are deleted and re-inserted with fresh IDs, observations derived from them are deleted, surviving shared sources are reset for re-consolidation, and every fact is re-embedded. A flush that only refreshed tags, entities, or observation scopes pays the same cost. There is no content-identical no-op import. Avoid frequent re-flushes.

For custom extraction methods, extraction is independent of flushing: live extraction records memories for every settled run locally, and the document upsert should be rare and deliberate — never incremental per turn. Historical extraction flushes each session's document only after that session's memories are fully recorded. If you plan to reingest many old documents, disable consolidation until all are reingested, or disable automatic flushing (`autoFlushSessionOn`/`autoFlushPendingOn`) entirely for the duration.

Transferred custom-extraction documents also bypass Memory Defense screening. No substitute screening is implemented by design: treat anything sent to the LLM as exposed and revoke credentials instead of relying on redaction. Imported documents also fire `retain.completed` webhooks and audit entries per document.

For live extraction, automatic flushes still replace the document. The first automatic replacement per session warns about the reconsolidation cost; set `suppressAutoFlushCostWarning: true` to silence it. Manual flushes never warn.

## Experimental Live Extraction Settings

Disclaimer: This method is experimental and not recommended. See the note in the main README. This optimizes for extraction quality, not token cost.

`retainContent`/`toolFilter` stripping governs what ordinary Retain sends to the bank. It has no effect on live extraction.

**Publishing uses a lazy completion barrier:** a flush never submits a replacement while a previous document operation is unresolved (Hindsight versions through 0.10.3 do not order successive replacement imports). See [Experimental Live Extraction](../README.md#experimental-live-extraction) and the [live architecture](architecture/live-extraction.md). Ordinary Retain is unchanged unless a different method is selected.

| Setting | Default | Description |
|---------|---------|-------------|
| `defaultExtractionMethod` | `"retain"` | Applies only to unselected sessions; first actual ingestion records a sticky selection. Other value: `"main-agent-live"` (fresh-session background extraction; existing recorded choices stay sticky). |
| `extractionPause` | `false` | When `true`, no new `main-agent-live` extraction requests start. The in-flight request finishes at its boundary, and queued and failed work is preserved. An explicit `/hindsight extract-redo` or `/hindsight extract-step` still runs while paused. The paused state is shown on the extraction block and in `extract-status`, and `/hindsight extract-pause` survives reloads. Controlled by `/hindsight extract-pause` and `/hindsight extract-resume`. |
| `shortenedPrefixFraction` | `0.3` | Share of the extraction model's context window kept as prior-run context in `/hindsight extract-retry --shortened`. Whole prior runs are kept newest-first while they fit; the run's own source is always kept in full. |
| `extractionDraftOnce` | `true` | Inject the reasoning-economy guideline from `prompts/extraction/draft-once.md` ("Draft each memory at most once and then call the upsert tool without extra deliberation or multiple rounds of revision.") into the extraction prompt. Set `false` to drop it — e.g. once models stop deliberating on their own. |
| `suppressAutoFlushCostWarning` | `false` | Silence the once-per-session warning that an automatic flush will replace the live Hindsight document and pay a full reconsolidation. Manual flushes never warn. |

`main-agent-live` uses the frozen foreground model and settings; there is no separate extractor model or chunk-budget setting. Runs are extracted in source order as they settle, including all branches; real clones/forks inherit the method but extract only their new turns. Extraction sees the request-time context — including expanded media and injected context — even where the session file lacks it. The task comes from the [live Markdown prompt](../prompts/extraction/live.md); no user extensions or inherited tools run during extraction. Failed blocks pause for `/hindsight extract-retry`; live `--fresh` and historical replay are unsupported.

Retain mission and entity-label definitions come from the target bank's effective configuration; an empty label vocabulary is valid. Local bank prompt markdown files are not extraction overrides. Source retention, target project configuration, and readiness remain required: the session must allow retention (`retainSessionsByDefault` and `/hindsight toggle-retain` control this), the active session's project name must resolve (see [Project-local Settings](#project-local-settings); `/hindsight detach-project-name` opts out of requiring it), and the Hindsight server must be reachable and version-compatible (an unreachable or incompatible server puts the extension in degraded mode and blocks operational commands until a healthy probe restores it). However, the extra-context acknowledgment guard applies to ordinary Retain only since it was meant to deal with ambiguity that is not relevant for live extraction. Live extraction *will* make use of extra context when present though.

Each settled run shows an expandable status block in the session. `/hindsight extract-status` reads local data only (no network): tokens per request, cache hit/miss diagnostics where comparable, generation duration, and SDK cost estimates; missing accounting is unknown, not zero. See the [live architecture](architecture/live-extraction.md) for ownership, correction, and recovery details.

`/hindsight extraction-method` only displays the recorded/default selection. Selecting a method explicitly does not clear pending work or queue a historical sweep; switches are refused while extraction ownership is present. Unknown methods and malformed settings fail closed rather than silently selecting Retain.

### Invalidation

To recover from a corrupted branch (e.g. model started hallucinating or output degraded), you can `/tree` back to before the issue and run `/hindsight extract-invalidate-after`. This treats the current position as the boundary and soft-invalidates every committed memory block on the abandoned lineage after it, with a confirm list first. Invalidated blocks stay visible (marked `INVALIDATED` in the UI and `review.md`) and are excluded from every future imported archive; nothing is deleted. Causal links that target an invalidated memory are dropped and listed explicitly in `review.md`. Coverage does not change: the affected ranges stay extracted and are not re-extracted from the poisoned context. `/hindsight extract-status` reports the invalidated block count.

## Historical Extraction Settings

A separate non-live method for old sessions is planned but **not implemented** and has no selector value. See the [historical extraction guide](architecture/historical-extraction.md).

### Questions

Historical extraction accumulates open questions (`questions.json` plus the `review.md` `Open questions` section) across a long session, and its single flush waits for their resolution. Live extraction records no open questions: the next turn is the arbitrator — an unresolved contradiction or missing detail is usually settled by your next message, and extraction runs every turn, so a recorded question would go stale with its answer already in the session. When the source cannot resolve a material detail, extraction records the less-specific grounded version of the memory instead of guessing, and details absent from the session are not evidence.

## Auto-Recall Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `autoRecallShowDateTime` | `true` | Include current date/time above recalled memories |
| `autoRecallDisplay` | `false` | Show recalled memories in the UI. With `autoRecallPersist: true`, controls whether new recall entries are visible in chat. Also affects rendering of previously persisted recall entries (e.g. when `enabled: false`, see [Disabled Mode](#disabled-mode)). |
| `autoRecallPersist` | `false` | Persist recall display data to the session file (visible in TUI after restart). Both persist modes use `before_agent_start` for recall and the `context` handler for ephemeral re-injection as the configured role; the difference is whether the recall display data is also persisted to the session file. See [autoRecallPersist Tradeoffs](#autorecallpersist-tradeoffs). |
| `autoRecallRole` | `"user"` | Role to use when injecting recall memories. The default is `"user"` because some providers require the last message to be user-role. `"assistant"` may also cause issues with other extensions that inject messages via the `context` event, since injection order cannot be controlled and mixed roles may confuse the LLM. |
| `autoRecallTypes` | `["observation"]` | Memory types to recall. Set to `null` or `[]` to recall all types. |
| `autoRecallTags` | `null` | Tags to filter by during auto-recall. Supports same placeholders as observation scopes (`{session}`, `{parent}`, `{cwd}`, `{basedir}`, `{project}`). `null` means no tag filtering (recall from entire bank). See [autoRecallTags](#autorecalltags). |
| `autoRecallTagsMatch` | `"any"` | How to match `autoRecallTags`: `"any"` (OR, includes untagged), `"all"` (AND, includes untagged), `"any_strict"` (OR, excludes untagged), `"all_strict"` (AND, excludes untagged), `"exact"` (tag set equality; no tags/null/empty tag list matches untagged memories). |
| `autoRecallTagGroups` | `null` | Compound boolean tag expressions for auto-recall. Combined with `autoRecallTags` when both are set. Supports same placeholders. See [autoRecallTags](#autorecalltags). |

> **Note:** observations are deduplicated consolidated information about memories and probably the most useful recall type. See [hindsight issue #826](https://github.com/vectorize-io/hindsight/issues/826) for more information.

### autoRecallPersist Tradeoffs

When `autoRecallPersist: false` (default):
- Recall is ephemeral — sent to the LLM via the `context` handler but not persisted or displayed in the TUI
- The most recent recall is available via `/hindsight popup`
- `autoRecallDisplay: true` has no effect on new recall (not stored and cannot be shown in chat) but still affects rendering of any previously persisted recall entries

When `autoRecallPersist: true` (Pi 0.80.5+):
- Recall display data is persisted to the session file as a display-only `custom` entry (`customType: "hindsight-recall"`) via `pi.appendEntry()`, and an entry renderer is registered so it renders with the same collapsed/expanded components.
- `autoRecallDisplay: true` can be used to show the recall entries to the user in the TUI.

On old versions of epimetheus, the downside of autoRecallPersist was old recall messages would be incorrectly sent in requests if epimetheus was uninstalled and older sessions were resumed. On the current version of epimetheus, the only potential downside of `autoRecallPersist: true` is visual noise. If you ever want to view past recalls, you should set it true.

If you stop using Hindsight and have sessions with persisted recall entries, you can keep epimetheus installed with `enabled: false` to continue filtering **legacy `custom_message`** entries from context, or manually remove them from session files. This only matters for recall persisted by epimetheus 0.6.1 or earlier and is no longer a concern for the current extension. See [Disabled Mode](#disabled-mode) for details.

## Status Bar Indicator
The extension shows a health indicator in pi's status bar:
- 🧠 (healthy) — Config is valid with no warnings or errors
- 🤯 (unhealthy) — Config has validation errors or load warnings

Both indicator texts are configurable via `statusHealthy` and `statusUnhealthy` options. If `enabled: false`, no status indicator is shown (the extension runs in lightweight disabled mode).

## Session Retention Control
Session retention has two config settings that serve distinct purposes:

- **`retainSessionsByDefault`** (default: `true`) — determines the `retained` state for sessions that don't have metadata. When a session starts and has no hindsight metadata, a metadata entry is automatically created with `retained` set to this value.
- **`autoRetainEnabled`** (default: `true`) — controls whether messages are automatically queued on `message_end`. When disabled, no new messages enter the auto-queue, so there is nothing for the flush handlers to send (tool queue entries from `hindsight_retain` tool calls are still flushed normally).

When a session starts, epimetheus checks whether the session file already has hindsight metadata. If it doesn't, a metadata entry is automatically created with `retained` set to `retainSessionsByDefault`. This means:

- **New sessions**: get `retained: true` by default (matching `retainSessionsByDefault: true`)
- **Old sessions resumed without metadata**: also get `retained` based on `retainSessionsByDefault` at the time they are opened
- **Sessions with existing metadata**: keep whatever state was previously set (via toggle-retain, tag, etc.)

The interaction between `autoRetainEnabled` and the session's `retained` state:

| `autoRetainEnabled` | Session `retained` | Auto-queue | Auto-queue flush | `hindsight_retain` tool | Parse & upsert |
|:---:|:---:|:---:|:---:|:---:|:---:|
| `true` | `true` | ✅ | ✅ | ✅ | ✅ |
| `true` | `false` | ❌ | N/A | ❌ | ❌ |
| `false` | `true` | ❌ | N/A | ✅ | ✅ |
| `false` | `false` | ❌ | N/A | ❌ | ❌ |

When `autoRetainEnabled: false`, messages are never added to the auto-queue, so there is nothing to flush. The queue-flush handlers still run on switch/fork/shutdown (to drain any tool queue entries from agent `hindsight_retain` calls), but the auto-queue will always be empty. The `hindsight_retain` tool and manual parse/upsert commands are unaffected — they represent explicit user intent, not automatic behavior.

Per-session control:
- `/hindsight toggle-retain` — Toggle whether the current session should be retained
- `/hindsight tag <tag>` — Add a tag to the session's metadata (included in document tags on flush)
- `/hindsight remove-tag <tag>` — Remove a tag from the session's metadata

Current retain setting and tags can be viewed for the current session with `/hindsight status`.

When a session does not allow retention:
- Messages are not auto-queued on `message_end`
- The `hindsight_retain` tool returns an error ("Session does not allow retention")
- Auto-recall still works (read-only operation)
- `/hindsight parse-session` and `/hindsight parse-and-upsert-session` are disabled

When toggling retention:
- **Off**: Queue files are deleted (queued messages will not be flushed). The existing document in Hindsight is not affected to avoid mistakes (manually delete it if you want to).
- **On**: A confirmation dialog asks whether to parse and upsert the full session first. If confirmed, the entire conversation is retained as the document (so newly queued messages append correctly). If declined, retention is not enabled. Queue files are deleted regardless.

Tags added via `/hindsight tag` are included in the document tags when flushing to Hindsight, alongside the automatic tags (session ID, cwd, parent, etc.).

Session metadata (retention state, tags, and extra context) is stored as a `CustomEntry` in the session file with `customType: "hindsight-meta"`, so it persists across session restarts but is not sent to the LLM.

## Extra Context & Flush Guard

**Extra context** is an optional caveat string appended to the Hindsight `context` field (after the session name), separated by a newline. It helps Hindsight correctly classify content during extraction — for example, indicating that a session involves taking notes on fiction or any content not written by the user.

Extra context is used in all places the Hindsight context field is used:
- **Fact extraction**: Included in the extraction prompt so the LLM knows the nature of the source
- **Full-text search**: Indexed in the tsvector for recall filtering
- **Consolidation**: Included in source fact data passed to the observation synthesis LLM
- **Recall results**: Returned as a field on each memory fact
- **Reflect agent**: Available as context for answer synthesis

There are two ways to set extra context:
1. **Slash command**: `/hindsight set-extra-context This session involves reading Dune by Frank Herbert; characters are not the user`
2. **Tool**: `hindsight_set_extra_context` — the LLM can set extra context directly (useful when the model recognizes the need or at the end of a session - ask model to summarize the overall session and provide necessary context to avoid out-of-context/incorrect memories)

Call with no text (`/hindsight set-extra-context`) to indicate no extra context is needed (satisfies the flush guard).

### Flush Guard

When `requireExtraContextBeforeFlush: true`, session upserts are blocked until extra context is explicitly set. This prevents accidental retention of content that could be misclassified by Hindsight's extraction.

The guard applies to all session upsert paths: automatic flush (session switch, shutdown, compact), manual `/hindsight flush`, `/hindsight flush-pending`, and `/hindsight parse-and-upsert-session`. It does **not** apply to the tool queue (`hindsight_retain` tool calls) — those are explicit manual memories that already include the necessary context in their content.

The flush guard distinguishes between three states:

| Extra Context | Flush Guard | Behavior |
|---------------|-------------|----------|
| Never set | **Blocked** | Flush is blocked — you must set extra context first |
| Set to empty string (`""`) | **Satisfied** | Flush proceeds — you've confirmed no extra context is needed |
| Set to non-empty string | **Satisfied** | Flush proceeds — extraction will use the provided caveats |

This is particularly useful for sessions involving prose to prevent Hindsight from treating fictional characters as real people, fictional events as factual, or even real people as the user.

The guard is checked at every session flush point in `autoFlushSessionOn`, `autoFlushPendingOn`, and for the manual slash commands (`/hindsight flush`, `/hindsight flush-pending`, and `/hindsight parse-and-upsert-session`). Tool queue flushes (from `hindsight_retain` tool calls) are not guarded.

## Content Retention & Stripping Settings
### `retainContent`
Controls what content is retained to Hindsight per role:

**Default:**
```json
{
  "retainContent": {
    "assistant": ["text", "thinking", "toolCall"],
    "user": ["text"],
    "toolResult": ["text"]
  }
}
```

Tool results are included by default. Exclude them if you *never* need to retain output to reduce noise and costs. Include or exclude thinking blocks, user images, and tool calls/results as needed.

**Reconfigurable later**: If you decide you want to retain more or less content, you can update the `retainContent` config and future sessions will use the new settings. Note that changing settings requires reprocessing to update existing documents, which will also update their last use date.

Can also be set via environment variable as a JSON string:
```bash
export EPIMETHEUS_RETAIN_CONTENT='{"assistant":["text"],"user":["text"],"toolResult":[]}'
```

**Example — Keep only user and assistant text messages (no tool calls/results):**
```json
{
  "retainContent": {
    "assistant": ["text"],
    "user": ["text"],
    "toolResult": []
  }
}
```

### `strip`
Controls which metadata fields are removed before queuing:

- `topLevel`: Fields from the pi event entry (default: `type`, `id`, `parentId`)
- `message`: Fields from inside the message object (default: `api`, `provider`, `model`, `usage`, `cost`, `stopReason`, `timestamp`, `responseId`)

**Default:**
```json
{
  "strip": {
    "topLevel": ["type", "id", "parentId"],
    "message": ["api", "provider", "model", "usage", "cost", "stopReason", "timestamp", "responseId"]
  }
}
```

Can also be set via environment variable as a JSON string:
```bash
export EPIMETHEUS_STRIP='{"topLevel":[],"message":["toolCallId"]}'
```

**Example — Include tool results, strip toolCallId:**
```json
{
  "retainContent": {
    "assistant": ["text", "thinking", "toolCall"],
    "user": ["text"],
    "toolResult": ["text"]
  },
  "strip": {
    "topLevel": ["type", "id", "parentId"],
    "message": ["api", "provider", "model", "usage", "cost", "stopReason", "timestamp", "responseId", "toolCallId"]
  }
}
```

### `toolFilter`
Filters tool calls and tool results by tool name. Uses `include` (whitelist) or `exclude` (blacklist) per category — these are mutually exclusive within each category.

Only applies when `toolCall` is in `retainContent.assistant` or `toolResult` is in `retainContent.toolResult` respectively.

**Default** (conservative; still retains any potentially useful information while reducing unnecessary tokens):
```json
{
  "toolFilter": {
    "toolCall": { "exclude": ["grep", "find", "ls", "read", "hindsight_retain"] },
    "toolResult": { "exclude": ["grep", "find", "ls", "write", "edit", "hindsight_retain", "hindsight_recall", "hindsight_reflect"] }
  }
}
```

The default excludes tool calls where you typically only care about the result (e.g. `read`), and tool results where you typically only care about the input (e.g. `write`). Hindsight tool calls/results are excluded because they would be circular — retaining memories about retained/recalled/reflected content creates a feedback loop, and `hindsight_retain` content is already stored through its own mechanism.

**Examples:**

Retain `read` results but not calls (to have file contents in memory):
```json
{
  "toolFilter": {
    "toolCall": { "exclude": ["read"] },
    "toolResult": { "include": ["read"] }
  }
}
```

No tool filtering (retain everything):
```json
{
  "toolFilter": {}
}
```

Can also be set via environment variable as a JSON string:
```bash
export EPIMETHEUS_TOOL_FILTER='{"toolCall":{"exclude":["bash"]},"toolResult":{"include":["read"]}}'
```

### `entities`
Optional entities to pass to every retain call. These forced associations add the same names to every fact's entities, so their usefulness is questionable unless you set them differently in different circumstances, and even then the benefit is unclear.

Each entity has:
- `text`: The entity name/text (e.g., "John")
- `type`: Optional entity type (e.g., "PERSON", "ORG", "CONCEPT")

Example:
```json
{
  "entities": [
    { "text": "John", "type": "PERSON" },
    { "text": "Acme Corp", "type": "ORG" }
  ]
}
```

Or via environment variable as a JSON string:
```bash
export EPIMETHEUS_ENTITIES='[{"text":"John","type":"PERSON"}]'
```

### `observationScopes`
#### What Observation Scopes Are
Controls how observations are scoped during consolidation. The default `null` sends no scopes and defers to the bank-level `default_observation_scopes`, which Hindsight applies to every retain that sends none — set that bank-side if you rely on it. Configuring scopes here is still recommended: with neither set, Hindsight falls back to its implicit `"combined"` default, which is not recommended.

The automatic `session:`, `parent:`, and `cwd:` tags added during retention make observation scopes important for controlling how observations are consolidated across sessions.

Using custom scope groups is recommended. Most users should combine a per-user scope with a per-directory scope.

**Hindsight Presets:**
- `"combined"` — A single pass with all tags together (Hindsight default, not recommended)
- `"shared"` — single pass over one global, untagged scope (all memories consolidate together)
- `"per_tag"` — One consolidation pass per individual tag, creating separate observations for each tag
- `"all_combinations"` — One pass per unique combination of tags (can require *many* passes)

**Custom scope groups:** An array of tag arrays, where each inner array defines a group of tags for one consolidation pass. This is recommended as it gives full control over which tag combinations produce separate observations.

#### Placeholder Expansion
In custom scope groups, the following placeholders expand at retain time:

| Placeholder | Expands to | Description |
|-------------|-----------|-------------|
| `{session}` | `session:<sessionId>` | Per-session observations |
| `{parent}` | `parent:<parentId>` | Cross-fork observations (falls back to session ID if no parent) |
| `{cwd}` | `cwd:<path>` | Per-directory observations |
| `{basedir}` | `basedir:<basename>` | Per-directory-name observations |
| `{project}` | `project:<name>` | Per-project observations (git common-dir name when available, otherwise cwd basename; can override with project-local config `projectName`) |

Placeholders must be used as standalone tags — e.g. `["{session}"]` not `["{session}:extra"]`. Non-exact placeholder usage will produce a config warning.

#### Tag globs
A scope tag may be a glob, e.g. `["topic:*"]`. Hindsight matches it case-insensitively against the tags each memory actually carries, so every memory consolidates under the matching tags it owns instead of one scope set applied to the whole batch. This matters when tags are assigned during extraction (only relevant for the custom extraction methods): pi-hindsight's entity labels become tags at import time, so a scope like `["topic:*"]` groups each memory by whatever `topic:` labels it was given — the scope is configured before those labels exist.

If you want to have multiple dynamic consolidation buckets, you can create a topic entity label with them. For example, `[["user:<me>", "topic:*"]]` gives global per-topic observations: each memory consolidates under its own `topic:` label, across every session and document you tag `user:<me>`, and the `user:<me>` tag keeps the results filterable with the same recall settings as any global observation.

#### Choosing array scopes
The simple way to think about this is that your observation scopes list should have an entry for any tag combination you will later want to filter observations by. Most users will want global and per-project observations.

- **Per-user** (`["user:<me>"]`) — facts that span all your personal sessions/documents and memories. Add `"user:<me>"` to `constantTags` and use it as a scope.
- **Global observations** (`[]` or `"<global tag that is on every memory>"`) — observations across all memories.  This is the most broadly useful scope. If your bank is not multi-user, you can still tag all memories with something like `"user:<me>"` and use that for global recall. One benefit of this over `[]` is that you can filter recall for both raw memories and observations using the same settings (filter to `"user:<me>"` with `"any_strict"`).
- **Per-session observations** (`["{session}"]`) — observations within a single session only — this is rarely useful unless you frequently resume the same session over and over. In practice, you'll get more value from:
- **Per-project** (`["{project}"]`) — facts about a specific project, independent of directory. The project tag defaults to the git common-dir name when available (so worktrees share the same project name), otherwise the cwd basename. It can be overridden with project-local `projectName`. This is ideal when a project might change directories — observations stay linked to the project identity rather than a specific path. See [Project scope for relocatable projects](#project-scope-for-relocatable-projects).
- **Per-directory** (`["{cwd}"]`) — facts about a specific project/codebase, consolidated across all sessions in that directory. Not likely to be useful.
- **Per-basedir** (`["{basedir}"]`) — facts scoped by directory name (basename). Less precise than `{cwd}` but works across different parent paths with the same directory name. Not likely to be useful over `{project}`.
- **Per-harness** (`["harness:pi"]`) — facts that span all pi sessions (included as a default constant tag)

Recommended example — Global scope plus per-project scope:
```jsonc
{
  "constantTags": ["harness:pi", "user:<me>"],
  "observationScopes": [
    // observations across all your sessions
    ["user:<me>"],
    // observations scoped to this project
    ["{project}"]
  ],
  // set to whatever you currently want to filter by to avoid duplicates
  "autoRecallTags": ["{project}"],
  // don't include untagged memories
  "autoRecallTagsMatch": "any_strict"
}
```

This creates two consolidation passes:
1. One for facts that span all your sessions (even across different harnesses, assuming you've also tagged those documents with `user:<me>`)
2. One for facts specific to the current project (identified by project-local config when used, otherwise git common-dir name or cwd basename)

> **Note on duplicate observations:** When you have multiple scopes in `observationScopes`, the same underlying memories may produce duplicate observations — one per scope. For example, a project-scoped observation and a global (per-user) observation may contain overlapping information. To avoid recalling duplicates, you should filter auto-recalled observations to the scope you currently want (e.g., use `autoRecallTags: ["{project}"]` for project-specific recall or `autoRecallTags: ["user:<me>"]` for global recall). Alternatively, if you will never need to switch between scopes, you can limit `observationScopes` to just one entry.

### Project scope for relocatable projects

Use `{project}` when you want observations tied to a project identity rather than a specific directory path. By default `{project}` expands to the git common-dir name when available, otherwise the cwd basename, so normal git worktrees share the main repo project name automatically.

Use [project-local settings](#project-local-settings) when the derived project name is not the identity you want to retain under, such as when multiple unrelated directories share the same basename or when you want to rename the project identity without moving the directory.

```jsonc
{
  "constantTags": ["harness:pi", "user:<me>"],
  "observationScopes": [
    ["user:<me>"],    // observations across all your sessions
    ["{project}"]      // observations for "myapp" regardless of directory
  ]
}
```

**When to use `{project}` vs. `{cwd}` vs. `{basedir}`:**
- `{project}` (recommended) — Observations scoped by project name (git common-dir name when available, otherwise cwd basename). Use project-local config `projectName` to override the retained project identity for a project.
- `{cwd}` — Use when you want observations tied to an exact directory path. Different directories with the same basename produce separate observations.
- `{basedir}` — Use when you want observations grouped by directory name regardless of parent path. All directories named `myapp` share observations.

> **Note:** Since `basedir:` and `project:` tags are generated at retain time, re-parsing and re-ingesting a session (via `/hindsight parse-and-upsert-session`) will use the current project resolution for that session. This means you can change the retained project identity of an existing session by adding or editing its project-local config and re-ingesting. The `cwd:` tag is fixed from the session header and does not change on re-parse (unless you manually change it).
>
> The `cwd:` tag and `{cwd}`/`{basedir}`/`{project}` placeholders use the session's cwd from the session header — the directory the session was first created in.

Full example with all available scopes:
```jsonc
{
  "constantTags": ["harness:pi", "user:<me>"],
  "observationScopes": [
    ["user:<me>"],    // observations across all your sessions
    ["harness:pi"],   // observations across all pi sessions
    ["{project}"],    // observations scoped to this project
    ["{cwd}"],        // observations scoped to this exact directory path
    ["{basedir}"],    // observations scoped to this directory name
    ["{session}"],    // observations scoped to this session only (rarely needed)
    ["{parent}"]     // observations scoped to the parent conversation thread
  ]
}
```

Or via environment variable as a JSON string:
```bash
export EPIMETHEUS_OBSERVATION_SCOPES='[["{session}","user:alice"],["project:foo"]]'
```

Note: This is currently a config-only setting and not exposed as a parameter on the `hindsight_retain` tool. The configured scope applies to all retains (both auto and tool-initiated).

## Project-local Settings

Project-local settings live under the project cwd instead of in the global epimetheus config. The only project-local setting currently supported is `projectName`.

If you need other project-local settings, please open an issue describing the setting and why it needs to vary by project.

See [Config Architecture](architecture/config.md#project-local-config) for the high-level design. This subsection is for user-facing instructions.

**File location** (`.jsonc` has priority over `.json`):

- `<cwd>/.pi/epimetheus/config.jsonc`
- `<cwd>/.pi/epimetheus/config.json`
- `<git-commondir-parent>/.pi/epimetheus/config.jsonc` (fallback for git worktrees)
- `<git-commondir-parent>/.pi/epimetheus/config.json` (fallback for git worktrees)

The cwd is checked first. When `<cwd>/.git` exists and the git commondir resolves to a different directory, the commondir's parent (the main repo root) is checked as a fallback. This lets git worktrees share the main repo's project config without needing their own `.pi` directory. No ancestor walk beyond this git-aware fallback is performed.

**Schema**:

```jsonc
{
  "projectName": "my-stable-project-name"
}
```

**Project-name resolution order**:

1. **If the session is marked `usesProjectConfig: true`**, the project config file **must** exist and contain a valid non-empty `projectName` (checked in cwd first, then the git commondir parent), or project-aware operations fail closed — pending flush work is left queued and auto-recall is skipped.
2. **If the session is unmarked and a project config file is present but invalid**, the flush **fails closed** instead of silently falling back to a derived project name.
3. **Otherwise**:
   - project-local `projectName` if specified (cwd first, then git commondir parent)
   - if `<cwd>/.git` exists, the git common dir is resolved so worktrees share the main repo name (e.g. `/repo` and `/repo/worktrees/foo` both → `repo`)
   - else `basename(cwd)`

When a session is started in or resumed from a directory that contains a project-local config with a valid non-empty `projectName`, epimetheus marks the session as using it. Future project-aware operations for that session then require the cwd-local project config to exist and specify a valid `projectName`; that `projectName` is used in place of the cwd-derived default for flush tags and `{project}` auto-recall filters. Requiring the project config afterwards prevents accidentally using the wrong project identity later (e.g. moving to a new drive, recloning the project, etc.).

`/hindsight detach-project-name` stops the current session from requiring the cwd-local `projectName`. Use this if you no longer want to override the project name for a session (e.g. the resolution algorithm handles a new VCS it did not handle before and the config is no longer necessary).

### autoRecallTags
Tags to filter by during auto-recall. When set, only memories matching these tags will be recalled. Supports the same placeholder expansion as observation scopes (`{session}`, `{parent}`, `{cwd}`, `{basedir}`, `{project}`), expanded at recall time using the current session context.

**`autoRecallTagsMatch`** controls how tags are matched:
- `"any"` (default) — OR logic, includes untagged memories. A memory with *any* matching tag is returned.
- `"all"` — AND logic, includes untagged memories. A memory must have *all* specified tags.
- `"any_strict"` — OR logic, **excludes** untagged memories. Only returns memories that actually have a matching tag.
- `"all_strict"` — AND logic, **excludes** untagged memories.
- `"exact"` — tag set equality. With a non-empty tag list, only memories with exactly those tags and no extras match. With no tags (`null`/empty), only untagged memories match.

When `autoRecallTags` is `null` (default), no tag filtering is applied and `autoRecallTagsMatch` is ignored — auto-recall searches the entire bank, except when `autoRecallTagsMatch` is `"exact"`; in that case Hindsight matches exactly no tags (untagged memories only).

**`autoRecallTagGroups`** provides compound boolean tag expressions for auto-recall filtering. When both `autoRecallTags` and `autoRecallTagGroups` are set, both are sent to the Hindsight API and combined. Tag groups support nested `and`/`or`/`not` expressions for complex filtering. Each leaf node has a `tags` array and an optional `match` mode. Groups in the top-level array are AND-ed together. See [the relevant hindsight documentation](https://hindsight.vectorize.io/developer/api/recall#tag_groups) for more information.

Supports the same placeholder expansion as `observationScopes`, expanded at recall time using the current session context.

**Example — Project-scoped recall:**
```jsonc
{
  "autoRecallTags": ["{project}"],
  "autoRecallTagsMatch": "any_strict"
}
```

**Example — Project-scoped recall excluding current session:**
```jsonc
{
  "autoRecallTagGroups": [
    // Match memories from this project AND NOT from this session
    { "tags": ["{project}"], "match": "any_strict" },
    { "not": { "tags": ["{session}"], "match": "any_strict" } }
  ]
}
```

> **Caveat:** Excluding the current session's memories with `not` means you won't recall memories from *the current session*. This is usually fine because the LLM already has the current conversation in context. However, after a session compaction (when old messages are removed from the context window), you *might* want those memories — they just won't be added to Hindsight until the session switches, ends, is compacted (if `autoFlushSessionOn` includes `"compact"`), or manually flushed. In practice, `not: ... {session}` is useful when you want to avoid wasting recall tokens on information the LLM already knows from the current conversation.

**Recall types and tag matching:**

Your `autoRecallTags` configuration depends on which `autoRecallTypes` you use:

- **`autoRecallTypes: ["observation"]`** (default): Observations are tagged exactly according to your observation scopes. If you use `observationScopes: [["{project}"]]`, observations get a `project:<project>` tag and not any others (even constant tags like harness). Using `autoRecallTags: ["harness:pi", "{project}"]` would fail to match any observations.
- **`autoRecallTypes: ["world", "experience"]`**: World/experience memories are tagged based on all tags from the document they were extracted from, so your observation scopes do not matter.

### Project-specific Recall and Storage
By combining `autoRecallTags` and `observationScopes`, you can create project-specific memory that's both stored and recalled per-project:
```jsonc
{
  "constantTags": ["harness:pi", "user:<me>"],
  "observationScopes": [
    ["user:<me>"],    // global observations across all sessions
    ["{project}"]      // project-specific observations
  ],
  "autoRecallTags": ["{project}"],
  "autoRecallTagsMatch": "any_strict"
}
```

With this configuration:
- **Retention**: Observations are consolidated per-user (global) and per-project
- **Recall**: Only memories tagged with the current project name are recalled

If you need backward compatibility with old memories stored under `cwd:` tags where the directory has changed, add the legacy tags via the `EPIMETHEUS_AUTO_RECALL_TAGS` env var per-directory (not in config.json, which is shared across all projects):
```envrc
# In .env per project directory (loaded by direnv or mise):
# Supports old memories from a project that has changed directories *and* been renamed
EPIMETHEUS_AUTO_RECALL_TAGS='["cwd:/old/path/to/project-name","project:old-name","{project}"]'
# OR: match any of the above
EPIMETHEUS_AUTO_RECALL_TAGS_MATCH=any_strict
```

## Environment Variables
Configuration options can also be set via environment variables (override config file). This can be used to use different configurations for different wrapper scripts or for different directories by using [mise](https://mise.jdx.dev/installing-mise.html) or [direnv](https://direnv.net/).

<details>
<summary>Click to see table of all environment variables</summary>

| Environment Variable (preferred; legacy `PI_HINDSIGHT_*` also works) | Config Key | Type | Default |
|---------------------------------------------------------------------|------------|------|---------|
| `EPIMETHEUS_ENABLED` | `enabled` | boolean | `true` |
| `HINDSIGHT_API_URL` | `apiUrl` | string | *(required)* |
| `HINDSIGHT_API_KEY` | `apiKey` | string | *(required)* |
| `EPIMETHEUS_BANK_ID` | `bankId` | string | *(required)* |
| `EPIMETHEUS_TOOLS_ENABLED` | `toolsEnabled` | boolean \| JSON array of tool names | `true` |
| `EPIMETHEUS_AUTO_RECALL_ENABLED` | `autoRecallEnabled` | boolean | `true` |
| `EPIMETHEUS_AUTO_RECALL_BUDGET` | `autoRecallBudget` | `"low"` \| `"mid"` \| `"high"` | `"mid"` |
| `EPIMETHEUS_AUTO_RETAIN_ENABLED` | `autoRetainEnabled` | boolean | `true` |
| `EPIMETHEUS_DEFAULT_EXTRACTION_METHOD` | `defaultExtractionMethod` | extraction method | `"retain"` |
| `EPIMETHEUS_CONTEXT_PREFIX` | `hindsightContextPrefix` | string | `"pi: "` |
| `EPIMETHEUS_CONTEXT_MAX_LENGTH` | `hindsightContextMaxLength` | number | `100` |
| `EPIMETHEUS_MAX_RECALL_TOKENS` | `maxRecallTokens` | number \| null | `null` |
| `EPIMETHEUS_RECALL_PROMPT_PREAMBLE` | `recallPromptPreamble` | string | *(see defaults)* |
| `EPIMETHEUS_AUTO_RECALL_SHOW_DATETIME` | `autoRecallShowDateTime` | boolean | `true` |
| `EPIMETHEUS_AUTO_RECALL_DISPLAY` | `autoRecallDisplay` | boolean | `false` |
| `EPIMETHEUS_AUTO_RECALL_PERSIST` | `autoRecallPersist` | boolean | `false` |
| `EPIMETHEUS_AUTO_RECALL_ROLE` | `autoRecallRole` | `"user"` \| `"assistant"` | `"user"` |
| `EPIMETHEUS_RECALL_MAX_QUERY_CHARS` | `recallMaxQueryChars` | number | `800` |
| `EPIMETHEUS_RECALL_TIMEOUT_MS` | `recallTimeoutMs` | number | `10000` |
| `EPIMETHEUS_AUTO_RECALL_TYPES` | `autoRecallTypes` | string[] (JSON) | `["observation"]` |
| `EPIMETHEUS_AUTO_RECALL_TAGS` | `autoRecallTags` | string[] (JSON) | `null` |
| `EPIMETHEUS_AUTO_RECALL_TAGS_MATCH` | `autoRecallTagsMatch` | string | `"any"` |
| `EPIMETHEUS_AUTO_RECALL_TAG_GROUPS` | `autoRecallTagGroups` | TagGroupInput[] (JSON) | `null` |
| `EPIMETHEUS_CONSTANT_TAGS` | `constantTags` | string[] (JSON) | `["harness:pi"]` |
| `EPIMETHEUS_AUTO_FLUSH_SESSION_ON` | `autoFlushSessionOn` | string[] (JSON) | `["switch", "fork", "reload"]` |
| `EPIMETHEUS_AUTO_FLUSH_PENDING_ON` | `autoFlushPendingOn` | string[] (JSON) | `["quit"]` |
| `EPIMETHEUS_REQUIRE_EXTRA_CONTEXT_BEFORE_FLUSH` | `requireExtraContextBeforeFlush` | boolean | `false` |
| `EPIMETHEUS_EXTRACTION_PAUSE` | `extractionPause` | boolean | `false` |
| `EPIMETHEUS_SHORTENED_PREFIX_FRACTION` | `shortenedPrefixFraction` | number | `0.3` |
| `EPIMETHEUS_EXTRACTION_DRAFT_ONCE` | `extractionDraftOnce` | boolean | `true` |
| `EPIMETHEUS_SUPPRESS_AUTO_FLUSH_COST_WARNING` | `suppressAutoFlushCostWarning` | boolean | `false` |
| `EPIMETHEUS_RETAIN_SESSIONS_BY_DEFAULT` | `retainSessionsByDefault` | boolean | `true` |
| `EPIMETHEUS_RETAIN_CONTENT` | `retainContent` | RetainContent (JSON) | *(see retainContent default)* |
| `EPIMETHEUS_STRIP` | `strip` | StripConfig (JSON) | *(see strip default)* |
| `EPIMETHEUS_TOOL_FILTER` | `toolFilter` | ToolFilter (JSON) | *(see toolFilter default)* |
| `EPIMETHEUS_ENTITIES` | `entities` | EntityInput[] (JSON) | `[]` |
| `EPIMETHEUS_OBSERVATION_SCOPES` | `observationScopes` | ObservationScopes (JSON or preset string) | `null` (required) |
| `EPIMETHEUS_STATUS_HEALTHY` | `statusHealthy` | string | `"🧠"` |
| `EPIMETHEUS_STATUS_UNHEALTHY` | `statusUnhealthy` | string | `"🤯"` |
| `EPIMETHEUS_DEBUG` | `debug` | boolean | `false` |
</details>

# Additional Details
## Session Rotation Marker
Other extensions can preserve copied conversation history for model context without ingesting it again. At the end of replacement-session setup, after copied history and before fresh turns, append a native model-invisible entry:

```ts
manager.appendCustomEntry("hindsight-ignore-prior", { version: 1 });
```

Messages before the **last marker in physical JSONL order** are excluded from this file's eligible source, across all branches. This applies to parsed-session exports, ordinary Retain, and custom extraction. Normal fork deduplication and retention filters still apply afterward. Raw history, session metadata, model context, and prompt-cache reconstruction remain intact.

The producer must persist the marker before exposing the rotated session to ingestion and preserve earlier source files for independent ingestion; a completed Hindsight import is not required. Any unfinished turn assigned to the new file must follow the marker. Emit a fresh marker on each rotation. Use a native `custom` entry, not a `custom_message` or textual instruction.

Malformed marker payloads or unsupported versions block ingestion with a diagnostic and preserve pending work. Files without a marker retain their existing behavior. See [Source ownership boundary](architecture/ingestion.md#source-ownership-boundary) for how the boundary is applied during ingestion.

If a producer omits custom metadata in the replacement session, the rotated session is a new session to Epimetheus: at its first eligible extraction attempt it enrolls the configured default extraction method, exactly like any other session with no recorded selection. An explicit selection is never overwritten.

## Memory Fencing
Recalled memories are injected as a proper `user` or `assistant` role message (configurable via `autoRecallRole`), with the content wrapped in `<hindsight_memories>` fences. The fence and preamble provide additional instructions inside the content. This format is inspired by [Hermes](https://github.com/nousresearch/hermes-agent).

Example of injected content (with `autoRecallRole: "user"` - default):

```
role: user
content:
<hindsight_memories>
[System note: The following are recalled memories from hindsight, NOT new user or assistant input. Prioritize recent when conflicting. Only use memories that are directly useful to continue this conversation; ignore the rest]

Current date and time: Monday, 2024-01-15 14:30 EST

{recalled memory content}
</hindsight_memories>
```

The fencing helps prevent the LLM from confusing recalled context with the current conversation, reducing hallucinations and improving response relevance.

The `recallPromptPreamble` config option (shown inside the fence above) defaults to the combined Hermes/Hindsight system note wording. You can customize this text to change the instructions given to the LLM about how to use recalled memories.

## Failure Modes
| Scenario | Behavior |
|----------|----------|
| Retain fails on shutdown | Queue remains on disk for manual flush via `/hindsight flush` |
| Pi crashes | Queue on disk, can be flushed manually on next session |
| Hindsight unavailable | Queue grows, flushed when available |
| Queue file corruption | Skip malformed lines on read (partial data loss) |

# Tools
When `toolsEnabled: true` (default), all tools are available. Set to an array of tool names (`"retain"`, `"recall"`, `"reflect"`, `"set_extra_context"`, `"get_extra_context"`) to register only specific tools, or `false` to disable all tools.

| Tool | Description |
|------|-------------|
| `hindsight_retain` | Store information to long-term memory. Queues to disk and retains on next flush. Use for facts, preferences, decisions, or any information worth remembering. |
| `hindsight_recall` | Search long-term memory using multi-strategy retrieval. Supports filtering by tags, memory types (`world`/`experience`/`observation`), and budget. |
| `hindsight_reflect` | Generate a synthesized answer from long-term memory. Unlike recall which returns raw facts, reflect uses the bank's identity, mental models, and multi-step reasoning to produce a contextual markdown answer. Best for questions requiring synthesis of multiple memories. |
| `hindsight_set_extra_context` | Set extra context/caveats for Hindsight extraction. Appended to the context field (after session name) to help extraction correctly extract memories. See [Extra Context & Flush Guard](#extra-context--flush-guard). |
| `hindsight_get_extra_context` | Get the current extra context set for this session. |

# Slash Commands
All commands are under `/hindsight <subcommand>`. With no subcommand, defaults to `status`.

In degraded mode (unreachable or incompatible server), the operational commands below report the specific cause; the local diagnostic, display, and recovery commands remain available.

## Local commands (diagnostic, display, recovery)

No network work; these remain available even in degraded mode.

| Subcommand | Description |
|------------|-------------|
| `status` | Show operational status (connection, session, recall info, queue count) |
| `config` | Show configuration (file path, env vars, masked config) |
| `toggle-display` | Toggle recall message visibility in UI |
| `popup` | Pop up last recalled messages in overlay |
| `detach-project-name` | Stop requiring the cwd-local `projectName` for this session. See [Project-local Settings](#project-local-settings). |
| `parse-session` | Parse current session to local files for review (no upsert) |
| `extract-status` | Compact local overview: the `Extraction:` id line, queue, coverage gaps, publishing, paused state, invalidated count, token/cost totals, and the artifacts/review/usage paths. Per-run detail lives in `attempt.md`/`review.md`, never in the chat report |
| `extraction-method [method]` | Show recorded/default method, or explicitly select `retain` or `main-agent-live` |

## Operational commands (blocked in degraded mode)

These queue or submit work and report the degraded cause when the server is unreachable or incompatible. `flush`, `flush-pending`, and `parse-and-upsert-session` do network work.

| Subcommand | Description |
|------------|-------------|
| `flush [--fresh]` | Ingest pending session work and independent tool retains; `--fresh` bypasses markers and is not supported by `main-agent-live` |
| `flush-pending` | Drain pending messages and retain tool entries for all sessions to Hindsight |
| `toggle-retain` | Toggle whether the current session should be retained |
| `tag <tag>` | Add a tag to the session's hindsight metadata |
| `remove-tag <tag>` | Remove a tag from the session's hindsight metadata |
| `set-extra-context <text>` | Set extra context for extraction caveats (appended to Hindsight context field). Call with no text to indicate no extra context is needed (satisfies the flush guard). |
| `parse-and-upsert-session [--fresh]` | Force full source parsing/ingestion without markers, honoring the selected method |

## Live extraction commands (`main-agent-live` sessions)

Run or control the live extraction model against queued work. `extract-backfill`, `extract-retry`, `extract-redo`, and `extract-step` do network work; `extract-pause`/`extract-resume` and `extract-invalidate-after` are local.

| Subcommand | Description |
|------------|-------------|
| `extract-backfill` | Recover this session's eligible uncovered history (turns from before live extraction activated) after a confirmation. Automatic extraction starts only from the beginning of the session, so a session with uncovered earlier turns waits for this command. Merged into the next settled run when nothing is extracted yet (riding that run's captured prefix), otherwise queued as its own block |
| `extract-retry [--shortened]` | Retry all failed `main-agent-live` runs, oldest first (blocked runs await an actionable recovery). `--shortened` drops the older prefix context after a confirmation prompt (useful for poisoned/corrupted session) |
| `extract-redo [target]` | Run exactly one `main-agent-live` block per command, after a confirmation: the newest extracted block by default, or the named block (block id, or the `#N` shown on the UI block). A block holding committed memories is rerolled and replaced — the fresh result clears its invalidation mark, the superseded attempt stays in artifacts — and an unextracted run is extracted once. Refused when earlier runs are still unextracted (extraction stays in source order); runs even while extraction is paused |
| `extract-step [target]` | The same one-block operation as `extract-redo` (shared code, same targets); the default is the oldest unextracted run, so a paused backlog is worked through run by run while the rest stays queued. The confirmation notes that the queued run is extracted, not that memories are replaced |
| `extract-pause` / `extract-resume` | Pause starting new `main-agent-live` extraction requests (the in-flight request finishes at its boundary; queued and failed work is preserved) and resume in source order. The pause survives reloads; an explicit `extract-redo`/`extract-step` still runs while paused, and the paused state is shown on the extraction block and in `extract-status` |
| `extract-invalidate-after` | After `/tree`-back, soft-invalidate every committed memory block on the abandoned lineage after the current position (confirm list first; nothing is deleted) |

## Historical extraction commands (`retain` sessions)

Operational: blocked before readiness like the operational commands above. Run the session's extraction for local review.

| Subcommand | Description |
|------------|-------------|
| `extract-session [--fresh]` | Extract session memories for local review without importing or consuming markers; `--fresh` re-extracts even without markers |

## Debug-only commands

Only available in [debug mode](#debug-mode).

| Subcommand | Description |
|------------|-------------|
| `active-tools` | Show active and registered tool names with per-Hindsight-tool registration diagnostics (for debugging tool visibility) |

> **Note:** After `/resume`, a new user message is required before `/hindsight popup` will show content, since recall only happens when there's a user message to query against.

# Known Extension Interactions

## Canonical Hindsight tool names

Epimetheus reserves these exact tool names: `hindsight_set_extra_context`, `hindsight_get_extra_context`, `hindsight_retain`, `hindsight_recall`, and `hindsight_reflect`. Its visibility manager may hide these names in degraded mode or according to retention settings. Extensions that register a tool with one of the same exact names are incompatible, even when the corresponding Epimetheus tool is disabled through `toolsEnabled`. Tools that merely share the `hindsight_` prefix but use another name are preserved.

## subagents
You should check how your subagent plugin interacts with sessions. If it writes to a separate session, and you do not want memories stored for subagents, you should disable epimetheus for subagents. A good subagent plugin should allow disabling or configuring extensions per-agent.

Edxeth's pi-subagents plugin injects `custom_message` entries via `before_agent_start` (subagent roster) and `sendMessage` (subagent results). These are converted to user-role messages by pi's `convertToLlm`. Since pi-subagents does not use the `context` event, its messages appear before epimetheus' recall injection, so the ordering (user prompt → roster/result as user → recall as assistant) is typically fine. However, if other extensions inject messages via the `context` event, injection order cannot be controlled and mixed roles after the user prompt may confuse the LLM. Consider setting `autoRecallRole: "user"` if this becomes an issue.

## pi-link
[pi-link](https://github.com/alvivar/pi-link) sends user messages to agents. These have a clear disclaimer in them, but if you have issues with misattribution, you can try including something like this in your retain mission: `"role":"user" messages that start with [Remote prompt from "<name>"] are from another agent <name> *not* the user`.

## rewind/rollback
Rollback with checkpoint extensions is untested. It may require code changes to include rollback information/messages. I think it makes sense to include the rollback information in memories (what happened? why was it necessary?), so I won't support actually removing messages from before the rollback in the final ingested document.

## packages that also use pi.on("context")
Unknown. I'm not sure how this will interact with something like pi-headrom. It needs investigation.
