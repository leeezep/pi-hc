# Changelog

pi shows the entries newer than your last seen version under "Extension Updates" after `pi update`.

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
