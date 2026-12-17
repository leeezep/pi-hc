# pi-hc · lightweight Pi × herdr-core integration

**pi-hc** is a lightweight [Pi](https://pi.dev/) extension that connects a Pi session to local [herdr-core](https://herdr.dev/) (`hc`) terminals and other local Pi agents. The optional **Herdr app** displays terminals and their status; no app-side mod is needed. If startup detects no Herdr/hc environment (missing `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`), pi-hc emits a warning and skips registering `hc_agent`, `agents`, and the widget (`ask_user_question` remains available).

## Features

- **Local agent family** — `pihc.agent=1` on every pi-hc Pi, `pihc.peer=1` on root Pi sessions, `pihc.task` for a child's task label. `agents` lists parent, children, siblings and local root peers.
- **`agents` tool** — `list`, `ls`, `send`, `read`, `renew`, `stop`, `rm`.
  - `send` uses hc `terminal.send` (the recipient receives `<hc from="...">` in its PTY).
  - Sibling workers can coordinate with each other via `list` + `send`; `read` cannot read a sibling transcript (only a direct child or peer).
  - `read` reads the target's transcript through core `file.read` with `offset`/`limit` windowing, falling back to the visible screen.
  - `renew` types `/new` in an idle direct child, waits for the fresh session and sends the next task via hc send.
  - `stop` interrupts/kills; `rm` kills then removes a child terminal.
- **`hc_agent` tool (works with Herdr)** — `spawn`, `resume`, `list`, `help`. Starts a child Pi in a herdr-core child terminal (shown by the Herdr app under this agent or in the requested tab), with an isolated session directory; waits for its session to become idle and sends the initial prompt through hc `terminal.send`. Optional `model` selects the child model; append a `:level` suffix (`off`…`max`, e.g. `provider/model:high` or `:high`) to override the profile `thinking` default for that call. Pick the profile/model/level by task shape: low thinking for recon, lookups and mechanical work; medium/high for routine implementation and focused review; high/xhigh/max for complex bounded tasks with clear goals; intent-strong models for ambiguous design, product or planning work. Without a suffix the profile `thinking` default applies, else the parent model/thinking. `pi-hc.maxThinking` in Pi settings caps the effective level and rejects launches above it. Model, thinking and optional `contextWindow` (positive integer tokens, overriding the selected model's context window for compaction and widget usage stats) are persisted in history and restored by `resume`. Workers report back with `agents action send`; the parent can inspect any worker with `agents action read`. Workers can discover and message sibling workers with `agents action list`/`send` (siblings cannot `read` each other); the master decides whether a task should involve a sibling's direct children and, if so, states the route in the prompt.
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
      "widgetPlacement": "aboveEditor"
    }
  }
  ```

  Requests above the ceiling fail before the child starts, including `resume`. The launch identity is persisted so `hc_agent` resume restores profile flags; external `pi --agent` delegation scope events can only narrow the scope.
- **Automatic parent notices** — a child sends `error`, blocked-dialog and one-shot `[silent_done]` notices to a parent that is also a pi-hc agent via hc send.
- **TUI widget** — a FleetView-style static widget listing the session's live direct subagents, shown `aboveEditor` by default (set `pi-hc.widgetPlacement` to `belowEditor` to move it below the editor). A compact summary line (`1 active agent · 1 subagent`) is followed by one static row per child: `<address> · <status> · <task> · <activity> · <elapsed> · <turns> · <steps> · <footer-style token/cache/context stats>`, for example `    t2 · done · check package metadata · 4m37s · 3 turns · 12 steps · ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`. It has no interactive navigation or actions. Workers publish a localized `pihc.activity` label at each step (thinking, reading/editing files, running commands, waiting for an answer); Chinese is the default and `PI_HC_LANG=en` switches it to English. Elapsed time freezes once the child reports `done`, `idle` or `error`. Subagent terminals get a readable core name derived from the task description (ASCII slug, unique among live terminals). Metrics are scanned incrementally from the child session JSONL through core `file.read` `offset`/`limit` chunks; the Herdr app remains the full status surface (OSC 7501).
- **Existing tools** — `ask_user_question` (Pi's native `blocked` reporting shows the dialog in herdr).

## Install

Requirements: Node ≥ 22, pi ≥ 1.5.0, herdr-core ≥ 0.1.16 (the Herdr app is optional).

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
- Children are created with `terminal.run` (`parent` = the spawning Pi), with `pihc.agent=1` and `pihc.task` labels. No `herdr.space`/`herdr.tab` labels means the Herdr app lists the child as a sub-agent row under its parent; an explicit `tab` places it in that tab.
- Program status comes only from Pi's native OSC 7501 report; core stores it and Herdr renders it.
- Transcript labels: `pihc.session` (session file), `pihc.session-id`, and `pihc.context-window` when the child has a context window override.
- Core emits child blocked/error/exit notes into the parent PTY; agent messages and health notices are sent through `terminal.send`.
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
