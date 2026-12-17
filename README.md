# pi-hc · lightweight Pi × herdr-core integration

**pi-hc** is a lightweight [Pi](https://pi.dev/) extension that connects a Pi session to local [herdr-core](https://herdr.dev/) (`hc`) terminals and other local Pi agents. The optional **Herdr app** displays terminals and their status; no app-side mod is needed.

## Features

- **Local agent family** — `pihc.agent=1` on every pi-hc Pi, `pihc.peer=1` on root Pi sessions, `pihc.task` for a child's task label. `agents` lists parent, children, siblings and local root peers.
- **`agents` tool** — `list`, `ls`, `send`, `read`, `renew`, `stop`, `rm`.
  - `send` uses hc `terminal.send` (the recipient receives `<hc from="...">` in its PTY).
  - `read` reads the target's transcript through core `file.read` with `offset`/`limit` windowing, falling back to the visible screen.
  - `renew` types `/new` in an idle direct child, waits for the fresh session and sends the next task via hc send.
  - `stop` interrupts/kills; `rm` kills then removes a child terminal.
- **`subagent` tool** — `spawn`, `resume`, `list`, `help`. Starts a child Pi in a herdr-core terminal with an isolated session directory, waits for its session to become idle, and sends the initial prompt through hc `terminal.send`. Workers report back with `agents action send`; the parent can inspect any worker with `agents action read`.
- **Agent profiles** — Markdown profiles in `~/.pi/agent/agents` / `.pi/agents` set child prompt, skills, tools, model, thinking level, allowed agents and depth. The launch identity is persisted so `subagent resume` restores profile flags; external `pi --agent` delegation scope events can only narrow the scope.
- **Automatic parent notices** — a child sends `error`, blocked-dialog and one-shot `[silent_done]` notices to a parent that is also a pi-hc agent via hc send.
- **TUI widget** — a compact `belowEditor` list of the session's live direct subagents. Each child takes two lines: `↳ <address> [<status>] <task> · <model>` and creation time, elapsed time, turn count plus footer-style token/cache/context stats such as `created 15:04:05 · 1m05s · 3 turns · ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`. Metrics are scanned incrementally from the child session JSONL through core `file.read` `offset`/`limit` chunks; the Herdr app remains the full status surface (OSC 7501).
- **Existing tools** — `terminal` (persistent shells in core terminals) and `ask_user_question` (Pi's native `blocked` reporting shows the dialog in herdr).

## Deliberately not included

No todo list loop, write locks, git worktree/isolate, JEV/model-pool routing, compaction/observation/reducer machinery, efficiency logs, or legacy pipe/poller channel. The extension is local-only: there is no `--on` / cross-machine peering. Workers currently do not receive the `subagent` tool (no nested delegation); they use `agents` to report and coordinate.

## Install

Requirements: Node ≥ 22, pi ≥ 1.5.0, herdr-core ≥ 0.1.16 (the Herdr app is optional).

```sh
# publish / npm
pi install npm:pi-hc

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
- Transcript labels: `pihc.session` (session file) and `pihc.session-id`.
- Core emits child blocked/error/exit notes into the parent PTY; agent messages and health notices are sent through `terminal.send`.
- History and worker markers live under `<agentRoot>/pi-hc/`; environment overrides use the `PI_HC_*` prefix.

## Repository layout

```
src/                 extension source (entry: src/index.ts)
test/                node:test suites and hc-contract fixture
docs/INSTALL.md      install and usage notes
```

Development checks:

```sh
npm install --ignore-scripts
npm test             # typecheck + node --test
```

See [docs/INSTALL.md](docs/INSTALL.md) for installation and usage details. Chinese guide: [README_ZH.md](README_ZH.md).

## Acknowledgments

Thanks to the open-source projects that pi-hc learned from and brought together:

- **[July24/pier](https://github.com/July24/pier)** (`pi-pier`, MIT) — the original Pi × herdr-core integration that provided the base for the hc agent/terminal model, agent profiles, `terminal` and `ask_user_question` tools, and the lightweight local direction. pi-hc started as a trimmed and reworked copy of this project.
- **[jwu/pi-herdr-agents](https://github.com/jwu/pi-herdr-agents)** (MIT) — a reference for herdr-core agent semantics, messaging and transcript patterns, health notices, renewal/revival flows, and agent-profile delegation.

Both projects are MIT-licensed; their license notices are retained in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). pi-hc is an independent project and is not affiliated with either upstream.

## License

MIT — see [LICENSE](LICENSE).
