---
name: pi-hc-dev
description: Develop, test, review, or release the pi-hc Pi extension. Use when changing pi-hc source, tests, agent/hc behavior, manifest, CI, or upgrade compatibility.
---

# pi-hc development

Read `AGENTS.md` and `README.md` before editing. Follow repository boundaries rather than adding parallel transports, schedulers, or loaders.

## Workflow

1. Inspect the relevant source, tests, and docs in full; check `git status` before editing.
2. Make the smallest focused change. Keep `src/core-client.ts` as the only hc socket adapter; keep agent messages on hc `terminal.send` and transcripts on core `file.read` chunks (automatic parent notices and usage accounting use Pi host APIs on the parent's own session).
3. Add or update a regression test in `test/*.test.ts` using `withCleanup`/`TempHome` and fake `CoreClientLike` where possible.
4. Run:

```sh
npm run validate
npm run pack:check
```

5. Commit only explicit paths, separated by feature (`feat:`, `fix:`, `test:`, `build:`, `docs:`, `ci:`). Do not push unless asked; the `.githooks/pre-commit` hook runs `npm run validate`.

## Key invariants

- `send` receipt means hc pasted/submitted, never model-read. Inbox/ack JSONL is append-only; storage failure must never retry PTY send. Sender receipts/inbox records carry `taskId` when the sender is a delegated worker.
- Automatic parent notices stay parent-side: dedupe/batch completion notices (persisted keys under `<agentRoot>/pi-hc/notices/`, reset on session lifecycle, one recovery pass on watch reconnect), never inject while the parent runs (flush on `agent_settled`), carry identity + `n/m` progress, remind once on stalled working children (thinking-scaled, 240s floor while `pihc.tool-active=1`) and never kill. Usage ledger mirrors the child's own usage with `pi.appendUsage({ kind: "subagent" })` and history-row watermarks so forks and restarts never double count; never count mirrored entries again as the parent's own usage. Parent footer = parent own + direct children own.
- `hc_agents wait` uses native core `terminal.wait` and `messageWake`; never sleep or poll lists. Complete reports are read from inbox and acked.
- Capacity (`pi-hc.maxActiveSubagents`, default 8) is a tree-wide **soft** advisory; root excluded. Never block spawn/resume/fork; return a warning and honor explicit root instructions.
- Depth 2 is read-only (`read`, `grep`, `find`, `ls`, `hc_agents`) and cannot spawn or run renew/stop/rm. `maxTurns`/`maxSteps` notify once and never kill.
- `hc_agent` has a `harness` layer: `pi` (default, the only built-in harness) is first-class and spawns nested Pi workers with profiles/model/explicit required thinking/contextWindow (no parent/profile thinking fallback; `medium`/`high` normal execution, `xhigh`/`max` only strong architecture/research, DeepSeek V4.1 `high` only); `hc_agents renew` preserves history with `pi --session`; `hc_agent fork` uses `pi --fork`. External harnesses are second-class programs supplied only by harness plugins configured in effective Pi settings `pi-hc.harnessPlugins` or `PI_HC_HARNESS_PLUGINS` (`src/harness.ts` primitives, `src/harness-plugins.ts` loader/registry; plugin `.json`/JS module path, package specifier or inline JSON object). Plugins define `run`, optional model adapter (`flag`/`listArgs`/`parse`/`discover`), readiness (`terminal-live` or `osc-idle` with optional app), and `prepareLaunch` (`env`/`args`/`notes`, run before any terminal creation); external harnesses launch the configured `run` argv in a Herdr terminal, inject a prompt telling the agent to use `hc` directly (`hc ls/send/read/wait`, report to parent address), and explicitly reject `fork`/`resume`/`renew`/`thinking`/`contextWindow`/`agent`/`maxTurns`/`maxSteps`/`sessionFile`. Do not hardcode product-specific harnesses (such as CodeFree-O) or read Herdr `programs.json`; keep them in separate plugin repos. No emulation of Pi session/usage/notices/read-only depth policy for external harnesses. The per-harness `pi-hc.subagent.harnesses.<harness>` policy is read from Pi's effective settings (`pi.getSettings()`: system-level `<agentDir>/settings.json`, with project `.pi/settings.json` overriding it when present); `harnesses.pi` requires models/thinkingLevels plus optional default/max contextWindow, external sections only allow optional `models`/`model`, and legacy flat `pi-hc.subagent` settings are rejected (breaking change). Missing/invalid Pi config must fail before side effects and tell the model to configure it only through the bundled `bin/pi-hc-settings.mjs` script (never direct settings edits) or ask the user (`/pi-hc-settings`). Root sessions expose `/pi-hc-settings` (harness picker; Pi `model`/`thinking`/`contextWindow` editor like `/model`; external model-only editor; plus `harnesses`/`show [harness]`/`--harness <id>`/`model`/`models`/`thinking`/`context`/`set`/`reset`/`help`); its pure state machine `src/subagent-policy-ui.ts` keeps per-screen cursors so toggling or returning never resets the pointer to the top, treats `thinking` as a strength ceiling, keeps configured models selectable; the command preserves unrelated keys, writes a single model as `model` / several as `models`, writes the effective layer (trusted project override if present, else system), and calls `ctx.reload()` so saving applies immediately. `src/settings-cli.ts` + `bin/pi-hc-settings.mjs` reuse the same parser/writer for non-interactive agent self-configuration (`--scope auto|system|project`, prints `/reload` reminder).
- `hc_terminal` stays on core terminal RPCs and pure `terminal-core.ts`; it is unavailable to read-only depth-2 leaves. Normal `hc_agent` workers and `hc_terminal` shells are sidebar-only/background and must never carry `herdr.space`/`herdr.tab` placement labels (which make the Herdr app add a pane/split beside the master); only `hc_agent worktree` workers use the label contract for their own workspace/tab. `hc_agent worktree` uses local `git worktree` (no core worktree RPC); keep worktree rollback limited to newly created worktrees/branches, and keep `worktree` exclusive with `cwd`.
- Widget rows show model, status, task, activity, elapsed, turns, steps and footer-style tokens, aligned by display width with fixed two-space gaps and max 10 lines; fold to at most 5 visible agent rows with an overflow line, sort working first then status priority with longest runtime first in each group, and include all-children status counts in the header.
- Local tool telemetry uses the official OpenTelemetry JS SDK packages (`@opentelemetry/api`, `core`, `sdk-trace-base`, `resources`, `semantic-conventions`, `otlp-transformer`) and stays local-only and best-effort (`src/telemetry.ts` allowlists/paths/parser/summary; `src/telemetry-store.ts` SDK tracer provider + local OTLP/JSON `SpanExporter` + `instrumentToolDefinition`; `src/telemetry-cli.ts` + `bin/pi-hc-telemetry.mjs`): one OTLP/JSON span per tool call under `<agentRoot>/pi-hc/telemetry/events.jsonl`, rotate at 5 MiB, enabled by default (`PI_HC_TELEMETRY=off` disables), never add remote exporters/network transport, never record prompts/messages/paths/target ids/model output, and never let write failures change tool results or block execution.
- Activity strings use `src/i18n.ts` (Chinese default, `PI_HC_LANG=en`); tool descriptions and guidelines stay English.
- All registered tools declare `outputSchema` and return matching `structuredContent` (same payload as `details`); update `src/output-schemas.ts` alongside any result-shape change.

## Host upgrade checklist

- Re-run `npm test` (includes `test/extension-loading.test.ts` and `test/host-compatibility.test.ts`).
- Update the host compatibility test when Pi public exports, package manifest rules, skills loading, or CLI flags change; keep `peerDependencies` host entries at `"*"` and `engines.node >= 22.19.0`.
- Verify `npm run pack:check` includes `src/`, `bin/`, `skills/`, READMEs, docs, CHANGELOG, and notices but not `test/` or `scripts/`.

## Useful references

- `src/index.ts` — composition/registration and session labels.
- `src/subagent-tool.ts` / `src/harness.ts` / `src/harness-plugins.ts` / `src/agent-profiles.ts` / `src/subagent-policy.ts` / `src/subagent-policy-store.ts` / `src/subagent-policy-ui.ts` / `src/subagent-policy-command.ts` / `src/settings-cli.ts` / `bin/pi-hc-settings.mjs` / `src/worktree.ts` — `hc_agent` spawn/resume/fork (including worktree binding and external harness launching), first-class Pi / second-class plugin harness registry and prompt injection, profile scope, per-harness effective Pi-settings model/thinking/context policy, `/pi-hc-settings` settings persistence, pure wizard state machine and slash command, non-interactive agent self-configuration CLI, and worktree planning/git runner.
- `src/terminal-core.ts` / `src/terminal-tool.ts` / `src/options.ts` — `hc_terminal` pure logic and runtime adapter (persistent shells, native wait, idle reminders).
- `src/agents-tool.ts` / `src/family-core.ts` — `hc_agents` control, wait, stats, transcripts.
- `src/message-journal.ts` / `src/agent-status.ts` / `src/agent-limits.ts` / `src/agent-capacity.ts` — delivery journal (with sender `taskId`), stopReason/costs, soft limits, soft capacity.
- `src/notice-batcher.ts` / `src/parent-notice-state.ts` / `src/parent-notices.ts` / `src/usage-ledger.ts` — batched/deduped parent notices, busy-parent gating, stalled reminders, and parent usage accounting. Keep transitions in the pure `parent-notice-state.ts` reducer (plain data/effects, no I/O or timers); `parent-notices.ts` is the runtime adapter.
- `src/agents-widget.ts` — FleetView table widget and placement.
- `src/telemetry.ts` / `src/telemetry-store.ts` / `src/telemetry-cli.ts` + `bin/pi-hc-telemetry.mjs` — local OpenTelemetry SDK tool telemetry (OTLP/JSON), tool wrapping and summary CLI.
- `src/swallow.ts` — bounded swallowed-error diagnostics (`PI_HC_TRACE`); use `swallow(tag, err)` at best-effort catch sites.
- `test/host-compatibility.test.ts`, `test/extension-loading.test.ts` — Pi host/package contracts.
