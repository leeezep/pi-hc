---
name: pi-hc-dev
description: Develop, test, review, or release the pi-hc Pi extension. Use when changing pi-hc source, tests, agent/hc behavior, manifest, CI, or upgrade compatibility.
---

# pi-hc development

Read `AGENTS.md` and `README.md` before editing. Follow repository boundaries rather than adding parallel transports, schedulers, or loaders.

## Workflow

1. Inspect the relevant source, tests, and docs in full; check `git status` before editing.
2. Make the smallest focused change. Keep `src/core-client.ts` as the only hc socket adapter; keep messages on hc `terminal.send` and transcripts on core `file.read` chunks.
3. Add or update a regression test in `test/*.test.ts` using `withCleanup`/`TempHome` and fake `CoreClientLike` where possible.
4. Run:

```sh
npm run validate
npm run pack:check
```

5. Commit only explicit paths, separated by feature (`feat:`, `fix:`, `test:`, `build:`, `docs:`, `ci:`). Do not push unless asked; the `.githooks/pre-commit` hook runs `npm run validate`.

## Key invariants

- `send` receipt means hc pasted/submitted, never model-read. Inbox/ack JSONL is append-only; storage failure must never retry PTY send.
- `hc_agents wait` uses native core `terminal.wait` and `messageWake`; never sleep or poll lists. Complete reports are read from inbox and acked.
- Capacity (`pi-hc.maxActiveSubagents`, default 8) is a tree-wide **soft** advisory; root excluded. Never block spawn/resume/fork; return a warning and honor explicit root instructions.
- Depth 2 is read-only (`read`, `grep`, `find`, `ls`, `hc_agents`) and cannot spawn or run renew/stop/rm. `maxTurns`/`maxSteps` notify once and never kill.
- `hc_agent` spawns nested Pi workers with profiles/model/thinking/contextWindow; `hc_agents renew` preserves history with `pi --session`; `hc_agent fork` uses `pi --fork`.
- Widget rows show model, status, task, activity, elapsed, turns, steps and footer-style tokens, aligned by display width with fixed two-space gaps and max 10 lines.
- Activity strings use `src/i18n.ts` (Chinese default, `PI_HC_LANG=en`); tool descriptions and guidelines stay English.
- All registered tools declare `outputSchema` and return matching `structuredContent` (same payload as `details`); update `src/output-schemas.ts` alongside any result-shape change.

## Host upgrade checklist

- Re-run `npm test` (includes `test/extension-loading.test.ts` and `test/host-compatibility.test.ts`).
- Update the host compatibility test when Pi public exports, package manifest rules, skills loading, or CLI flags change; keep `peerDependencies` host entries at `"*"` and `engines.node >= 22.19.0`.
- Verify `npm run pack:check` includes `src/`, `skills/`, READMEs, docs, CHANGELOG, and notices but not `test/`.

## Useful references

- `src/index.ts` — composition/registration and session labels.
- `src/subagent-tool.ts` / `src/agent-profiles.ts` — `hc_agent` spawn/resume/fork and profile scope.
- `src/agents-tool.ts` / `src/family-core.ts` — `hc_agents` control, wait, stats, transcripts.
- `src/message-journal.ts` / `src/agent-status.ts` / `src/agent-limits.ts` / `src/agent-capacity.ts` — delivery journal, stopReason/costs, soft limits, soft capacity.
- `src/agents-widget.ts` — FleetView table widget and placement.
- `test/host-compatibility.test.ts`, `test/extension-loading.test.ts` — Pi host/package contracts.
