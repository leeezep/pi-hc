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
   - `hc_agent`（配合 Herdr）：`spawn` / `resume` / `fork` / `list` / `history` / `help`，通过 `harness` 选择 agent harness。省略或 `"pi"` 是 Pi 一等公民 worker：在 herdr-core 子终端启动隔离 Pi 会话（Herdr app 仅将其列为当前 agent 下侧边栏中的 sub-agent，不占用 pane、不 split），用 hc `terminal.send` 发送初始任务，worker 用 `hc_agents action send` 汇报；`spawn`/`fork` 的 `thinking` 必填且在顶层显式指定（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），简单侦察/查找/机械工作用 `low`，一般派发用 `medium`/`high`，只有很强任务需要架构设计规划/研究学习才用 `xhigh`/`max`（DeepSeek V4.1 只建议 `high`）；Pi 策略（`pi-hc.subagent.harnesses.pi`）决定允许的模型、thinking 和 contextWindow，未配置或非法时 `spawn`/`fork`/`resume` 在创建终端前失败并提示模型先让用户配置；显式 `model`/profile/`thinking` 必须在允许列表内，省略 `model` 时用允许的父模型或第一个配置模型，`contextWindow` 超上限报错；模型、thinking、contextWindow 写入历史并在 `resume` 恢复，`resume`/`hc_agents renew` 复用已记录 thinking；Pi worker 可用 `hc_agents action list`/`send` 联系兄弟（兄弟不能互相 `read`），主 agent 判断是否需在 prompt 中说明与兄弟直系子代理的协作路径。其他 harness 是二等公民外部程序，只由配置在 Pi 有效设置 `pi-hc.harnessPlugins` 或 `PI_HC_HARNESS_PLUGINS` 的 harness 插件提供（插件声明 `run`、可选模型适配器、就绪条件和 `prepareLaunch`；pi-hc 不内置具体产品 harness，也不读取 Herdr `programs.json`）；普通外部程序原样运行 `run` 并拒绝模型选择，支持模型适配器的外部 harness 可按策略传模型参数。prompt 通过 hc `terminal.send` 发送，并附加 `[pi-hc]` 说明告知可直接用 `hc ls`/`hc send`/`hc read`/`hc wait` 并把结果 `hc send <父地址> "<message>"` 回报；外部 harness 不支持 `thinking`/`contextWindow`/`agent`/`maxTurns`/`maxSteps`/`sessionFile`/`fork`/`resume`/`renew`，pi-hc 不模拟 Pi 的 session/通知/用量/depth 只读策略。
   - `hc_terminal`（配合 Herdr）：在专用 herdr-core 终端里维护持久交互 shell，动作 `open` / `send` / `wait` / `read` / `signal` / `close` / `list`。`send` 可加 `wait: true` 等待命令结束并返回退出码与输出；`wait` 支持字面量/正则屏幕等待与日志文件 `file` 追踪；`signal` 支持 `ctrl+c` / `ctrl+d` / `ctrl+z` / `esc` / `enter`。打开的 shell 不带 Herdr 放置 label，只在后台运行，不会在主窗口产生 pane/split；master 和 depth 1 worker 注册该工具，只读 depth 2 leaf 不注册；`session_shutdown` 会 kill/remove 仍打开的 shell，空闲 shell 会收到排队 follow-up 提醒（不唤醒 agent，前台有任务时不催）。
   - `ask_user_question`：交互式提问，阻塞时由 Pi 原生 OSC 7501 标记 blocked。
   - 所有工具（`hc_agents`、`hc_agent`、`hc_terminal`、`ask_user_question`）均声明 `outputSchema` 并返回与 `details` 一致的 `structuredContent`，Pi codemode 脚本可直接读取结构化结果；其中 `hc_agents` / `hc_agent` 的结果带有 `action` 字段区分动作。
3. 子 agent 用 `pihc.agent=1`、`pihc.task` 标记；root Pi 带 `pihc.peer=1`。普通子 agent 不带 `herdr.space`/`herdr.tab`，Herdr app 仅将其列为父 agent 下侧边栏中的 sub-agent（不占用 pane、不 split）；挂到 worktree 的 worker 带 checkout 的 `herdr.space`/`herdr.tab`，由 Herdr app 纳管为工作区（已打开的 checkout 复用已有工作区并新开 tab）。
4. Pi TUI 默认在编辑器上方（`aboveEditor`）显示一个 FleetView 风格的静态 widget，列出当前存活的直系 subagent：顶部一行摘要（如 `1 active agent · 1 subagent`），每个 child 一行 `<任务>  <状态>  <模型>  <当前行为>  <耗时>  <轮数>  <步数>  <主 footer 同格式的 token/缓存/上下文统计>`，例如 `    check package metadata  done  auto/deepseek-v4.1-flash  4m37s  3 turns  12 steps  ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`；不支持交互导航或操作。可在 Pi 设置中配置 `"pi-hc": { "widgetPlacement": "belowEditor" }` 移到编辑器下方（默认 `aboveEditor`）。worker 在关键节点通过 `pihc.activity` 标签发布当前行为，默认中文，`PI_HC_LANG=en` 可切换英文；任务完成后已运行时长冻结。上下文窗口覆盖通过 `pihc.context-window` 标签同时影响压缩阈值与 widget 统计，统计中的 `(auto)` 对应 Pi 自动压缩指示器。Herdr app 侧边栏展示完整状态。
5. 自动父级通知由父会话自己的 pi-hc 扩展基于共享 core children watch 生成并注入父会话（`pi-hc-notice` 自定义消息）：普通完成通知合批、去重、父 agent 忙时延后到 `agent_settled` 才补发，并带 child 身份（`taskId`、pane、session）与 `[pi-hc progress] n/m` 进度；`error`/阻塞对话框/`aborted`/`stalled` 提醒立即进入队列但同样不打断正忙的父 agent。`stalled` 阈值默认 60s 并随子会话 thinking 级别放大（medium ×2、high ×5、xhigh/max ×10），工具执行中（`pihc.tool-active=1`）至少 240s，仅提醒不杀进程。已投递通知 key 持久化在 `<agentRoot>/pi-hc/notices/`；会话切换会重置状态，watch 重连做一次断线补偿。子会话 settle 后其自身按模型用量通过 `pi.appendUsage` 补记到父会话，水位保存在历史行上；父会话 footer = 父自有 + 直系子会话自有（fork 子会话排除继承条目）。
6. core 或 app 重启后不恢复子终端；父会话用 `/resume` 恢复，历史记录里的任务可用 `hc_agent(action: "resume", taskId)` 新开子终端。

## 委派、消息与生命周期

父级扩展只接收来自交互输入、可通过 core 确认为直属子 Agent 的完整 `<hc from="…">…</hc>` 信封。用户输入、带图消息、父级派工、同级通信以及无法确认来源的文本继续走 Pi 的默认路径。PTY 没有独立的发送者认证，手工粘贴与真实子终端完全一致的信封也可能被识别为汇报。

- 工作期间按 `taskId` 分组，缺少 ID 时按终端地址分组。保留组内原文与顺序，在 `turn_end` 追加一条 `pi-hc-reports` 消息。最后一轮之后新到的报告可由 `agent_before_settle` 补交。用户输入已经排队时先交给 Pi，报告延后。
- 空闲时从首条报告起收集 200 毫秒，再触发一次处理。中断后暂停自动唤醒，等下一次工作开始。接收记录随 Pi 会话保存，重新打开时只恢复当前分支上尚未交付的部分。已写入的原始消息仍可用 `hc_agents inbox` 查看，合并不会自动 ack。
- Pi 界面在压缩期间可能先显示原始排队文本。扩展在 Pi 调用 input 钩子后才接收这些消息。发送接口、自动状态通知和全局 Steering 设置保持不变。

有派工权限的会话在每轮开始时从 Pi 有效设置生成 `pi-hc-policy`。模型列表表示策略允许的选择，提供方可用性和 profile 可能进一步限制选择。思考档位取白名单和 `maxThinking` 的交集。段落不含时间、任务 ID 或实时成员状态。用脚本修改文件后需让 Pi 重载设置。

1. 委派前查看已有成员。用 `hc_agents list` 检查直属成员的 `lifecycle`、目录和任务。新 Pi 成员提供 `taskId`、`launchModel`、`launchThinking`，后两项记录启动值。向职责和配置匹配的 `reusable` 成员发送后续任务。独立审查或上下文无关时新建。明确目标、文件归属、共享接口、验证和完成条件。
2. `working` 成员继续执行，`inspect` 成员先核查状态。只汇报阻塞、决策、依赖变化、要求的进度和一次最终结果。最终报告包含结果、改动、验证、剩余风险。消息回执只表示已投递。
3. 同一扩展实例按会话、发送方任务、目标和规范化文本合并并发及 30 秒内重复的 `hc_agents send`，最多保留最近 128 条成功回执。去重返回原回执和 `sent: false, duplicate: true`，不会新增收件记录。需要明确重发时用 `force: true`。失败可重试。不同措辞、首次派工和外部程序直接执行的 `hc send` 不参与去重。
4. 先核验报告，保留可能继续工作的成员。清理冗余成员时记录任务 ID，调用 `hc_agents({action:"rm",target:"t2",only_if_done:true})`。删除前复查终端身份、完成状态、工具活动及存活下级。检查与关闭是独立操作。未传此参数的 rm 保留原有强制移除行为。用 `include_finished: true` 查看仍有终端记录的已退出成员。已关闭的 Pi 任务可按已保存的 taskId 恢复再派工。

## 会话恢复和按需查询

接收方通过 `pi.appendEntry` 写入 `pi-hc-report-received`，每条分配独立的本地 ID，与原始 Inbox 的 messageId 分开。收件记录不直接进入模型上下文。聚合消息的 `details.reportIds` 是提交凭据。重载、切换分支及恢复会话时，扩展按当前 Pi session ID 和分支重建缓冲，排除已提交的 ID。即使聚合已提出但在 Pi 提交前退出，下次也可以找回原文。仅打开会话不会触发推理，待用户继续工作后在合适的轮次交付。提交表示写入会话，不代表模型读过或执行完毕。

持久化遵循 Pi 的会话保存规则。`--no-session`、尚未写出会话文件的新会话、未进入 input 钩子的终端输入无法保证跨进程恢复。写收件记录失败时保留原输入路径。旧版 Inbox 不自动重放。

按需查询示例：

```ts
hc_agent({ action: "history", limit: 5 })
hc_agent({ action: "history", taskId: "c0914627" })
hc_agent({ action: "history", taskId: "c0914627", reports: true, limit: 3 })
hc_agent({ action: "history", reports: true, offset: 10 })
```

- 任务页按当前父 Pi 会话过滤，包含跨工作目录任务，每个 taskId 只返回最近一次启动摘要。旧记录必须能通过 worker 标记核对父会话与任务 ID。历史地址仅供参考，实时状态用 list 确认。
- 按 taskId 或唯一前缀（至少四个字符）查看工作目录、模型、会话 ID 和恢复方式。Pi 文件存在时返回 `resume` 参数，实际恢复仍需通过原有策略、profile 和会话检查。文件不存在时标记 `session-missing`。不会把新建会话当成恢复成功。
- 报告页查询当前会话分支中保存的原文，按接收顺序倒序排列，`committed` 表示已经写入聚合消息。任务页和报告页默认 10 条，最多 50 条，下一页使用返回的 `nextOffset`。历史查询不启动程序、不 ack、不修改投递记录。
- 支持自行分配 session ID 的外部插件可在 `prepareLaunch` 返回 `recovery`。下面的示例假设外部程序支持指定 ID 和按 ID 恢复。实际参数由各插件决定。

```js
prepareLaunch({ taskId }) {
  return {
    args: ["--session-id", taskId],
    recovery: { sessionId: taskId, resumeArgv: ["example-agent", "resume", taskId] }
  }
}
```

只提供可公开的参数，禁止放入凭据或环境变量。扩展将元数据保存在本地任务历史中，仅在详情查询时返回，不执行命令。无法获知会话 ID 时省略 recovery。没有恢复命令的外部任务显示 `unavailable`，外部 harness 仍不支持 Pi 的原生 resume。

## Agent harness 与 Subagent 策略（按 harness）

`hc_agent` 通过顶层 `harness` 参数选择 agent harness：省略或 `"pi"` 是一等公民 Pi worker，拥有完整 Pi 策略、profile、显式 thinking、contextWindow、session/通知/用量账本、resume/fork/renew；`pi` 是唯一内置 harness。其他 harness 是二等公民外部程序，只由配置在 Pi 有效设置 `pi-hc.harnessPlugins` 或环境变量 `PI_HC_HARNESS_PLUGINS` 中的 harness 插件提供（支持 `.json`/JS 模块路径、包名或内联 JSON 对象；pi-hc 不内置具体产品 harness，也不读取 Herdr `programs.json`）。插件声明 `run` argv、可选模型适配器、就绪条件以及 `prepareLaunch`（见下文“外部 harness 插件”）。外部 harness 不注入 Pi 会话/环境变量；prompt 在插件声明的就绪条件满足后通过 hc `terminal.send` 发送，并附加 `[pi-hc]` 说明：告知它可以直接调用 `hc`（`hc ls`、`hc send <address> "<message>"`、`hc read`、`hc wait`），并可把最终结果 `hc send <父地址> "<message>"` 回报。外部 harness 不支持 `thinking`、`contextWindow`、`agent`、`maxTurns`/`maxSteps`、`sessionFile`、`fork`、`resume`、`renew`；pi-hc 不为其模拟 Pi 的 session、父级通知、用量账本或 depth 2 只读策略。

策略使用破坏性新结构 `pi-hc.subagent.harnesses.<harness>`（旧的扁平 `pi-hc.subagent.models`/`thinkingLevels`/`contextWindow` 已不再读取）。配置从 Pi 的有效设置 `pi.getSettings()` 读取：系统级写在 `~/.pi/agent/settings.json`，项目存在 `.pi/settings.json` 时按 Pi 优先级覆盖（包括该段）。示例：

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

- `harnesses.pi`（必填）：
  - `models`（或单个字符串 `model`，二者只能选一个）：必填非空数组，元素为精确的 `provider/model` 模型名，不允许通配符。显式 `model` 参数、profile 选出的模型不在列表内会报错；省略 `model` 时优先使用在列表内的父模型，否则使用第一个配置模型。
  - `thinkingLevels`：必填非空数组，允许显式请求的 thinking 等级（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`）。`spawn`/`fork` 仍必须显式传顶层 `thinking` 且必须在列表内；`resume`/`renew` 校验历史里保存的等级，旧历史行没有记录时回退到第一个允许等级。
  - `contextWindow`：可选正整数（tokens）。配置后既是省略 `contextWindow` 时的默认值，也是允许的最大值；显式请求更大值会报错；`resume` 同样校验并回填历史值。
- 外部 harness 条目（可选，键为 harness 插件声明的 id，例如 `harnesses."example-external"`）：只接受可选 `models`（或单个 `model`），不允许 `thinkingLevels`/`contextWindow`。未配置时按插件 `run` 原样启动并拒绝显式 `model`；配置后作为允许列表，省略 `model` 时使用第一个允许模型（通过插件模型适配器传递 `flag` 与模型值）。不支持模型适配器的外部 harness 配置了 `models` 时会在启动前报错。
- 未配置或非法时：Pi 的 `harnesses.pi` 缺失/非法会导致 `spawn`/`fork`/`resume`/`renew` 在任何终端/git 副作用前失败，错误信息提示模型只能通过随包脚本 `bin/pi-hc-settings.mjs` 自行配置（禁止直接编辑 settings 文件），或请用户配置（并提示可运行 `/pi-hc-settings`；系统级路径 `~/.pi/agent/settings.json`，项目存在 `.pi/settings.json` 时覆盖）。外部 harness 条目结构非法或字段不支持时同样在创建终端前失败。
- 该策略可与下面的 `pi-hc.maxThinking` 同时使用（Pi 策略允许列表与全局上限都会检查，取更严格结果），`maxThinking`/Pi policy 不适用于外部 harness。

### /pi-hc-settings

推荐直接用 Pi 输入框指令 `/pi-hc-settings` 交互式配置：主菜单包含 harness 选择；Pi 显示 `model`（来源同 `/model`：优先 scoped models，否则可用模型，并保留当前已配置模型）、`thinking`（强度上限，选择某等级即允许该等级及以下全部等级）、`contextWindow`；由 harness 插件提供且支持模型的外部 harness 只显示 `model`（模型通过插件模型适配器的 `listArgs`/`parse`/`discover` 发现，并保留已配置模型），普通外部 harness 不显示模型编辑。勾选模型或从子界面返回时指针停留在当前行，不会跳回顶部。保存后自动重载立即生效。非交互用法：`/pi-hc-settings harnesses`、`show [harness]`、`--harness <id>`、`model <provider/model>`、`models <a,b>`、`thinking <level>`（Pi 强度上限）、`context <tokens|none>`（Pi）、`set [harness=<id>] model=<id> [thinking=<level>] [context=<tokens|none>]`、`reset [harness]`、`help`。单个允许模型写为字符串 `model`，多个写为 `models`。保存时保留其他设置项，默认写入系统级 `~/.pi/agent/settings.json`；若当前项目受信任且 `.pi/settings.json` 已定义 `pi-hc.subagent`，则写回项目覆盖层。未配置/非法策略提示也会指向该指令。

### 非交互脚本（AI 自我配置）

脚本可初始化 Pi 策略。已有 `thinkingLevels` 时，脚本只允许保留或缩小集合，首次写入项目档位时也会检查系统档位。要增加档位或清除已有 Pi 策略，请由用户在 Pi 输入框运行 `/pi-hc-settings`。外部 harness 仍可单独重置。

新建的 `hc_terminal` 会传递 `PI_HC_TOOL_SHELL=1`，其中启动的 Pi 跳过 pi-hc 注册，无法通过扩展另建派工树。升级后请重新打开旧工具终端。该标记无法防止同权限进程修改环境或直接写文件。

AI 需要自行修改 `pi-hc.subagent` 策略时，只能运行包内脚本，禁止直接编辑 `~/.pi/agent/settings.json` 或项目 `.pi/settings.json`：

```sh
node <pi-hc 包目录>/bin/pi-hc-settings.mjs [--scope auto|system|project] [--cwd <目录>] help
node <pi-hc 包目录>/bin/pi-hc-settings.mjs harnesses
node <pi-hc 包目录>/bin/pi-hc-settings.mjs show [harness]
node <pi-hc 包目录>/bin/pi-hc-settings.mjs set harness=pi model=<provider/model> thinking=<off..max> [context=<tokens|none>]
node <pi-hc 包目录>/bin/pi-hc-settings.mjs --harness example-external models <model1,model2>
node <pi-hc 包目录>/bin/pi-hc-settings.mjs reset [harness]
```

脚本复用 `/pi-hc-settings` 的参数解析和原子写入（保留其他设置项、单个模型写 `model`、多个写 `models`、旧扁平键清除）。`--scope auto`（默认）在项目 `.pi/settings.json` 已定义 `pi-hc.subagent` 时写项目覆盖层，否则写系统级 `<agentDir>/settings.json`；也可显式指定 `system`/`project`。脚本运行在独立进程中，无法调用 Pi 的 `ctx.reload()`：写入后会提示当前 Pi 会话若未重新加载需运行 `/reload`。

### 外部 harness 插件

外部 harness 不内置在 pi-hc 中，而是由独立配置/插件提供。配置来源（按顺序合并，重复 harness id 会报错）：

1. Pi 有效设置中的 `pi-hc.harnessPlugins` 数组（系统级 `~/.pi/agent/settings.json`，项目 `.pi/settings.json` 覆盖）；
2. 环境变量 `PI_HC_HARNESS_PLUGINS`（按平台路径分隔符拆分）。

每个条目可以是：

- 插件文件路径（绝对路径、相对当前工作目录、`~/...` 或 `file://`）；
- 包名（从当前工作目录解析，失败时回退到 pi-hc 的依赖）；
- 内联 JSON 插件对象（仅支持纯数据字段，不能包含函数）。

插件定义示例（JSON 文件）：

```json
{
  "id": "my-harnesses",
  "harnesses": [
    {
      "id": "example-external",
      "name": "Example External",
      "run": ["example-agent", "--no-open"],
      "model": { "flag": "-m", "listArgs": ["models"] },
      "ready": { "type": "osc-idle", "app": "example-agent" }
    }
  ]
}
```

JS/ESM 模块可导出插件对象（default、命名 `plugin` 或 CommonJS `module.exports`），并可使用函数字段：

- `model.flag`：追加到 `run` 后的模型参数开关（例如 `-m`）；`model.listArgs`（默认 `["models"]`）、`model.parse(stdout)` 或 `model.discover(ctx)` 控制模型列表发现。
- `ready`：`{ "type": "terminal-live" }`（默认，终端 live 即发送 prompt）或 `{ "type": "osc-idle", "app"?: string }`（等待该程序 OSC 7501 上报 idle/done，可限定 app id）。
- `prepareLaunch(ctx) -> { env?, args?, notes? } | void`：在创建任何终端/git 副作用之前运行；`ctx` 包含 `env`、`harness`、`model`、`pluginDir`、`agentDir`。返回值中的 `env` 只注入该子终端，`args` 追加到启动 argv，`notes` 显示在 `hc_agent` 结果中；抛错或返回非法结构会在创建终端前失败。示例用途包括为某个产品生成隔离配置、在子进程环境中关闭不需要的 MCP server 等；插件不得修改用户的全局配置。

插件加载/校验失败、未知 harness id 或 `prepareLaunch` 失败都会在任何终端创建前报错。插件 id 不能使用保留的 `pi`。

## 本地工具遥测（OpenTelemetry/OTLP）

pi-hc 默认在本地记录工具调用遥测，直接使用 OpenTelemetry 官方 JS SDK 包（`@opentelemetry/api`、`@opentelemetry/core`、`@opentelemetry/sdk-trace-base`、`@opentelemetry/resources`、`@opentelemetry/semantic-conventions`、`@opentelemetry/otlp-transformer`）创建 span，并由官方 `JsonTraceSerializer` 序列化为 OTLP/JSON；只写本机文件，不配置远程 exporter、不联网、没有后台守护进程：

- 记录位置：每行一个由官方 OTLP transformer 生成的 `ExportTraceServiceRequest`，由自定义本地 `SpanExporter` 写入 `<agentDir>/pi-hc/telemetry/events.jsonl`（默认 `~/.pi/agent/pi-hc/telemetry/events.jsonl`）；文件达到 5 MiB 时轮转到 `events.prev.jsonl`，目录权限 0700、文件权限 0600。span 由 `BasicTracerProvider` + `SimpleSpanProcessor` + `AlwaysOnSampler` 记录，不受外部 `OTEL_*` 采样/限制环境变量影响。
- 记录范围：所有已注册的 pi-hc 工具（`hc_agent`、`hc_agents`、`hc_terminal`、`ask_user_question`）每次调用生成一个 span（span 名 `pi_hc.tool.<tool>`，`kind=1`）。属性包含 `pi_hc.tool.name`、白名单化的 `pi_hc.tool.action`、`pi_hc.outcome`（`ok`/error 对应 OTel status code 1/2）、`pi_hc.session.kind`（`root`/`child`）、`pi_hc.depth`、`pi_hc.harness`（仅 `hc_agent`）以及错误时的 `error.type`；资源属性含 `service.name=pi-hc`、`service.version`（包版本）、`telemetry.sdk.*`、`os.type`、`host.arch`。不记录 prompt、消息、命令文本、路径、目标 id、模型输出等载荷。
- 汇总命令：

```sh
node <pi-hc 包目录>/bin/pi-hc-telemetry.mjs              # 默认 summary，文本表格
node <pi-hc 包目录>/bin/pi-hc-telemetry.mjs summary --json
node <pi-hc 包目录>/bin/pi-hc-telemetry.mjs summary --since 7d --tool hc_agents
node <pi-hc 包目录>/bin/pi-hc-telemetry.mjs path          # 打印当前遥测文件路径
node <pi-hc 包目录>/bin/pi-hc-telemetry.mjs help
```

`summary` 输出总调用次数、成功/失败次数、成功率、平均耗时、每个工具的 `errors` 与 `error types`，以及按 `action` 的细分统计（calls/ok/errors/success rate/avg duration）；`stats` 是 summary 的别名。`--since` 支持 `30m`/`24h`/`7d` 或 ISO 日期，`--tool` 只看某个工具。
- 开关与容错：默认开启，设置环境变量 `PI_HC_TELEMETRY=off`（或 `0`/`false`/`disable`/`disabled`/`no`）关闭；写入失败只经 `swallow` 记录诊断，不影响工具结果，也不会阻塞工具执行。

## Git worktree（`hc_agent`）

`hc_agent` 的 `spawn` / `fork` 支持把 worker 绑定到一个 git worktree checkout：

- `worktree: "create"`：基于当前工作区创建 worktree（本地 `git worktree add`）。`worktree_branch` 指定分支，省略时生成 `pihc/<task>-<id>`；分支已存在时直接签出，不带 `-b`；`worktree_base` 只在新建分支时生效（默认 HEAD）。`worktree_path` 省略时遵循 Herdr app 的 `worktrees.directory` 配置（`~/.config/herdr-app/settings.json` 或 `$HERDR_APP_HOME/settings.json` 中的 `worktrees.directory`），布局为 `<directory>/<repo>/<branch>`；未配置时目录是 `~/.herdr/worktrees`。显式路径和默认路径都不能落在已有 checkout 内部。
- `worktree: "open"`：只打开本仓库已有登记 checkout，`worktree_path` 与 `worktree_branch` 必须且只能提供一个。不会新建目录或分支。
- 绑定与 Herdr：worker `cwd` 设为 checkout 路径；创建模式使用新的 `herdr.space`/`herdr.tab`，打开模式如果 core 中已有终端位于该 checkout 的 `herdr.space` 则复用其工作区并新开 tab，否则新建。`worktree` 不能与 `cwd` 同时传入。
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
- `PI_HC_TELEMETRY`：本地 OpenTelemetry 工具遥测开关，默认开启；设为 `off`（或 `0`/`false`/`disable`/`disabled`/`no`）关闭。
- `PI_HC_HARNESS_PLUGINS`：外部 harness 插件列表（按平台路径分隔符分隔；也可用 Pi 设置 `pi-hc.harnessPlugins`）；每个条目是插件路径、包名或内联插件对象（内联仅支持 JSON 数据）。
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
