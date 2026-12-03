# Changelog

## Pending

### Added

- **Experimental `main-agent-live` extraction** — a custom extraction method that continues the main agent's own conversation in the background to extract memories, using the frozen foreground model and settings (no separate extractor model or chunk budget). Every settled run becomes one extraction block (all branches are kept; forks and real clones extract only their new turns), and a session that adopted the method mid-history waits for `/hindsight extract-backfill` instead of leaving a gap. Each block keeps a local review trail: a per-attempt `attempt.md` transcript (thinking, tool calls, records), `review.md`, and `usage.json` token/cache/cost accounting. A fresh session enrolls with `defaultExtractionMethod` at its first eligible extraction attempt, and explicit selections are never overwritten. A flush replaces the session document in Hindsight through a lazy completion barrier (never overlapping a previous import) and pays a full reconsolidation — flush rarely and deliberately. Not recommended yet; opt in with `/hindsight extraction-method main-agent-live` or `defaultExtractionMethod`.
- Memory operations drive the extraction: the model answers each request with one JSON batch of ops (`upsert`/`find`/`read`/`remove`/`finalize`) as ordinary text, and the host validates and executes the batch in order through the same dispatcher and strict validators, replying with per-op outcomes and current state. Ops cover corrections, cross-turn causes, and per-record fields: `what`, `when`/`where`/`significance`, temporal bounds, entities/labels, supporting items, and causal links. A batch is the only carrier: the codemode route and native tool-call compatibility were removed, so a tool call the model emits is captured in the transcript but never executed and never counted as a memory operation. Stats lines report the requested batch operations alongside the provider requests.
- Commands: `extract-status`, `extract-backfill`, `extract-retry [--shortened]`, `extract-redo [target]`, `extract-step [target]`, `extract-pause`/`extract-resume`, `extract-invalidate-after`, and `extraction-method`.
- Settings: `defaultExtractionMethod`, `extractionPause`, `shortenedPrefixFraction`, `extractionDraftOnce`, `suppressAutoFlushCostWarning`.
- `recallTimeoutMs` config (milliseconds, default `10000`): recall request timeouts for auto-recall and `hindsight_recall`, previously hard-coded. Invalid values warn and fall back to the default.
- Observation scopes accept tag globs (e.g. `[["topic:*"]]`) so each memory consolidates under the labels it was given.

### Changed

- `observationScopes: null` is now valid (previously a configuration error) and applies the bank-level `default_observation_scopes`.

### Fixed

- `typebox` moved from `dependencies` to `peerDependencies` with a `"*"` range (kept as a dev dependency for local typechecking/tests), so pi's extension loader no longer warns that host-provided extension packages must be peer dependencies at startup (#62).
- Auto-recall failures surface as TUI warnings instead of console warnings that redraws overwrite; they still inject no memory context and are recorded in the debug log.

### Compatibility

- Verified against Pi 1.7.0 while keeping 1.5.2 support: TUI `Component.render()` may now return `readonly string[]`, so render wrappers copy the array at the boundary (satisfying both the new readonly and the old mutable contract). Dev dependencies are pinned to 1.7.0; peerDependencies stay `>=1.5.2`.
- Requires Pi 1.5.2+ (SDK/TUI/pi-ai pins updated): auto-recall skips custom-message runs (they carry no prompt), keybinding hints use the host's injection, and background extraction requests set `disableContinuation` so a replay can never disturb the foreground session's Anthropic message-thread state.

### Documentation

- Reworked user docs around the new method: the README covers live extraction and links the reference; a live architecture doc and a planned (not implemented) historical-extraction guide are included, along with flush-cost, poisoning-recovery, and best-practice guidance.

### Internal

- CI runs the test suite with 8 parallel workers against a private `TMPDIR` that is deleted on exit, typechecks incrementally (`tsc --noEmit --incremental`), and schedules the slowest test files first. Harness-created temp dirs are now removed in `afterAll` hooks instead of leaking. `bun run ci` drops from ~37s to ~9s with identical results.

## 0.7.0

### Features

- **Display-only auto-recall persistence** — On Pi 0.80.5+, persisted auto-recall is now stored as a display-only custom session entry that never enters LLM context. Recall is still injected ephemerally each turn as the configured user or assistant role.

### Compatibility

- **Pi 0.80.5+ is required for full operation** — On older Pi versions, Epimetheus warns and runs in a restricted legacy-filtering/rendering mode rather than creating context-bearing recall entries.
- **Legacy recall handling is retained** — Entries created by Epimetheus 0.6.1 or earlier are still filtered from LLM context and rendered in the TUI.

### Documentation

- Documented Pi 0.80.5+ as the requirement and Epimetheus 0.7.0 as the first version whose newly persisted recalls remain out of model context after uninstall. Entries created by 0.6.1 or earlier still require filtering or manual removal.

### Internal

- Local development and tests now use Pi's custom-entry-renderer APIs; published Pi peer dependencies remain `"*"`.

## 0.6.1

### Fixed

- **Hindsight tools missing after `/new`, `/resume`, `/fork`, or `/reload`** — after these session transitions, Hindsight tools were not re-registered for the new runtime, so the fresh session had no `hindsight_*` tools available even though `/hindsight status` still reported healthy. Each such transition now starts from a clean state and re-registers its tools, so the new runtime always has them available.
- **Foreign tools sharing the `hindsight_` prefix are preserved** — `refreshToolVisibility` previously hid every active tool whose name started with `hindsight_`, which could remove a foreign extension's tool merely sharing the prefix. Visibility filtering now reserves only epimetheus's exact canonical tool names and preserves all other active tools in operational and degraded transitions. Extensions that register the same canonical names are incompatible.

### Internal

- **`/hindsight active-tools` readiness source** — The report now uses the same `isReady()` getter as the slash-command dispatcher instead of the global `isOperationalReady()`, so it cannot disagree with operational-command gating in fail-fast/invalid-config paths.
- **`/hindsight active-tools` toolsEnabled intentional-none note** — When `toolsEnabled` is `false` or an empty array (both intentionally register no tools), the report now shows a clear "all Hindsight tools are disabled by toolsEnabled" note instead of suggesting server/config repair for an intentional disable.
- **File-backed debug log** — All epimetheus console output (`debugLog`/`debugWarn`/`debugError`) is now mirrored to `~/.pi/agent/epimetheus/debug.log` (timestamped, leveled) so it can be `tail -f`'d, since pi's interactive TUI swallows extension console output. Console behavior is unchanged; synchronous file writes are best-effort and never throw. Warnings/errors always persist; verbose info is caller-gated by `config.debug`. The log rotates at 5 MiB with two backups, individual entries are capped at 64 KiB, and malformed-session warnings are aggregated per parse.
- **Session-start phase diagnostics** — With `debug: true`, Epimetheus now logs the precise `session_start` phase and stack trace when setup throws, making failures that prevent lazy tool registration diagnosable.
- **Client-free tool diagnostics** — When no Hindsight client is available, locally registered extra-context and retain tools are now recorded consistently for visibility restoration and diagnostics.
- **`/hindsight active-tools` diagnostics** — The debug-only `active-tools` subcommand now also reports registered tools via `pi.getAllTools()` and classifies every Hindsight tool as registered-and-active, registered-but-inactive (degraded-mode hiding or narrowed active-tool selection), or not-registered-at-all (config disabled it, lazy registration has not run, or Pi excluded it before building `getAllTools()`). It cross-references the extension's own registered-tool record with what Pi reports and includes each registered tool's `sourceInfo`, so Pi-level exclusion or lazy-registration issues are easy to spot.

## 0.6.0

### Features

- **Project-local config** — Added optional project-name overrides via `<cwd>/.pi/epimetheus/config.jsonc|.json` (`.jsonc` wins; no ancestor walk). The schema currently supports only `projectName`. Sessions started with a valid project-local config are marked to keep using it; marked sessions and sessions with an invalid present config fail closed instead of silently falling back. Unmarked sessions continue with the default project-name derivation. Flush tags and `{project}` auto-recall tags/tag groups use the same resolved project name.
- **Git worktree config fallback** — Project-config lookup falls back to the git commondir's parent (the main repo root) when a cwd has no `.pi/epimetheus/config.*` of its own. Git worktrees share the main repo's project config without needing their own `.pi` directory, while cwd-local config still takes precedence. No ancestor walk beyond this git-aware fallback is performed.
- **`/hindsight detach-project-name`** — Added a recovery command to stop requiring the project-local config for the current session and use the cwd-derived project name for future flushes and auto-recall. It is blocked when the degraded cause is invalid global config or server/version issues (not a project-name failure).
- **Project-name diagnostics** — `/hindsight config` now reports the session cwd, metadata flag, config-file presence, resolved project name, and project-name resolution blocks.
- **Degraded-mode block reasons** — Manual operational slash commands (`/hindsight flush`, `flush-pending`, `parse-and-upsert-session`, `toggle-retain`, `tag`, `remove-tag`, `set-extra-context`) now surface the specific degraded cause (unreachable/incompatible server, or the active session's project-name failure) on every attempt instead of a one-time generic catch-all. Diagnostic/display/recovery commands remain available.
- **Compact project-name diagnostics** — `/hindsight config`'s `Session-Specific Project Config` section now shows the project-local config (file/presence/status + loaded `projectName` or invalid reason) in the same style as the main config source, and a one-line `Project name: <resolved> (source: <source>)` resolution, keeping the cwd-local/no-ancestor-walk note concise.
- **Degraded-mode indicator in `/hindsight status`** — Added a `== Status ==` section at the top of `/hindsight status` showing `Mode: operational` or `Mode: degraded` (plus the specific degraded reason and any validation errors when degraded), so a degraded state is immediately visible without scrolling down to the Connection diagnostics.
- **Default project names now prefer the git common dir** — Unmarked sessions derive project names as git common dir → `basename(cwd)`, so worktrees share the main repo name. For git submodules (and their worktrees), the commondir basename is used directly (e.g. `<super>/.git/modules/<name>` → `name`), so submodule worktrees share the submodule name instead of resolving to `modules`. Project-name environment-variable overrides were removed because they do not follow Pi session switching.
- **New Hindsight filter modes** — Added support for Hindsight's `shared` observation scope preset and `exact` tag match mode, including exact empty-tag matching for untagged-only auto-recall.

### Fixed

- **Degraded mode is more consistent** — Config/server/startup failures and active-session project-name failures block operational tools, queue writes, network work, and operational slash commands while keeping diagnostics, display controls, recall rendering/filtering, and recovery commands available. When auto-recall is skipped due to a project-name resolution failure, the cached recall details from a previous turn are cleared so `/hindsight popup` and status don't show a stale recall for the skipped prompt. `enabled: false` remains a full global kill switch.
- **Fail closed on malformed retention settings** — The extension now enters degraded mode (blocking retention) when any retention-affecting config setting is malformed, instead of silently resetting to a default.

### Internal

- Added a centralized project-local config resolver and integrated project-aware project-name resolution into auto-recall, session, and tool flush paths.
- Updated session parsing/upsert paths to use pre-resolved project names and restore pending claims on fail-closed project-name errors.
- Expanded test fixtures for realistic session cwd and project-local config metadata cases.
- Added typed degraded-mode reason causes so recovery paths do not parse human-readable reason text.

### Documentation

- Documented project-local config, resolution order, fail-closed behavior, and `/hindsight detach-project-name` in `docs/reference.md`.
- Updated the README with npm install instructions, Hindsight rationale, current key features, roadmap, and user best-practice guidance.
- Added `docs/architecture/config.md` and moved ingestion architecture docs to `docs/architecture/ingestion.md`.

### Changes

- **Release publishing workflow** — Added a tag-triggered GitHub Actions release workflow that publishes `@noctuid/epimetheus` to npm with provenance attestations.
- **Package metadata updated for npm** — Added public package metadata, repository links, keywords, and package file allowlist for npm distribution.

## 0.5.0

### Breaking Changes

- **Removed `/hindsight upsert-all-parsed` subcommand** — It re-ingested previously parsed sessions exactly as-is, risking stale data and adding code/test surface for a workflow better served by a fresh re-parse. Use per-session `/hindsight parse-and-upsert-session` (which reparses the current session file) for now; a safer bulk re-parse-and-upsert flow may be added later. The parsed-session artifacts (`.messages.jsonl` / `.meta.json`) remain available via `/hindsight parse-session` and as review/export snapshots.
- **Data directory moved to `<getAgentDir()>/epimetheus`** — The extension now reads/writes its config, queue, parsed-sessions, and session-state under `<getAgentDir()>/epimetheus` (previously `<getAgentDir()>/extensions/pi-hindsight`). On first launch, existing data is **copied** (not moved) from the old directory to the new one and a `.migration.json` marker is written; the old directory is left in place for safety, and subsequent launches are a silent no-op (no repeated copy or warning once the marker exists). Migration triggers only when the old dir has meaningful contents (`config.json`/`config.jsonc` or a non-empty `queue/`/`parsed-sessions/`/`session-state/`), and never auto-merges if the new dir already has contents (it warns with manual instructions instead). If the copy fails partway and the migration created the new dir, the partial new dir is removed before warning.
- **Plugin-specific env vars renamed `PI_HINDSIGHT_*` → `EPIMETHEUS_*`** — The preferred env-var prefix is now `EPIMETHEUS_*`; the old `PI_HINDSIGHT_*` names still work as backward-compatible fallbacks (used only when the new name is unset). The official Hindsight service vars `HINDSIGHT_API_URL` and `HINDSIGHT_API_KEY` are unchanged. `/hindsight config` lists whichever env var was actually used.

User notes:
- Any major issues are unlikely, but it is still recommended to stop all Pi before the first launch of this version
- After verifying the migration, you may remove the old `extensions/pi-hindsight` directory.
- Slash command (`/hindsight`), tool names (`hindsight_*`), and the `hindsight-recall` message type are unchanged. The official Hindsight service vars `HINDSIGHT_API_URL` and `HINDSIGHT_API_KEY` are also unchanged. Plugin-specific env vars moved from `PI_HINDSIGHT_*` to `EPIMETHEUS_*`, but the old env vars are supported as fallbacks. The package/workspace name itself was renamed `pi-hindsight` → `epimetheus`.

### Fixes

- **Config parse errors now include location and code** — Warnings for malformed `config.jsonc`/`config.json` now list each parse error with its line, character, and `jsonc-parser` error code (e.g. `line 1, character 3: InvalidSymbol`).
- **Invalid config now fails fast (no side effects)** — When config validation fails (missing `apiUrl`/`apiKey`/`bankId`/`observationScopes`), the extension now takes a diagnostic-only path: it registers the handlers needed to filter/render existing `hindsight-recall` messages, a `session_start` handler that surfaces an unhealthy status indicator, and `/hindsight status` / `/hindsight config` diagnostics that show the validation errors. Display-only commands such as `/hindsight toggle-display` remain available and affect persisted recall rendering. It no longer registers tools, the client, or flush/retain/recall handlers, and `session_start` no longer appends `hindsight-meta` or writes `session-state`/pending markers before the validity check. Previously the full handler set was still registered with a null client, so `session_start` could create session metadata and live state even when config was unusable.
- **Unhealthy startup is now inert** — If startup config/server/version checks fail, Epimetheus no longer registers tools or writes session metadata, queue state, pending markers, or parsed/session state. Hindsight tools are registered only after the first healthy startup. Existing `hindsight-recall` messages still filter/render normally.

### Changes

- Removed the noisy `pi-hindsight initialized` startup log from `src/index.ts`. Warning, error, and disabled-mode messages are still emitted. Reduces console noise on successful startup.
- **`/hindsight status` layout tweaks** — `Bank ID` moved from the Session section into the Connection section, the `Server:` line now shows the configured API URL before the status (e.g. `Server: https://api.example.com (reachable)` / `(unreachable: …)` / `(not configured)`), and the version/compatibility block is compressed from three lines (`Required version` / `Server version` / `Compatibility`) into a single `Version:` line (e.g. `Version: 0.9.0 (>=0.8.3, compatible)`).

### Internal

- Removed dead production code left after dropping `/hindsight upsert-all-parsed`: the `buildContentFromJsonl` and `cacheExists` helpers in `src/parsed-store.ts` (now production-unused) and their dedicated tests. Tests that asserted artifact existence now check `existsSync(getMessagesPath(...)) && existsSync(getMetaPath(...))` directly. Renamed the `cleanupSessionCache` test fixture to `cleanupParsedArtifacts`, and cleaned up stale “cache”/“replay upsert”/“re-send stored messages” wording in comments and docs — parsed-session `.messages.jsonl`/`.meta.json` files are described as review/export/debug artifacts, not an upsert cache.
- **Startup-readiness implementation** — Startup readiness is now a health/version-only latch: session metadata, retain-tool visibility, lazy tool registration, and startup flushes stay owned by `session_start`; startup auto-flush runs only when that handler's health/version probe is currently healthy. The latch is not flipped back on later health failures; after one successful config + connection pass, later failures are treated as likely transient server/network issues, so Epimetheus reports the unhealthy status without tearing down process-global tools or creating stale tool-visibility state. Operational `/hindsight` subcommands and lifecycle handlers remain blocked until the first healthy readiness pass; diagnostic/display commands stay available.
- **Centralized extension identifiers** — Added `src/constants.ts` with `EXTENSION_ID` / `STATUS_ID` (the status-bar key, `ui.setStatus`; `EXTENSION_ID` is not the slash command, tool names, or message types — those are separate) and `LOG_PREFIX` / `prefixLog()` for the `epimetheus` status key and `epimetheus:` console prefix. All scattered status-key and log/notify prefix literals in production (across `src/config.ts`, `src/data-dir-migration.ts`, `src/commands/`, and `src/index.ts`, including the disabled-mode, auto-recall-skipped, and auto-retain-skipped messages) now use these constants/helper — no inline log prefixes remain in production code. Also added `src/runtime-state.ts` holding the `startupReady` latch (read by tools/commands without threading callbacks through every subcommand creator). The legacy migration source path (`extensions/pi-hindsight`) is intentionally kept as a literal in `src/data-dir-migration.ts` since the legacy dir name is fixed regardless of the new brand.

### Documentation

- Recommend 50/72 commit message wrapping in `AGENTS.md`; commitlint config enforces 72/72 (subject and body line length).

## 0.4.0

### Features

- **`/hindsight flush-pending` subcommand** — Flushes all sessions with pending session markers or tool queue entries.
- **Session chunking improvements** — Session flushes now consistently upsert the full reparsed session as jsonl with replace semantics instead of appending queued messages. This ensures that Hindsight will preferentially keep messages within the same chunk instead of splitting them.
- Added `debug` config setting (`PI_HINDSIGHT_DEBUG`)
  - When enabled, logs parse timing to console
  - Added `/hindsight active-tools` subcommand — shows currently active tool names for debugging tool visibility issues.
  - Blocked flush notifications ("Session does not allow retention", "extra context not set") now use `warning` severity, and auto-flush notifications (blocked, "no pending changes", and successful flush messages like "Parsed and upserted …" / "Flushed N tool entries") are suppressed during automatic flushes (session switch/fork) in normal mode and only shown when `debug: true`. They still show for `/quit` (user may want to know why data wasn't flushed) and user-initiated flushes (`/hindsight flush`, `/hindsight toggle-retain`). For `/reload`, they only show in debug mode.
- Added startup Hindsight server version compatibility check. The extension now queries the server version (via the `@vectorize-io/hindsight-client` SDK's built-in `getVersion` API) after a successful health check and marks the status indicator unhealthy when the server is older than the required minimum (`0.8.3`), the version is missing/malformed, or the query fails. `/hindsight status` shows the server version, required minimum, and compatibility. Incompatibility warnings are deduplicated across repeated `session_start` events.

### Breaking Changes

- **Message content is no longer queued to disk** — The `message_end` handler now creates pending markers instead of queueing message payloads. Session flushes reparse the Pi session JSONL and upsert the full session document with replace semantics.
- **Parsed-session artifact format changed** — `parsed-sessions/{sessionId}.json` is replaced by `{sessionId}.messages.jsonl` plus `{sessionId}.meta.json`. The metadata artifact stores parsed inputs such as `sessionName`, `extraContext`, session user tags, cwd, timestamps, and retention state; full Hindsight context is rebuilt at upsert time.
- **Live session state added for flush guards** — New `session-state/<session-id>.json` files store operational guard state (`retained`, `extraContext`, `updatedAt`) for fast pre-parse checks. Normal flush final metadata still comes from the freshly parsed session file.
- **Configuration: `flushOnCompact` replaced by `autoFlushSessionOn` / `autoFlushPendingOn`** — The boolean `flushOnCompact` setting is removed. Use `autoFlushSessionOn` (array) to control which lifecycle events flush the current active session, and `autoFlushPendingOn` (array) to run the `/hindsight flush-pending`-equivalent flow (flush all pending sessions/tool queues). Default `autoFlushSessionOn` is `["switch", "fork", "reload"]` (matching previous always-on behavior); default `autoFlushPendingOn` is `["quit"]`. Options for `autoFlushSessionOn`: `"switch"` (`/new`, `/resume`), `"fork"` (`/fork`, `/clone`), `"reload"`, `"compact"`, `"quit"` (active-session only), `"tree"` (`/tree`). Options for `autoFlushPendingOn`: `"quit"`, `"startup"`. If `"quit"` is in both, the pending flush takes precedence and the active-session quit flush is skipped (with a validation warning). Environment variables: `PI_HINDSIGHT_AUTO_FLUSH_SESSION_ON` and `PI_HINDSIGHT_AUTO_FLUSH_PENDING_ON` (JSON arrays); `PI_HINDSIGHT_FLUSH_ON_COMPACT` is removed.
- **`/quit` now flushes all pending sessions by default** — Previously `/quit` only flushed the current active session. With the new default `autoFlushPendingOn: ["quit"]`, `/quit` now runs the flush-pending flow across all sessions with pending markers/tool queues, with warning/error notifications mirrored to the console. To restore the old active-session-only `/quit` behavior, set `autoFlushPendingOn: []` and add `"quit"` to `autoFlushSessionOn`.

User note:
- Please flush before updating if you have un-ingested memories from `hindsight_retain` tool calls.
- Old parsed-session artifacts are not migrated. Re-parse and ingest sessions you want rechunked to avoid message splitting. Note that old sessions ingested with `parse-and-upsert-session` are already chunked to avoid message splitting.

### Fixes

- **Multiline slash command arguments** — `/hindsight` subcommand dispatch now preserves internal whitespace and newlines in arguments, so `/hindsight set-extra-context` can store multiline caveats entered with Shift+Return.
- **Cross-platform concurrent queue** — Atomic rename-based claiming works without native locks and supports multiple Pi terminals enqueueing/flushing concurrently.
- **Self-healing inflight recovery** — Abandoned claims are detected using claim metadata, same-host PID checks, and age-based fallbacks, then restored to the live queue for retry.
- **Retry-idempotent tool retains** — Each queued tool retain stores a stable per-entry document ID and is flushed with replace semantics, avoiding duplicate memories when the same queued entry is retried.
- **Flush guard correctness** — Automatic flushes respect retention and extra-context guard state. Fast guard checks use live session state, but once parsing happens, the session file is authoritative for retention, tags, session name, and extra context.
- **Toggle-retain reliability** — Enabling retention writes metadata, shows the retain tool, and queues the session before the optional immediate upsert. Disabling retention updates metadata/tool visibility *before* clearing queued state. Given the new consistent ingestion method, it is also possible to toggle retention on without immediately upserting.
- **Flush feedback improved** — `/hindsight flush-pending` confirmation counts session reparses and tool queues separately, per-session notifications replace the aggregate summary, and no-work notifications are scoped to explicit flushes.
- **Disambiguated `flush-pending` per-session notifications** — Per-session messages emitted while running `/hindsight flush-pending` (parse/upsert success, retention/extra-context warnings, tool-queue outcomes, and missing-session errors) are now prefixed with a `[<sessionid> - <session name>]` header line so users can tell which session each outcome belongs to. The session name is derived the same way as every other flush path (explicit `session_info` name → first user message → `Untitled`). Aggregate messages (`Flushing N session(s)...`, `No pending changes`, `Flush cancelled`, `Failed to list sessions`) are not prefixed. Normal `/hindsight flush` is unaffected.
- **No data loss on corrupt tool queue entries** — `readClaimedToolEntries` now reports errors for missing, malformed-JSON, and invalid-schema claimed files instead of silently skipping them. `flushToolQueue` restores the claim and returns failure with a clear error (including filename and error type) when any claimed file is unreadable, rather than completing the claim and deleting the entries.
- **Session ID invariant guard** — `parseAndUpsertSession` now hard-fails if the parsed session file header id does not match the caller-supplied session id. This is a defensive check for a condition that should never occur in normal operation; it prevents writing parsed artifacts/live state/upserts under the wrong identity if a wrong or corrupt session file is passed. On mismatch, the pending claim is restored (retryable) and the user is notified.
- **Removed `lastUpsertedAt` from parsed `.meta.json`** — The `lastUpsertedAt` field is no longer stored in or validated for parsed-session artifact metadata. `/hindsight upsert-all-parsed` now derives the upsert timestamp from the required non-empty `sessionTimestamp`. Removes a misleading per-upsert clock field from the review/export manifest.
- **Error reporting improved** — Flush paths report parse and tool-queue errors, and fork parent loading reports the underlying parent-load error instead of always claiming the parent session was not found.
- **Flush feedback visible during quit and compaction** — For `/quit` via `autoFlushPendingOn` (default), the flush-pending flow mirrors warning/error notifications to `console.warn`/`console.error` so blocking/failure feedback is visible after the TUI shuts down; for the optional active-session `"quit"` in `autoFlushSessionOn`, the same console mirroring applies to the current-session flush. With `autoFlushSessionOn` containing `"compact"`, compact flushing runs from `session_compact` and captures `ctx.ui.notify` calls emitted during the flush, then replays them via the real `ctx.ui.notify` on the next tick — the compact transition can swallow synchronous notify feedback, so deferred replay keeps it in-TUI once the TUI settles. Compact uses auto-flush notification semantics: success ("Parsed and upserted …" / "Flushed N tool entries"), "No pending changes", and block/not-retained warnings are all suppressed unless `debug: true` (compaction is not a final-chance event like `/quit`). The `autoFlushPendingOn` lifecycle flows differ: `"quit"` runs the `/hindsight flush-pending`-equivalent flow and surfaces per-session block/failure warnings outside debug, mirroring warnings/errors to the console (the TUI is gone); `"startup"` runs in auto-flush mode, suppressing routine block/not-retained warnings and success/no-work unless `debug: true` (quiet best-effort cleanup of old pending sessions), while true errors still surface. `/hindsight flush-pending` (explicit) and `"quit"` surface warnings/success; `"startup"` and compact are quiet by default. Normal `/hindsight flush` is unchanged.

### Documentation

- Added `docs/architecture/ingestion.md` documenting the queue protocol, claim/recovery flow, live session state, parsed artifacts, and normal flush authority model.

### Internal

- Major refactor/simplification (no longer multiple parsing/upsert paths)
- Removed obsolete auto-queue APIs and dead queue helpers (e.g. `readToolQueue`, `deleteToolQueue`, `getQueueItemCount`).

## 0.3.0

### Features

- **Extra context field and flush guard** — New `requireExtraContextBeforeFlush` config option that blocks automatic flushing until extra context is set via `/hindsight set-extra-context` or the `hindsight_set_extra_context` tool. Helps prevent incorrect extraction for sessions involving fiction, satire, or external content. Extra context is appended to the Hindsight `context` field after the session name.
- **`hindsight_set_extra_context` tool** — Set extra context/caveats for extraction from the LLM. Setting an empty string satisfies the flush guard.
- **`hindsight_get_extra_context` tool** — Query the current extra context. Shows distinct messages for set, empty (flush guard satisfied), and not-set states.
- **`/hindsight set-extra-context` subcommand** — Slash command to set extra context. Call with no text to set empty extra context (satisfies flush guard).
- **`autoRecallRole` config** — Choose whether auto-recall messages are injected as `user` or `assistant` role (default: `user`). Env var: `PI_HINDSIGHT_AUTO_RECALL_ROLE`.
- **`autoRecallTagGroups` config** — Compound boolean tag expressions (and/or/not) for auto-recall filtering. Supports recursive nesting and the same placeholders as `autoRecallTags`. When both `autoRecallTags` and `autoRecallTagGroups` are set, both are sent to the recall API and combined. Env var: `PI_HINDSIGHT_AUTO_RECALL_TAG_GROUPS`.
- **Selective tool registration via `toolsEnabled`** — `toolsEnabled` now accepts an array of tool names (e.g. `["retain", "recall"]`) to register only listed tools. Boolean `true`/`false` behavior is preserved.
- **`hindsight_retain` tool visibility** — The `hindsight_retain` tool is now proactively hidden via `pi.setActiveTools()` when the session is not retained, instead of showing an error on execution. Visibility is updated on `session_start` and `toggle-retain`.
- **Retention toggle confirmation** — Toggling retention off now warns that queued messages will be deleted and asks for confirmation.
- **Retained content in tool UI** — `hindsight_retain` now shows the full retained content (dimmed) in the TUI alongside the success indicator.
- **Config validation is non-fatal for most settings** — Invalid values now produce warnings and reset to defaults instead of disabling the plugin. Only `apiUrl`, `apiKey`, `bankId`, and missing `observationScopes` remain as errors. Warnings now include the fallback value. Also fixes several validation bugs: shallow copy bug sharing references with `DEFAULT_CONFIG`, crash on missing `retainContent`/`strip` sub-properties, suppressed warnings when config is invalid, and more.

### Fixes

- **Deduplicate session shutdown flush** — `session_shutdown` no longer re-flushes for `new`/`resume`/`fork` reasons since `session_before_switch`/`session_before_fork` already handle those cases. Prevents duplicate messages on `/new` and `/resume`.
- **`flushOnCompact` uses `session_before_compact`** — Switched from `session_compact` (which was not reliably dispatched) to `session_before_compact`, which also flushes before the compaction rewrites context — a better fit.
- **`NaN`/`Infinity` config values** — `setConfigValue` now rejects `NaN` and `Infinity` for numeric fields (`hindsightContextMaxLength`, `recallMaxQueryChars`, `maxRecallTokens`) instead of silently accepting them.
- **`hindsightContextPrefix` longer than max** — `validateConfig` now warns when the prefix exceeds `hindsightContextMaxLength`, since auto-derived names won't be truncated in that case.
- **Consistent `??` operator** — Replaced `||` with `??` for optional header fields (`timestamp`, `cwd`) to correctly handle empty-string edge cases.
- **Consistent flush guard wording** — Aligned "No extra context needed" wording between `get_extra_context` execute result and renderer (previously "set" vs "needed").

### Changes

- **Unified session name derivation** — Consolidated `truncateSessionTitle` and `getHindsightContextFromEntries` into a new `deriveSessionName` function (single source of truth). Removed `appendExtraContext`. All callers use `deriveSessionName`/`getSessionDisplayName` + `buildContextFromSessionName`, ensuring runtime/parsing parity. `hindsightContextMaxLength` limits the total context length (prefix + name); manually set names are preserved as-is.
- **Extra context in `/hindsight status`** — Moved to its own `== Extra Context ==` section with clearer messaging: full text if set, "(empty — flush guard satisfied)" if explicitly empty, or "(not set)" if never configured.
- **Feature flags in `/hindsight status`** — Added `Flush on compact` and `Require extra context` to the `== Features ==` section.
- **Documentation: `hindsightContextMaxLength`** — Clarified that it limits the total context field length (prefix + name), not just the name portion. Manually set session names are preserved as-is and may exceed this length.
- **Documentation: `set-extra-context`** — Removed misleading quoted examples (e.g. `"..."`) since the command handler does not strip quotes. To set empty extra context, call with no text.

### Deprecations

- **`recallShowDateTime`** — Use `autoRecallShowDateTime` instead. The old config file key and `PI_HINDSIGHT_RECALL_SHOW_DATETIME` env var still work as silent fallbacks.
- **`recallTypes`** — Use `autoRecallTypes` instead. The old config file key and `PI_HINDSIGHT_RECALL_TYPES` env var still work as silent fallbacks.

### Internal

- Switched to `@earendil-works` npm namespace for pi-coding-agent and pi-tui imports.
- Isolated tests from the user's `~/.pi/agent/` directory via temp `PI_CODING_AGENT_DIR`.
- Added `--isolate` to `bun test` in CI to prevent `mock.module()` pollution across test files.
- Added commitlint with conventional config.
- Compressed tool descriptions and parameter docs for token savings.
- Fixed CI masking test failures: `set -o pipefail` ensures `bun test` exit code propagates through `tee` pipe.
- Split reference documentation into `docs/reference.md` for detailed config, tools, commands, and operational docs.
- Improved README clarity and completeness.

## 0.2.0

### Features

- **`basedir:` and `project:` auto-tags** — All retained documents are now automatically tagged with `basedir:<basename>` (derived from cwd) and `project:<name>` (configurable, falls back to basedir). These tags enable project-scoped observations and recall without tying memory to exact directory paths.

- **`{basedir}` and `{project}` observation scope placeholders** — Custom `observationScopes` now support `{basedir}` and `{project}` placeholders that expand at retain time, matching the existing `{session}`, `{parent}`, and `{cwd}` placeholders.

- **`PI_HINDSIGHT_PROJECT_NAME` environment variable** — Overrides the project name (falls back to cwd basename). Not a config file key — read at tag-build time, making it ideal for per-directory setup via `.env` with direnv or mise. Useful for disambiguating directories that share the same basename.

- **`autoRecallTags` and `autoRecallTagsMatch` config** — Filter auto-recall by tags. Supports the same placeholder expansion as observation scopes (`{session}`, `{parent}`, `{cwd}`, `{basedir}`, `{project}`). `autoRecallTagsMatch` controls matching strategy (`any`/`all`/`any_strict`/`all_strict`), derived from the Hindsight SDK's `RecallRequest` type. Env vars: `PI_HINDSIGHT_AUTO_RECALL_TAGS` and `PI_HINDSIGHT_AUTO_RECALL_TAGS_MATCH`.

### Breaking Changes

- `sessionCwd` is now required in `upsertToHindsight` params. No existing parsed sessions lack a `cwd` field (repo was private at that point), so this has no practical impact.

### Documentation

- Added "Project-specific Recall and Storage" section with combined `autoRecallTags` + `observationScopes` configuration examples.
- Added backward compatibility guidance for `cwd:` tags via per-directory env vars.
- Added "No per-project banks by default" design decision explaining why tag-based scoping is preferred over separate banks.
- Documented that `cwd:` tags and cwd-derived placeholders use the session header cwd (not runtime cwd).
- Added `autoRecallTags`/`autoRecallTagsMatch` to config settings table, env var table, TOC, and feature comparison table.

### Internal

- 36 new tests covering: `autoRecallTags`/`autoRecallTagsMatch` config loading, validation warnings, placeholder expansion, `expandAutoRecallTags()`, bootstrap integration tests exercising the real `before_agent_start` handler with `{project}`, `{cwd}`, `{parent}` expansion reaching `client.recall()`, and null-tags passthrough.
