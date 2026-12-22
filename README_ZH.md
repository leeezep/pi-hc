# pi-hc · 轻量 Pi × herdr-core 本地集成

**pi-hc** 是一个轻量的 [Pi](https://pi.dev/) 扩展，把 Pi 会话接到本机 [herdr-core](https://herdr.dev/)（`hc`）终端和同 core 的其他 Pi agent。**Herdr app** 负责展示终端和状态（可选），不需要任何 app 侧 mod。若启动时未检测到 Herdr/hc 环境（缺少 `HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`），pi-hc 会给出 warning 并跳过注册 `hc_agent`、`hc_agents`、`hc_terminal` 工具与 widget（`ask_user_question` 仍保留）。

## 功能

- **本地 agent family**：每个 pi-hc Pi 带 `pihc.agent=1`，root Pi 额外带 `pihc.peer=1`，子任务描述写入 `pihc.task`。`hc_agents` 能看到父、子、兄弟和同 core root peer。
- **`hc_agents` 工具**：`list`、`ls`、`send`、`inbox`、`ack`、`read`、`wait`、`stats`、`renew`、`stop`、`rm`。
  - `send` 走 hc `terminal.send`，接收方 PTY 中显示 `<hc from="...">`。
  - 兄弟 worker 可通过 `list` + `send` 互相协作；`read` 不能读取兄弟 transcript（只支持直系子代理或 peer）。
  - `read` 用 core `file.read` 的 `offset`/`limit` 分块读取 transcript，失败回退屏幕。
  - `renew` 用 `pi --session <file>` 保留历史并替换空闲直系子终端，再通过 hc send 发下一个任务；缺少旧文件时明确标记为新对话。
  - `send` 保持原样调用 hc `terminal.send`，返回 message id 和 core turn/status/started 回执，并写 JSONL outbox/inbox；回执只代表 PTY 已粘贴/提交，不代表模型已读。`ack` 只追加接收方确认，不改写发送方记录。
  - `wait` 直接使用 native core `terminal.wait`，禁止 sleep/ls 轮询；支持 target/targets、`children:any/all`、超时和取消。默认 180 秒超时只是 check-in。`reason:"message"`/`messageWake:true` 是唤醒信号，不是持久消息或模型已读；随后用 `inbox` 读全文并 `ack`。返回 stopReason、token/货币成本（没有 `usage.cost.total` 时 cost 为 null）及嵌套统计。
  - `stats` 输出每个 agent 的 stopReason、turns、steps、token、可用时的货币成本、descendants 和聚合 treeCost。
  - `stop` 中断/结束；`rm` kill 后删除子终端。
  - 每个 `hc_agents` 结果的 JSON payload 都带 `action` 字段区分动作。
- **`hc_terminal` 工具（配合 Herdr）**：在专用 herdr-core 终端中维持持久交互 shell：`open`、`send`、`wait`、`read`、`signal`（`ctrl+c`/`ctrl+d`/`ctrl+z`/`esc`/`enter`）、`close`、`list`。shell 的 cwd、环境和后台进程跨调用保留；`send` 加 `wait: true` 会注入退出哨兵并返回退出码与输出，`wait` 支持字面量/正则屏幕等待和日志文件追踪，超时返回最近输出尾部而不是逼模型反复轮询；同时检测回显自匹配、续行提示符和全屏 TUI。master 和 depth 1 worker 会注册该工具（只读 depth 2 leaf 不注册）；`session_shutdown` 会清理全部 shell，空闲 shell 在回合结束与闲置超阈值后收到排队的 follow-up 提醒（前台仍有任务占用 pane 时不催）。可选环境变量：`PI_HC_TERMINAL_PROMPT`、`PI_HC_TERM_IDLE_MS`、`PI_HC_TERM_GRACE_MS`、`PI_HC_TERM_READ_MAX`。
- **`hc_agent` 工具（配合 Herdr）**：`spawn`、`resume`、`fork`、`list`、`help`。depth 1 worker 可编辑和继续 spawn，depth 2 为只读且不能 spawn/stop/rm/renew。`fork` 使用 `pi --fork` 保留完整 session 与 lineage，不做有风险的消息范围切片。在 herdr-core 子终端里启动隔离 Pi 会话（Herdr app 会将其列在当前 agent 下或指定 tab 中），使用独立 `--session-dir`，等 session 就绪后通过 hc `terminal.send` 发送初始 prompt。`spawn`/`fork`/`resume` 前必须配置 Pi 的 `pi-hc.subagent` 策略：在 Pi 设置中配置允许的 `models`（或单个字符串 `model`）、`thinkingLevels` 和可选的 `contextWindow`（系统级文件为 `~/.pi/agent/settings.json`；若存在项目 `.pi/settings.json`，按 Pi 的优先级覆盖系统级配置）。合并后的策略未配置或配置非法时 hc_agent 会在创建终端前失败，并提示模型先让用户完成配置。显式 profile/model 和 thinking 必须在允许列表内；省略 `model` 时使用允许的配置模型（父模型在允许列表则用父模型，否则用第一个配置模型）；配置了 `contextWindow` 时它既是省略时的默认值也是允许的最大值。`spawn`/`fork` 的 `thinking` 是**必填项**，必须在顶层参数显式指定（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），不会隐式继承父会话或 profile 默认值。简单侦察、查找和机械工作用 `low`；一般派发执行任务和聚焦评审用 `medium` 或 `high`，不要动辄拉到高档。`xhigh`/`max` 只有很强的任务需要架构设计规划、研究学习时才用；例如 DeepSeek V4.1 只建议 `high`。旧的 `model` `:level` 后缀仅作兼容，必须与 `thinking` 一致。Pi 设置中的 `pi-hc.maxThinking` 会限制有效等级，超过上限的请求会在启动前失败。模型、thinking 以及可选 `contextWindow`（正整数 token，覆盖所选模型的上下文窗口，作用于压缩阈值与上下文统计）都会写入历史并在 `resume` 时恢复；`resume` 和 `hc_agents renew` 复用已记录的 thinking 等级。worker 用 `hc_agents action send` 回传给父，父可用 `hc_agents action read` 查看。worker 可用 `hc_agents action list`/`send` 发现并联系兄弟 worker（兄弟之间不能互相 `read`）；主 agent 根据用户任务判断是否需要联系兄弟代理的直系子代理，如需则在任务 prompt 中说明协作路径。
- **`/pi-hc-settings` 指令**：root 会话可在 Pi 输入框里像 `/model` 一样配置必填的 `pi-hc.subagent` 白名单，无需手动改设置文件。交互界面包含 `model`、`thinking`（强度上限：选择某等级即允许该等级及以下所有等级）、`contextWindow` 三行；勾选/取消模型或从子界面返回时，指针停留在当前行，不会跳回顶部；模型列表来源与 `/model` 一致（优先 scoped models，否则可用模型），并保留当前已配置的模型以便取消/重新勾选。非交互用法有 `show`、`model <provider/model>`、`models <a,b>`、`thinking <level>`（强度上限）、`context <tokens|none>`、`set model=<id> thinking=<level> [context=<tokens|none>]`、`reset`、`help`。单个允许模型写为字符串 `model`，多个写为 `models`。写入时保留其他设置项，默认写系统级 `<agentDir>/settings.json`；若当前项目受信任且 `.pi/settings.json` 已定义 `pi-hc.subagent` 则写回该覆盖层，并调用 `ctx.reload()` 立即生效。未配置/非法策略提示也会指向该指令。
- **给 worker 创建 git worktree**：`hc_agent` 的 spawn/fork 接受 `worktree: "create"` 或 `"open"`，可选 `worktree_branch`、`worktree_base`、`worktree_path`。`create` 基于当前工作区新增 git worktree：从 `worktree_base`/HEAD 新建分支（默认分支名 `pihc/<task>-<id>`）或签出已有本地分支；默认路径遵循 Herdr app 的 `worktrees.directory` 布局（`<directory>/<repo>/<branch>`，未配置时 `~/.herdr/worktrees`），也可显式指定路径（必须在已有 checkout 之外）。`open` 按分支或路径找到本仓库已有 checkout。worker 的 cwd 会绑定到该 checkout，终端带 `herdr.space`/`herdr.tab` label，让 Herdr 把新建 worktree 纳管为新工作区，或在已展示该 checkout 的工作区里新开 tab。`worktree` 不能与 `cwd`/`tab` 同时使用；worktree 元数据写入历史并供 `resume` 恢复；spawn 失败会回滚本次新建的 checkout 与分支。需要本机 `git`。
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

  `thinking` 是 profile 直接启动时的默认等级（`off`…`xhigh`），`thinkingLevels` 可限制调用方可请求的显式等级。`hc_agent spawn`/`fork` 仍然必须显式传入顶层 `thinking`（`off`…`max`），它会覆盖 profile 默认值；若 profile 没有把 `thinkingLevels` 限制到更低等级，也可以请求 `max`。侦察、查找和机械工作用 `low`；一般派发执行和评审用 `medium`/`high`；`xhigh`/`max` 只有很强的任务需要架构设计规划、研究学习时才用，不要把 `max` 当默认值；例如 DeepSeek V4.1 只建议 `high`。旧 `model` `:level` 后缀仅作兼容，必须与 `thinking` 一致。可在 Pi 设置（`~/.pi/agent/settings.json` 或项目 `.pi/settings.json`）中设置硬上限：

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

  超过上限的请求会在启动子终端前失败，`resume` 也会检查。`hc_agent` 还要求一套独立的 `pi-hc.subagent` **策略**，从 Pi 的有效设置（`pi.getSettings()`）读取：系统级配置写在 `~/.pi/agent/settings.json`，如果项目存在 `.pi/settings.json`，按 Pi 的优先级覆盖系统级配置：

  ```json
  {
    "pi-hc": {
      "subagent": {
        "models": ["magpie/auto/deepseek-v4.1-flash"],
        "thinkingLevels": ["low", "medium", "high"],
        "contextWindow": 200000
      }
    }
  }
  ```

  `models` 是精确 `provider/model` id 的非空数组（也支持用字符串 `model` 表示单个允许模型）；`thinkingLevels` 是允许显式请求的非空 thinking 等级列表；`contextWindow` 可选，配置后既是省略 `contextWindow` 时的默认值，也是允许的最大值。未配置或配置非法时，`spawn`/`fork`/`resume`/`hc_agents renew` 都会在创建终端前失败，并提示模型先请用户完成配置（用户可在 Pi 输入框运行 `/pi-hc-settings` 交互式配置）。显式 profile/model 或 thinking 不在允许列表内会报错；省略 `model` 时使用允许的父模型，若父模型不在列表则使用第一个配置模型；旧历史行缺少存储值时回退到第一个允许的模型/thinking 等级。launch identity 会持久化，`hc_agent` 的 resume 可恢复 profile flag；外部 `pi --agent` 的 delegation scope 事件只会进一步收窄权限。`maxDepth` 默认 2。spawn/resume/fork 的 `maxTurns`/`maxSteps` 是正整数软限制：由 Pi turn 事件触发，每个限制只通知父级一次并提示收尾，绝不杀进程。`maxActiveSubagents` 默认 8（可用 `PI_HC_MAX_ACTIVE_SUBAGENTS` 覆盖），是**整棵顶层 hc 树共享的软提醒**，root 不占槽；starting/working/blocked/idle/done-but-live 子孙都计入提醒数量，finished/removed 才释放。复用常驻 child 不额外占槽。超过软上限**绝不阻止创建**：spawn/新 resume/fork 仍会执行并返回容量提醒，由 agent 提醒用户并判断是否继续；用户在最高级 root 明确要求创建 100 个时仍会照做。调低设置不会杀现有 child，只改变提醒阈值。
- **自动父级通知**：父会话一侧的 pi-hc 扩展通过共享 core children watch 监听直系 child，并直接注入自己的 Pi 会话（`pi.sendMessage`，`customType: "pi-hc-notice"`）：`error`、阻塞对话框、`aborted` 以及一次性 `[silent_done]` 完成通知。普通通知会合批（300ms debounce、最长等待 1s）并按稳定 key 去重，`error`/阻塞/`aborted`/`stalled` 等需要留意的通知绕过合批；父 agent 正在运行时不注入任何通知，在 `agent_settled` 时统一补发。每条通知带子会话身份（`taskId`、pane、session id/file）和 `[pi-hc progress] n/m` 进度行；父会话 inbox 中已有该 child 本轮上报时不再发 `silent_done`，直到它下次真正上报后才重新武装。子会话持续工作且无进度超过阈值（60s 起，随 thinking 级别 ×2/×5/×10）会发一次 `stalled` 提醒；工具调用执行期间（`pihc.tool-active=1`）阈值有 240s 下限，避免长命令被过早提醒，只提醒不打断、不杀进程。已投递通知的去重 key 持久化在 `<agentRoot>/pi-hc/notices/`，父进程重启不会重复通知；`session_shutdown` 会清掉未发通知并重置忙碌状态，watch 断线重连后会做一次补偿扫描，重建断线期间错过的状态与用量。子会话 settle 后，其自身按模型统计的用量会用 `pi.appendUsage({ kind: "subagent" })` 补记到父会话账本（水位记录在历史行上），因此父会话 footer = 父自有 + 直系子会话自有；fork 子会话统计会排除继承自父会话的 fork 前历史条目。
- **消息身份**：`hc_agents send` 回执与 inbox 记录带发送者的 `taskId`，父会话可据此把上报对应到具体任务。
- **TUI widget**：FleetView 风格的静态 widget，列出当前存活的直系 subagent；默认位于编辑器上方（`aboveEditor`），将 `pi-hc.widgetPlacement` 设为 `belowEditor` 可移回编辑器下方。顶部一行紧凑摘要（`1 active agent · 1 subagent · 1 working`），随后每个 child 一行静态记录，按终端显示宽度补齐列（中文按 2 列计）并用两个空格固定间隔，所有行左右对齐便于横向对比：`<任务>  <状态>  <模型>  <当前行为>  <耗时>  <轮数>  <步数>  <主 footer 同格式的 token/缓存/上下文统计>`。第一列显示任务名而不是 herdr-core 终端地址，超过 24 个显示列时用 `…` 省略，例如 `    wait-resume-test  done  auto/deepseek-v4.1-flash  4m37s  3 turns  12 steps  ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`；当存活直系 child 超过 5 个时，只展示排序最前的 5 行并追加一行 `… +N more`；标题始终包含所有 child 的状态计数（例如 `3 active agents · 7 subagents · 2 working · 1 blocked · 1 error · 2 done · 1 idle`）。排序规则为 working 优先，其后按状态优先级（`working`、`blocked`、`error`、`unknown`、`done`、`idle`、`finished`），同一状态内按已运行时间从长到短排列。不支持交互导航或操作。worker 会在关键节点把当前行为写入 `pihc.activity` 标签（思考、读取/编辑文件、运行命令、等待回答等）；默认中文，设置 `PI_HC_LANG=en` 可切换为英文。任务上报 `done`、`idle` 或 `error` 后，已运行时长冻结。创建 subagent 时会按任务描述生成一个可读的 core 终端名（ASCII slug，存活终端间唯一）。子列表通过共享 core children watch 事件驱动刷新（断线期间回退到 `terminal.list`），本地定时器只刷新耗时与指标；统计通过 core `file.read` 的 `offset`/`limit` 分块增量读取子会话 JSONL；完整状态仍由 Herdr app 根据 Pi 原生 OSC 7501 显示。
- **结构化工具输出**：`hc_agents`、`hc_agent`、`hc_terminal`、`ask_user_question` 均声明 `outputSchema` 并返回与 `details` 一致的 `structuredContent`（同一份 JSON payload）；Pi codemode 脚本会直接收到结构化值，`hc_agents` 和 `hc_agent` 的结果带 `action` 字段区分动作。
- **提问工具**：`ask_user_question`（由 Pi 原生 blocked 上报展示对话框）。

## 安装

要求：Node ≥ 22.19、当前 Pi（已测试 1.10.0）、herdr-core ≥ 0.1.22（native children wait）；Herdr app 可选；worktree 功能需要本机 `git`。旧 host 缺少能力时返回明确 unavailable/error，不伪造统计。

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
- 子终端通过 `terminal.run` 创建，`parent` 为发起方 Pi，带 `pihc.agent=1` 和 `pihc.task` label；不写 `herdr.space`/`herdr.tab` 时 Herdr app 将其列为父 agent 下的 sub-agent，指定 `tab` 才放入对应 tab；worktree worker 则带 checkout 的 `herdr.space`/`herdr.tab` 放置信息。
- `hc_terminal` 通过 `terminal.run` 打开 shell（继承当前终端的 app 放置 label），把持久终端登记表作为 `pi-hc.terminals` 自定义会话条目保存，并调用 core 的 `terminal.read`/`terminal.send`/`terminal.wait`/`terminal.keys`/`terminal.interrupt`/`terminal.kill`/`terminal.rm`。空闲提醒是父会话侧 `pi.sendMessage` 自定义消息，以 `followUp` 排队且不 `triggerTurn`，不会唤醒 agent。worktree 创建仅使用本地 `git worktree add/list/remove`（herdr-core 没有 worktree RPC），Herdr 通过同一套 `herdr.space`/`herdr.tab` label 契约纳管 checkout。
- 状态只来自 Pi 原生 OSC 7501，core 存储、Herdr 展示。
- transcript label：`pihc.session`（session 文件）、`pihc.session-id`；子会话带上下文窗口覆盖时还有 `pihc.context-window`。
- core 会把子进程的 blocked/error/exit note 注入父 PTY；agent 消息走 `terminal.send`，自动父级通知与用量记账走父会话自己的 Pi 宿主 API（`pi.sendMessage` 自定义消息与 `pi.appendUsage({ kind: "subagent" })`）；消息账本 JSONL 位于 `<agentRoot>/pi-hc/messages/`；容量预留位于 `<agentRoot>/pi-hc/capacity/`（进程崩溃后 10 分钟过期）；已投递通知的 key 位于 `<agentRoot>/pi-hc/notices/`；用量水位记录在 `<agentRoot>/pi-hc/history/` 的历史行上。
- 历史记录和 worker marker 位于 `<agentRoot>/pi-hc/`；环境变量覆盖使用 `PI_HC_*` 前缀。`PI_HC_LANG=en` 将 worker 行为文案切换为英文（默认中文）。`PI_HC_CONTEXT_WINDOW` 只是通过 `terminal.run` 传给该子进程的环境变量，不会修改 `~/.pi/agent/settings.json`、`models.json` 或你的 shell 环境。终端清理/提示还会读取可选环境变量 `PI_HC_TERMINAL_PROMPT`、`PI_HC_TERM_IDLE_MS`、`PI_HC_TERM_GRACE_MS`、`PI_HC_TERM_READ_MAX`。widget 统计末尾的 `(auto)` 对应 Pi 的自动压缩指示器。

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
