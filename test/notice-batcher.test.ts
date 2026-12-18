/** Notice batcher: coalescing, debounce + max wait, dedupe, urgent bypass, busy gating, n/m progress. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createNoticeBatcher,
  formatNoticeEntry,
  formatNoticeProgress,
  isUrgentNotice,
  MAX_NOTICES_PER_MESSAGE,
  type NoticeBatchPayload,
  type NoticeEntry,
  type NoticeProgress,
} from '../src/notice-batcher.ts';
import { manualTimers } from './test-utils.ts';

function entry(over: Partial<NoticeEntry> = {}): NoticeEntry {
  return {
    key: 'silent_done:t2:1',
    kind: 'silent_done',
    paneId: 't2',
    name: 'worker',
    taskId: 'task-1',
    sessionId: 'sess-1',
    sessionFile: '/sessions/child.jsonl',
    ...over,
  };
}

function progress(over: Partial<NoticeProgress> = {}): NoticeProgress {
  return {
    settled: 1,
    total: 3,
    working: 1,
    blocked: 1,
    idle: 0,
    children: [
      { address: 't2', taskId: 'task-1', status: 'done', state: 'live', settled: true },
      { address: 't3', taskId: 'task-2', status: 'working', state: 'live', settled: false },
      { address: 't4', taskId: 'task-3', status: 'blocked', state: 'live', settled: false },
    ],
    ...over,
  };
}

function harness(over: { busy?: boolean; debounceMs?: number; maxWaitMs?: number; maxNotices?: number } = {}) {
  const timers = manualTimers(50_000);
  let busy = over.busy ?? false;
  const sent: NoticeBatchPayload[] = [];
  const batcher = createNoticeBatcher({
    send: (payload) => { sent.push(payload); },
    busy: () => busy,
    progress: () => progress(),
    timers,
    now: timers.now,
    debounceMs: over.debounceMs ?? 300,
    maxWaitMs: over.maxWaitMs ?? 1_000,
    ...(over.maxNotices !== undefined ? { maxNotices: over.maxNotices } : {}),
  });
  return {
    batcher,
    timers,
    sent,
    setBusy: (value: boolean) => { busy = value; },
  };
}

test('formatNoticeEntry and progress carry task identity and n/m counts', () => {
  assert.match(formatNoticeEntry(entry({ kind: 'error', key: 'e', error: 'boom' })), /^t2 \(worker\) \[task task-1\] stopped with an error[\s\S]*boom$/);
  assert.match(formatNoticeEntry(entry({ kind: 'blocked', key: 'b', dialogKind: 'confirm', dialogTitle: 'Allow tool?' })), /\[task task-1\] is blocked on a confirm dialog: Allow tool\?/);
  assert.match(formatNoticeEntry(entry({ kind: 'aborted', key: 'a' })), /\[task task-1\] was aborted/);
  assert.match(formatNoticeEntry(entry()), /^\[silent_done\] t2 \(worker\) \[task task-1\] finished its run/);
  assert.match(
    formatNoticeEntry(entry({ kind: 'stalled', key: 's', elapsedMs: 300_000, thresholdMs: 300_000, thinking: 'high' })),
    /has been working for 5m00s .*threshold 5m00s, thinking high/,
  );
  assert.equal(formatNoticeProgress(progress()), '[pi-hc progress] 1/3 children settled (1 working, 1 blocked)');
  assert.equal(formatNoticeProgress(progress({ total: 1, settled: 1, working: 0, blocked: 0 })), '[pi-hc progress] 1/1 child settled (0 working, 0 blocked)');
  assert.equal(formatNoticeProgress(progress({ total: 0, settled: 0, working: 0, blocked: 0 })), null);
  assert.equal(isUrgentNotice('silent_done'), false);
  for (const kind of ['error', 'blocked', 'aborted', 'stalled'] as const) assert.equal(isUrgentNotice(kind), true);
});

test('non-urgent notices coalesce within debounce and dedupe by key', () => {
  const h = harness();
  assert.equal(h.batcher.queue(entry({ key: 's1', paneId: 't2' })), 'queued');
  assert.equal(h.batcher.queue(entry({ key: 's1', paneId: 't2' })), 'duplicate');
  assert.equal(h.batcher.queue(entry({ key: 's2', paneId: 't3', taskId: 'task-2' })), 'queued');
  assert.equal(h.sent.length, 0, 'waits for debounce');
  h.timers.advance(299);
  assert.equal(h.sent.length, 0);
  h.timers.advance(1);
  assert.equal(h.sent.length, 1, 'both notices arrive in one grouped message');
  const payload = h.sent[0]!;
  assert.equal(payload.content.split('\n')[0], '[Automatic notice from the pi-hc extension]');
  assert.equal(payload.details.version, 1);
  assert.equal(payload.details.type, 'pi-hc-notice');
  assert.equal(payload.details.notices.length, 2);
  assert.deepEqual(payload.details.notices.map((notice) => (notice.identity as { taskId: string }).taskId), ['task-1', 'task-2']);
  assert.match(payload.content, /\[task task-1\]/);
  assert.match(payload.content, /\[pi-hc progress\] 1\/3 children settled \(1 working, 1 blocked\)/);
  assert.equal(payload.details.progress?.total, 3);
  assert.equal(new Set(payload.details.notices.map((notice) => notice.noticeId)).size, 2);
});

test('max wait flushes a continuous stream of notices; urgent failures bypass the debounce', () => {
  const h = harness({ debounceMs: 1_000, maxWaitMs: 1_500 });
  h.batcher.queue(entry({ key: 's1' }));
  h.timers.advance(700);
  h.batcher.queue(entry({ key: 's2' }));
  h.timers.advance(799);
  assert.equal(h.sent.length, 0, 'debounce was not reset by the second notice');
  h.timers.advance(1);
  assert.equal(h.sent.length, 1, 'max wait flushes the group at 1500ms');
  assert.equal(h.sent[0]!.details.notices.length, 2);

  const urgent = harness();
  urgent.batcher.queue(entry({ key: 's-pending' }));
  assert.equal(urgent.sent.length, 0);
  assert.equal(urgent.batcher.queue(entry({ key: 'e1', kind: 'error', error: 'boom' })), 'sent');
  assert.equal(urgent.sent.length, 1, 'error is delivered immediately, together with the pending notice');
  assert.deepEqual(urgent.sent[0]!.details.notices.map((notice) => notice.kind), ['silent_done', 'error']);
  urgent.timers.advance(5_000);
  assert.equal(urgent.sent.length, 1, 'pending timers were cleared on flush');
});

test('nothing is sent while the parent is busy; flush waits for agent_settled', () => {
  const h = harness({ busy: true });
  h.batcher.queue(entry({ key: 'e1', kind: 'error', error: 'boom' }));
  h.batcher.queue(entry({ key: 's1' }));
  h.timers.advance(10_000);
  assert.equal(h.sent.length, 0, 'busy parent is not interrupted');
  assert.equal(h.batcher.onParentSettled(), false, 'still busy during agent_before_settle');
  h.setBusy(false);
  assert.equal(h.batcher.onParentSettled(), true);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0]!.details.notices.map((notice) => notice.kind), ['error', 'silent_done']);
  assert.equal(h.batcher.pendingCount(), 0);
});

test('at most maxNotices entries per message with an omitted count', () => {
  const h = harness({ maxNotices: 2 });
  for (let i = 0; i < MAX_NOTICES_PER_MESSAGE; i += 1) {
    h.batcher.queue(entry({ key: `k${i}`, kind: 'error', error: `e${i}` }));
  }
  // Each urgent notice flushed immediately; test truncation with a busy parent instead.
  assert.equal(h.sent.length, MAX_NOTICES_PER_MESSAGE);

  const capped = harness({ maxNotices: 2, busy: true });
  for (let i = 0; i < 5; i += 1) capped.batcher.queue(entry({ key: `c${i}` }));
  capped.setBusy(false);
  capped.batcher.onParentSettled();
  assert.equal(capped.sent.length, 1);
  assert.equal(capped.sent[0]!.details.notices.length, 2);
  assert.equal(capped.sent[0]!.details.omitted, 3);
  assert.match(capped.sent[0]!.content, /\+3 more notices omitted/);
  capped.batcher.onParentSettled();
  assert.equal(capped.sent.length, 2, 'remaining capped notices flush next');
  assert.equal(capped.sent[1]!.details.notices.length, 2);
});

test('persisted seen keys suppress duplicates, delivered keys are reported, and reset drops pending only', () => {
  const timers = manualTimers(50_000);
  let busy = false;
  const sent: NoticeBatchPayload[] = [];
  const delivered: string[][] = [];
  const batcher = createNoticeBatcher({
    send: (payload) => { sent.push(payload); },
    busy: () => busy,
    progress: () => progress(),
    timers,
    now: timers.now,
    seenKeys: ['persisted-error:t2:7'],
    onDelivered: (keys) => { delivered.push([...keys]); },
  });
  assert.equal(batcher.queue(entry({ key: 'persisted-error:t2:7', kind: 'error', error: 'old' })), 'duplicate');
  assert.equal(batcher.queue(entry({ key: 'fresh-error:t2:8', kind: 'error', error: 'new' })), 'sent');
  assert.deepEqual(delivered, [['fresh-error:t2:8']]);

  busy = true;
  batcher.queue(entry({ key: 'pending-1' }));
  assert.equal(batcher.pendingCount(), 1);
  batcher.reset();
  assert.equal(batcher.pendingCount(), 0);
  busy = false;
  assert.equal(batcher.onParentSettled(), false, 'reset pending notices are not delivered later');
  timers.advance(5_000);
  assert.equal(sent.length, 1);
  assert.equal(batcher.queue(entry({ key: 'fresh-error:t2:8', kind: 'error', error: 'new' })), 'duplicate', 'delivered keys stay remembered after reset');
});
