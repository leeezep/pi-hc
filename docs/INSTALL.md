# 安装与使用

`pi-hc` 是一个 Pi 扩展，连接本机 herdr-core（`hc`）终端和其他本地 Pi agent；Herdr app 可选，只负责展示终端与状态。

环境要求：

- Node ≥ 22
- pi ≥ 1.5.0（需要原生 OSC 7501 状态上报）
- herdr-core ≥ 0.1.16（`hc`）

## 安装

```sh
# npm 发布后
pi install npm:pi-hc

# 本地开发（本地路径注册，改码即生效）
pi install /path/to/pi-hc
# 或单次加载
pi -e /path/to/pi-hc/src/index.ts
```

卸载：`pi remove <安装源>`。同一个包只应注册一个来源，避免工具重复注册。

## 使用

1. 启动 herdr-core，打开一个终端（`hc run --bg pi` 或 Herdr app 新建终端），在终端里运行 `pi`。扩展检测到 `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET` 后开始工作。
2. 可用工具：
   - `agents`：`list` / `ls` / `send` / `read` / `renew` / `stop` / `rm`。消息通过 hc `terminal.send` 进入目标 PTY（带 `<hc from="...">`）；`read` 通过 core `file.read` 分块读取 transcript，失败回退屏幕。
   - `subagent`：`spawn` / `resume` / `list` / `help`。`spawn` 在 core 子终端里启动隔离 Pi 会话，通过 hc `terminal.send` 发送初始任务；worker 用 `agents action send` 汇报。
   - `terminal`：core 终端里的持久 shell（`open` / `send` / `wait` / `read` / `signal` / `close` / `list`）。
   - `ask_user_question`：交互式提问，阻塞时由 Pi 原生 OSC 7501 标记 blocked。
3. 子 agent 用 `pihc.agent=1`、`pihc.task` 标记；root Pi 带 `pihc.peer=1`。不指定 `tab` 时 Herdr app 将其列为父 agent 下的 sub-agent；指定 `tab` 才放入对应 tab。
4. Pi TUI 编辑器下方有一个轻量 widget，列出当前存活的直系 subagent：第一行 `<地址>(<耗时>) [<状态>] <任务> · <当前行为>`；第二行显示对话轮数（用户消息轮次）以及主 footer 同格式的 token/缓存/上下文统计，例如 `t2(4m37s) [done] check package metadata` / `3 turns · ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`。worker 在关键节点通过 `pihc.activity` 标签发布当前行为，默认中文，`PI_HC_LANG=en` 可切换英文；任务完成后已运行时长冻结。Herdr app 侧边栏展示完整状态。
5. 子会话出错、阻塞或结束时未汇报，会向同为 pi-hc agent 的父终端发送自动通知；不会向普通 shell 父终端注入消息。
6. core 或 app 重启后不恢复子终端；父会话用 `/resume` 恢复，历史记录里的任务可用 `subagent(action: "resume", taskId)` 新开子终端。

## 环境变量

- `PI_HC_TERMINAL_PROMPT`：覆盖终端 shell 类型（`bash`/`zsh`/`fish`/`powershell`/`pwsh`）。
- `PI_HC_TERM_IDLE_MS`、`PI_HC_TERM_GRACE_MS`：终端闲置提醒阈值。
- `PI_HC_TERM_READ_MAX`：`terminal read` 最大输出字符数。
- `PI_HC_TRACE`：将 `swallow` 捕获的诊断写到 stderr。
- `PI_HC_LANG`：worker 行为文案语言，默认 `zh`；设为 `en` 使用英文。

## 已知限制

- 仅本地能力，不支持 `--on` / 跨机器 peering。
- worker 目前不注册 `subagent` 工具（禁用嵌套委派），通过 `agents` 汇报和协作。
- `terminal.send` 目标处于 blocked 时会拒绝发送；自动通知是尽力而为。
- TUI widget 每 1.5 秒通过 core `terminal.list` 刷新子列表，并通过 core `file.read` 的 `offset`/`limit` 分块增量读取子会话 JSONL 计算指标；RPC/print 模式不显示。
- 已裁剪：todo、写锁、worktree/isolate、JEV/模型路由、compaction/observation、efficiency 日志、旧 pipe/poller。

## 测试

```sh
npm install --ignore-scripts
npm test    # typecheck + node --test
```
