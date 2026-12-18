/** Parent-side automatic notices: transitions, batching, busy gating, stall reminders, identity, usage accounting. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { TerminalInfo } from '../src/core-client.ts';
import type { HistoryEntry } from '../src/history-store.ts';
import { registerParentNotices, stallThresholdMs } from '../src/parent-notices.ts';
import { AGENT_LABEL_KEY, AGENT_LABEL_VALUE } from '../src/family-core.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';
import { fakeCore, fakePi, fakeWatch, fire, manualTimers, terminalInfo, withCleanup, type CleanupContext } from './test-utils.ts';

interface SentNotice {
  msg: { customType?: string; content?: unknown; display?: boolean; details?: Record<string, unknown> };
  opts?: Record<string, unknown>;
}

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
  return terminalInfo({
    parent: 't1',
    state: 'live',
    status: 'working',
    statusApp: 'pi',
    name: 'worker',
    labels: {
      [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
      [SESSION_FILE_LABEL_KEY]: `/sessions/${over.id}.jsonl`,
      [SESSION_ID_LABEL_KEY]: `sess-${over.id}`,
      'pihc.activity': 'reading',
    },
    ...over,
  });
}

function appendInboxRecord(home: string, agent: string, source: string, timestampMs: number, taskId?: string): void {
  const file = join(home, 'pi-hc', 'messages', `${Buffer.from(agent).toString('base64url')}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({
    messageId: randomUUID(),
    source,
    target: agent,
    accepted: true,
    timestamp: new Date(timestampMs).toISOString(),
    delivered: true,
    queued: false,
    state: 'delivered',
    core: { observed: true, turn: 0, status: null, started: null },
    journaled: true,
    direction: 'inbox',
    text: 'report',
    readAt: null,
    ackAt: null,
    ...(taskId ? { taskId } : {}),
  })}\n`);
}

async function setup(cleanup: CleanupContext, history: HistoryEntry[]) {
  const home = cleanup.tempDir('parent-notices');
  cleanup.env().set('PI_CODING_AGENT_DIR', home.path);
  const timers = manualTimers(1_000_000);
  let terminals: TerminalInfo[] = [];
  const watch = fakeWatch({ terminals: () => terminals, connected: true });
  const pi = fakePi();
  const accounted: Array<{ terminal: TerminalInfo; taskId: string | null }> = [];
  const runtime = registerParentNotices(pi as never, {
    client: fakeCore({ watchChildren: () => watch }),
    env: { socketPath: '/tmp/hc.sock', terminalId: 't1' },
    readHistory: () => history,
    accountUsage: (terminal, meta) => { accounted.push({ terminal, taskId: meta.taskId }); },
    now: timers.now,
    timers,
  });
  await fire(pi, 'session_start', {});
  await Promise.resolve();
  return {
    home,
    timers,
    pi,
    runtime,
    watch,
    accounted,
    sent: () => pi.sent as unknown as SentNotice[],
    set: (next: TerminalInfo[]) => {
      terminals = next;
      watch.notify();
    },
  };
}

test('stall threshold scales with thinking level and honours tool-active and explicit overrides', () => {
  assert.equal(stallThresholdMs(null), 60_000);
  assert.equal(stallThresholdMs('low'), 60_000);
  assert.equal(stallThresholdMs('medium'), 120_000);
  assert.equal(stallThresholdMs('high'), 300_000);
  assert.equal(stallThresholdMs('xhigh'), 600_000);
  assert.equal(stallThresholdMs('max'), 600_000);
  assert.equal(stallThresholdMs('high', 5_000), 5_000);
  assert.equal(stallThresholdMs('low', undefined, true), 240_000, 'tool-active floor is 4 minutes');
  assert.equal(stallThresholdMs('high', undefined, true), 300_000, 'thinking-scaled base can exceed the tool floor');
  assert.equal(stallThresholdMs('low', undefined, true, 10_000), 60_000, 'tool override still respects the base threshold');
  assert.equal(stallThresholdMs(null, 5_000, true, 12_000), 12_000);
});

test('silent_done is batched, carries task identity and progress, and accounts child usage', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-aaa')]);
  const start = seen.timers.now();
  seen.set([child({ id: 't2', status: 'working', statusMs: start, turn: 0 })]);
  seen.timers.advance(1_000);
  seen.set([child({ id: 't2', status: 'done', statusMs: seen.timers.now(), turn: 1 })]);
  assert.equal(seen.sent().length, 0, 'silent_done waits for the debounce window');

  seen.timers.advance(300);
  const messages = seen.sent();
  assert.equal(messages.length, 1);
  const msg = messages[0]!;
  assert.equal(msg.msg.customType, 'pi-hc-notice');
  assert.equal(msg.msg.display, true);
  assert.deepEqual(msg.opts, { triggerTurn: true, deliverAs: 'followUp' });
  const content = String(msg.msg.content);
  assert.match(content, /^\[Automatic notice from the pi-hc extension\]/);
  assert.match(content, /\[silent_done\] t2 \(worker\) \[task task-aaa\] finished its run without reporting/);
  assert.match(content, /\[pi-hc progress\] 1\/1 child settled \(0 working, 0 blocked\)/);

  const details = msg.msg.details!;
  const notices = details.notices as Array<{ kind: string; identity: Record<string, unknown> }>;
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.kind, 'silent_done');
  assert.deepEqual(notices[0]!.identity, {
    taskId: 'task-aaa',
    paneId: 't2',
    name: 'worker',
    sessionId: 'sess-t2',
    sessionFile: '/sessions/t2.jsonl',
  });
  assert.equal((details.progress as { total: number }).total, 1);

  assert.equal(seen.accounted.length, 1, 'settled child usage is mirrored once');
  assert.equal(seen.accounted[0]!.taskId, 'task-aaa');
  assert.equal(seen.accounted[0]!.terminal.id, 't2');
  seen.runtime.dispose();
}));

test('a report to the parent suppresses silent_done for that run but still accounts usage', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-aaa')]);
  const start = seen.timers.now();
  seen.set([child({ id: 't2', status: 'working', statusMs: start })]);
  seen.timers.advance(100);
  appendInboxRecord(seen.home.path, 't1', 't2', seen.timers.now(), 'task-aaa');
  seen.timers.advance(100);
  seen.set([child({ id: 't2', status: 'done', statusMs: seen.timers.now(), turn: 1 })]);
  seen.timers.advance(1_000);
  assert.equal(seen.sent().length, 0, 'the child already reported');
  assert.equal(seen.accounted.length, 1);

  // A report from before the run does not count: the next run still sends silent_done.
  const next = await setup(cleanup, [historyRow('t3', 'task-old')]);
  const before = next.timers.now();
  appendInboxRecord(next.home.path, 't1', 't3', before - 10_000);
  const runStart = next.timers.now();
  next.set([child({ id: 't3', status: 'working', statusMs: runStart })]);
  next.timers.advance(100);
  next.set([child({ id: 't3', status: 'done', statusMs: next.timers.now() })]);
  next.timers.advance(300);
  assert.equal(next.sent().length, 1);
  assert.match(String(next.sent()[0]!.msg.content), /\[silent_done\]/);
  next.runtime.dispose();
  seen.runtime.dispose();
}));

test('silent_done is sent once per child until it reports to its parent again', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-aaa')]);
  const t0 = seen.timers.now();
  seen.set([child({ id: 't2', status: 'working', statusMs: t0 })]);
  seen.timers.advance(100);
  seen.set([child({ id: 't2', status: 'done', statusMs: seen.timers.now() })]);
  seen.timers.advance(300);
  assert.equal(seen.sent().length, 1);

  // Second silent run without an intervening report: suppressed.
  seen.timers.advance(100);
  seen.set([child({ id: 't2', status: 'working', statusMs: seen.timers.now() })]);
  seen.timers.advance(100);
  seen.set([child({ id: 't2', status: 'done', statusMs: seen.timers.now() })]);
  seen.timers.advance(1_000);
  assert.equal(seen.sent().length, 1, 'once until it reports');

  // A report re-arms the notice for a later silent run.
  appendInboxRecord(seen.home.path, 't1', 't2', seen.timers.now(), 'task-aaa');
  seen.timers.advance(1_000);
  seen.set([child({ id: 't2', status: 'working', statusMs: seen.timers.now() })]);
  seen.timers.advance(2_000);
  seen.set([child({ id: 't2', status: 'done', statusMs: seen.timers.now() })]);
  seen.timers.advance(300);
  assert.equal(seen.sent().length, 2);
  seen.runtime.dispose();
}));

test('error, blocked dialog and aborted notices are urgent, deduped and carry identity', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [
    historyRow('t2', 'task-err'),
    historyRow('t3', 'task-block'),
    historyRow('t4', 'task-abort'),
  ]);
  const t0 = seen.timers.now();
  seen.set([
    child({ id: 't2', status: 'working', statusMs: t0 }),
    child({ id: 't3', status: 'working', statusMs: t0 }),
    child({ id: 't4', status: 'working', statusMs: t0 }),
  ]);
  seen.timers.advance(100);

  seen.set([
    child({ id: 't2', status: 'error', statusMsg: 'provider exploded', statusMs: seen.timers.now() }),
    child({ id: 't3', status: 'blocked', statusKind: 'confirm', statusMsg: 'Allow tool?\ndetail line', statusMs: seen.timers.now() }),
    child({ id: 't4', status: 'idle', statusMs: seen.timers.now() }),
  ]);
  const messages = seen.sent();
  assert.equal(messages.length, 3, 'urgent notices bypass the debounce');
  assert.match(String(messages[0]!.msg.content), /t2 \(worker\) \[task task-err\] stopped with an error[\s\S]*provider exploded/);
  assert.match(String(messages[0]!.msg.content), /\[pi-hc progress\] 1\/3 children settled \(0 working, 1 blocked, 1 idle\)/, 'urgent progress reflects every settled transition in the snapshot');
  assert.match(String(messages[1]!.msg.content), /t3 \(worker\) \[task task-block\] is blocked on a confirm dialog: Allow tool\?/);
  assert.match(String(messages[2]!.msg.content), /t4 \(worker\) \[task task-abort\] was aborted/);
  const blocked = messages[1]!.msg.details!.notices as Array<Record<string, unknown>>;
  assert.equal(blocked[0]!.dialogKind, 'confirm');
  assert.equal(blocked[0]!.dialogTitle, 'Allow tool?');
  assert.equal(seen.accounted.length, 2, 'error and aborted runs account settled usage; blocked does not');
  assert.deepEqual(new Set(seen.accounted.map((item) => item.taskId)), new Set(['task-err', 'task-abort']));

  // Dedupe: repeating the same status observation never double-notifies.
  seen.set([
    child({ id: 't2', status: 'error', statusMsg: 'provider exploded', statusMs: seen.timers.now() - 1_000 }),
    child({ id: 't3', status: 'blocked', statusKind: 'confirm', statusMsg: 'Allow tool?\ndetail line', statusMs: seen.timers.now() - 1_000 }),
    child({ id: 't4', status: 'idle', statusMs: seen.timers.now() - 1_000 }),
  ]);
  seen.timers.advance(1_000);
  assert.equal(seen.sent().length, 3);
  seen.runtime.dispose();
}));

test('busy parent is never interrupted; notices flush together on agent_settled', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-silent'), historyRow('t3', 'task-error')]);
  const t0 = seen.timers.now();
  seen.set([
    child({ id: 't2', status: 'working', statusMs: t0 }),
    child({ id: 't3', status: 'working', statusMs: t0 }),
  ]);
  seen.timers.advance(100);
  await fire(seen.pi, 'agent_start', {});
  seen.set([
    child({ id: 't2', status: 'done', statusMs: seen.timers.now() }),
    child({ id: 't3', status: 'error', statusMsg: 'boom', statusMs: seen.timers.now() }),
  ]);
  seen.timers.advance(10_000);
  assert.equal(seen.sent().length, 0, 'nothing is injected while the parent agent is busy');
  await fire(seen.pi, 'agent_settled', { aborted: false });
  assert.equal(seen.sent().length, 1, 'both notices are delivered in one wake on settle');
  const kinds = (seen.sent()[0]!.msg.details!.notices as Array<{ kind: string }>).map((notice) => notice.kind).sort();
  assert.deepEqual(kinds, ['error', 'silent_done']);
  assert.match(String(seen.sent()[0]!.msg.content), /\[pi-hc progress\] 2\/2 children settled/);

  // Once idle again, urgent notices are immediate.
  seen.timers.advance(10);
  seen.set([
    child({ id: 't2', status: 'done', statusMs: seen.timers.now() - 2_000 }),
    child({ id: 't3', status: 'working', statusMs: seen.timers.now() }),
  ]);
  seen.timers.advance(10);
  seen.set([
    child({ id: 't3', status: 'error', statusMsg: 'boom again', statusMs: seen.timers.now() }),
  ]);
  assert.equal(seen.sent().length, 2);
  seen.runtime.dispose();
}));

test('stalled reminder fires once per quiet working stretch and re-arms on activity', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-stall', 'high')]);
  const t0 = seen.timers.now();
  seen.set([child({ id: 't2', status: 'working', statusMs: t0, labels: {
    [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
    [SESSION_FILE_LABEL_KEY]: '/sessions/t2.jsonl',
    [SESSION_ID_LABEL_KEY]: 'sess-t2',
    'pihc.activity': 'reading file',
  } })]);
  seen.timers.advance(299_999);
  assert.equal(seen.sent().length, 0);
  seen.timers.advance(1);
  assert.equal(seen.sent().length, 1, 'stalled notice fires at the thinking-scaled threshold (high = 5m)');
  const msg = seen.sent()[0]!;
  assert.match(String(msg.msg.content), /t2 \(worker\) \[task task-stall\] has been working for 5m00s/);
  assert.match(String(msg.msg.content), /threshold 5m00s, thinking high/);
  const notice = (msg.msg.details!.notices as Array<Record<string, unknown>>)[0]!;
  assert.equal(notice.kind, 'stalled');
  assert.equal(notice.elapsedMs, 300_000);
  assert.equal(notice.thresholdMs, 300_000);
  assert.equal(notice.thinking, 'high');

  seen.timers.advance(5_000);
  assert.equal(seen.sent().length, 1, 'stalled is one-shot per working stretch');

  // Activity label change resets the quiet timer and re-arms the reminder.
  seen.set([child({ id: 't2', status: 'working', statusMs: t0, labels: {
    [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
    [SESSION_FILE_LABEL_KEY]: '/sessions/t2.jsonl',
    [SESSION_ID_LABEL_KEY]: 'sess-t2',
    'pihc.activity': 'running tests',
  } })]);
  seen.timers.advance(300_000);
  assert.equal(seen.sent().length, 2, 'a new quiet stretch sends another stalled reminder');
  seen.runtime.dispose();
}));

test('tool-active children get the longer stall floor and reset when the tool finishes', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-tool', 'low')]);
  const labels = (toolActive: boolean) => ({
    [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
    [SESSION_FILE_LABEL_KEY]: '/sessions/t2.jsonl',
    [SESSION_ID_LABEL_KEY]: 'sess-t2',
    'pihc.activity': 'running tests',
    ...(toolActive ? { 'pihc.tool-active': '1' } : {}),
  });
  const t0 = seen.timers.now();
  seen.set([child({ id: 't2', status: 'working', statusMs: t0, labels: labels(true) })]);
  seen.timers.advance(239_999);
  assert.equal(seen.sent().length, 0, 'a running tool call gets 4m instead of 60s');
  seen.timers.advance(1);
  assert.equal(seen.sent().length, 1);
  const msg = seen.sent()[0]!;
  assert.match(String(msg.msg.content), /has had a tool call running for 4m00s/);
  const notice = (msg.msg.details!.notices as Array<Record<string, unknown>>)[0]!;
  assert.equal(notice.toolActive, true);
  assert.equal(notice.elapsedMs, 240_000);
  assert.equal(notice.thresholdMs, 240_000);

  // Tool ends: tool-active label clears, progress resets, base `low` threshold (60s) applies.
  seen.set([child({ id: 't2', status: 'working', statusMs: t0, labels: labels(false) })]);
  seen.timers.advance(59_999);
  assert.equal(seen.sent().length, 1);
  seen.timers.advance(1);
  assert.equal(seen.sent().length, 2);
  const second = seen.sent()[1]!;
  assert.match(String(second.msg.content), /has been working for 1m00s/);
  assert.equal((second.msg.details!.notices as Array<Record<string, unknown>>)[0]!.toolActive, undefined);
  seen.runtime.dispose();
}));

test('a reconnect runs one recovery pass: reconstructs missed notices and accounts usage', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [
    historyRow('t5', 'task-recovered-done'),
    historyRow('t6', 'task-recovered-report'),
    historyRow('t7', 'task-recovered-error'),
  ]);
  seen.timers.advance(1_000);
  const gapStart = seen.timers.now();
  seen.watch.setConnected(false);
  seen.watch.notify();
  seen.timers.advance(500);
  // Child t6 reported while the parent watch was down; t5 finished silently; t7 errored.
  appendInboxRecord(seen.home.path, 't1', 't6', seen.timers.now(), 'task-recovered-report');
  seen.set([
    child({ id: 't5', status: 'done', createdMs: gapStart + 100, statusMs: seen.timers.now() }),
    child({ id: 't6', status: 'done', createdMs: gapStart + 100, statusMs: seen.timers.now() }),
    child({ id: 't7', status: 'error', statusMsg: 'crashed during gap', createdMs: gapStart + 100, statusMs: seen.timers.now() }),
  ]);
  seen.timers.advance(500);
  assert.equal(seen.sent().length, 0, 'nothing is emitted while disconnected');
  seen.watch.setConnected(true);
  seen.watch.notify();
  // The t7 error is urgent and delivered immediately together with the pending silent_done for t5;
  // t6 reported during the outage so it produces no silent_done.
  assert.equal(seen.sent().length, 1);
  const content = String(seen.sent()[0]!.msg.content);
  assert.match(content, /t7 \(worker\) \[task task-recovered-error\] stopped with an error[\s\S]*crashed during gap/);
  assert.match(content, /\[silent_done\] t5 \(worker\) \[task task-recovered-done\]/);
  assert.doesNotMatch(content, /task-recovered-report/);
  assert.match(content, /\[pi-hc progress\] 3\/3 children settled \(0 working, 0 blocked\)/);
  const kinds = (seen.sent()[0]!.msg.details!.notices as Array<{ kind: string }>).map((item) => item.kind).sort();
  assert.deepEqual(kinds, ['error', 'silent_done']);
  seen.timers.advance(1_000);
  assert.equal(seen.sent().length, 1, 'the recovery pass runs once, not on every later tick');
  assert.deepEqual(
    seen.accounted.map((item) => item.taskId).sort(),
    ['task-recovered-done', 'task-recovered-error', 'task-recovered-report'],
    'usage accounting is reconciled for every child settled during the outage',
  );
  seen.runtime.dispose();
}));

test('session shutdown clears pending notices, busy state and watch listeners; startup reconciles settled usage', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-life'), historyRow('t3', 'task-startup')]);
  const t0 = seen.timers.now();
  seen.set([child({ id: 't2', status: 'working', statusMs: t0 })]);
  seen.timers.advance(100);
  seen.set([child({ id: 't2', status: 'done', statusMs: seen.timers.now() })]);
  assert.equal(seen.sent().length, 0);
  await fire(seen.pi, 'agent_start', {});
  await fire(seen.pi, 'session_shutdown');
  seen.timers.advance(5_000);
  assert.equal(seen.sent().length, 0, 'pending notices are dropped on shutdown, not delivered into the next session');
  assert.equal(seen.watch.listenerCount(), 0, 'watch listener detached on shutdown');

  const fresh = fakePi();
  let terminals: TerminalInfo[] = [];
  const watch2 = fakeWatch({ terminals: () => terminals, connected: true });
  const accounted: Array<{ terminal: TerminalInfo; taskId: string | null }> = [];
  const runtime2 = registerParentNotices(fresh as never, {
    client: fakeCore({ watchChildren: () => watch2 }),
    env: { socketPath: '/tmp/hc.sock', terminalId: 't1' },
    readHistory: () => [historyRow('t3', 'task-startup')],
    accountUsage: (terminal, meta) => { accounted.push({ terminal, taskId: meta.taskId }); },
    now: seen.timers.now,
    timers: seen.timers,
  });
  // An already-settled child in the first snapshot: no notice, but usage reconciliation runs.
  terminals = [child({ id: 't3', status: 'done', statusMs: seen.timers.now() - 10_000 })];
  await fire(fresh, 'session_start', {});
  await Promise.resolve();
  seen.timers.advance(1_000);
  assert.equal(fresh.sent.length, 0, 'startup baseline never replays old completions');
  assert.deepEqual(accounted.map((item) => item.taskId), ['task-startup']);

  // parentBusy was reset by shutdown/session_start, and a new run emits notices normally.
  terminals = [child({ id: 't3', status: 'working', statusMs: seen.timers.now() })];
  watch2.notify();
  seen.timers.advance(10);
  terminals = [child({ id: 't3', status: 'error', statusMsg: 'late failure', statusMs: seen.timers.now() })];
  watch2.notify();
  assert.equal(fresh.sent.length, 1, 'the fresh session is not stuck busy');
  assert.equal(watch2.listenerCount(), 1);
  runtime2.dispose();
  seen.runtime.dispose();
}));

test('delivered notice keys persist across parent restarts so baseline recovery does not duplicate them', withCleanup(async (cleanup) => {
  const seen = await setup(cleanup, [historyRow('t2', 'task-dup')]);
  const t0 = seen.timers.now();
  seen.set([child({ id: 't2', status: 'working', statusMs: t0 })]);
  seen.timers.advance(100);
  const errorStatusMs = seen.timers.now();
  seen.set([child({ id: 't2', status: 'error', statusMsg: 'once', statusMs: errorStatusMs })]);
  assert.equal(seen.sent().length, 1);
  seen.runtime.dispose();

  // Parent process restart in the same agent root: the same core status is visible at baseline.
  const terminals: TerminalInfo[] = [child({ id: 't2', status: 'error', statusMsg: 'once', statusMs: errorStatusMs })];
  const timers2 = manualTimers(seen.timers.now());
  const watch2 = fakeWatch({ terminals: () => terminals, connected: true });
  const pi2 = fakePi();
  const runtime2 = registerParentNotices(pi2 as never, {
    client: fakeCore({ watchChildren: () => watch2 }),
    env: { socketPath: '/tmp/hc.sock', terminalId: 't1' },
    readHistory: () => [historyRow('t2', 'task-dup')],
    now: timers2.now,
    timers: timers2,
  });
  await fire(pi2, 'session_start', {});
  await Promise.resolve();
  timers2.advance(1_000);
  assert.equal(pi2.sent.length, 0, 'persisted key suppresses the duplicate baseline notice');
  runtime2.dispose();
}));
