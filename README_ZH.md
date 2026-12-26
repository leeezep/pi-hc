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
- **`hc_agent` 工具（配合 Herdr）**：`spawn`、`resume`、`fork`、`list`、`history`、`help`。通过 `harness` 显式区分 agent harness：省略或 `"pi"` 是一等公民 Pi worker；其他 harness 是二等公民外部程序，只由配置在 Pi 有效设置 `pi-hc.harnessPlugins` 或环境变量 `PI_HC_HARNESS_PLUGINS` 中的 harness 插件提供（支持 `.json`/JS 模块路径、包名或内联 JSON 对象；插件声明 `run` argv、可选模型适配器 `flag`/`listArgs`/`parse`/`discover`、就绪条件 `terminal-live`/`osc-idle` 及可选 OSC 7501 `app`，以及 `prepareLaunch` 返回的子终端专属 `env`/`args`/`notes`）。普通外部 harness 原样按 `run` 启动并拒绝显式模型选择。外部 harness 只做简单终端交互：等插件声明的就绪条件满足后通过 hc `terminal.send` 发送 prompt，内容会注入 `[pi-hc]` 说明，告知它可以直接使用 `hc`（`hc ls`、`hc send <address> "<message>"`、`hc read`、`hc wait`）并把最终结果回报给父地址；终端记录 `pihc.harness` 标签。外部 harness 明确拒绝 `thinking`、`contextWindow`、`agent` profile、`maxTurns`/`maxSteps`、`sessionFile`、`fork`、`resume`、`renew`；pi-hc 不会为它们模拟 Pi 的 session、用量账本、父级通知或 depth 2 只读策略。Pi 专属产品 harness 请放在独立的插件仓库中，pi-hc 不内置具体产品配置，也不读取 Herdr `programs.json`。Pi worker 中 depth 1 可编辑和继续 spawn，depth 2 只读且不能 spawn/stop/rm/renew；`fork` 使用 `pi --fork` 保留完整 session 与 lineage，不做有风险的消息范围切片；在 herdr-core 子终端里启动隔离 Pi 会话（Herdr app 仅将其列为当前 agent 下侧边栏中的 sub-agent，不占用 pane、不 split），使用独立 `--session-dir`，等 session 就绪后通过 hc `terminal.send` 发送初始 prompt。策略按 harness 放在 `pi-hc.subagent.harnesses.<harness>`（系统级 `~/.pi/agent/settings.json`；项目 `.pi/settings.json` 按 Pi 优先级覆盖）；破坏性变更：旧的扁平 `pi-hc.subagent.models`/`thinkingLevels`/`contextWindow` 不再支持。`harnesses.pi` 必填允许的 `models`（或单个 `model`）、`thinkingLevels` 和可选 `contextWindow`；未配置或非法时 Pi 的 spawn/fork/resume 会在创建终端前失败，并提示模型只能通过随包非交互脚本 `bin/pi-hc-settings.mjs` 自行配置（禁止直接编辑 settings 文件），或请用户配置（用户也可运行 `/pi-hc-settings` 交互式配置）。外部 harness 的 `models`/`model` 可选：未配置时按插件 `run` 原样启动并拒绝显式 `model`；配置后作为允许列表并默认使用第一个模型。Pi 显式 profile/model 和 thinking 必须在允许列表内；省略 Pi `model` 时使用允许的配置模型（父模型在列表则用父模型，否则用第一个配置模型）；配置 `contextWindow` 时既是默认值也是最大值。Pi `spawn`/`fork` 的 `thinking` 是**必填项**，必须在顶层参数显式指定（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），不会隐式继承父会话或 profile 默认值；简单侦察、查找和机械工作用 `low`，一般派发和评审用 `medium`/`high`，`xhigh`/`max` 只在强任务需要架构设计规划/研究学习时使用（例如 DeepSeek V4.1 只建议 `high`）。旧 `model` 的 `:level` 后缀仅对 Pi 兼容且必须与 `thinking` 一致。Pi 设置 `pi-hc.maxThinking` 限制 Pi 的有效等级，超限会在启动前失败。模型、thinking 和可选 `contextWindow`（正整数 token，覆盖所选模型上下文窗口；仅 Pi）会写入历史并在 `resume` 恢复；`resume` 和 `hc_agents renew` 复用已记录 thinking。Pi worker 用 `hc_agents action send` 回传，父可用 `hc_agents action read` 查看；Pi worker 可用 `hc_agents action list`/`send` 联系兄弟（兄弟之间不能互相 `read`），主 agent 判断是否需要在任务 prompt 中说明与兄弟直系子代理的协作路径。
- **`/pi-hc-settings` 指令**：root 会话在 Pi 输入框里配置按 harness 的 `pi-hc.subagent.harnesses` 策略，无需手动改设置文件。主菜单包含 harness 选择；Pi 显示 `model`、`thinking`（强度上限：选择某等级即允许该等级及以下所有等级）、`contextWindow` 行；由 harness 插件提供且支持模型的外部 harness 只显示 `model` 行，模型来自插件的模型发现，并保留当前已配置模型以便取消/重新勾选；不支持模型配置的普通外部 harness 不显示模型编辑。勾选模型或从子界面返回时指针停留在当前行，不会跳回顶部。非交互用法：`harnesses`、`show [harness]`、`--harness <id>`、`model <provider/model>`、`models <a,b>`、`thinking <level>`（Pi 强度上限）、`context <tokens|none>`（Pi）、`set [harness=<id>] model=<id> [thinking=<level>] [context=<tokens|none>]`、`reset [harness]`、`help`。单个允许模型写为字符串 `model`，多个写为 `models`。写入时保留其他设置项，默认写系统级 `<agentDir>/settings.json`；若当前项目受信任且 `.pi/settings.json` 已定义 `pi-hc.subagent` 则写回该覆盖层，并调用 `ctx.reload()` 立即生效。模型自我配置使用同一套解析/写入逻辑的随包脚本：`node <包目录>/bin/pi-hc-settings.mjs [--scope auto|system|project] show|harnesses|set|model|models|thinking|context|reset`；这是 AI 修改 pi-hc 设置唯一允许的方式，禁止直接编辑 settings 文件。脚本会输出写入位置，并提醒用户：当前 Pi 会话若未重新加载设置需运行 `/reload`。
- **思考档位限制**：脚本可初始化或收紧 Pi 允许的档位。放宽或清除已有档位，请由用户在 Pi 输入框运行 `/pi-hc-settings`。首次写入项目策略时，脚本也会检查系统允许的档位。在新建的 `hc_terminal` 终端中启动 Pi 会跳过 pi-hc 注册。该机制依赖环境变量，无法隔离拥有相同文件读写权限的进程。
- **委派与复用**：`pi-hc-policy` 提示词段展示合并设置中的模型白名单、受 `maxThinking` 限制后的 Pi 思考档位和上下文上限。优先复用同领域空闲成员，明确文件归属、范围和验收标准，完成后一次汇报结果、验证和风险。
- **生命周期**：两种列表都标记直属成员为 `reusable`、`working`、`inspect` 或 `finished`。新 Pi 子任务显示任务 ID、启动模型和档位。确认报告后，日常清理用 `hc_agents rm` 并传 `only_if_done: true`。不会自动杀进程。
- **消息**：同一会话向同一目标发送相同文本时，`hc_agents send` 在 30 秒内合并投递，重复调用返回 `sent: false`、`duplicate: true` 和原回执。确需重发可传 `force: true`，失败可重试。
- **接收汇报**：每轮结束时，将直属子 Agent 的 HC 汇报按任务分组，合成一条消息。用户输入走 Pi 原队列并优先处理。父级空闲时先收集 200 毫秒，再唤醒一次。原始 inbox 和 ack 保持独立。
- **会话恢复和查询**：已保存的 Pi 会话恢复时只重建当前分支中尚未交付的报告，打开会话不会自动启动推理。用 `hc_agent({action:"history"})` 分页查看本会话派过的任务，加 `taskId` 查询恢复信息，加 `reports:true` 查看报告原文。外部插件可在 `prepareLaunch` 提供公开的恢复参数。详见[安装说明](docs/INSTALL.md#会话恢复和按需查询)。
- **本地工具遥测（OpenTelemetry 官方 JS SDK）**：每次调用已注册的 pi-hc 工具（`hc_agent`、`hc_agents`、`hc_terminal`、`ask_user_question`）都会通过 `@opentelemetry/api` + `@opentelemetry/sdk-trace-base`（`BasicTracerProvider`/`SimpleSpanProcessor`）创建真实的 OpenTelemetry span，资源使用 `@opentelemetry/resources` + `@opentelemetry/semantic-conventions`，再由 `@opentelemetry/otlp-transformer` 的 `JsonTraceSerializer` 序列化成单行 OTLP/JSON，由本地 `SpanExporter` 写入 `<agentRoot>/pi-hc/telemetry/events.jsonl`（达到 5 MiB 轮转到 `events.prev.jsonl`，文件权限 0600）。span 带 SDK 资源属性（`service.name=pi-hc`、包版本、`telemetry.sdk.*`、`os.type`、`host.arch`）、span 名 `pi_hc.tool.<tool>`、白名单化的 action/harness、outcome、SDK 起止时间戳与状态（`ok` code 1，`error` code 2 并带 `error.type`），以及 session 类型和 depth；不记录 prompt、消息、路径、目标 id 或模型输出。遥测只写本机（不联网、无后台守护进程），写入失败通过 `swallow` 忽略且不影响工具结果；默认开启，设置 `PI_HC_TELEMETRY=off` 关闭。用 `node <包目录>/bin/pi-hc-telemetry.mjs [summary|stats] [--json] [--since 7d] [--tool <name>]`（另有 `path`、`help`）统计调用次数、成功/失败次数、成功率、平均耗时、按 action 明细和错误类型。
- **给 worker 创建 git worktree**：`hc_agent` 的 spawn/fork 接受 `worktree: "create"` 或 `"open"`，可选 `worktree_branch`、`worktree_base`、`worktree_path`。`create` 基于当前工作区新增 git worktree：从 `worktree_base`/HEAD 新建分支（默认分支名 `pihc/<task>-<id>`）或签出已有本地分支；默认路径遵循 Herdr app 的 `worktrees.directory` 布局（`<directory>/<repo>/<branch>`，未配置时 `~/.herdr/worktrees`），也可显式指定路径（必须在已有 checkout 之外）。`open` 按分支或路径找到本仓库已有 checkout。worker 的 cwd 会绑定到该 checkout，终端带 `herdr.space`/`herdr.tab` label，让 Herdr 把新建 worktree 纳管为新工作区，或在已展示该 checkout 的工作区里新开 tab。`worktree` 不能与 `cwd` 同时使用；worktree 元数据写入历史并供 `resume` 恢复；spawn 失败会回滚本次新建的 checkout 与分支。需要本机 `git`。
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

  超过上限的请求会在启动子终端前失败，`resume` 也会检查。`hc_agent` 的策略按 harness 放在 `pi-hc.subagent.harnesses.<harness>`，从 Pi 的有效设置（`pi.getSettings()`）读取：系统级配置写在 `~/.pi/agent/settings.json`，如果项目存在 `.pi/settings.json`，按 Pi 的优先级覆盖系统级配置。`harnesses.pi` 是 Pi worker 必填策略；由 harness 插件提供的外部 harness 条目可选且只接受 `models`/`model`。破坏性变更：旧的扁平 `pi-hc.subagent.models`/`thinkingLevels`/`contextWindow` 已不再支持：

  ```json
  {
    "pi-hc": {
      "subagent": {
        "harnesses": {
          "pi": {
            "models": ["magpie/auto/deepseek-v4.1-flash"],
            "thinkingLevels": ["low", "medium", "high"],
            "contextWindow": 200000
          },
          "example-external": {
            "models": ["example/model"]
          }
        }
      }
    }
  }
  ```

  在 `harnesses.pi` 下，`models` 是精确 `provider/model` id 的非空数组（也支持用字符串 `model` 表示单个允许模型）；`thinkingLevels` 是允许显式请求的非空 thinking 等级列表；`contextWindow` 可选，配置后既是省略 `contextWindow` 时的默认值，也是允许的最大值。Pi 策略未配置或配置非法时，`spawn`/`fork`/`resume`/`hc_agents renew` 都会在创建终端前失败，并提示模型只能通过随包 `bin/pi-hc-settings.mjs` 脚本自行修复（禁止直接编辑 settings 文件），或请用户配置（用户可在 Pi 输入框运行 `/pi-hc-settings` 交互式配置）。外部 harness 段只接受可选 `models`/`model`（不允许 `thinkingLevels`/`contextWindow`）：配置后作为允许列表并默认使用第一个模型（通过插件模型适配器传递）；未配置则按插件 `run` 原样启动并拒绝显式模型。Pi 显式 profile/model 或 thinking 不在允许列表内会报错；省略 `model` 时使用允许的父模型，若父模型不在列表则使用第一个配置模型；旧历史行缺少存储值时回退到第一个允许的模型/thinking 等级。launch identity 会持久化，`hc_agent` 的 resume 可恢复 profile flag；外部 `pi --agent` 的 delegation scope 事件只会进一步收窄权限。`maxDepth` 默认 2。Pi spawn/resume/fork 的 `maxTurns`/`maxSteps` 是正整数软限制：由 Pi turn 事件触发，每个限制只通知父级一次并提示收尾，绝不杀进程。`maxActiveSubagents` 默认 8（可用 `PI_HC_MAX_ACTIVE_SUBAGENTS` 覆盖），是**整棵顶层 hc 树共享的软提醒**，root 不占槽；starting/working/blocked/idle/done-but-live 子孙都计入提醒数量，finished/removed 才释放。复用常驻 child 不额外占槽。超过软上限**绝不阻止创建**：spawn/新 resume/fork 仍会执行并返回容量提醒，由 agent 提醒用户并判断是否继续；用户在最高级 root 明确要求创建 100 个时仍会照做。调低设置不会杀现有 child，只改变提醒阈值。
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
- 子终端通过 `terminal.run` 创建，`parent` 为发起方 Pi，带 `pihc.task`、`pihc.harness`、`pihc.depth`、`pihc.max-depth` label；Pi worker 额外带 `pihc.agent=1`，fork 带 `pihc.fork-of`。外部 harness 只由配置在 Pi 有效设置 `pi-hc.harnessPlugins` 或 `PI_HC_HARNESS_PLUGINS` 中的 harness 插件提供（`.json`/JS 模块路径、包名或内联 JSON 对象），插件声明 `run` argv、可选模型适配器、就绪条件和 `prepareLaunch`（返回该子终端专属的 `env`/`args`/`notes`）。外部 harness 不注入 Pi 会话/worker 环境变量；其 prompt 是普通 `terminal.send` 消息，前缀附加 `[pi-hc]` 直接使用 `hc` 的协作说明。不写 `herdr.space`/`herdr.tab` 时 Herdr app 仅将其列为父 agent 下侧边栏中的 sub-agent（不占用 pane、不 split）；只有 worktree worker 带 checkout 的 `herdr.space`/`herdr.tab` 放置信息，用于自己的工作区/tab。
- `hc_terminal` 通过 `terminal.run` 打开后台 shell（不带 Herdr 放置 label，因此不会产生 pane/split），把持久终端登记表作为 `pi-hc.terminals` 自定义会话条目保存，并调用 core 的 `terminal.read`/`terminal.send`/`terminal.wait`/`terminal.keys`/`terminal.interrupt`/`terminal.kill`/`terminal.rm`。空闲提醒是父会话侧 `pi.sendMessage` 自定义消息，以 `followUp` 排队且不 `triggerTurn`，不会唤醒 agent。worktree 创建仅使用本地 `git worktree add/list/remove`（herdr-core 没有 worktree RPC），Herdr 通过同一套 `herdr.space`/`herdr.tab` label 契约纳管 checkout。
- 状态来自程序自身的 OSC 7501（Pi 原生上报或外部 harness 自带的状态插件），core 存储、Herdr 展示；pi-hc 不替外部 harness 合成状态。
- transcript label：`pihc.session`（session 文件）、`pihc.session-id`；子会话带上下文窗口覆盖时还有 `pihc.context-window`。
- core 会把子进程的 blocked/error/exit note 注入父 PTY；agent 消息走 `terminal.send`，自动父级通知与用量记账走父会话自己的 Pi 宿主 API（`pi.sendMessage` 自定义消息与 `pi.appendUsage({ kind: "subagent" })`）；消息账本 JSONL 位于 `<agentRoot>/pi-hc/messages/`；容量预留位于 `<agentRoot>/pi-hc/capacity/`（进程崩溃后 10 分钟过期）；已投递通知的 key 位于 `<agentRoot>/pi-hc/notices/`；用量水位记录在 `<agentRoot>/pi-hc/history/` 的历史行上。
- 历史记录和 worker marker 位于 `<agentRoot>/pi-hc/`；环境变量覆盖使用 `PI_HC_*` 前缀。`PI_HC_LANG=en` 将 worker 行为文案切换为英文（默认中文）。`PI_HC_CONTEXT_WINDOW` 只是通过 `terminal.run` 传给该子进程的环境变量，不会修改 `~/.pi/agent/settings.json`、`models.json` 或你的 shell 环境。终端清理/提示还会读取可选环境变量 `PI_HC_TERMINAL_PROMPT`、`PI_HC_TERM_IDLE_MS`、`PI_HC_TERM_GRACE_MS`、`PI_HC_TERM_READ_MAX`。`PI_HC_TELEMETRY=off` 关闭本地 OpenTelemetry 工具遥测（默认开启；文件位于 `<agentRoot>/pi-hc/telemetry/`）。widget 统计末尾的 `(auto)` 对应 Pi 的自动压缩指示器。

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
