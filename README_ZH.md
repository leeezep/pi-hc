# pi-hc · 轻量 Pi × herdr-core 本地集成

**pi-hc** 是一个轻量的 [Pi](https://pi.dev/) 扩展，把 Pi 会话接到本机 [herdr-core](https://herdr.dev/)（`hc`）终端和同 core 的其他 Pi agent。**Herdr app** 负责展示终端和状态（可选），不需要任何 app 侧 mod。若启动时未检测到 Herdr/hc 环境（缺少 `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`），pi-hc 会给出 warning 并跳过注册 `hc_agent`、`agents` 工具与 widget（`ask_user_question` 仍保留）。

## 功能

- **本地 agent family**：每个 pi-hc Pi 带 `pihc.agent=1`，root Pi 额外带 `pihc.peer=1`，子任务描述写入 `pihc.task`。`agents` 能看到父、子、兄弟和同 core root peer。
- **`agents` 工具**：`list`、`ls`、`send`、`read`、`renew`、`stop`、`rm`。
  - `send` 走 hc `terminal.send`，接收方 PTY 中显示 `<hc from="...">`。
  - 兄弟 worker 可通过 `list` + `send` 互相协作；`read` 不能读取兄弟 transcript（只支持直系子代理或 peer）。
  - `read` 用 core `file.read` 的 `offset`/`limit` 分块读取 transcript，失败回退屏幕。
  - `renew` 在空闲直系子终端里输入 `/new`，等新 session 就绪后通过 hc send 发下一个任务。
  - `stop` 中断/结束；`rm` kill 后删除子终端。
- **`hc_agent` 工具（配合 Herdr）**：`spawn`、`resume`、`list`、`help`。在 herdr-core 子终端里启动隔离 Pi 会话（Herdr app 会将其列在当前 agent 下或指定 tab 中），使用独立 `--session-dir`，等 session 就绪后通过 hc `terminal.send` 发送初始 prompt。可选 `model` 选择子会话模型；在末尾追加 `:level` 后缀（`off`…`max`，例如 `provider/model:high` 或 `:high`）可在本次调用中覆盖 profile 的 `thinking` 默认值。按任务形态选择 profile/model/等级：侦察、查找和机械工作用 low；常规实现和聚焦评审用 medium/high；目标明确的复杂任务用 high/xhigh/max；模糊的设计、产品或规划工作选更擅长理解意图的模型。没有后缀时使用 profile 的 `thinking` 默认值，否则继承父会话的模型/thinking。Pi 设置中的 `pi-hc.maxThinking` 会限制有效等级，超过上限的请求会在启动前失败。模型、thinking 以及可选 `contextWindow`（正整数 token，覆盖所选模型的上下文窗口，作用于压缩阈值与上下文统计）都会写入历史并在 `resume` 时恢复。worker 用 `agents action send` 回传给父，父可用 `agents action read` 查看。worker 可用 `agents action list`/`send` 发现并联系兄弟 worker（兄弟之间不能互相 `read`）；主 agent 根据用户任务判断是否需要联系兄弟代理的直系子代理，如需则在任务 prompt 中说明协作路径。
- **Agent profiles**：`~/.pi/agent/agents` / `.pi/agents` 中的 Markdown profile，控制子会话的 prompt、skills、tools、模型、thinking、允许的 agent 和深度。最小 frontmatter 示例：

  ```markdown
  ---
  name: scout
  description: 快速代码侦察
  thinking: low
  tools: read, grep, find, ls
  ---

  返回精确文件路径和实现所需的最小上下文。
  ```

  `thinking` 是 profile 默认等级（`off`…`xhigh`；`max` 可通过 model 后缀使用），`thinkingLevels` 可限制调用方可请求的等级。侦察、查找和机械工作用 `low`，常规实现与评审用 `medium`/`high`，目标明确的复杂任务用 `high`/`xhigh`/`max`，模糊的设计、产品或规划工作选更擅长理解意图的 profile/model（通常 `low`/`medium`）。单次覆盖用 `model` 后缀，例如 `provider/model:high` 或 `:high`。可在 Pi 设置（`~/.pi/agent/settings.json` 或项目 `.pi/settings.json`）中设置硬上限：

  ```json
  {
    "pi-hc": {
      "maxThinking": "xhigh",
      "widgetPlacement": "aboveEditor"
    }
  }
  ```

  超过上限的请求会在启动子终端前失败，`resume` 也会检查。launch identity 会持久化，`hc_agent` 的 resume 可恢复 profile flag；外部 `pi --agent` 的 delegation scope 事件只会进一步收窄权限。
- **自动通知**：子会话出错、阻塞在对话框、或结束时没有汇报，会通过 hc send 向同为 pi-hc agent 的父终端发送通知（`[silent_done]` 仅发一次，直到真正汇报）。
- **TUI widget**：FleetView 风格的静态 widget，列出当前存活的直系 subagent；默认位于编辑器上方（`aboveEditor`），将 `pi-hc.widgetPlacement` 设为 `belowEditor` 可移回编辑器下方。顶部一行紧凑摘要（`1 active agent · 1 subagent`），随后每个 child 一行静态记录：`<地址> · <状态> · <任务> · <当前行为> · <耗时> · <轮数> · <步数> · 主 footer 同格式的 token/缓存/上下文统计`，例如 `    t2 · done · check package metadata · 4m37s · 3 turns · 12 steps · ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`；不支持交互导航或操作。worker 会在关键节点把当前行为写入 `pihc.activity` 标签（思考、读取/编辑文件、运行命令、等待回答等）；默认中文，设置 `PI_HC_LANG=en` 可切换为英文。任务上报 `done`、`idle` 或 `error` 后，已运行时长冻结。创建 subagent 时会按任务描述生成一个可读的 core 终端名（ASCII slug，存活终端间唯一）。统计通过 core `file.read` 的 `offset`/`limit` 分块增量读取子会话 JSONL；完整状态仍由 Herdr app 根据 Pi 原生 OSC 7501 显示。
- **其他工具**：`ask_user_question`（由 Pi 原生 blocked 上报展示对话框）。

## 安装

要求：Node ≥ 22、pi ≥ 1.5.0、herdr-core ≥ 0.1.16；Herdr app 可选。

```sh
# GitHub 发布源
pi install git:github.com/leeezep/pi-hc
# 更新
pi update git:github.com/leeezep/pi-hc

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
- transcript label：`pihc.session`（session 文件）、`pihc.session-id`；子会话带上下文窗口覆盖时还有 `pihc.context-window`。
- core 会把子进程的 blocked/error/exit note 注入父 PTY；agent 消息和自动健康通知走 `terminal.send`。
- 历史记录和 worker marker 位于 `<agentRoot>/pi-hc/`；环境变量覆盖使用 `PI_HC_*` 前缀。`PI_HC_LANG=en` 将 worker 行为文案切换为英文（默认中文）。`PI_HC_CONTEXT_WINDOW` 只是通过 `terminal.run` 传给该子进程的环境变量，不会修改 `~/.pi/agent/settings.json`、`models.json` 或你的 shell 环境。widget 统计末尾的 `(auto)` 对应 Pi 的自动压缩指示器。

## 目录

```
src/                 扩展源码（入口 src/index.ts）
test/                node:test 测试与 hc 契约 fixture
docs/INSTALL.md      安装与使用说明
```

开发检查：

```sh
npm install --ignore-scripts
npm run lint         # oxlint
npm test             # typecheck + node --test
```

详见 [docs/INSTALL.md](docs/INSTALL.md)。

## 致谢

感谢为 pi-hc 提供学习、借鉴和融合基础的开源项目：

- **[July24/pier](https://github.com/July24/pier)**（`pi-pier`，MIT）：Pi × herdr-core 集成的原始实现，提供了 hc agent/终端模型、agent profiles、`ask_user_question` 工具以及轻量本地化的基础。pi-hc 在其代码基础上裁剪、重构并独立演进。
- **[jwu/pi-herdr-agents](https://github.com/jwu/pi-herdr-agents)**（MIT）：在 herdr-core agent 语义、消息与 transcript 处理、健康通知、renew/revive 流程以及 agent-profile 委派方面提供了重要参考。

## 协议

MIT — 见 [LICENSE](LICENSE)。
