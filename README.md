# pi-hc · lightweight Pi × herdr-core integration

**pi-hc** is a lightweight [Pi](https://pi.dev/) extension that connects a Pi session to local [herdr-core](https://herdr.dev/) (`hc`) terminals and other local Pi agents. The optional **Herdr app** displays terminals and their status; no app-side mod is needed. If startup detects no Herdr/hc environment (missing `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`), pi-hc emits a warning and skips registering `hc_agent`, `hc_agents`, and the widget (`ask_user_question` remains available).

## Features

- **Local agent family** — `pihc.agent=1` on every pi-hc Pi, `pihc.peer=1` on root Pi sessions, `pihc.task` for a child's task label. `hc_agents` lists parent, children, siblings and local root peers.
- **`hc_agents` tool** — `list`, `ls`, `send`, `inbox`, `ack`, `read`, `wait`, `stats`, `renew`, `stop`, `rm`.
  - `send` uses hc `terminal.send` unchanged (the recipient receives `<hc from="...">` in its PTY) and returns an explicit receipt with an extension message id plus core turn/status/started fields. A receipt proves PTY paste/submission, never model reading. Delivery is also recorded in per-agent JSONL outbox/inbox views; `ack message_id` appends local recipient acknowledgement without rewriting the sender's outbox.
  - Sibling workers can coordinate with each other via `list` + `send`; `read` cannot read a sibling transcript (only a direct child or peer).
  - `read` reads the target's transcript through core `file.read` with `offset`/`limit` windowing, falling back to the visible screen.
  - `wait` calls native core `terminal.wait`, never sleep polling. No target means `children:"any"`; `children:"all"`, direct `target`, and `targets` are supported. Default timeout is 180 seconds (a check-in, not task failure). Status/exit, all-children completion, timeout and `reason:"message"` are returned with `stopReason` and per-agent costs. `messageWake:true` is only a wake signal; read full text from `inbox` and `ack` it.
  - `stats` reports token totals, monetary `usage.cost.total` when present (otherwise `cost:null`), turns, steps, `stopReason`, descendants and aggregate `treeCost`.
  - `renew` replaces an idle direct child through `pi --session <file>` and sends the next task with a receipt. History is preserved; if the old file is missing, the result explicitly says a fresh conversation was created.
  - `stop` interrupts/kills; `rm` kills then removes a child terminal. Both include stop reason and costs. Depth-2 leaves cannot renew/stop/rm.
  - Every `hc_agents` result includes an `action` discriminator in its JSON payload.
- **`hc_agent` tool (works with Herdr)** — `spawn`, `resume`, `fork`, `list`, `help`. Depth-1 workers can edit and spawn; depth-2 workers are read-only and cannot spawn. `fork` uses `pi --fork` to preserve the complete current/direct-child/explicit JSONL session and lineage; message-range slicing is intentionally not implemented. Starts a child Pi in a herdr-core child terminal (shown by the Herdr app under this agent or in the requested tab), with an isolated session directory; waits for its session to become idle and sends the initial prompt through hc `terminal.send`. Optional `model` selects the child model; append a `:level` suffix (`off`…`max`, e.g. `provider/model:high` or `:high`) to override the profile `thinking` default for that call. Pick the profile/model/level by task shape: low thinking for recon, lookups and mechanical work; medium/high for routine implementation and focused review; high/xhigh/max for complex bounded tasks with clear goals; intent-strong models for ambiguous design, product or planning work. Without a suffix the profile `thinking` default applies, else the parent model/thinking. `pi-hc.maxThinking` in Pi settings caps the effective level and rejects launches above it. Model, thinking and optional `contextWindow` (positive integer tokens, overriding the selected model's context window for compaction and widget usage stats) are persisted in history and restored by `resume`. Workers report back with `hc_agents action send`; the parent can inspect any worker with `hc_agents action read`. Workers can discover and message sibling workers with `hc_agents action list`/`send` (siblings cannot `read` each other); the master decides whether a task should involve a sibling's direct children and, if so, states the route in the prompt.
- **Agent profiles** — Markdown profiles in `~/.pi/agent/agents` / `.pi/agents` set child prompt, skills, tools, model, thinking level, allowed agents and depth. A minimal profile:

  ```markdown
  ---
  name: scout
  description: Fast codebase recon
  thinking: low
  tools: read, grep, find, ls
  ---

  Return exact file paths and the smallest context needed for implementation.
  ```

  `thinking` is the profile default (`off`…`xhigh`; `max` is available through a model suffix); `thinkingLevels` can restrict per-call choices. Use `low` for recon, lookups and mechanical work, `medium`/`high` for routine implementation and review, `high`/`xhigh`/`max` for complex bounded tasks with clear goals, and intent-strong profiles/models (usually `low`/`medium`) for ambiguous design, product or planning work. Per-call override uses the `model` suffix, e.g. `provider/model:high` or `:high`. Set a hard ceiling in Pi settings (`~/.pi/agent/settings.json` or project `.pi/settings.json`):

  ```json
  {
    "pi-hc": {
      "maxThinking": "xhigh",
      "maxDepth": 2,
      "maxActiveSubagents": 8,
      "widgetPlacement": "aboveEditor"
    }
  }
  ```

  Requests above the ceiling fail before the child starts, including `resume`. The launch identity is persisted so `hc_agent` resume restores profile flags; external `pi --agent` delegation scope events can only narrow the scope. `maxDepth` defaults to 2. `maxTurns`/`maxSteps` on spawn/resume/fork are positive soft limits: Pi turn events produce one parent notice and one wrap-up cue per reached limit, with costs, and never kill the agent. `maxActiveSubagents` defaults to 8 (`PI_HC_MAX_ACTIVE_SUBAGENTS` overrides it) and is one **soft advisory** shared by the entire top-level hc tree; the root consumes no slot. Starting/materializing, working, blocked, idle and done-but-live descendants each count toward the advisory. Reusing a resident consumes no additional slot; finished/removed children release it. Exceeding the soft limit **never blocks creation**: spawn/new resume/fork still proceed and return a capacity warning so the agent can inform the user and decide whether more delegation is appropriate. An explicit user request at the top-level root to create 100 workers is still honored. Lowering the setting leaves existing residents alone and only changes warning thresholds.
- **Automatic parent notices** — the parent-side pi-hc extension watches its direct children via the shared core children watch and injects notices into its own Pi session (`pi.sendMessage`, `customType: "pi-hc-notice"`): `error`, blocked-dialog, `aborted` and one-shot `[silent_done]` completion notices. Normal notices are batched (300ms debounce, 1s max wait) and deduped; attention notices bypass the debounce. Nothing is injected while the parent agent is busy (it flushes on `agent_settled`). Each notice carries child identity (`taskId`, pane, session id/file) and a `[pi-hc progress] n/m` line; an explicit child report in the parent inbox suppresses `silent_done` for that run and re-arms it for later silent runs. A one-shot `stalled` reminder fires after 60s without progress, scaled by the child's thinking level (medium ×2, high ×5, xhigh/max ×10); while a tool call is running (`pihc.tool-active=1`) the threshold has a 240s floor, and it never stops the agent. Delivered notice keys persist under `<agentRoot>/pi-hc/notices/` so restarts do not replay them; session shutdown drops pending notices, and a watch reconnect runs one recovery pass for transitions missed during the outage. When a child settles its own per-model usage is mirrored into the parent session with `pi.appendUsage({ kind: "subagent" })` (watermarked on the history row), so the parent footer counts parent-own plus direct-children-own usage; forked child metrics exclude entries inherited from the parent session prior to the fork header.
- **TUI widget** — a FleetView-style static widget listing the session's live direct subagents, shown `aboveEditor` by default (set `pi-hc.widgetPlacement` to `belowEditor` to move it below the editor). A compact summary line (`1 active agent · 1 subagent`) is followed by one static row per child with fixed-width columns separated by two spaces: `<task>  <status>  <model>  <activity>  <elapsed>  <turns>  <steps>  <footer-style token/cache/context stats>`, padded by terminal display width (CJK counts as two columns) so all rows line up for comparison. The first column is the task label (not the herdr-core terminal address), truncated to 24 display columns with `…` when longer, for example `    wait-resume-test  done  auto/deepseek-v4.1-flash  4m37s  3 turns  12 steps  ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`. It has no interactive navigation or actions. Workers publish a localized `pihc.activity` label at each step (thinking, reading/editing files, running commands, waiting for an answer); Chinese is the default and `PI_HC_LANG=en` switches it to English. Elapsed time freezes once the child reports `done`, `idle` or `error`. Subagent terminals get a readable core name derived from the task description (ASCII slug, unique among live terminals). Child membership updates are event-driven through a shared core children watch (falling back to `terminal.list` while disconnected); a local timer only refreshes elapsed time and metrics. Metrics are scanned incrementally from the child session JSONL through core `file.read` `offset`/`limit` chunks; the Herdr app remains the full status surface (OSC 7501).
- **Structured tool output** — `hc_agents`, `hc_agent`, and `ask_user_question` all declare `outputSchema` and return matching `structuredContent` (the same JSON payload as `details`). Pi codemode scripts receive the structured value directly; `hc_agents` and `hc_agent` results carry an `action` field to distinguish variants.
- **Existing tools** — `ask_user_question` (Pi's native `blocked` reporting shows the dialog in herdr).

## Install

Requirements: Node ≥ 22.19, a current Pi host (tested with 1.10.0), herdr-core ≥ 0.1.22 for native children waits (the Herdr app is optional). Missing newer session/wait capabilities produce explicit unavailable/errors rather than fabricated data.

```sh
# GitHub release source
pi install git:github.com/leeezep/pi-hc
# update
pi update git:github.com/leeezep/pi-hc

# local checkout (live link)
pi install /path/to/pi-hc
# or single-run load
pi -e /path/to/pi-hc/src/index.ts
```

Remove with `pi remove <source>`. Only register one source for the same package to avoid duplicate tools.

## How it works

- pi-hc talks to core JSON-RPC over `HC_TERMINAL_SOCKET` as `HC_TERMINAL_ID`.
- Children are created with `terminal.run` (`parent` = the spawning Pi), with `pihc.agent=1`, `pihc.task`, `pihc.depth` and `pihc.max-depth` labels. Forks also carry `pihc.fork-of`. No `herdr.space`/`herdr.tab` labels means the Herdr app lists the child as a sub-agent row under its parent; an explicit `tab` places it in that tab.
- Program status comes only from Pi's native OSC 7501 report; core stores it and Herdr renders it.
- Transcript labels: `pihc.session` (session file), `pihc.session-id`, and `pihc.context-window` when the child has a context window override.
- Core emits child blocked/error/exit notes into the parent PTY; agent messages are sent through `terminal.send`, while automatic parent notices and usage accounting use Pi host APIs on the parent's own session (`pi.sendMessage` custom messages and `pi.appendUsage({ kind: "subagent" })`). The JSONL journal under `<agentRoot>/pi-hc/messages/` supplements the non-durable PTY/core message wake slot; it does not replace hc delivery. Capacity reservations live under `<agentRoot>/pi-hc/capacity/` and expire after ten minutes if a process crashes during materialization; delivered notice keys live under `<agentRoot>/pi-hc/notices/`, and usage watermarks are fields on the history rows under `<agentRoot>/pi-hc/history/`.
- History and worker markers live under `<agentRoot>/pi-hc/`; environment overrides use the `PI_HC_*` prefix. `PI_HC_LANG=en` switches worker activity phrases to English (default: Chinese). `PI_HC_CONTEXT_WINDOW` is only a per-child process environment variable set through `terminal.run`; it never edits `~/.pi/agent/settings.json`, `models.json`, or your shell environment. The `(auto)` suffix in widget token stats mirrors Pi's auto-compaction indicator.

## Repository layout

```
src/                 extension source (entry: src/index.ts)
test/                node:test suites and hc-contract fixture
docs/INSTALL.md      install and usage notes
```

Development checks:

```sh
npm install --ignore-scripts
npm run lint         # oxlint
npm test             # typecheck + node --test
```

See [docs/INSTALL.md](docs/INSTALL.md) for installation and usage details. Chinese guide: [README_ZH.md](README_ZH.md).

## Acknowledgments

Thanks to the open-source projects that pi-hc learned from and brought together:

- **[July24/pier](https://github.com/July24/pier)** (`pi-pier`, MIT) — the original Pi × herdr-core integration that provided the base for the hc agent/terminal model, agent profiles, `ask_user_question`, and the lightweight local direction. pi-hc started as a trimmed and reworked copy of this project.
- **[jwu/pi-herdr-agents](https://github.com/jwu/pi-herdr-agents)** (MIT) — a reference for herdr-core agent semantics, messaging and transcript patterns, health notices, renewal/revival flows, and agent-profile delegation.

## License

MIT — see [LICENSE](LICENSE).
