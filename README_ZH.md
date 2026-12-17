# pi-hc · 轻量 Pi × herdr-core 本地集成

**pi-hc** 是一个轻量的 [Pi](https://pi.dev/) 扩展，把 Pi 会话接到本机 [herdr-core](https://herdr.dev/)（`hc`）终端和同 core 的其他 Pi agent。**Herdr app** 负责展示终端和状态（可选），不需要任何 app 侧 mod。

## 功能

- **本地 agent family**：每个 pi-hc Pi 带 `pihc.agent=1`，root Pi 额外带 `pihc.peer=1`，子任务描述写入 `pihc.task`。`agents` 能看到父、子、兄弟和同 core root peer。
- **`agents` 工具**：`list`、`ls`、`send`、`read`、`renew`、`stop`、`rm`。
  - `send` 走 hc `terminal.send`，接收方 PTY 中显示 `<hc from="...">`。
  - `read` 用 core `file.read` 的 `offset`/`limit` 分块读取 transcript，失败回退屏幕。
  - `renew` 在空闲直系子终端里输入 `/new`，等新 session 就绪后通过 hc send 发下一个任务。
  - `stop` 中断/结束；`rm` kill 后删除子终端。
- **`subagent` 工具**：`spawn`、`resume`、`list`、`help`。在 herdr-core 子终端里启动隔离 Pi 会话，使用独立 `--session-dir`，等 session 就绪后通过 hc `terminal.send` 发送初始 prompt。worker 用 `agents action send` 回传给父，父可用 `agents action read` 查看。
- **Agent profiles**：`~/.pi/agent/agents` / `.pi/agents` 中的 Markdown profile，控制子会话的 prompt、skills、tools、模型、thinking、允许的 agent 和深度。launch identity 会持久化，`subagent resume` 可恢复 profile flag；外部 `pi --agent` 的 delegation scope 事件只会进一步收窄权限。
- **自动通知**：子会话出错、阻塞在对话框、或结束时没有汇报，会通过 hc send 向同为 pi-hc agent 的父终端发送通知（`[silent_done]` 仅发一次，直到真正汇报）。
- **TUI widget**：在编辑器下方（`belowEditor`）显示当前存活的直系 subagent。每个 child 两行：第一行是 `↳ <地址> [<状态>] <任务> · <模型>`，第二行是创建时间、已运行时长、对话轮数以及主 footer 同格式的 token/缓存/上下文统计，例如 `created 15:04:05 · 1m05s · 3 turns · ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`。统计通过 core `file.read` 的 `offset`/`limit` 分块增量读取子会话 JSONL；完整状态仍由 Herdr app 根据 Pi 原生 OSC 7501 显示。
- **其他工具**：`terminal`（core 终端中的持久 shell）和 `ask_user_question`（由 Pi 原生 blocked 上报展示对话框）。

## 有意不包含

不包含 todo、写锁、git worktree/isolate、JEV/模型池路由、compaction/observation/reducer、efficiency 日志、旧 pipe/poller 通道。仅本地能力，不支持 `--on` / 跨机器 peering。worker 目前不挂 `subagent` 工具（禁用嵌套委派），只用 `agents` 汇报和协作。

## 安装

要求：Node ≥ 22、pi ≥ 1.5.0、herdr-core ≥ 0.1.16；Herdr app 可选。

```sh
# npm 发布后
pi install npm:pi-hc

# 本地路径（改码即生效）
pi install /path/to/pi-hc
# 或单次加载
pi -e /path/to/pi-hc/src/index.ts
```

卸载：`pi remove <安装源>`。同一个包只应注册一个来源，避免工具重复注册。

## 工作方式

- pi-hc 通过 `HC_TERMINAL_SOCKET` 以 `HC_TERMINAL_ID` 身份连接 core JSON-RPC。
- 子终端通过 `terminal.run` 创建，`parent` 为发起方 Pi，带 `pihc.agent=1` 和 `pihc.task` label；不写 `herdr.space`/`herdr.tab` 时 Herdr app 将其列为父 agent 下的 sub-agent，指定 `tab` 才放入对应 tab。
- 状态只来自 Pi 原生 OSC 7501，core 存储、Herdr 展示。
- transcript label：`pihc.session`（session 文件）、`pihc.session-id`。
- core 会把子进程的 blocked/error/exit note 注入父 PTY；agent 消息和自动健康通知走 `terminal.send`。
- 历史记录和 worker marker 位于 `<agentRoot>/pi-hc/`；环境变量覆盖使用 `PI_HC_*` 前缀。

## 目录

```
src/                 扩展源码（入口 src/index.ts）
test/                node:test 测试与 hc 契约 fixture
docs/INSTALL.md      安装与使用说明
```

开发检查：

```sh
npm install --ignore-scripts
npm test             # typecheck + node --test
```

详见 [docs/INSTALL.md](docs/INSTALL.md)。

## 致谢

感谢为 pi-hc 提供学习、借鉴和融合基础的开源项目：

- **[July24/pier](https://github.com/July24/pier)**（`pi-pier`，MIT）：Pi × herdr-core 集成的原始实现，提供了 hc agent/终端模型、agent profiles、`terminal` / `ask_user_question` 工具以及轻量本地化的基础。pi-hc 在其代码基础上裁剪、重构并独立演进。
- **[jwu/pi-herdr-agents](https://github.com/jwu/pi-herdr-agents)**（MIT）：在 herdr-core agent 语义、消息与 transcript 处理、健康通知、renew/revive 流程以及 agent-profile 委派方面提供了重要参考。

两个项目均采用 MIT 协议，原始版权与许可声明保留在 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。pi-hc 是独立项目，与上述上游项目没有隶属关系。

## 协议

MIT — 见 [LICENSE](LICENSE)。
