# Changelog

pi shows the entries newer than your last seen version under "Extension Updates" after `pi update`.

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
