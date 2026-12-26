/**
 * JSON output schemas for every pi-hc tool result. Tools return the same payload in `details` and
 * `structuredContent`; codemode scripts receive `structuredContent` typed by these schemas.
 */
import { Type } from 'typebox';
import { SIGNAL_KEYS } from './terminal-core.ts';

const nullableString = () => Type.Union([Type.String(), Type.Null()]);
const nullableInteger = () => Type.Union([Type.Integer(), Type.Null()]);
const nullableNumber = () => Type.Union([Type.Number(), Type.Null()]);
const nullableBoolean = () => Type.Union([Type.Boolean(), Type.Null()]);

const stringRecord = () => Type.Record(Type.String(), Type.String());

const stopReason = () => Type.Union([
  Type.Literal('completed'),
  Type.Literal('error'),
  Type.Literal('aborted'),
  Type.Literal('max_turns'),
  Type.Literal('max_steps'),
  Type.Literal('removed'),
  Type.Literal('stopped'),
  Type.Literal('blocked'),
  Type.Literal('running'),
  Type.Literal('unknown'),
]);

const coreStatus = () => Type.Union([
  Type.Literal('idle'),
  Type.Literal('working'),
  Type.Literal('blocked'),
  Type.Literal('done'),
  Type.Literal('error'),
  Type.Literal('unknown'),
]);

const terminalState = () => Type.Union([Type.Literal('live'), Type.Literal('finished')]);

const thinkingLevel = () => Type.Union([
  Type.Literal('off'),
  Type.Literal('minimal'),
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('xhigh'),
  Type.Literal('max'),
]);

const familyTerminal = () => Type.Object({
  address: Type.String(),
  name: nullableString(),
  cwd: Type.String(),
  parent: nullableString(),
  state: terminalState(),
  status: Type.Union([coreStatus(), Type.Null()]),
  agent: nullableString(),
  task: nullableString(),
  taskId: Type.Optional(Type.String()),
  launchModel: Type.Optional(Type.String()),
  launchThinking: Type.Optional(Type.String()),
  lifecycle: Type.Optional(Type.Union([Type.Literal('reusable'), Type.Literal('working'), Type.Literal('inspect'), Type.Literal('finished')])),
  activity: nullableString(),
  exit_code: nullableInteger(),
});

const terminalSummary = () => Type.Object({
  address: Type.String(),
  name: nullableString(),
  cwd: Type.String(),
  parent: nullableString(),
  state: terminalState(),
  status: Type.Union([coreStatus(), Type.Null()]),
  stopReason: stopReason(),
  agent: nullableString(),
  exit_code: nullableInteger(),
  labels: stringRecord(),
});

const capacitySnapshot = () => Type.Object({
  root: Type.String(),
  running: Type.Integer(),
  residents: Type.Integer(),
  reservations: Type.Integer(),
  limit: Type.Integer(),
  remaining: Type.Integer(),
  terminals: Type.Array(Type.String()),
  soft: Type.Literal(true),
  exceeded: Type.Boolean(),
  warning: nullableString(),
});

const reservationCapacity = () => Type.Object({
  root: Type.String(),
  limit: Type.Integer(),
  soft: Type.Literal(true),
  running: Type.Integer(),
  exceeded: Type.Boolean(),
  warning: Type.Optional(Type.String()),
});

const receiptProps = () => ({
  messageId: Type.String(),
  source: Type.String(),
  target: Type.String(),
  taskId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  accepted: Type.Boolean(),
  timestamp: Type.String(),
  delivered: Type.Boolean(),
  queued: Type.Boolean(),
  state: Type.Union([Type.Literal('delivered'), Type.Literal('failed')]),
  core: Type.Object({
    observed: Type.Boolean(),
    turn: nullableInteger(),
    status: nullableString(),
    started: nullableBoolean(),
  }),
  journaled: Type.Boolean(),
  journal: Type.Optional(Type.Object({ outbox: Type.Boolean(), inbox: Type.Boolean() })),
});

const receipt = () => Type.Object(receiptProps());

const inboxRecord = () => Type.Object({
  ...receiptProps(),
  direction: Type.Union([Type.Literal('inbox'), Type.Literal('outbox'), Type.Literal('ack')]),
  text: Type.String(),
  readAt: nullableString(),
  ackAt: nullableString(),
});

const costStats = () => Type.Object({
  available: Type.Boolean(),
  inputTokens: Type.Number(),
  outputTokens: Type.Number(),
  cacheReadTokens: Type.Number(),
  cacheWriteTokens: Type.Number(),
  totalTokens: Type.Number(),
  cacheHitRate: nullableNumber(),
  cost: nullableNumber(),
  turns: Type.Integer(),
  steps: Type.Integer(),
  error: Type.Optional(Type.String()),
});

const descendant = () => Type.Object({
  target: Type.String(),
  terminal: Type.Union([terminalSummary(), Type.Null()]),
  stopReason: stopReason(),
  cost: costStats(),
});

const agentTreeProps = () => ({
  stopReason: stopReason(),
  cost: costStats(),
  treeCost: Type.Optional(costStats()),
  descendants: Type.Optional(Type.Array(descendant())),
});

const waitAgentRecord = () => Type.Object({
  target: Type.String(),
  ended: Type.Boolean(),
  reason: Type.String(),
  turn: Type.Integer(),
  terminal: Type.Union([terminalSummary(), Type.Null()]),
  ...agentTreeProps(),
});

const statsAgentRecord = () => Type.Object({
  target: Type.String(),
  terminal: Type.Union([terminalSummary(), Type.Null()]),
  ...agentTreeProps(),
});

const transcriptMessage = () => Type.Object({
  role: Type.Union([Type.Literal('user'), Type.Literal('assistant')]),
  text: Type.String(),
  timestamp: Type.Optional(Type.String()),
  truncated: Type.Optional(Type.Literal(true)),
});

const waitResult = () => Type.Object({
  terminal: Type.String(),
  ended: Type.Boolean(),
  reason: Type.String(),
  turn: Type.Integer(),
  children: Type.Array(Type.Unknown()),
  status: Type.Optional(nullableString()),
  exit_code: Type.Optional(nullableInteger()),
  from: Type.Optional(nullableString()),
  signal: Type.Optional(nullableInteger()),
});

const readBaseProps = () => ({
  action: Type.Literal('read'),
  target: Type.String(),
  state: terminalState(),
  status: Type.Union([coreStatus(), Type.Null()]),
  hint: Type.Optional(Type.String()),
});

const worktreeInfo = () => Type.Object({
  mode: Type.Union([Type.Literal('create'), Type.Literal('open')]),
  path: Type.String(),
  branch: nullableString(),
  base: nullableString(),
  created: Type.Boolean(),
  repo_root: Type.String(),
  space: Type.String(),
  tab: Type.String(),
});

/** `hc_agents` output; `action` distinguishes the result variant. */
export const HC_AGENTS_OUTPUT_SCHEMA = Type.Union([
  Type.Object({
    action: Type.Literal('list'),
    self: familyTerminal(),
    parent: Type.Union([familyTerminal(), Type.Null()]),
    children: Type.Array(familyTerminal()),
    siblings: Type.Array(familyTerminal()),
    peers: Type.Array(familyTerminal()),
    capacity: capacitySnapshot(),
  }),
  Type.Object({
    action: Type.Literal('ls'),
    terminals: Type.Array(terminalSummary()),
  }),
  Type.Object({
    action: Type.Literal('send'),
    target: Type.String(),
    sent: Type.Boolean(),
    duplicate: Type.Optional(Type.Boolean()),
    receipt: receipt(),
  }),
  Type.Object({
    action: Type.Literal('inbox'),
    target: Type.String(),
    records: Type.Array(inboxRecord()),
    unread: Type.Integer(),
  }),
  Type.Object({
    action: Type.Literal('ack'),
    target: Type.String(),
    acknowledged: Type.Literal(true),
    record: inboxRecord(),
  }),
  Type.Object({
    ...readBaseProps(),
    source: Type.Literal('screen'),
    text: Type.String(),
    fallback_reason: Type.Optional(Type.String()),
  }),
  Type.Object({
    ...readBaseProps(),
    source: Type.Literal('transcript'),
    session_file: Type.String(),
    messages: Type.Array(transcriptMessage()),
  }),
  Type.Object({
    action: Type.Literal('wait'),
    target: Type.Union([Type.String(), Type.Null()]),
    targets: Type.Array(Type.String()),
    children: Type.Union([Type.Literal('any'), Type.Literal('all'), Type.Null()]),
    wait: waitResult(),
    messageWake: Type.Boolean(),
    from: Type.Union([Type.String(), Type.Null()]),
    timedOut: Type.Boolean(),
    stopReason: stopReason(),
    cost: costStats(),
    agents: Type.Array(waitAgentRecord()),
  }),
  Type.Object({
    action: Type.Literal('stats'),
    agents: Type.Array(statsAgentRecord()),
    capacity: capacitySnapshot(),
  }),
  Type.Object({
    action: Type.Literal('renew'),
    target: Type.Optional(Type.String()),
    reused: Type.Optional(Type.Boolean()),
    paneId: Type.String(),
    taskId: Type.String(),
    slug: Type.Optional(nullableString()),
    harness: Type.Optional(Type.String()),
    sessionFile: Type.Optional(nullableString()),
    sessionRestored: Type.Optional(Type.Boolean()),
    contextWindow: Type.Optional(nullableInteger()),
    model: Type.Optional(nullableString()),
    thinking: Type.Optional(Type.Union([thinkingLevel(), Type.Null()])),
    maxTurns: Type.Optional(nullableInteger()),
    maxSteps: Type.Optional(nullableInteger()),
    depth: Type.Optional(Type.Integer()),
    readOnly: Type.Optional(Type.Boolean()),
    capacity: Type.Optional(reservationCapacity()),
    worktree: Type.Optional(worktreeInfo()),
    receipt: Type.Optional(receipt()),
    previousPaneId: Type.Optional(Type.String()),
    renewed: Type.Optional(Type.Literal(true)),
    first_message: Type.Object({
      sent: Type.Boolean(),
      receipt: Type.Optional(receipt()),
    }),
    next: Type.String(),
    error: Type.Optional(Type.String()),
  }),
  Type.Object({
    action: Type.Literal('interrupt'),
    target: Type.String(),
    outcome: Type.Union([
      Type.Literal('stopped'),
      Type.Literal('exited'),
      Type.Literal('still_working'),
      Type.Literal('unknown'),
    ]),
    stopReason: stopReason(),
    cost: costStats(),
  }),
  Type.Object({
    action: Type.Literal('kill'),
    target: Type.String(),
    terminal: Type.Union([terminalSummary(), Type.Null()]),
    stopReason: stopReason(),
    cost: costStats(),
  }),
  Type.Object({
    action: Type.Literal('rm'),
    target: Type.String(),
    removed: Type.Literal(true),
    stopReason: stopReason(),
    cost: costStats(),
  }),
]);

const spawnCommonProps = () => ({
  paneId: Type.String(),
  taskId: Type.String(),
  slug: Type.String(),
  description: Type.String(),
  harness: Type.String(),
  sessionFile: nullableString(),
  contextWindow: nullableInteger(),
  model: nullableString(),
  thinking: Type.Union([thinkingLevel(), Type.Null()]),
  maxTurns: nullableInteger(),
  maxSteps: nullableInteger(),
  depth: Type.Integer(),
  readOnly: Type.Boolean(),
  receipt: receipt(),
  capacity: reservationCapacity(),
  worktree: Type.Optional(worktreeInfo()),
});

const taskSummary = {
  taskId: Type.String(), description: Type.String(), harness: Type.String(),
  lastPaneId: Type.String(), createdAt: Type.Number(),
};
const historyPage = {
  action: Type.Literal('history'), total: Type.Integer(), nextOffset: nullableInteger(),
};

/** Read-only history exposes only the requested projection. */
export const HC_AGENT_OUTPUT_SCHEMA = Type.Union([
  Type.Object({ ...historyPage, view: Type.Literal('tasks'), tasks: Type.Array(Type.Object(taskSummary)) }),
  Type.Object({ ...historyPage, view: Type.Literal('reports'), reports: Type.Array(Type.Object({
    id: Type.String(), taskId: nullableString(), source: Type.String(), receivedAt: Type.Number(),
    committed: Type.Boolean(), text: Type.String(),
  })) }),
  Type.Object({
    action: Type.Literal('history'),
    view: Type.Literal('task'),
    task: Type.Object({
      ...taskSummary, cwd: Type.String(), model: nullableString(), thinking: nullableString(),
      sessionId: nullableString(), sessionFile: nullableString(),
      method: Type.Union([Type.Literal('pi-session'), Type.Literal('session-missing'),
        Type.Literal('plugin'), Type.Literal('unavailable')]),
      resume: Type.Optional(Type.Object({ action: Type.Literal('resume'), taskId: Type.String() })),
      resumeArgv: Type.Optional(Type.Array(Type.String())),
    }),
  }),
  Type.Object({
    action: Type.Literal('spawn'),
    ...spawnCommonProps(),
  }),
  Type.Object({
    action: Type.Literal('fork'),
    ...spawnCommonProps(),
    forkedFrom: Type.String(),
  }),
  Type.Object({
    action: Type.Literal('resume'),
    reused: Type.Boolean(),
    paneId: Type.String(),
    taskId: Type.String(),
    slug: Type.Union([Type.String(), Type.Null()]),
    harness: Type.Optional(Type.String()),
    contextWindow: Type.Optional(nullableInteger()),
    model: Type.Optional(nullableString()),
    thinking: Type.Optional(Type.Union([thinkingLevel(), Type.Null()])),
    maxTurns: Type.Optional(nullableInteger()),
    maxSteps: Type.Optional(nullableInteger()),
    sessionFile: Type.Optional(nullableString()),
    sessionRestored: Type.Optional(Type.Boolean()),
    depth: Type.Optional(Type.Integer()),
    readOnly: Type.Optional(Type.Boolean()),
    capacity: Type.Optional(reservationCapacity()),
    worktree: Type.Optional(worktreeInfo()),
  }),
  Type.Object({
    action: Type.Literal('list'),
    children: Type.Array(familyTerminal()),
  }),
  Type.Object({
    action: Type.Literal('help'),
  }),
]);

/** `ask_user_question` output; error results also carry structuredContent with `isError: true`. */
export const ASK_OUTPUT_SCHEMA = Type.Object({
  answers: Type.Array(Type.Object({
    question: Type.String(),
    id: Type.Optional(Type.String()),
    kind: Type.Union([Type.Literal('option'), Type.Literal('custom'), Type.Literal('multi')]),
    answer: nullableString(),
    selected: Type.Optional(Type.Array(Type.String())),
    customInput: Type.Optional(Type.String()),
  })),
  cancelled: Type.Boolean(),
  error: Type.Optional(Type.String()),
});

const terminalSignalKey = () => Type.Union(SIGNAL_KEYS.map((key) => Type.Literal(key)));

const terminalSessionSummary = () => Type.Object({
  terminalId: Type.String(),
  paneId: Type.String(),
  cwd: Type.String(),
  label: nullableString(),
  status: Type.Union([Type.Literal('open'), Type.Literal('closed')]),
  live: Type.Boolean(),
  lastActivityAt: Type.Number(),
});

/** `hc_terminal` output; `action` distinguishes open/send/wait/read/signal/close/list. */
export const HC_TERMINAL_OUTPUT_SCHEMA = Type.Union([
  Type.Object({
    action: Type.Literal('open'),
    terminal_id: Type.String(),
    pane_id: Type.String(),
    status: coreStatus(),
  }),
  Type.Object({
    action: Type.Literal('send'),
    terminal_id: Type.String(),
    exit_code: Type.Optional(nullableInteger()),
    reason: Type.Optional(Type.String()),
  }),
  Type.Object({
    action: Type.Literal('wait'),
    terminal_id: Type.String(),
    matched: Type.Boolean(),
    pattern: Type.String(),
    stale: Type.Optional(Type.Literal(true)),
    reason: Type.Optional(Type.String()),
    file: Type.Optional(Type.String()),
    alreadyPresent: Type.Optional(Type.Boolean()),
  }),
  Type.Union([
    Type.Object({
      action: Type.Literal('read'),
      mode: Type.Union([Type.Literal('none'), Type.Literal('append'), Type.Literal('reset')]),
      hard_capped: Type.Optional(Type.Boolean()),
      complete: Type.Boolean(),
    }),
    Type.Object({
      action: Type.Literal('read'),
      terminal_id: Type.String(),
      error: Type.Literal('FULLSCREEN_TUI_DETECTED'),
    }),
  ]),
  Type.Object({
    action: Type.Literal('signal'),
    terminal_id: Type.String(),
    key: terminalSignalKey(),
    outcome: Type.Optional(Type.Union([
      Type.Literal('stopped'),
      Type.Literal('exited'),
      Type.Literal('still_working'),
      Type.Literal('unknown'),
    ])),
  }),
  Type.Object({
    action: Type.Literal('close'),
    terminal_id: Type.String(),
  }),
  Type.Object({
    action: Type.Literal('list'),
    terminals: Type.Array(terminalSessionSummary()),
  }),
]);
