import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { queryTaskHistory } from '../src/task-history.ts';
import { branchReports, registerChildReports } from '../src/child-reports.ts';
import { agentLabels, piLaunchLabels } from '../src/family-core.ts';
import { fakePi, fire, manualTimers, terminalInfo, withCleanup } from './test-utils.ts';

function setup(manager?: SessionManager) {
  const pi = fakePi();
  const timers = manualTimers();
  if (manager) pi.appendEntry = (type, data) => { manager.appendCustomEntry(type, data); };
  const terminals = new Map(['t1', 't2', 't3', 't4', 't5'].map(id => [id, terminalInfo({
    id, parent: id === 't4' ? 'other' : 't0',
    labels: id === 't5' ? {} : { ...agentLabels(false),
      ...(id === 't3' ? {} : piLaunchLabels(id === 't2' ? 'task-b' : 'task-a', 'p/m', 'high')),
      'pihc.task': 'same title' },
  })]));
  const client = { getTerminal: async (id: string) => terminals.get(id) ?? null };
  registerChildReports(pi as never, { client, timers, env: { terminalId: 't0', socketPath: '/fake' } });
  const ctx = { sessionManager: manager ?? { getSessionId: () => 'parent' }, isIdle: () => false, hasPendingMessages: () => false };
  const input = (text: string, options = {}) => pi.listeners.get('input')![0]!({ source: 'interactive', text, ...options }, ctx);
  const send = (id: string, text: string) => input(`<hc from="${id} worker">${text}</hc>`);
  const boundary = async (pendingMessages: unknown[] = [], outcome = 'completed', event = 'turn_end') =>
    await pi.listeners.get(event)![0]!({ outcome, entries: [{ type: 'custom', customType: 'other' }], context: { pendingMessages } }, ctx) as
      { entries: Array<{ type: string; customType: string; content: string; details: unknown }>; continue: boolean } | undefined;
  return { pi, timers, input, send, ctx, client, boundary };
}

test('one turn_end message groups a compaction backlog by task without dropping reports', async () => {
  const { pi, timers, input, send, boundary } = setup();
  for (let i = 0; i < 14; i++) {
    assert.deepEqual(await send(i % 2 ? 't2' : 't1', `report ${i}.`), { action: 'handled' });
  }
  assert.deepEqual(await input('<hc from="t3">legacy\nbody</hc>'), { action: 'handled' });
  timers.advance(5000);
  assert.equal(pi.sent.length, 0);
  const result = await boundary();
  assert.equal(result?.continue, true);
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0]?.customType, 'other');
  const batch = result.entries[1]!;
  assert.equal(batch.type, 'custom_message');
  assert.equal(batch.customType, 'pi-hc-reports');
  assert.deepEqual(batch.details, { messages: 15, tasks: 3,
    reportIds: pi.entries.map(([, data]) => (data as { id: string }).id) });
  assert.match(batch.content, /same title · t1\nreport 0\..*report 12\..*same title · t2\nreport 1\..*report 13\..*same title · t3\nlegacy\nbody/s);
  assert.doesNotMatch(batch.content, /Treat as|task-a|task-b|\[t1\]/);
  assert.equal(batch.content.match(/report \d+\./g)?.length, 14);
  assert.equal(await boundary(), undefined);
  assert.equal(await boundary([], 'completed', 'agent_before_settle'), undefined);
});

test('disk resume replays only uncommitted reports, even after compaction or a lost boundary proposal', withCleanup(async cleanup => {
  const dir = cleanup.tempDir('report-session').path;
  const original = SessionManager.create(dir, dir);
  original.appendMessage({ role: 'user', content: 'work', timestamp: Date.now() });
  const path = original.getSessionFile()!;
  const first = setup(original);
  await first.send('t1', 'saved before crash');
  await first.send('t2', 'second task');
  await first.boundary(); // Host exits before appending the proposed batch.
  assert.equal(original.buildSessionProjection().messages.some(m => m.role === 'custom'), false);
  original.appendCompaction('summary', null, 3000);
  const manager = SessionManager.open(path);
  const resumed = setup(manager);
  await fire(resumed.pi, 'session_start', { reason: 'resume' }, resumed.ctx);
  resumed.timers.advance(1000);
  assert.equal(resumed.pi.sent.length, 0);
  assert.equal(await resumed.boundary(), undefined, 'opening a session does not trigger work');
  await fire(resumed.pi, 'agent_start');
  const delivered = (await resumed.boundary())!.entries[1]!;
  assert.match(delivered.content, /saved before crash.*second task/s);
  manager.appendCustomMessageEntry(delivered.customType, delivered.content, true, delivered.details);
  await resumed.send('t1', 'new pending report');
  const again = SessionManager.open(path);
  const last = setup(again);
  await fire(last.pi, 'session_start', { reason: 'resume' }, last.ctx);
  await fire(last.pi, 'agent_start');
  const single = (await last.boundary())!.entries[1]!;
  assert.match(single.content, /new pending report/);
  assert.doesNotMatch(single.content, /saved before crash|second task/);
  assert.equal(branchReports(again.getBranch(), 'another-parent').length, 0);
  const reports = queryTaskHistory({ reports: true, taskId: 'task-a', limit: 1 },
    again.getSessionId(), () => assert.fail('must not load task history'), () => again.getBranch());
  assert.equal(reports.view, 'reports');
  assert.deepEqual(reports.reports.map(r => [r.text, r.committed]), [['new pending report', false]]);
  assert.equal(reports.nextOffset, 1);
  const older = queryTaskHistory({ reports: true, taskId: 'task-a', limit: 1, offset: 1 },
    again.getSessionId(), () => [], () => again.getBranch());
  assert.equal(older.view, 'reports');
  assert.deepEqual(older.reports.map(r => [r.text, r.committed]), [['saved before crash', true]]);
}));

test('failed session write leaves the original PTY input to Pi', async () => {
  const { pi, send, boundary } = setup();
  pi.appendEntry = () => { throw new Error('disk full'); };
  assert.equal(await send('t1', 'keep me'), undefined);
  assert.equal(await boundary(), undefined);
});

test('human inputs stay separate and take priority over pending reports', async () => {
  const { input, send, boundary, client } = setup();
  const envelope = '<hc from="t1">hello</hc>';
  for (const text of ['keep going', `explain ${envelope}`, `${envelope} please`, envelope + envelope, '<hc from="t1"></hc>']) {
    assert.equal(await input(text), undefined);
  }
  assert.equal(await input(envelope, { images: [{}] }), undefined);
  assert.equal(await input(envelope, { source: 'rpc' }), undefined);
  assert.equal(await input(envelope, { source: 'extension' }), undefined);
  for (const id of ['t4', 't5', 't99']) assert.equal(await send(id, 'not a direct child'), undefined);
  await send('t1', 'result');
  assert.equal(await input('new human request', { streamingBehavior: 'steer' }), undefined);
  assert.equal(await boundary([{ role: 'user' }]), undefined);
  const result = await boundary();
  assert.match(result!.entries[1]!.content, /result/);
  assert.doesNotMatch(result!.entries[1]!.content, /new human request|hello|not a direct child/);
  client.getTerminal = async () => { throw new Error('offline'); };
  assert.equal(await input(envelope), undefined);
  assert.equal(await boundary(), undefined);
});

test('concurrent terminal lookups preserve arrival order and cannot cross a session change', async () => {
  const { pi, send, boundary, client } = setup();
  const lookup = client.getTerminal;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  client.getTerminal = async id => {
    client.getTerminal = lookup;
    await gate;
    return lookup(id);
  };
  const first = send('t1', 'first');
  await send('t1', 'second');
  release();
  await first;
  assert.match((await boundary())!.entries[1]!.content, /first.*second/s);
  const stale = send('t2', 'old session');
  await fire(pi, 'session_start', {}, { sessionManager: { getSessionId: () => 'new', getBranch: () => [] } });
  assert.equal(await stale, undefined);
  assert.equal(await boundary(), undefined);
});

test('idle burst wakes once, late arrivals join the next boundary and queued user work wins', async () => {
  const { pi, timers, send, ctx, boundary } = setup();
  ctx.isIdle = () => true;
  await send('t1', 'first');
  timers.advance(150);
  await send('t2', 'second');
  timers.advance(50);
  assert.equal(pi.sent.length, 1);
  assert.deepEqual(pi.sent[0]?.opts, { triggerTurn: true, deliverAs: 'followUp' });
  assert.match(String(pi.sent[0]?.msg.content), /first.*second/s);
  await send('t1', 'third');
  timers.advance(500);
  assert.equal(pi.sent.length, 1);
  await fire(pi, 'agent_start');
  assert.match((await boundary())!.entries[1]!.content, /third/);
  ctx.hasPendingMessages = () => true;
  await send('t1', 'fourth');
  timers.advance(500);
  assert.equal(pi.sent.length, 1);
  assert.match((await boundary([], 'completed', 'agent_before_settle'))!.entries[1]!.content, /fourth/);
});

test('abort holds reports until the next run and session changes clear queued work', async () => {
  const { pi, timers, send, ctx, boundary } = setup();
  ctx.isIdle = () => true;
  await send('t1', 'hold');
  assert.equal(await boundary([], 'aborted'), undefined);
  await fire(pi, 'agent_settled', { aborted: true }, ctx);
  timers.advance(500);
  assert.equal(pi.sent.length, 0);
  await fire(pi, 'agent_start');
  assert.match((await boundary())!.entries[1]!.content, /hold/);
  await send('t1', 'old session');
  await fire(pi, 'session_shutdown');
  timers.advance(500);
  assert.equal(pi.sent.length, 0);
  assert.equal(await boundary(), undefined);
});
