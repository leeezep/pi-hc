# Changelog

pi shows the entries newer than your last seen version under "Extension Updates" after `pi update`.

## [Unreleased]

## [0.11.0] - 2026-12-26

### Added

- Group direct-child reports by task in one parent message at turn boundaries. Queued user input takes priority. Idle parents gather reports for 200 ms before waking.
- Save incoming reports in the Pi session and restore only uncommitted reports on its active branch. Add parent-scoped `hc_agent history` pages for task summaries, recovery details and reports. Plugins may return a public session ID and optional recovery argv.

### Changed

- Shorten standing instructions for delegation and coordination. Keep detailed setup guidance in `hc_agent help` and show task titles and sources once per group when possible.

## [0.10.0] - 2026-12-26

### Fixed

- Accept native Windows and POSIX paths when checking the bundled settings command in the prompt.

### Added

- Show effective model and thinking policies in the prompt. Guide workers to reuse related sessions, assign ownership and report verification once.
- Show direct-child lifecycle and Pi launch metadata in both list tools. Add optional `only_if_done` guards for cleanup.
- Coalesce duplicate `hc_agents send` calls for 30 seconds with original receipts and an explicit `force` override.

### Changed

- The settings CLI rejects expansion or removal of existing Pi thinking levels, including expansion through a new project override. Use `/pi-hc-settings` for these changes.
- Pi launched inside a newly opened `hc_terminal` shell skips pi-hc registration to prevent accidental independent delegation trees.

## [0.9.0] - 2026-12-25

### Changed

- `hc_agent` subagents and `hc_terminal` shells no longer carry `herdr.space`/`herdr.tab` placement labels, so the Herdr app lists them only as sidebar sub-agent rows or background terminals instead of opening panes or splitting beside the master window. The `hc_agent` `tab` parameter and `tab: "main"` tab-join behavior were removed, and legacy history rows with a `tabName` no longer rejoin an app tab on `resume`; worktree workers keep their own Herdr workspace/tab placement.

## [0.8.0] - 2026-12-23

### Breaking changes

- Subagent policy schema changed to per-harness `pi-hc.subagent.harnesses.<harness>`. Legacy flat `pi-hc.subagent.models`/`thinkingLevels`/`contextWindow` settings are no longer read and fail with an explicit invalid-policy error. The `pi` harness entry keeps the required `models` (or `model`), `thinkingLevels` and optional `contextWindow`; external harness entries accept only optional `models`/`model` and reject Pi-only fields.

### Added

- Agent harness plugin layer for `hc_agent` (`src/harness.ts`, `src/harness-plugins.ts`): `pi` is the only built-in harness and remains the first-class Pi worker. Other harnesses are second-class external programs supplied by harness plugins configured in effective Pi settings `pi-hc.harnessPlugins` or `PI_HC_HARNESS_PLUGINS` (plugin `.json`/JS module path, package specifier or inline JSON plugin object). Each plugin declares `run` argv and may declare a model adapter (`flag`, `listArgs`, `parse`, `discover`), readiness (`terminal-live` or `osc-idle` with optional OSC 7501 `app`), and a `prepareLaunch` hook returning child-only `env`/`args`/`notes`. External harnesses launch their `run` argv in a Herdr child terminal, carry the `pihc.harness` label and history field, and receive the task through hc `terminal.send` once ready. pi-hc ships no product-specific external harnesses and does not read Herdr `programs.json`.
- External harness prompts are injected with a `[pi-hc]` section telling the agent it can use `hc` directly (`hc ls`, `hc send <address> "<message>"`, `hc read`, `hc wait`) and report results to the parent address. External harnesses are simple terminal interaction and explicitly reject `thinking`/`contextWindow`/`agent`/`maxTurns`/`maxSteps`/`sessionFile`/`fork`/`resume`/`renew`; no Pi session, usage ledger, parent notices, or depth-2 read-only policy is emulated for them.
- Bundled non-interactive settings CLI `bin/pi-hc-settings.mjs` (same parser/writer as `/pi-hc-settings`): the only supported way for an AI agent to inspect or update `pi-hc.subagent` policy itself (never edit Pi settings files directly). Supports `harnesses`, `show [harness]`, `set`, `model`/`models`/`thinking`/`context`, `reset`, `help`, plus `--scope auto|system|project` and `--cwd`; prints the written path and a `/reload` reminder because a child process cannot call `ctx.reload()`. Prompt guidelines, policy errors, manual, and docs direct agents to the script.
- Local OpenTelemetry tool telemetry built on the official OpenTelemetry JS packages (`@opentelemetry/api`, `@opentelemetry/core`, `@opentelemetry/sdk-trace-base`, `@opentelemetry/resources`, `@opentelemetry/semantic-conventions`, `@opentelemetry/otlp-transformer`): every call to `hc_agent`, `hc_agents`, `hc_terminal`, and `ask_user_question` creates a real SDK span (`TracerProvider` + `SimpleSpanProcessor`, `AlwaysOnSampler`, always exported as sampled) whose `ReadableSpan` is serialized by the official `JsonTraceSerializer` into one OTLP/JSON `ExportTraceServiceRequest` line at `<agentDir>/pi-hc/telemetry/events.jsonl` (custom local `SpanExporter`, rotating to `events.prev.jsonl` at 5 MiB, file mode 0600, directory 0700). Resources use `defaultResource()` plus semantic-convention attributes for `service.name=pi-hc`, package version, `os.type` and `host.arch` (official SDK `telemetry.sdk.*` attributes are preserved). Spans carry `pi_hc.tool.<name>` span names, `pi_hc.tool.action`/`outcome`/`session.kind`/`depth`/`harness` and `error.type` attributes, SDK timestamps and OTel status codes; prompts, messages, paths, target ids and model output are never recorded. Telemetry is local-only (no network/remote exporter, no daemon), best-effort via `swallow`, enabled by default, and disabled with `PI_HC_TELEMETRY=off`. `bin/pi-hc-telemetry.mjs` (`node <package>/bin/pi-hc-telemetry.mjs [summary|stats] [--json] [--since 7d|24h|ISO] [--tool <name>] | path | help`) summarizes total calls, ok/error counts, success rate, average duration, per-tool/per-action breakdown and error types.
- `/pi-hc-settings` is now harness-aware: an interactive harness picker with per-harness drafts; Pi shows `model`/`thinking`/`contextWindow`, model-capable external harnesses show `model` (using discovered models plus configured models), and generic external harnesses show no model editor. Non-interactive forms add `harnesses`, `show [harness]`, `--harness <id>`, external model edits, and per-harness `reset [harness]`; per-screen cursors and per-harness cursor retention are preserved.

### Changed

- `hc_agent` Pi policy loading/enforcement now reads `pi-hc.subagent.harnesses.pi` from Pi's effective merged settings and still fails before any terminal/git side effect when missing or invalid. External spawns validate their optional harness policy (and unsupported Pi-only options) before side effects; non-Pi history rows cannot be resumed or renewed and report an explicit error. Resume history lookup now runs before Pi policy loading so external-harness resume errors are explicit even without a configured Pi policy.
- Subagent policy persistence stores per-harness sections (single model as `model`, several as `models`, Pi `contextWindow` preserved), drops legacy flat keys on write, and preserves unrelated settings keys. Documentation, tool descriptions, prompt guidelines, help manual, and schema descriptions document the harness layer and breaking policy shape. Missing/invalid policy errors now tell the model it can configure settings itself only through the bundled `bin/pi-hc-settings.mjs` script (never direct edits) or ask the user; external harness launch results include any `notes` returned by the harness plugin `prepareLaunch` hook.
- Parameter schemas are self-documenting: `hc_agents` adds descriptions/defaults for `action`, `source`, `limit`, `stop_action`, `targets` and action-required parameters; `ask_user_question` adds `2-5`/`1-4` array bounds, `recommended` integer range, and nested field descriptions.

## [0.7.1] - 2026-12-22

### Changed

- TUI widget now folds direct-child lists to at most five visible agent rows (plus an `… +N more` overflow line). Rows sort working agents first, then by status priority (working, blocked, error, unknown, done, idle, finished), with longest elapsed runtime first within each status group. The summary header now includes status counts across all live children (e.g. `3 active agents · 7 subagents · 2 working · 1 blocked · 1 error · 2 done · 1 idle`).

### Fixed

- Per-subagent `contextWindow` overrides no longer reset an explicit `--thinking` level: the worker's `session_start` handler saves the current thinking level before cloning the model with `pi.setModel` and restores it afterwards (hosts without the thinking-level APIs skip the restore).

## [0.7.0] - 2026-12-22

### Added

- Restored the Herdr terminal surface as a first-class `hc_terminal` tool (registered for the master and depth-1 workers; read-only depth-2 leaves stay tool-minimal). Actions: `open`, `send` (`wait: true` injects an exit sentinel and returns exit code/output), `wait` (literal/regex pane patterns, log-file `file` tailing, native herdr-core `terminal.wait` via `CoreClientLike.waitForOutput`, timeout tail instead of blind polling), `read` (incremental pane read with echo and fullscreen-TUI detection), `signal`, `close`, `list`. Shells persist across calls, carry the parent terminal's placement labels, and are killed/removed on `session_shutdown`; idle shells get queued follow-up reminders after the turn and idle threshold unless a foreground job owns the pane. Declares `HC_TERMINAL_OUTPUT_SCHEMA` (`action`-discriminated) and returns matching `structuredContent`.
- `hc_agent` spawn/fork worktree support: `worktree: "create" | "open"` plus `worktree_branch`, `worktree_base`, `worktree_path`. Creates/locates a git worktree for the current workspace using local `git` (no herdr-core worktree RPC), follows the Herdr app's `worktrees.directory` layout (`README`/`INSTALL`), binds the worker's `cwd` to the checkout, places the worker in a new `herdr.space`/`herdr.tab` workspace (or a new tab in the workspace already showing an opened checkout), records worktree metadata in history, reuses it on `resume`, and rolls back a newly created worktree/branch if spawn fails. `worktree` cannot be combined with `cwd` or `tab`.

- `/pi-hc-settings` slash command (registered for root sessions): configure the required `pi-hc.subagent` allowlist from Pi's input box instead of hand-editing settings files. The interactive editor has `model` (same scoped/available model source as `/model`, keeping currently configured models so they can be toggled), `thinking` (strength ceiling: selecting a level allows that level and every lower level), and `contextWindow` rows; per-screen cursors are retained so toggling a model or returning from a sub-screen never jumps the pointer back to the top. Non-interactive forms are `show`, `model <provider/model>`, `models <a,b>`, `thinking <level>` (ceiling), `context <tokens|none>`, `set model=<id> thinking=<level> [context=<tokens|none>]`, `reset`, and `help`. A single allowed model is written as `model`, multiple as `models`. It preserves unrelated settings keys, writes the system-level `<agentDir>/settings.json` or a trusted project `.pi/settings.json` that already overrides `pi-hc.subagent`, and calls `ctx.reload()` so the new policy takes effect immediately. Missing/invalid policy errors now point users at the command.
- Required `pi-hc.subagent` policy for `hc_agent`: Pi's effective settings (`pi.getSettings()`, merging system-level `<agentDir>/settings.json` with project `.pi/settings.json` overrides) must define allowed exact `models` (or single-string `model`), allowed `thinkingLevels`, and optional `contextWindow` (default when omitted and maximum accepted). Project settings override the system-level value per Pi's normal precedence. `spawn`, `fork`, `resume`, and `hc_agents renew` load and enforce the allowlists before any terminal/git side effect; a missing or invalid policy fails with an actionable error and tool/prompt guidance instructing the model to ask the user to configure the policy first. Explicit profile/model or thinking choices outside the allowlists are rejected; omitted model uses an allowed configured model (parent model if listed, otherwise the first configured model), and `contextWindow` above the configured value is rejected while omission uses the configured value. The policy is distinct from the existing `pi-hc.maxThinking` hard ceiling (both apply).

### Changed

- `hc_agent spawn`/`fork` now require an explicit top-level `thinking` argument (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`) instead of falling back to the parent or profile thinking default; `resume` and `hc_agents renew` keep the stored level. The tool description, help manual, prompt guidelines, and parameter schema state the required field and task-based guidance: `medium`/`high` for ordinary delegated execution and focused review, `xhigh`/`max` only for very strong tasks needing architecture design/planning or research/learning, and DeepSeek V4.1 should use `high` only. A legacy `model` `:level` suffix is accepted only when it matches `thinking`.

## [0.6.0] - 2026-12-18

### Added

- Parent-side automatic notices and usage ledger: every pi-hc session watches its direct children through the shared herdr-core children watch and injects notices into its own Pi session (`pi.sendMessage`, `customType: "pi-hc-notice"`) instead of typing into the parent PTY.
  - Normal completion notices (`[silent_done]`) are batched (trailing 300ms debounce, 1s max wait), deduped by stable transition keys and never injected while the parent agent is running; they flush together on `agent_settled`. Attention notices (`error`, blocked dialog, `aborted`, `stalled`) bypass the debounce but still wait for a busy parent. Delivered keys persist under `<agentRoot>/pi-hc/notices/<agent>.jsonl` so parent restarts do not replay them; state also resets on `session_start`/`session_shutdown`, and a reconnect to the core watch runs one recovery pass that reconstructs transitions missed during the outage and reconciles child usage.
  - Every notice and batch carries child identity (delegation `taskId`, pane address, session id/file) plus an `[pi-hc progress] n/m` child-progress line; `hc_agents send` receipts and inbox records now also carry the sender's `taskId`.
  - One-shot `stalled` reminders fire when a working child shows no progress (activity/turn updates reset the timer) for 60s scaled by thinking level (medium ×2, high ×5, xhigh/max ×10). While a tool call is executing (`pihc.tool-active=1` published by the worker) the threshold has a 240s floor so long commands are not flagged early; reminders only notify and never interrupt or kill.
  - On child settle, the parent mirrors the child's own per-model usage into the parent Pi session with `pi.appendUsage({ kind: "subagent" })`; a single `usageCounted` watermark on the delegation history row (session file, scan lines, cumulative per-model usage) prevents double counting across reconnects, re-settles and parent restarts, and mirrored `subagent` usage entries are excluded from own/tree usage scans. The parent footer therefore shows parent-own plus direct-children-own usage; grandchildren stay visible in the tree aggregate rather than the parent footer.

### Changed

- Automatic parent notices (error, blocked dialog, aborted, silent_done, stalled) are parent-side and delivered through Pi host message injection rather than child-side `terminal.send`; dialog kind/title and error text come from the child's OSC 7501 status, and `silent_done` suppression reads the parent's message journal inbox for an actual report from that child.
- TUI widget now refreshes child membership from the shared herdr-core children watch (`events.subscribe { children_of }`) instead of polling `terminal.list` every 1.5 seconds; the timer only refreshes elapsed time and incremental session metrics, and `terminal.list` is a fallback while the watch stream is disconnected.
- Session metric scans for fork sessions exclude entries timestamped before the session header creation time (copied parent history), so a forked child's own turns, steps, per-model usage and cost cover only post-fork work while context occupancy still reflects the full branch. `pihc.tool-active` is published alongside activity labels so the parent can distinguish active tools from idle spinning.
- Parent notice transitions moved into a pure state machine (`src/parent-notice-state.ts`: plain snapshots → new state + effects + next stall deadline, no timers/fs/Pi events); `src/parent-notices.ts` is now a thin runtime adapter. Urgent progress snapshots reflect every transition in the current snapshot.
- Code-rule pass: `ask_user_question` declares `promptSnippet`; typed-union narrowing in `hc_agent` uses a tagged result instead of `in`; inline `import()` type annotations and dynamic test imports were replaced with top-level imports; best-effort catch sites now record diagnostics through `src/swallow.ts` (making `PI_HC_TRACE=1` effective); tests that touch temp state use `withCleanup`/`TempHome`.

### Fixed

- Session label updates in `index.ts` now catch rejected core label writes instead of leaving unhandled promise rejections.
- Forked child sessions no longer report copied parent history as their own usage/turns/steps, and the parent ledger no longer re-appends inherited usage (double counting the parent's footer after a fork).
- `hc_agent spawn` no longer closes the shared `CoreWatch` used by the TUI widget and later spawns; readiness waits now use the watch's change notifications and fall back to short polling only while disconnected.

## [0.5.0] - 2026-12-18

### Added

- All pi-hc tools (`hc_agents`, `hc_agent`, and `ask_user_question`) now declare `outputSchema` and return matching `structuredContent` (the same JSON payload as `details`); `hc_agents` and `hc_agent` results include an `action` discriminator. Pi codemode scripts receive structured values directly instead of text.

### Changed

- Renamed the `agents` family/control tool to `hc_agents` (parallel to `hc_agent`). Existing agent-profile tool entries using the legacy `agents` / `+agents` / `-agents` spellings are normalized automatically.
- TUI widget rows now lead with the task label instead of the herdr-core terminal address; task labels longer than 24 display columns are truncated with `…`.

### Fixed

- `hc_agents wait` message wake now projects the source child's `stopReason` and cost instead of the waiter root's session.

## [0.4.0] - 2026-12-17

### Added

- Explicit hc send receipts plus append-only per-agent JSONL outbox/inbox/ack bookkeeping; PTY submission remains distinct from model reading.
- Native event-driven `agents wait` (target/targets/children any/all, timeout, cancellation and message wake), `agents stats`, stopReason, per-agent/descendant token and monetary cost reporting.
- Nested subagents with default maxDepth 2, read-only/non-spawning depth-2 leaves, and one-shot non-terminating maxTurns/maxSteps notices with wrap-up cues.
- Full-session `hc_agent fork` through `pi --fork`, with lineage/history metadata.
- Repository `AGENTS.md`, developer skill `skills/pi-hc-dev/SKILL.md` (`pi.skills`), and explicit engineering boundaries for contributors and agents.
- Engineering gates: `npm run validate` (lint + typecheck + tests), `npm run pack:check`, tracked `.githooks/pre-commit`, and CI/publish validation + tarball contract checks.
- Tree-wide soft `pi-hc.maxActiveSubagents` advisory (default 8; `PI_HC_MAX_ACTIVE_SUBAGENTS` override), shared by the top-level root tree with the root excluded. Exceeding it still spawns/resumes/forks and returns a capacity warning for the user/agent to decide; explicit root requests to create more workers are honored. Capacity observation is included in list/stats.

### Changed

- `agents renew` now preserves conversation history through `pi --session` instead of typing `/new`; the resumed task send has a real receipt.
- Health notices include stopReason and costs, report aborted runs, and avoid duplicate completion notices after explicit parent reports.
- Widget child rows again include the session-derived model id; rows now render as aligned table-like columns with fixed two-space gaps, terminal display-width padding for CJK text, stable ordering and the existing 10-line limit.
- Runtime state roots follow Pi `getAgentDir()`; session ids are never substituted for JSONL file paths. Tested host baseline is Pi 1.10.0 on Node 22.19+.

## [0.3.0] - 2026-12-17

### Added

- New `pi-hc.widgetPlacement` Pi setting (`aboveEditor` default, `belowEditor` optional) to choose where the TUI subagent widget is rendered.

### Changed

- Reworked the TUI widget into a FleetView-style static summary and one-line child rows (`<address> · <status> · <task> · <activity> · <elapsed> · <turns> · <steps> · <token/cache/context stats>`) without interactive navigation or actions; it now renders above the editor by default.
- Clarified sibling-worker coordination in the `agents` and `hc_agent` prompts: sibling workers can discover and message each other with `agents action list` + `send`, `agents action read` cannot read a sibling transcript, and the master decides whether a task should involve a sibling's direct children (stating the route in the worker prompt when needed).

### Removed

- Removed the `terminal` tool, its terminal-core/options modules and terminal-specific environment variables (`PI_HC_TERMINAL_PROMPT`, `PI_HC_TERM_IDLE_MS`, `PI_HC_TERM_GRACE_MS`, `PI_HC_TERM_READ_MAX`); pi-hc now registers agent-related tools plus `ask_user_question`.

## [0.2.0] - 2026-12-17

### Added

- Localized worker activity reporting: subagents publish Chinese activity phrases (thinking, reading/editing/writing files, running commands, searching, waiting for input, etc.) through the `pihc.activity` label; `PI_HC_LANG=en` switches them to English.
- Readable core terminal names derived from task descriptions, with collision suffixes, so agents are identifiable in Herdr and `agents` output.
- Per-child `contextWindow` override on `hc_agent spawn`: passed through `PI_HC_CONTEXT_WINDOW`, stored in history and the `pihc.context-window` label, applied to compaction and widget stats, and restored on `resume`. It never edits local Pi settings or models.
- `hc_agent` thinking controls: append `:level` to `model` (`provider/model:high` or `:high`) for a per-call override; profile `thinking` remains the default. `pi-hc.maxThinking` in Pi settings enforces a hard ceiling for both `spawn` and `resume`.
- Startup warning outside Herdr/hc terminals (missing `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`); pi-hc skips registering `hc_agent`, `agents`, `terminal` and the widget while keeping `ask_user_question`.
- TUI widget now shows conversation turns, tool-call steps, and footer-style token/cache/context stats (including per-child context windows); elapsed time freezes when a child reports `done`, `idle` or `error`.
- Agent profile documentation and per-task thinking-tier guidance, including a minimal frontmatter example.

### Changed

- Renamed the `subagent` tool to `hc_agent` and clarified that it works with Herdr; removed separate thinking/effort parameters in favor of the `model` `:level` suffix.
- Widget layout: two lines per live child, with status/activity on the first line and metrics on the second; removed the `created` timestamp display.
- Documentation now installs from GitHub (`pi install git:github.com/leeezep/pi-hc`) and documents updates with `pi update`.
- Added oxlint checks to local scripts and CI.

### Fixed

- Guarded the terminal tool idle-reminder timer cleanup when the timer is unset.

## [0.1.0] - 2026-12-17

### Added

- Initial standalone release of **pi-hc**, a lightweight local Pi × herdr-core (`hc`) extension.
- `agents` tool: local family listing (`list`/`ls`), hc PTY messaging (`send`/`read`), and direct-child management (`renew`/`stop`/`rm`). Transcripts are read through core `file.read` `offset`/`limit` chunks.
- `subagent` tool: `spawn`/`resume`/`list`/`help`, launching isolated Pi workers in herdr-core child terminals and delivering tasks over `terminal.send`.
- Agent profiles from `~/.pi/agent/agents` / `.pi/agents`, persisted launch identities, resume recovery, and delegation-scope narrowing.
- Automatic health notices to pi-hc agent parents for child errors, blocked dialogs, and one-shot `[silent_done]` reports.
- Below-editor TUI widget listing live direct subagents with model, creation time, elapsed time, user turns, and footer-style token/cache/context stats (`↑ ↓ R W CH percent/window (auto)`).
- `terminal` tool for persistent interactive shells in dedicated herdr-core terminals (`open`/`send`/`wait`/`read`/`signal`/`close`/`list`).
- `ask_user_question` tool for structured TUI questionnaires with Pi's native `blocked` reporting.
- Labels: `pihc.agent`, `pihc.peer`, `pihc.task`, `pihc.session`, `pihc.session-id`.
