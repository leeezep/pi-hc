# 安装与使用

`pi-hc` 是一个 Pi 扩展，连接本机 herdr-core（`hc`）终端和其他本地 Pi agent；Herdr app 可选，只负责展示终端与状态。

环境要求：

- Node ≥ 22.19
- Pi 1.10.x（已测试基线，需要原生 OSC 7501 状态上报）
- herdr-core ≥ 0.1.22（`hc`）
- 本机 `git`（仅 worktree 功能需要）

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

1. 启动 herdr-core，打开一个终端（`hc run --bg pi` 或 Herdr app 新建终端），在终端里运行 `pi`。扩展检测到 `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET` 后开始工作；未检测到时会给出 warning，且不注册 `hc_agent`、`hc_agents`、`hc_terminal` 工具和 widget（仅保留不依赖 herdr 的 `ask_user_question`）。
2. 可用工具：
   - `hc_agents`：`list` / `ls` / `send` / `inbox` / `ack` / `read` / `wait` / `stats` / `renew` / `stop` / `rm`。消息通过 hc `terminal.send` 进入目标 PTY（带 `<hc from="...">`）；兄弟 worker 可用 `list` + `send` 互相协作，`read` 不能读取兄弟 transcript（只支持直系子代理或 peer）；`read` 通过 core `file.read` 分块读取 transcript，失败回退屏幕。
   - `hc_agent`（配合 Herdr）：`spawn` / `resume` / `fork` / `list` / `help`。`spawn` 在 herdr-core 子终端里启动隔离 Pi 会话（Herdr app 将其列在当前 agent 下或指定 tab 中），通过 hc `terminal.send` 发送初始任务；worker 用 `hc_agents action send` 汇报。`spawn`/`fork` 的 `thinking` 是**必填项**，必须在顶层参数显式指定（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），不会回退到父会话或 profile 默认值：简单侦察、查找和机械工作用 `low`；一般派发执行任务用 `medium`/`high`；`xhigh`/`max` 只有很强的任务需要架构设计规划、研究学习时才用，例如 DeepSeek V4.1 只建议 `high`。可选 `model` 选择模型；旧的 `:level` 后缀仅作兼容且必须与 `thinking` 一致。可选 `contextWindow`（正整数 token）覆盖该子会话的上下文窗口。模型、thinking 和 contextWindow 均写入历史并在 `resume` 时恢复；`resume` 和 `hc_agents renew` 复用已记录的 thinking。worker 可用 `hc_agents action list`/`send` 发现并联系兄弟 worker（兄弟之间不能互相 `read`）；主 agent 根据用户任务判断是否需要访问兄弟代理的直系子代理，如需则在任务 prompt 中说明协作路径。
   - `hc_terminal`（配合 Herdr）：在专用 herdr-core 终端里维护持久交互 shell，动作 `open` / `send` / `wait` / `read` / `signal` / `close` / `list`。`send` 可加 `wait: true` 等待命令结束并返回退出码与输出；`wait` 支持字面量/正则屏幕等待与日志文件 `file` 追踪；`signal` 支持 `ctrl+c` / `ctrl+d` / `ctrl+z` / `esc` / `enter`。master 和 depth 1 worker 注册该工具，只读 depth 2 leaf 不注册；`session_shutdown` 会 kill/remove 仍打开的 shell，空闲 shell 会收到排队 follow-up 提醒（不唤醒 agent，前台有任务时不催）。
   - `ask_user_question`：交互式提问，阻塞时由 Pi 原生 OSC 7501 标记 blocked。
   - 所有工具（`hc_agents`、`hc_agent`、`hc_terminal`、`ask_user_question`）均声明 `outputSchema` 并返回与 `details` 一致的 `structuredContent`，Pi codemode 脚本可直接读取结构化结果；其中 `hc_agents` / `hc_agent` 的结果带有 `action` 字段区分动作。
3. 子 agent 用 `pihc.agent=1`、`pihc.task` 标记；root Pi 带 `pihc.peer=1`。不指定 `tab` 时 Herdr app 将其列为父 agent 下的 sub-agent；指定 `tab` 才放入对应 tab；挂到 worktree 的 worker 带 checkout 的 `herdr.space`/`herdr.tab`，由 Herdr app 纳管为工作区（已打开的 checkout 复用已有工作区并新开 tab）。
4. Pi TUI 默认在编辑器上方（`aboveEditor`）显示一个 FleetView 风格的静态 widget，列出当前存活的直系 subagent：顶部一行摘要（如 `1 active agent · 1 subagent`），每个 child 一行 `<任务>  <状态>  <模型>  <当前行为>  <耗时>  <轮数>  <步数>  <主 footer 同格式的 token/缓存/上下文统计>`，例如 `    check package metadata  done  auto/deepseek-v4.1-flash  4m37s  3 turns  12 steps  ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`；不支持交互导航或操作。可在 Pi 设置中配置 `"pi-hc": { "widgetPlacement": "belowEditor" }` 移到编辑器下方（默认 `aboveEditor`）。worker 在关键节点通过 `pihc.activity` 标签发布当前行为，默认中文，`PI_HC_LANG=en` 可切换英文；任务完成后已运行时长冻结。上下文窗口覆盖通过 `pihc.context-window` 标签同时影响压缩阈值与 widget 统计，统计中的 `(auto)` 对应 Pi 自动压缩指示器。Herdr app 侧边栏展示完整状态。
5. 自动父级通知由父会话自己的 pi-hc 扩展基于共享 core children watch 生成并注入父会话（`pi-hc-notice` 自定义消息）：普通完成通知合批、去重、父 agent 忙时延后到 `agent_settled` 才补发，并带 child 身份（`taskId`、pane、session）与 `[pi-hc progress] n/m` 进度；`error`/阻塞对话框/`aborted`/`stalled` 提醒立即进入队列但同样不打断正忙的父 agent。`stalled` 阈值默认 60s 并随子会话 thinking 级别放大（medium ×2、high ×5、xhigh/max ×10），工具执行中（`pihc.tool-active=1`）至少 240s，仅提醒不杀进程。已投递通知 key 持久化在 `<agentRoot>/pi-hc/notices/`；会话切换会重置状态，watch 重连做一次断线补偿。子会话 settle 后其自身按模型用量通过 `pi.appendUsage` 补记到父会话，水位保存在历史行上；父会话 footer = 父自有 + 直系子会话自有（fork 子会话排除继承条目）。
6. core 或 app 重启后不恢复子终端；父会话用 `/resume` 恢复，历史记录里的任务可用 `hc_agent(action: "resume", taskId)` 新开子终端。

## Git worktree（`hc_agent`）

`hc_agent` 的 `spawn` / `fork` 支持把 worker 绑定到一个 git worktree checkout：

- `worktree: "create"`：基于当前工作区创建 worktree（本地 `git worktree add`）。`worktree_branch` 指定分支，省略时生成 `pihc/<task>-<id>`；分支已存在时直接签出，不带 `-b`；`worktree_base` 只在新建分支时生效（默认 HEAD）。`worktree_path` 省略时遵循 Herdr app 的 `worktrees.directory` 配置（`~/.config/herdr-app/settings.json` 或 `$HERDR_APP_HOME/settings.json` 中的 `worktrees.directory`），布局为 `<directory>/<repo>/<branch>`；未配置时目录是 `~/.herdr/worktrees`。显式路径和默认路径都不能落在已有 checkout 内部。
- `worktree: "open"`：只打开本仓库已有登记 checkout，`worktree_path` 与 `worktree_branch` 必须且只能提供一个。不会新建目录或分支。
- 绑定与 Herdr：worker `cwd` 设为 checkout 路径；创建模式使用新的 `herdr.space`/`herdr.tab`，打开模式如果 core 中已有终端位于该 checkout 的 `herdr.space` 则复用其工作区并新开 tab，否则新建。`worktree` 不能与 `cwd` 或 `tab` 同时传入。
- 持久化与回滚：worktree 元数据写入历史行，`resume` 会回到记录的 checkout 与 Herdr 工作区（新 tab）。spawn 失败时仅回滚本次创建的 worktree（`git worktree remove`）与本次新建的分支；原本已存在的分支与已有 checkout 不会被删除。失败的回滚错误会附在 spawn 错误信息里。
- 参数错误/非 git 目录/路径或分支不存在/分支冲突都会在启动终端前失败；需要本机可用的 `git`。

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

- `thinking`：profile 直接启动时的默认等级（`off` / `minimal` / `low` / `medium` / `high` / `xhigh`）。`hc_agent spawn`/`fork` 仍必须显式传顶层 `thinking`，它会覆盖 profile 默认值。
- `thinkingLevels`：限制调用方可请求的显式等级；未限制时 `hc_agent` 还支持 `max`。
- 按任务形态选择：侦察、查找、机械工作 `low`；一般派发执行、聚焦评审 `medium`/`high`；`xhigh`/`max` 只有很强的任务需要架构设计规划、研究学习时才用，不要默认拉满；例如 DeepSeek V4.1 只建议 `high`。
- 兼容：`model` 的 `:level` 后缀（例如 `model: "provider/model:high"` 或 `":high"`）仅作兼容，必须与 `thinking` 一致。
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
- `PI_HC_TERMINAL_PROMPT`：`hc_terminal` 的 shell 家族覆盖（`bash` / `zsh` / `fish` / `powershell` / `pwsh`），否则按 `$SHELL` 判断。
- `PI_HC_TERM_IDLE_MS`：空闲 shell 第二次提醒阈值（默认 300000ms）。
- `PI_HC_TERM_GRACE_MS`：回合结束后等待多久再投递提醒（默认 30000ms）。
- `PI_HC_TERM_READ_MAX`：`hc_terminal read` / `send wait` 返回文本上限（默认 8000 字符）。
- worktree 目录读取 Herdr app 的 `worktrees.directory`（`HERDR_APP_HOME` 可覆盖 app 配置目录），默认 `~/.herdr/worktrees`；没有独立环境变量覆盖。

## 已知限制

- 仅本地能力，不支持 `--on` / 跨机器 peering。
- worker 默认支持嵌套委派（`maxDepth` 默认 2）；depth 2 为只读，不注册 `hc_agent`、不能再 spawn，也不能 renew/stop/rm，只通过 `hc_agents` 读取和协作。
- `terminal.send` 目标处于 blocked 时会拒绝发送；自动通知是父会话侧尽力而为的 `pi.sendMessage` 注入，合批/去重失败不会影响工具结果。
- TUI widget 通过共享 core children watch（`events.subscribe { children_of }`）事件驱动刷新子列表，watch 断线期间回退到 core `terminal.list`；1.5 秒本地定时器只刷新耗时与指标，并通过 core `file.read` 的 `offset`/`limit` 分块增量读取子会话 JSONL 计算指标；RPC/print 模式不显示。
- `hc_terminal` 只在 master / depth 1 可用；depth 2 只读 leaf 不注册（避免 shell 绕过只读限制）。`hc_terminal` 运行的是真实交互 shell，不是沙箱。
- worktree 功能只管理本机当前仓库的 git worktree（通过本地 `git` CLI），不调用也不依赖 Herdr 的 `worktree.*` RPC（当前 herdr-core 没有该接口）；Herdr 仅通过 `herdr.space`/`herdr.tab` label 纳管 checkout。不同机器或同一路径的嵌套 repo 不会自动处理。
- 已裁剪：todo、写锁、JEV/模型路由、compaction/observation、efficiency 日志、旧 pipe/poller。

## 测试

```sh
npm install --ignore-scripts
npm test    # typecheck + node --test
```
