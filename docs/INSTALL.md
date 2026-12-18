# 安装与使用

`pi-hc` 是一个 Pi 扩展，连接本机 herdr-core（`hc`）终端和其他本地 Pi agent；Herdr app 可选，只负责展示终端与状态。

环境要求：

- Node ≥ 22
- pi ≥ 1.5.0（需要原生 OSC 7501 状态上报）
- herdr-core ≥ 0.1.16（`hc`）

## 安装

```sh
# GitHub 发布源
pi install git:github.com/leeezep/pi-hc
# 更新
pi update git:github.com/leeezep/pi-hc

# 本地开发（本地路径注册，改码即生效）
pi install /path/to/pi-hc
# 或单次加载
pi -e /path/to/pi-hc/src/index.ts
```

卸载：`pi remove <安装源>`。同一个包只应注册一个来源，避免工具重复注册。

## 使用

1. 启动 herdr-core，打开一个终端（`hc run --bg pi` 或 Herdr app 新建终端），在终端里运行 `pi`。扩展检测到 `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET` 后开始工作；未检测到时会给出 warning，且不注册 `hc_agent`、`hc_agents` 工具和 widget（仅保留不依赖 herdr 的 `ask_user_question`）。
2. 可用工具：
   - `hc_agents`：`list` / `ls` / `send` / `inbox` / `ack` / `read` / `wait` / `stats` / `renew` / `stop` / `rm`。消息通过 hc `terminal.send` 进入目标 PTY（带 `<hc from="...">`）；兄弟 worker 可用 `list` + `send` 互相协作，`read` 不能读取兄弟 transcript（只支持直系子代理或 peer）；`read` 通过 core `file.read` 分块读取 transcript，失败回退屏幕。
   - `hc_agent`（配合 Herdr）：`spawn` / `resume` / `fork` / `list` / `help`。`spawn` 在 herdr-core 子终端里启动隔离 Pi 会话（Herdr app 将其列在当前 agent 下或指定 tab 中），通过 hc `terminal.send` 发送初始任务；worker 用 `hc_agents action send` 汇报。`spawn` 可选 `model` 选择模型；追加 `:level` 后缀（`off`…`max`，例如 `provider/model:high` 或 `:high`）覆盖 profile 的 `thinking` 默认值。没有后缀时使用 profile 默认值，否则继承父会话模型/thinking。可选 `contextWindow`（正整数 token）覆盖该子会话的上下文窗口。模型、thinking 和 contextWindow 均写入历史并在 `resume` 时恢复。worker 可用 `hc_agents action list`/`send` 发现并联系兄弟 worker（兄弟之间不能互相 `read`）；主 agent 根据用户任务判断是否需要访问兄弟代理的直系子代理，如需则在任务 prompt 中说明协作路径。
   - `ask_user_question`：交互式提问，阻塞时由 Pi 原生 OSC 7501 标记 blocked。
   - 所有工具（`hc_agents`、`hc_agent`、`ask_user_question`）均声明 `outputSchema` 并返回与 `details` 一致的 `structuredContent`，Pi codemode 脚本可直接读取结构化结果；其中 `hc_agents` / `hc_agent` 的结果带有 `action` 字段区分动作。
3. 子 agent 用 `pihc.agent=1`、`pihc.task` 标记；root Pi 带 `pihc.peer=1`。不指定 `tab` 时 Herdr app 将其列为父 agent 下的 sub-agent；指定 `tab` 才放入对应 tab。
4. Pi TUI 默认在编辑器上方（`aboveEditor`）显示一个 FleetView 风格的静态 widget，列出当前存活的直系 subagent：顶部一行摘要（如 `1 active agent · 1 subagent`），每个 child 一行 `<任务>  <状态>  <模型>  <当前行为>  <耗时>  <轮数>  <步数>  <主 footer 同格式的 token/缓存/上下文统计>`，例如 `    check package metadata  done  auto/deepseek-v4.1-flash  4m37s  3 turns  12 steps  ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`；不支持交互导航或操作。可在 Pi 设置中配置 `"pi-hc": { "widgetPlacement": "belowEditor" }` 移到编辑器下方（默认 `aboveEditor`）。worker 在关键节点通过 `pihc.activity` 标签发布当前行为，默认中文，`PI_HC_LANG=en` 可切换英文；任务完成后已运行时长冻结。上下文窗口覆盖通过 `pihc.context-window` 标签同时影响压缩阈值与 widget 统计，统计中的 `(auto)` 对应 Pi 自动压缩指示器。Herdr app 侧边栏展示完整状态。
5. 自动父级通知由父会话自己的 pi-hc 扩展基于共享 core children watch 生成并注入父会话（`pi-hc-notice` 自定义消息）：普通完成通知合批、去重、父 agent 忙时延后到 `agent_settled` 才补发，并带 child 身份（`taskId`、pane、session）与 `[pi-hc progress] n/m` 进度；`error`/阻塞对话框/`aborted`/`stalled` 提醒立即进入队列但同样不打断正忙的父 agent。`stalled` 阈值默认 60s 并随子会话 thinking 级别放大（medium ×2、high ×5、xhigh/max ×10），工具执行中（`pihc.tool-active=1`）至少 240s，仅提醒不杀进程。已投递通知 key 持久化在 `<agentRoot>/pi-hc/notices/`；会话切换会重置状态，watch 重连做一次断线补偿。子会话 settle 后其自身按模型用量通过 `pi.appendUsage` 补记到父会话，水位保存在历史行上；父会话 footer = 父自有 + 直系子会话自有（fork 子会话排除继承条目）。
6. core 或 app 重启后不恢复子终端；父会话用 `/resume` 恢复，历史记录里的任务可用 `hc_agent(action: "resume", taskId)` 新开子终端。

## Agent profile frontmatter（简单示例）

在 `~/.pi/agent/agents/<name>.md` 或项目 `.pi/agents/<name>.md` 中定义 profile：

```markdown
---
name: scout
description: 快速代码侦察
thinking: low
tools: read, grep, find, ls
---

返回精确文件路径、关键符号和实现所需的最小上下文。
```

- `thinking`：profile 默认等级（`off` / `minimal` / `low` / `medium` / `high` / `xhigh`；`max` 可通过 model 后缀传入）。
- `thinkingLevels`：限制调用方可请求的等级。
- 按任务形态选择：侦察、查找、机械工作 `low`；常规实现、聚焦评审 `medium`/`high`；目标明确的复杂任务 `high`/`xhigh`/`max`；模糊的设计、产品、规划工作选更擅长理解意图的 profile/model，等级不必拉满。
- 单次覆盖：`hc_agent spawn` 的 `model` 后缀，例如 `model: "provider/model:high"` 或 `model: ":high"`；后缀优先于 profile 的 `thinking` 默认值。
- 全局上限：在 `~/.pi/agent/settings.json` 或项目 `.pi/settings.json` 配置：

  ```json
  {
    "pi-hc": {
      "maxThinking": "xhigh"
    }
  }
  ```

  有效 thinking 等级超过上限会在启动子终端前失败，`resume` 同样检查。

## 环境变量

- `PI_HC_TRACE`：将 `swallow` 捕获的诊断写到 stderr。
- `PI_HC_LANG`：worker 行为文案与启动 warning 语言，默认 `zh`；设为 `en` 使用英文。
- `PI_HC_CONTEXT_WINDOW`：仅供子进程使用的上下文窗口覆盖（tokens），由 `hc_agent spawn` 的 `contextWindow` 参数通过 `terminal.run` 传给该子终端；不修改本地 `settings.json`、`models.json` 或 shell 环境。

## 已知限制

- 仅本地能力，不支持 `--on` / 跨机器 peering。
- worker 默认支持嵌套委派（`maxDepth` 默认 2）；depth 2 为只读，不注册 `hc_agent`、不能再 spawn，也不能 renew/stop/rm，只通过 `hc_agents` 读取和协作。
- `terminal.send` 目标处于 blocked 时会拒绝发送；自动通知是父会话侧尽力而为的 `pi.sendMessage` 注入，合批/去重失败不会影响工具结果。
- TUI widget 通过共享 core children watch（`events.subscribe { children_of }`）事件驱动刷新子列表，watch 断线期间回退到 core `terminal.list`；1.5 秒本地定时器只刷新耗时与指标，并通过 core `file.read` 的 `offset`/`limit` 分块增量读取子会话 JSONL 计算指标；RPC/print 模式不显示。
- 已裁剪：todo、写锁、worktree/isolate、JEV/模型路由、compaction/observation、efficiency 日志、旧 pipe/poller、`terminal` 工具。

## 测试

```sh
npm install --ignore-scripts
npm test    # typecheck + node --test
```
