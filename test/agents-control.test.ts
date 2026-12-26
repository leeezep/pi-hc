/** hc_agents tool: global ls, session-preserving renew orchestration, stop/rm and receipts. */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { TerminalInfo } from '../src/core-client.ts';
import { registerAgentsTool } from '../src/agents-tool.ts';
import { agentLabels } from '../src/family-core.ts';
import { deliverAgentMessage, listInbox } from '../src/message-journal.ts';
import { SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';
import { assertStructured, fakeCore, fakePi, terminalInfo, withCleanup } from './test-utils.ts';

function labelCore(terminals: TerminalInfo[]) {
  const records = new Map(terminals.map((t) => [t.id, { ...t, labels: { ...t.labels } }]));
  const labels = new Map([...records].map(([id, t]) => [id, t.labels]));
  const client = fakeCore({
    getTerminal: async (id) => {
      const record = records.get(id);
      return record ? { ...record, labels: { ...(labels.get(id) ?? {}) } } : null;
    },
    listTerminals: async (opts) => {
      const values = [...records.values()].map((record) => ({
        ...record,
        labels: { ...(labels.get(record.id) ?? {}) },
      }));
      if (opts?.labels) {
        return values.filter((record) => Object.entries(opts.labels!).every(([key, value]) => record.labels[key] === value));
      }
      return values.filter((record) => opts?.all || record.state === 'live');
    },
  });
  return { client, records, labels };
}

test('hc_agents ls lists every core terminal with labels and honors include_finished', async () => {
  const calls: Array<{ labels?: Record<string, string>; all?: boolean } | undefined> = [];
  const live = terminalInfo({ id: 't1', status: 'idle', statusApp: 'pi', labels: { role: 'worker' } });
  const done = terminalInfo({ id: 't2', state: 'finished', statusApp: 'pi', exitCode: 0 });
  const client = fakeCore({
    listTerminals: async (opts) => {
      calls.push(opts);
      return opts?.all ? [live, done] : [live];
    },
  });
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't0' },
  });
  const tool = pi.tools.get('hc_agents')!;
  const description = typeof tool.description === 'string' ? tool.description : '';
  assert.match(description, /Sibling workers can coordinate/i);
  assert.match(description, /siblings cannot read each other/i);
  const guidance = tool.promptGuidelines?.join(' ') ?? '';
  assert.match(guidance, /wait instead of polling/);
  assert.match(guidance, /agent reports within user scope/);
  assert.ok(guidance.length < 500);
  const schema = tool.parameters as { properties: Record<string, { description?: string; default?: unknown; minItems?: number }> };
  assert.match(schema.properties.action!.description ?? '', /default list/);
  assert.match(schema.properties.action!.description ?? '', /send -> target \+ message/);
  assert.match(schema.properties.source!.description ?? '', /default auto/);
  assert.equal(schema.properties.limit!.default, 10);
  assert.match(schema.properties.limit!.description ?? '', /1-50, default 10/);
  assert.match(schema.properties.stop_action!.description ?? '', /interrupt \(default\) or kill/);
  assert.equal(schema.properties.include_finished!.default, false);
  assert.equal(schema.properties.targets!.minItems, 1);
  const execute = tool.execute!;
  const all = await execute('tc', { action: 'ls', include_finished: true }, undefined, undefined, {}) as {
    details: { terminals: Array<{ address: string; labels: Record<string, string> }> };
  };
  assert.deepEqual(calls.at(-1), { all: true });
  assert.deepEqual(all.details.terminals.map((terminal) => terminal.address), ['t1', 't2']);
  assert.deepEqual(all.details.terminals[0]!.labels, { role: 'worker' });
  assertStructured(tool, all);
  await execute('tc', { action: 'ls' }, undefined, undefined, {});
  assert.deepEqual(calls.at(-1), {});
});

test('hc_agents renew delegates to session-preserving resume and returns its real send receipt', async () => {
  const self = terminalInfo({ id: 't2', name: 'master', status: 'working', statusApp: 'pi', labels: agentLabels(false) });
  const child = terminalInfo({
    id: 't3', createdMs: 30, parent: 't2', status: 'idle', statusApp: 'pi',
    labels: { ...agentLabels(false), [SESSION_ID_LABEL_KEY]: 'session-old' },
  });
  const h = labelCore([self, child]);
  const pi = fakePi();
  const calls: unknown[] = [];
  registerAgentsTool(pi as never, {
    client: h.client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
    renewChild: async (terminal, task, limits) => {
      calls.push({ terminal: terminal.id, task, limits });
      return {
        content: [{ type: 'text', text: 'resumed through pi --session' }],
        details: {
          paneId: 't9', taskId: 'task-1', sessionRestored: true,
          receipt: {
            messageId: 'm1', source: 't2', target: 't9', accepted: true,
            timestamp: '2026-12-17T00:00:00.000Z', delivered: true, queued: false,
            state: 'delivered', core: { observed: true, turn: 1, status: 'working', started: true },
            journaled: true, journal: { outbox: true, inbox: true },
          },
        },
      };
    },
  });
  const execute = pi.tools.get('hc_agents')!.execute!;
  const result = await execute('tc', {
    action: 'renew', target: 't3', task: 'new task body', maxTurns: 4,
  }, undefined, undefined, {}) as {
    details: { first_message: { sent: boolean; receipt: { messageId: string } }; paneId: string; sessionRestored: boolean };
  };
  assert.deepEqual(calls, [{ terminal: 't3', task: 'new task body', limits: { maxTurns: 4 } }]);
  assert.equal(result.details.first_message.sent, true);
  assert.equal(result.details.first_message.receipt.messageId, 'm1');
  assert.equal(result.details.paneId, 't9');
  assert.equal(result.details.sessionRestored, true);
  assertStructured(pi.tools.get('hc_agents')!, result);

  h.records.set('t3', { ...child, status: 'working' });
  await assert.rejects(
    execute('tc', { action: 'renew', target: 't3', task: 'x' }, undefined, undefined, {}) as Promise<unknown>,
    /is working.*hc_agents action stop/,
  );
  await assert.rejects(
    execute('tc', { action: 'renew', target: 't9', task: 'x' }, undefined, undefined, {}) as Promise<unknown>,
    /not a managed direct child/,
  );
});

test('hc_agents renew fails without /new or a second delivery when resume is unavailable', async () => {
  const self = terminalInfo({ id: 't2', status: 'working', statusApp: 'pi', labels: agentLabels(false) });
  const child = terminalInfo({
    id: 't3', createdMs: 30, parent: 't2', status: 'idle', statusApp: 'pi',
    labels: { ...agentLabels(false), [SESSION_ID_LABEL_KEY]: 'session-old' },
  });
  const h = labelCore([self, child]);
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client: h.client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
  });
  await assert.rejects(
    pi.tools.get('hc_agents')!.execute!('tc', { action: 'renew', target: 't3', task: 'new task' }, undefined, undefined, {}) as Promise<unknown>,
    /session resume is not available/,
  );
});

test('hc_agents stop interrupts/kills a child and rm kills then removes it', async () => {
  const make = (over: Partial<TerminalInfo> = {}) => {
    const self = terminalInfo({ id: 't2', status: 'working', statusApp: 'pi', labels: agentLabels(false) });
    const child = terminalInfo({
      id: 't3', createdMs: 30, parent: 't2', status: 'idle', statusApp: 'pi',
      labels: agentLabels(false),
      ...over,
    });
    const h = labelCore([self, child]);
    const pi = fakePi();
    const calls: string[] = [];
    const client = {
      ...h.client,
      interrupt: async () => 'stopped' as const,
      kill: async (id: string) => {
        calls.push(`kill:${id}`);
        const record = h.records.get(id);
        if (record) h.records.set(id, { ...record, state: 'finished' });
      },
      remove: async (id: string) => { calls.push(`rm:${id}`); h.records.delete(id); },
    };
    registerAgentsTool(pi as never, {
      client,
      env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
    });
    return { pi, calls, records: h.records };
  };

  const guarded = (worker: ReturnType<typeof make>) => worker.pi.tools.get('hc_agents')!.execute!(
    'tc', { action: 'rm', target: 't3', only_if_done: true }, undefined, undefined, {},
  ) as Promise<unknown>;
  for (const worker of [make({ status: 'working' }), make({ status: 'blocked' }),
    make({ status: 'done', labels: { ...agentLabels(false), 'pihc.tool-active': '1' } })]) {
    await assert.rejects(guarded(worker), /not safe to remove/);
    assert.deepEqual(worker.calls, []);
  }
  const parent = make({ status: 'done' });
  parent.records.set('t4', terminalInfo({ id: 't4', parent: 't3' }));
  await assert.rejects(guarded(parent), /not safe to remove/);
  assert.deepEqual(parent.calls, []);
  parent.records.delete('t4');
  await guarded(parent);
  assert.deepEqual(parent.calls, ['kill:t3', 'rm:t3']);

  const first = make();
  const interrupted = await first.pi.tools.get('hc_agents')!.execute!(
    'tc', { action: 'stop', target: 't3' }, undefined, undefined, {},
  ) as { details: { action: string; outcome: string; stopReason: string; cost: { available: boolean } } };
  assert.equal(interrupted.details.action, 'interrupt');
  assert.equal(interrupted.details.outcome, 'stopped');
  assert.equal(interrupted.details.stopReason, 'stopped');
  assert.equal(interrupted.details.cost.available, false);
  assertStructured(first.pi.tools.get('hc_agents')!, interrupted);

  const second = make();
  const removed = await second.pi.tools.get('hc_agents')!.execute!(
    'tc', { action: 'rm', target: 't3' }, undefined, undefined, {},
  ) as { details: { removed: boolean; stopReason: string } };
  assert.equal(removed.details.removed, true);
  assert.equal(removed.details.stopReason, 'removed');
  assertStructured(second.pi.tools.get('hc_agents')!, removed);
  assert.deepEqual(second.calls, ['kill:t3', 'rm:t3']);

  const third = make();
  const killed = await third.pi.tools.get('hc_agents')!.execute!(
    'tc', { action: 'stop', target: 't3', stop_action: 'kill' }, undefined, undefined, {},
  ) as { details: { action: string } };
  assert.equal(killed.details.action, 'kill');
  assertStructured(third.pi.tools.get('hc_agents')!, killed);
  assert.deepEqual(third.calls, ['kill:t3']);
});

test('hc_agents send uses hc terminal.send, tags messages with the sender taskId, and notifies the parent on sibling failure', withCleanup(async (cleanup) => {
  cleanup.env().set('PI_CODING_AGENT_DIR', cleanup.tempDir('agents-send').path);
  const self = terminalInfo({ id: 't2', parent: 't1', status: 'working', statusApp: 'pi', labels: agentLabels(false) });
  const parent = terminalInfo({ id: 't1', status: 'idle', statusApp: 'pi', labels: agentLabels(true) });
  const sibling = terminalInfo({ id: 't4', parent: 't1', state: 'finished', statusApp: 'pi', labels: agentLabels(false) });
  const sent: Array<{ target: string; text: string }> = [];
  let failSibling = false;
  const client = fakeCore({
    getTerminal: async (id) => (id === 't2' ? self : id === 't1' ? parent : id === 't4' ? sibling : null),
    listTerminals: async () => [self, parent, sibling],
    send: async (target, text) => {
      if (failSibling && target === 't4') throw new Error('blocked: waiting for input');
      sent.push({ target, text });
      return { turn: 3, status: 'submitted', started: true };
    },
  });
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
    getOwnTaskId: () => 'task-identity-1',
  });
  const execute = pi.tools.get('hc_agents')!.execute!;
  const delivered = await execute('tc', { action: 'send', message: 'to parent' }, undefined, undefined, {}) as {
    details: { target: string; sent: boolean; receipt: { messageId: string; taskId?: string; core: { turn: number } } };
  };
  assert.equal(delivered.details.target, 't1');
  assert.equal(delivered.details.sent, true);
  assert.equal(delivered.details.receipt.core.turn, 3);
  assert.equal(delivered.details.receipt.taskId, 'task-identity-1', 'receipt carries the sender task identity');
  assertStructured(pi.tools.get('hc_agents')!, delivered);
  assert.equal(sent[0]!.text, 'to parent', 'raw text goes through core; core adds <hc from>');
  const inboxRecord = listInbox('t1')[0]!;
  assert.equal(inboxRecord.text, 'to parent');
  assert.equal(inboxRecord.taskId, 'task-identity-1', 'journal inbox record carries the sender identity');

  failSibling = true;
  await assert.rejects(
    execute('tc', { action: 'send', target: 't4', message: 'hello sibling' }, undefined, undefined, {}) as Promise<unknown>,
    /could not send message: blocked: waiting for input Your parent has been told/,
  );
  assert.equal(sent.at(-1)!.target, 't1');
  assert.match(sent.at(-1)!.text, /Automatic notice/);
  await assert.rejects(execute('tc', { action: 'send', message: '' }, undefined, undefined, {}) as Promise<unknown>, /message/i);
}));

test('send coalesces concurrent and recent duplicates without hiding failed retries or deliberate repeats', withCleanup(async cleanup => {
  cleanup.env().set('PI_CODING_AGENT_DIR', cleanup.tempDir('send-dedup').path);
  const { client } = labelCore([
    terminalInfo({ id: 'p', labels: agentLabels(true) }),
    ...['a', 'b'].map(id => terminalInfo({ id, parent: 'p', labels: agentLabels(false) })),
  ]);
  let attempts = 0;
  let session = 'first';
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    env: { terminalId: 'p', socketPath: '/sock' }, getSessionId: () => session,
    client: { ...client, send: async () => {
      if (++attempts === 1) throw new Error('offline');
    } },
  });
  const tool = pi.tools.get('hc_agents')!;
  const send = async (target = 'a', force = false, message = 'check build') => {
    const result = await tool.execute!('tc', { action: 'send', target, message, force }, undefined, undefined, {}) as {
      details: { sent: boolean; duplicate?: boolean; receipt: { messageId: string } };
    };
    assertStructured(tool, result);
    return result.details;
  };
  await assert.rejects(send(), /offline/);
  const pair = await Promise.all([send(), send()]);
  assert.equal(pair.filter(r => r.sent).length, 1);
  assert.equal(pair.filter(r => r.duplicate).length, 1);
  assert.equal(pair[0].receipt.messageId, pair[1].receipt.messageId);
  assert.equal((await send()).sent, false);
  assert.equal(listInbox('a').length, 1);
  assert.equal(attempts, 2);
  assert.equal((await send('b')).sent, true);
  assert.equal((await send('a', true)).sent, true);
  assert.equal((await send('a', false, 'check build again')).sent, true);
  session = 'second';
  assert.equal((await send()).sent, true);
  assert.equal(attempts, 6);
  const later = Date.now() + 30_001;
  const clock = mock.method(Date, 'now', () => later);
  try {
    assert.equal((await send()).sent, true, 'expired receipt must not prevent a new delivery');
  } finally {
    clock.mock.restore();
  }
}));

test('hc_agents inbox, ack and stats return structured content matching outputSchema', withCleanup(async (cleanup) => {
  cleanup.env().set('PI_CODING_AGENT_DIR', cleanup.tempDir('agents-structured').path);

  const self = terminalInfo({ id: 't2', parent: 't1', status: 'working', statusApp: 'pi', labels: agentLabels(false) });
  const parent = terminalInfo({ id: 't1', status: 'idle', statusApp: 'pi', labels: agentLabels(true) });
  const child = terminalInfo({ id: 't3', parent: 't2', status: 'idle', statusApp: 'pi', labels: agentLabels(false) });
  const terminals = [self, parent, child];
  const client = fakeCore({
    getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async (opts) => {
      const values = opts?.labels
        ? terminals.filter((terminal) => Object.entries(opts.labels!).every(([key, value]) => terminal.labels[key] === value))
        : terminals;
      return opts?.all ? values : values.filter((terminal) => terminal.state === 'live');
    },
  });
  await deliverAgentMessage({ send: async () => ({ turn: 1, status: 'working', started: true }) }, 't1', 't2', 'hello from parent');

  const pi = fakePi();
  registerAgentsTool(pi as never, { client, env: { socketPath: '/tmp/hc.sock', terminalId: 't2' } });
  const tool = pi.tools.get('hc_agents')!;
  const execute = tool.execute!;

  const inbox = await execute('tc', { action: 'inbox' }, undefined, undefined, {}) as {
    details: { records: Array<{ messageId: string }>; unread: number };
  };
  assert.equal(inbox.details.unread, 1);
  assertStructured(tool, inbox);

  const acked = await execute('tc', { action: 'ack', message_id: inbox.details.records[0]!.messageId }, undefined, undefined, {}) as {
    details: { acknowledged: boolean };
  };
  assert.equal(acked.details.acknowledged, true);
  assertStructured(tool, acked);

  const stats = await execute('tc', { action: 'stats', target: 't3' }, undefined, undefined, {}) as {
    details: { agents: Array<{ target: string; stopReason: string; cost: { available: boolean } }> };
  };
  assert.equal(stats.details.agents[0]!.target, 't3');
  assert.equal(stats.details.agents[0]!.stopReason, 'completed');
  assert.equal(stats.details.agents[0]!.cost.available, false);
  assertStructured(tool, stats);
}));
