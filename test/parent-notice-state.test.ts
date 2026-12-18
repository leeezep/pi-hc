/**
 * Pure parent-notice state machine: transitions, recovery, stall timing and batching inputs are
 * tested with plain data — no runtime adapter, timers, Pi events, core watch or journal I/O.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TerminalInfo } from '../src/core-client.ts';
import {
  AGENT_LABEL_KEY,
  AGENT_LABEL_VALUE,
  TOOL_ACTIVE_LABEL_KEY,
} from '../src/family-core.ts';
import type { HistoryEntry } from '../src/history-store.ts';
import {
  createParentNoticeState,
  reduceParentNotice,
  stallThresholdMs,
  type ParentNoticeEvent,
  type ParentNoticeResult,
  type ParentNoticeState,
} from '../src/parent-notice-state.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';

function historyRow(paneId: string, taskId: string, thinking?: HistoryEntry['thinking']): HistoryEntry {
  return {
    taskId,
    kind: 'task',
    paneId,
    tabId: 'tb1',
    workspaceId: '',
    cwd: '/repo',
    description: `task for ${paneId}`,
    sessionFile: `/sessions/${paneId}.jsonl`,
    launchCommand: [],
    ...(thinking ? { thinking } : {}),
    status: 'running',
    createdAt: 1,
  };
}

function child(over: Partial<TerminalInfo> & { id: string }): TerminalInfo {
  const base: TerminalInfo = {
    id: over.id,
    name: 'worker',
    state: 'live',
    status: 'working',
    statusKind: null,
    statusMsg: null,
    statusApp: 'pi',
    statusMs: null,
    finishedMs: null,
    labels: {
      [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
      [SESSION_FILE_LABEL_KEY]: `/sessions/${over.id}.jsonl`,
      [SESSION_ID_LABEL_KEY]: `sess-${over.id}`,
      'pihc.activity': 'reading',
    },
    parent: 't1',
    cwd: '/repo',
    foreground: null,
    exitCode: null,
    createdMs: null,
    reason: null,
    turn: 0,
    title: '',
  };
  return { ...base, ...over, labels: over.labels ?? base.labels };
}

interface SnapshotOptions {
  connected?: boolean;
  history?: readonly HistoryEntry[];
  reportTimes?: (paneId: string) => readonly number[];
  stallAfterMs?: number;
  stallToolAfterMs?: number;
}

function sessionAt(now: number): ParentNoticeState {
  return reduceParentNotice(createParentNoticeState(now), { type: 'session_start', now }).state;
}

function snapshot(
  state: ParentNoticeState,
  now: number,
  terminals: readonly TerminalInfo[],
  options: SnapshotOptions = {},
): ParentNoticeResult {
  const event: ParentNoticeEvent = {
    type: 'snapshot',
    now,
    connected: options.connected ?? true,
    terminals,
    history: options.history ?? [],
    reportTimes: options.reportTimes ?? (() => []),
    parentId: 't1',
    ...(options.stallAfterMs !== undefined ? { stallAfterMs: options.stallAfterMs } : {}),
    ...(options.stallToolAfterMs !== undefined ? { stallToolAfterMs: options.stallToolAfterMs } : {}),
  };
  return reduceParentNotice(state, event);
}

test('pure snapshot transitions: baseline working state, done effects and immutability', () => {
  const initial = sessionAt(1_000_000);
  const history = [historyRow('t2', 'task-a')];
  const working = child({ id: 't2', status: 'working', statusMs: 1_000_500 });
  const baseline = snapshot(initial, 1_001_000, [working], { history });
  assert.deepEqual(initial.children, {}, 'reducer does not mutate the previous state');
  assert.deepEqual(baseline.effects, []);
  const tracked = baseline.state.children.t2!;
  assert.equal(tracked.taskId, 'task-a');
  assert.equal(tracked.runStartAt, 1_000_500);
  assert.equal(tracked.lastProgressAt, 1_001_000);
  assert.equal(baseline.stallDeadline, 1_061_000, 'next stall deadline is part of the pure result');

  const done = snapshot(baseline.state, 1_002_000, [child({
    id: 't2',
    status: 'done',
    statusMs: 1_002_000,
  })], { history });
  assert.equal(done.effects.length, 2);
  const notice = done.effects[0]!;
  assert.equal(notice.type, 'notice');
  if (notice.type === 'notice') {
    assert.equal(notice.entry.kind, 'silent_done');
    assert.equal(notice.entry.taskId, 'task-a');
    assert.equal(notice.entry.sessionId, 'sess-t2');
    assert.equal(notice.entry.sessionFile, '/sessions/t2.jsonl');
    assert.equal(notice.entry.key, 'silent_done:t2:1000500');
  }
  const account = done.effects[1]!;
  assert.equal(account.type, 'account_usage');
  if (account.type === 'account_usage') assert.equal(account.taskId, 'task-a');
  assert.equal(done.state.children.t2!.lastSilentNoticeAt, 1_002_000);
  assert.equal(done.state.children.t2!.runStartAt, null);
  assert.equal(done.stallDeadline, null);

  const repeat = snapshot(done.state, 1_002_100, [child({
    id: 't2',
    status: 'done',
    statusMs: 1_002_000,
  })], { history });
  assert.deepEqual(repeat.effects, [], 'repeating the same done state has no effects');
});

test('pure baseline rules: old errors/blocked states are not replayed but usage is accounted', () => {
  const history = [historyRow('t2', 'task-old'), historyRow('t3', 'task-recent')];
  const base = sessionAt(1_000_000);
  const result = snapshot(base, 1_010_000, [
    child({ id: 't2', status: 'error', statusMsg: 'old failure', statusMs: 900_000 }),
    child({ id: 't3', status: 'error', statusMsg: 'new failure', statusMs: 1_009_500 }),
  ], { history });
  const kinds = result.effects.map((effect) => effect.type === 'notice' ? `notice:${effect.entry.kind}` : `account:${effect.taskId}`);
  assert.deepEqual(kinds, ['account:task-old', 'notice:error', 'account:task-recent']);
  const errorNotice = result.effects[1]!;
  if (errorNotice.type === 'notice') assert.match(String(errorNotice.entry.error), /new failure/);
});

test('pure silent_done report suppression and one-shot re-arming', () => {
  const history = [historyRow('t2', 'task-report')];
  let state = sessionAt(1_000_000);
  let reportTimes: number[] = [];
  const at = (now: number, status: TerminalInfo['status'], extra: Partial<TerminalInfo> = {}) => {
    const result = snapshot(state, now, [child({ id: 't2', status, statusMs: now, ...extra })], {
      history,
      reportTimes: () => reportTimes,
    });
    state = result.state;
    return result;
  };
  at(1_000_000, 'working');

  // A report within the run suppresses silent_done, but usage is still accounted.
  reportTimes = [1_900_000];
  const firstDone = at(2_000_000, 'done');
  assert.deepEqual(
    firstDone.effects.map((effect) => effect.type === 'notice' ? `notice:${effect.entry.kind}` : 'account'),
    ['account'],
  );

  // A later run with only an older report emits once and remembers the report baseline.
  at(3_000_000, 'working');
  const secondDone = at(4_000_000, 'done');
  assert.deepEqual(
    secondDone.effects.map((effect) => effect.type === 'notice' ? `notice:${effect.entry.kind}` : 'account'),
    ['notice:silent_done', 'account'],
  );

  // Another silent run with no new report does not repeat the one-shot notice.
  at(5_000_000, 'working');
  reportTimes = [1_900_000];
  const thirdDone = at(6_000_000, 'done');
  assert.deepEqual(
    thirdDone.effects.map((effect) => effect.type === 'notice' ? `notice:${effect.entry.kind}` : 'account'),
    ['account'],
  );

  // A report newer than the last silent notice re-arms the notice for a later silent run.
  reportTimes = [6_500_000];
  at(7_000_000, 'working');
  const fourthDone = at(8_000_000, 'done');
  assert.deepEqual(
    fourthDone.effects.map((effect) => effect.type === 'notice' ? `notice:${effect.entry.kind}` : 'account'),
    ['notice:silent_done', 'account'],
  );
});

test('pure reconnect recovery reconstructs the missed gap once', () => {
  const history = [
    historyRow('t2', 'task-existing'),
    historyRow('t3', 'task-error-gap'),
    historyRow('t4', 'task-reported-gap'),
  ];
  let state = sessionAt(1_000_000);
  state = snapshot(state, 1_000_100, [child({ id: 't2', status: 'working', statusMs: 1_000_100 })], {
    history,
  }).state;
  const disconnected = reduceParentNotice(state, { type: 'disconnected', now: 1_001_000 });
  assert.equal(disconnected.state.disconnectedAt, 1_001_000);
  assert.equal(disconnected.stallDeadline, null);

  const ignored = snapshot(disconnected.state, 1_002_000, [], { connected: false, history });
  assert.equal(ignored.state, disconnected.state, 'disconnected snapshots are ignored');
  assert.deepEqual(ignored.effects, []);

  const reports: Record<string, number[]> = { t4: [1_003_500] };
  const recovered = snapshot(disconnected.state, 1_005_000, [
    child({ id: 't2', status: 'done', createdMs: 1_000_100, statusMs: 1_005_000 }),
    child({ id: 't3', status: 'error', statusMsg: 'crashed in gap', createdMs: 1_003_000, statusMs: 1_004_000 }),
    child({ id: 't4', status: 'done', createdMs: 1_003_000, statusMs: 1_004_000 }),
  ], {
    history,
    reportTimes: (pane) => reports[pane] ?? [],
  });
  const summary = recovered.effects.map((effect) =>
    effect.type === 'notice' ? `notice:${effect.entry.kind}:${effect.entry.paneId}` : `account:${effect.taskId}`);
  assert.deepEqual(summary, [
    'notice:silent_done:t2',
    'account:task-existing',
    'notice:error:t3',
    'account:task-error-gap',
    'account:task-reported-gap',
  ]);
  assert.equal(recovered.state.disconnectedAt, null);
  assert.equal(recovered.state.recoveringGapStart, null);

  const later = snapshot(recovered.state, 1_006_000, [
    child({ id: 't2', status: 'done', createdMs: 1_000_100, statusMs: 1_005_000 }),
    child({ id: 't3', status: 'error', statusMsg: 'crashed in gap', createdMs: 1_003_000, statusMs: 1_004_000 }),
    child({ id: 't4', status: 'done', createdMs: 1_003_000, statusMs: 1_004_000 }),
  ], {
    history,
    reportTimes: (pane) => reports[pane] ?? [],
  });
  assert.deepEqual(later.effects, [], 'recovery is a one-shot pass, not repeated on later snapshots');
});

test('pure stalled state: tool-active floor, one-shot reminder and threshold reset after the tool ends', () => {
  const history = [historyRow('t2', 'task-tool', 'low')];
  let state = sessionAt(1_000_000);
  const toolLabels = { [TOOL_ACTIVE_LABEL_KEY]: '1' };
  const start = snapshot(state, 1_000_000, [child({
    id: 't2',
    status: 'working',
    statusMs: 1_000_000,
    labels: {
      [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
      [SESSION_FILE_LABEL_KEY]: '/sessions/t2.jsonl',
      [SESSION_ID_LABEL_KEY]: 'sess-t2',
      'pihc.activity': 'running tests',
      ...toolLabels,
    },
  })], { history });
  state = start.state;
  assert.equal(start.stallDeadline, 1_240_000, 'tool-active floor is 240s at low thinking');

  const before = snapshot(state, 1_239_999, [child({
    id: 't2',
    status: 'working',
    statusMs: 1_000_000,
    labels: {
      [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
      [SESSION_FILE_LABEL_KEY]: '/sessions/t2.jsonl',
      [SESSION_ID_LABEL_KEY]: 'sess-t2',
      'pihc.activity': 'running tests',
      ...toolLabels,
    },
  })], { history });
  assert.deepEqual(before.effects, []);
  state = before.state;

  const due = snapshot(state, 1_240_000, [child({
    id: 't2',
    status: 'working',
    statusMs: 1_000_000,
    labels: {
      [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
      [SESSION_FILE_LABEL_KEY]: '/sessions/t2.jsonl',
      [SESSION_ID_LABEL_KEY]: 'sess-t2',
      'pihc.activity': 'running tests',
      ...toolLabels,
    },
  })], { history });
  assert.equal(due.effects.length, 1);
  const stalled = due.effects[0]!;
  if (stalled.type === 'notice') {
    assert.equal(stalled.entry.kind, 'stalled');
    assert.equal(stalled.entry.toolActive, true);
    assert.equal(stalled.entry.elapsedMs, 240_000);
    assert.equal(stalled.entry.thresholdMs, 240_000);
    assert.equal(stalled.entry.thinking, 'low');
  }
  assert.equal(due.state.children.t2!.stallNotified, true);
  assert.equal(due.stallDeadline, null);

  const toolEnded = child({
    id: 't2',
    status: 'working',
    statusMs: 1_000_000,
    labels: {
      [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
      [SESSION_FILE_LABEL_KEY]: '/sessions/t2.jsonl',
      [SESSION_ID_LABEL_KEY]: 'sess-t2',
      'pihc.activity': 'thinking',
    },
  });
  const reset = snapshot(due.state, 1_240_100, [toolEnded], { history });
  assert.deepEqual(reset.effects, []);
  assert.equal(reset.state.children.t2!.lastProgressAt, 1_240_100);
  assert.equal(reset.state.children.t2!.stallNotified, false);
  assert.equal(reset.stallDeadline, 1_300_100, 'tool end resets progress and the low-thinking 60s threshold applies');

  const second = snapshot(reset.state, 1_300_100, [toolEnded], { history });
  assert.equal(second.effects.length, 1);
  const secondStall = second.effects[0]!;
  if (secondStall.type === 'notice') {
    assert.equal(secondStall.entry.kind, 'stalled');
    assert.equal(secondStall.entry.toolActive, undefined);
    assert.equal(secondStall.entry.elapsedMs, 60_000);
    assert.equal(secondStall.entry.thresholdMs, 60_000);
    assert.equal(secondStall.entry.key, 'stalled:t2:1240100');
  }
});

test('pure session lifecycle: stop clears state, disconnected while inactive is ignored, restart resets timing', () => {
  let state = sessionAt(1_000_000);
  state = snapshot(state, 1_000_000, [child({ id: 't2', status: 'working', statusMs: 1_000_000 })], {
    history: [historyRow('t2', 'task-life')],
  }).state;
  assert.ok(state.children.t2);

  const stopped = reduceParentNotice(state, { type: 'session_stop' });
  assert.equal(stopped.state.active, false);
  assert.deepEqual(stopped.state.children, {});
  assert.equal(stopped.stallDeadline, null);

  const inactiveSnap = snapshot(stopped.state, 1_001_000, [child({ id: 't2', status: 'error', statusMs: 1_001_000 })]);
  assert.equal(inactiveSnap.state, stopped.state);
  assert.deepEqual(inactiveSnap.effects, []);
  const inactiveDisconnect = reduceParentNotice(stopped.state, { type: 'disconnected', now: 1_001_000 });
  assert.equal(inactiveDisconnect.state, stopped.state);

  const restarted = sessionAt(2_000_000);
  assert.equal(restarted.startedAt, 2_000_000);
  assert.equal(restarted.active, true);
  assert.deepEqual(restarted.children, {});
  assert.equal(stallThresholdMs('low', 5_000, true, 12_000), 12_000);
});
