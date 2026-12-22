# AGENTS.md

Read `README.md`, `CHANGELOG.md`, `docs/INSTALL.md`, and `skills/pi-hc-dev/SKILL.md` before changing this repository. This file records repository-specific rules; user-global and tool-level instructions still apply.

## Product scope

- `pi-hc` is a lightweight local Pi extension for herdr-core (`hc`): `hc_agent` child terminals (including optional git-worktree binding), `hc_agents` family/control tools, `hc_terminal` persistent interactive shells, profiles, automatic parent notices and usage ledger, transcripts, and the FleetView TUI widget for live direct subagents.
- Do not modify or depend on changes to the Herdr app, its mods, or herdr-core. Herdr renders hc status; pi-hc uses typed herdr-core RPCs, `terminal.send`, native `terminal.wait`, and core `file.read`.
- There is no local mailbox transport, workflow scheduler, or background daemon. Agent-to-agent messages go through hc PTY `terminal.send` and arrive as `<hc from="...">`; transcript reads are paged through core `file.read` with `offset`/`limit`. The JSONL journal under `<agentRoot>/pi-hc/messages/` complements the non-durable hc wake slot; it is not a second transport. Automatic parent notices and usage accounting target the parent's own Pi session through host extension APIs (`pi.sendMessage` custom messages, `pi.appendUsage`), never PTY injection.
- Work stays local to the current core family: parent, direct children, siblings, and same-core root peers. Do not add cross-machine peering.

## Architecture boundaries

- `src/core-client.ts` is the only socket adapter. Other modules use its typed `CoreClientLike`; do not scatter raw socket code or shell out to `hc` CLI for RPCs.
- `src/message-journal.ts` is append-only (outbox/inbox/ack). A `send` receipt means hc pasted and submitted the text, never that the model read it; never retry PTY send after a storage failure.
- `src/agent-policy.ts` owns depth and tool allowlists. Depth 2 leaves are read-only (`read`, `grep`, `find`, `ls`, `hc_agents`) and cannot spawn or run renew/stop/rm.
- `src/agent-capacity.ts` is advisory only. `maxActiveSubagents` (default 8, tree-wide, root excluded) is a soft warning and must never block spawn/resume/fork; an explicit root user request to create 100 agents must proceed.
- `src/agents-widget.ts` is a static FleetView-style widget; keep the 10-line limit and show at most 5 agent rows when more children exist (header + 5 rows + overflow line). Sort working agents first, then status priority (`working`, `blocked`, `error`, `unknown`, `done`, `idle`, `finished`), longest elapsed runtime first within each status; the summary header carries per-status counts across all children. Rows use fixed two-space column gaps padded by terminal display width (CJK counts as two columns) so model/status/task/activity/metrics align.
- `src/parent-notice-state.ts` is the pure notice state machine (`reduceParentNotice(state, event)` → new state + effects + next stall deadline; no fs, timers, Pi events or socket I/O), covering baseline/recovery/live transitions, report suppression, stalled thresholds and connection-gap state. `src/parent-notices.ts` is only the runtime adapter (watch lifecycle, session/agent events, timers, inbox reads, batcher delivery, accounting callbacks). `src/notice-batcher.ts` owns notice formatting/batching/dedupe (normal completion debounce 300ms / max wait 1s, urgent attention notices bypass debounce, cap per message) and busy-parent gating (`agent_settled` flush); resets on `session_start`/`session_shutdown` and runs one recovery pass on watch reconnect. `src/notice-store.ts` persists delivered keys under `<agentRoot>/pi-hc/notices/`. Notices always carry child identity (taskId/pane/session) and `n/m` progress; `stalled` is a one-shot reminder scaled by thinking level with a 240s floor while `pihc.tool-active=1`, never a kill. `silent_done` stays one-shot until the parent inbox shows a new report from that child.
- `src/usage-ledger.ts` mirrors settled children's own per-model usage into the parent session with `pi.appendUsage({ kind: "subagent" })`, delta-watermarked by `usageCounted` (session file, scan lines, cumulative per-model usage) on the delegation history row. Session metric scans exclude `kind: "subagent"` usage entries and, for fork sessions, entries timestamped before the header creation time, so tree costs never double count and the parent footer equals parent-own plus direct-children-own usage.
- `src/terminal-core.ts` owns the pure terminal tool logic (actions, sentinel/echo/wait parsing, formatting, persistent registry shape); `src/terminal-tool.ts` is the runtime adapter (session-entry persistence, core calls, shell spawn/shutdown, idle notices). It is registered as `hc_terminal` only when the policy is not read-only (master and depth-1 workers; depth-2 leaves stay tool-minimal). `src/options.ts` is the tiny shared `piHcOption` helper. `terminal.wait` goes through `src/core-client.ts` `waitForOutput()` (native core wait) rather than polling; log-file waits keep local polling.
- `hc_agent` `spawn`/`fork` require an explicit top-level `thinking` level (`off`…`max`); never fall back to the parent or profile default (`resume`/`renew` reuse the stored level). A legacy `model` `:level` suffix must match it. Prompts/docs must keep the guidance: `medium`/`high` for ordinary delegated execution/review, `xhigh`/`max` only for very strong architecture design/planning or research/learning tasks, and DeepSeek V4.1 uses `high` only.
- `src/subagent-policy-store.ts` owns settings-object mutation (`withSubagentPolicyInSettings`, preserving unrelated keys, single model written as `model` and multiple as `models`, explicit `contextWindow: null`), settings file read/write, and write-target resolution (trusted project `.pi/settings.json` override when it already defines `pi-hc.subagent`, else system-level). `src/subagent-policy-ui.ts` is the pure interactive wizard state machine (`reducePolicyWizard` → state/outcome; no Pi/TUI imports): `model`/`thinking`/`contextWindow` screens, per-screen cursors so toggling or returning never resets the pointer to the top, configured models kept selectable, and thinking chosen as a strength ceiling (all levels at or below allowed). `src/subagent-policy-command.ts` is the runtime adapter and owns the `/pi-hc-settings` slash command (root sessions only): argument parsing, TUI key/line adapter over `reducePolicyWizard`, same scoped/available model source as `/model`, and `ctx.reload()` after saving so the new policy applies immediately.
- `src/subagent-policy.ts` owns the pure parser/evaluator/enforcement helpers for the **required** `pi-hc.subagent` policy, read from Pi's effective merged settings (`pi.getSettings()`): system-level values live in `<agentDir>/settings.json`, and a project `.pi/settings.json` override takes precedence when present. It configures exact allowed `models` (or single-string `model`), allowed `thinkingLevels`, and optional `contextWindow` (default when omitted and maximum accepted). `hc_agent` spawn/fork/resume and `hc_agents renew` must load it before any terminal/git side effect; missing or invalid policy returns an error telling the model to ask the user to configure the effective Pi settings first, and the tool description, prompt guidelines, help manual, and docs must keep that guidance. Explicit profile/model or thinking outside the allowlists is rejected; omitted model uses an allowed parent/configured model, and configured `contextWindow` is both default and cap.
- `src/worktree.ts` owns git worktree planning and execution for `hc_agent`: pure parsers (`parseWorktreeParams`, `parseWorktreeList`, path/branch/slug and Herdr space-selection helpers) and a thin local `git worktree` runner (`createWorktreeManager`). herdr-core exposes no worktree RPC, so pi-hc never invents one; it shells out to local `git` and lets the Herdr app adopt the checkout through the existing `herdr.space`/`herdr.tab` label contract. Worktree parameters are mutually exclusive with `cwd`/`tab`; spawn/fork persist `HistoryWorktree` so `resume` reuses checkout + workspace; rollback removes only the newly created worktree and newly created branch. The worktree directory comes from Herdr app `settings.json` `worktrees.directory` (`$HERDR_APP_HOME` → `$XDG_CONFIG_HOME/herdr-app` → `~/.config/herdr-app`, default `~/.herdr/worktrees`, absolute or `~/` only).
- `src/i18n.ts` localizes worker activity phrases only (`PI_HC_LANG`, default Chinese). Tool names, descriptions, `promptGuidelines`, and schema descriptions stay in English.
- `src/swallow.ts` records best-effort swallowed errors in a bounded ring buffer; `PI_HC_TRACE=1` also writes them to stderr. New best-effort catch sites call `swallow(tag, err)` instead of silently discarding errors.
- `src/index.ts` is composition only; keep feature logic in focused modules and inject dependencies where tests need fakes.
- Every registered tool declares `outputSchema` and returns matching `structuredContent` (the same JSON payload as `details`, with an `action` discriminator for `hc_agents`, `hc_agent`, and `hc_terminal`); keep schemas in `src/output-schemas.ts` in sync with results.

## TypeScript and lint rules

Borrowed from official Pi, `nicobailon/pi-subagents`, and sibling Pi plugins:

- Ship TypeScript source directly (`pi.extensions: ["./src/index.ts"]`); use ESM, NodeNext, and `.ts` relative import specifiers. Do not introduce dist/bundler output unless a real SDK consumer requires it.
- Keep `strict`, `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, and `erasableSyntaxOnly` enabled. Use only erasable TypeScript syntax (no `enum`, `namespace`, parameter properties, `import =`/`export =`).
- No `any` unless unavoidable; prefer `unknown` at trust boundaries and validate wire/JSON/schema input there. Never distinguish typed unions with `in`; use tagged unions with `switch`.
- Use top-level imports only (no `await import()` or inline type imports in extension code). Read external API types from `node_modules` instead of guessing.
- Keep host-provided packages (`@earendil-works/pi-coding-agent`, `typebox`, and any future `@earendil-works/pi-*` runtime import) in `peerDependencies` with `"*"`, never `dependencies`.
- Tool definitions keep `description`, `promptSnippet`, and tool-named `promptGuidelines`; parameters use `typebox` `Type.Object`; hard failures go through `toolError()` and normal/empty outcomes remain normal results.
- Run `npm run lint` (`oxlint --deny-warnings src test scripts`), `npm run typecheck`, and tests before committing. Fix warnings instead of adding disable comments.

## Testing and host upgrades

- Use `node:test` + `node:assert/strict`; tests live in `test/*.test.ts` and run through `test/support/isolated-temp-root.mjs` so `HOME`, temp dirs, `PI_CODING_AGENT_DIR`, and inherited `PI_*`/`HC_*` values do not leak from the host or touch real `~/.pi/agent`.
- Use `withCleanup`/`TempHome` for temp state and fake `CoreClientLike` for unit tests. Do not write to real user state, sleep-poll, or depend on a live herdr-core socket in unit tests.
- Every behavior change needs a regression test; keep mock failures honest (fault injection for journal partial failure, reservation cleanup, timeout/abort). Worktree planning tests use temp dirs/fake git; real-git integration tests skip cleanly when git is absent. Subagent policy tests cover pure parsing/loading plus spawn/fork/resume integration via temp system settings (never real `~/.pi/agent`). Preserve `test/extension-loading.test.ts` and `test/host-compatibility.test.ts`.
- When upgrading the Pi host, update/check `test/host-compatibility.test.ts` (manifest, public exports, skill discovery, minimum Pi version) and run the real `DefaultResourceLoader` smoke. Pi 1.10.x is the tested baseline; missing host APIs must fail explicitly rather than be emulated silently.
- Do not use `sleep` or repeated list calls to wait for agents; use native `hc_agents wait`/hc events and inbox/ack semantics.

## Soft capacity and limits

- `pi-hc.maxActiveSubagents` / `PI_HC_MAX_ACTIVE_SUBAGENTS` defaults to 8 and counts live descendants across the entire top-level hc tree; the root never consumes a slot.
- Exceeding the soft limit only produces a warning in spawn/resume/fork results (and capacity snapshots); it never rejects admission or queues work. The agent should relay the warning and decide; explicit user instructions at the root take precedence.
- `maxDepth` (default 2) and `maxTurns`/`maxSteps` are separate: depth 2 is enforced read-only; maxTurns/maxSteps are one-shot non-terminating notices driven by Pi turn events.
- `maxDepth=0` means no delegation; omitted `maxTurns`/`maxSteps` means unlimited, while zero is invalid. Do not normalize all limits with a shared `0 = unlimited` rule.

## Commands

```sh
npm run lint          # oxlint --deny-warnings src test scripts
npm run typecheck     # tsc --noEmit -p tsconfig.json
npm test              # typecheck + node --test (isolated temp root)
npm run validate      # lint + typecheck + tests (same gate as pre-commit/CI)
npm run pack:check    # manifest/files/skill/tarball contract check
npm run hooks:install # enable tracked .githooks (also runs from prepare when safe)
```

The tracked `.githooks/pre-commit` hook runs `npm run validate`. CI runs `validate` and `pack:check` on macOS, Linux, and Windows; do not rely on documentation alone to enforce quality.

## Git workflow

- Only commit when asked; stage explicit paths and check `git status`/`git diff` first. Never use `git add -A`/`git add .`, `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, or `git commit --no-verify`.
- Keep separate features in separate commits (with their tests and docs) so each can be accepted independently. Use concise conventional messages, e.g. `feat: ...`, `fix: ...`, `test: ...`, `build: ...`, `docs: ...`, `ci: ...`.
- Do not push unless asked. Never force push. Do not rewrite released tags or version headings.
- Treat dependency/lockfile changes as reviewed code; keep `package-lock.json` in sync and avoid unnecessary dependency additions.

## Docs, skills, and releases

- Keep `README.md`, `README_ZH.md`, `CHANGELOG.md`, `docs/INSTALL.md`, and `AGENTS.md` consistent with code. New user-facing changes go under `## [Unreleased]` in `CHANGELOG.md`; released sections are immutable.
- Skills live under `skills/<name>/SKILL.md` with `name` + routing `description`; declare them via `package.json#pi.skills`. Do not add a custom skill loader. The development skill is `skills/pi-hc-dev/SKILL.md`.
- Keep `LICENSE` and `THIRD_PARTY_NOTICES.md`; preserve upstream attribution to `July24/pier` and reference notices.
- Release = GitHub Release triggered by a `vX.Y.Z` tag matching `package.json` version and an entry `## [X.Y.Z]` in `CHANGELOG.md`; do not publish to npm. Verify `npm run validate`, `npm run pack:check`, and CI before tagging.
