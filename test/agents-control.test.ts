/** agents tool: global ls, hc send messaging, renew/stop/rm, and sibling failure notices. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TerminalInfo } from '../src/core-client.ts';
import { registerAgentsTool } from '../src/agents-tool.ts';
import { agentLabels } from '../src/family-core.ts';
import { SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';
import { fakeCore, fakePi, fakeWatch, terminalInfo } from './test-utils.ts';

/** Core whose label patches and keys mutate in-memory terminals. */
function labelCore(terminals: TerminalInfo[], onKeys?: (target: string) => void) {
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
    keys: async (id) => { onKeys?.(id); },
  });
  return { client, records, labels };
}

test('agents ls lists every core terminal with labels and honors include_finished', async () => {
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
  const tool = pi.tools.get('agents')!;
  const description = typeof tool.description === 'string' ? tool.description : '';
  assert.match(description, /Sibling workers can coordinate/i);
  assert.match(description, /siblings cannot read each other/i);
  assert.ok(tool.promptGuidelines?.some((line) => /Sibling workers can coordinate/i.test(line) && /agents action read cannot read a sibling/i.test(line)));
  const execute = tool.execute!;
  const all = await execute('tc', { action: 'ls', include_finished: true }, undefined, undefined, {}) as {
    details: { terminals: Array<{ address: string; labels: Record<string, string> }> };
  };
  assert.deepEqual(calls.at(-1), { all: true });
  assert.deepEqual(all.details.terminals.map((terminal) => terminal.address), ['t1', 't2']);
  assert.deepEqual(all.details.terminals[0]!.labels, { role: 'worker' });
  await execute('tc', { action: 'ls' }, undefined, undefined, {});
  assert.deepEqual(calls.at(-1), {});
});

test('agents renew types /new, waits for the new idle session, and sends the task via hc send', async () => {
  const self = terminalInfo({ id: 't2', name: 'master', status: 'working', statusApp: 'pi', labels: agentLabels(false) });
  const child = terminalInfo({
    id: 't3', createdMs: 30, parent: 't2', status: 'idle', statusApp: 'pi',
    labels: { ...agentLabels(false), [SESSION_ID_LABEL_KEY]: 'session-old' },
  });
  const keysCalls: string[] = [];
  const sendCalls: Array<{ target: string; text: string }> = [];
  const h = labelCore([self, child], (id) => {
    if (id !== 't3') return;
    keysCalls.push(id);
    h.labels.get('t3')![SESSION_ID_LABEL_KEY] = 'session-new';
  });
  const client = {
    ...h.client,
    send: async (target: string, text: string) => { sendCalls.push({ target, text }); },
  };
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
  });
  const execute = pi.tools.get('agents')!.execute!;
  const result = await execute('tc', { action: 'renew', target: 't3', task: 'new task body' }, undefined, undefined, {}) as {
    details: {
      first_message: { sent: boolean };
      terminal: { address: string };
    };
  };
  assert.deepEqual(keysCalls, ['t3']);
  assert.equal(result.details.first_message.sent, true);
  assert.equal(result.details.terminal.address, 't3');
  assert.deepEqual(sendCalls, [{ target: 't3', text: 'new task body' }]);

  // A working child must be interrupted first; a non-child target is rejected.
  h.labels.get('t3')![SESSION_ID_LABEL_KEY] = 'session-old';
  const busy = terminalInfo({ ...child, id: 't3', status: 'working', labels: { ...child.labels } });
  h.records.set('t3', busy);
  h.labels.set('t3', { ...busy.labels });
  await assert.rejects(
    execute('tc', { action: 'renew', target: 't3', task: 'x' }, undefined, undefined, {}) as Promise<unknown>,
    /is working.*agents action stop/,
  );
  await assert.rejects(
    execute('tc', { action: 'renew', target: 't9', task: 'x' }, undefined, undefined, {}) as Promise<unknown>,
    /not a managed direct child/,
  );
});

test('agents renew reports first_message.sent=false without sending when /new does not take effect', async () => {
  const self = terminalInfo({ id: 't2', status: 'working', statusApp: 'pi', labels: agentLabels(false) });
  const child = terminalInfo({
    id: 't3', createdMs: 30, parent: 't2', status: 'idle', statusApp: 'pi',
    labels: { ...agentLabels(false), [SESSION_ID_LABEL_KEY]: 'session-old' },
  });
  const h = labelCore([self, child]);
  const sendCalls: Array<{ target: string; text: string }> = [];
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client: {
      ...h.client,
      send: async (target: string, text: string) => { sendCalls.push({ target, text }); },
      watchChildren: () => fakeWatch({ connected: false }),
    },
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
    renewTimeoutMs: 40,
  });
  const result = await pi.tools.get('agents')!.execute!(
    'tc', { action: 'renew', target: 't3', task: 'new task' }, undefined, undefined, {},
  ) as { details: { first_message: { sent: boolean; reason?: string } } };
  assert.equal(result.details.first_message.sent, false);
  assert.match(result.details.first_message.reason ?? '', /did not start a new session/);
  assert.deepEqual(sendCalls, [], 'no task is sent when /new failed');
});

test('agents stop interrupts/kills a child and rm kills then removes it', async () => {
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
        if (record) {
          record.state = 'finished';
          h.records.set(id, { ...record });
        }
      },
      remove: async (id: string) => { calls.push(`rm:${id}`); },
    };
    registerAgentsTool(pi as never, {
      client,
      env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
    });
    return { pi, calls };
  };

  const first = make();
  const interrupted = await first.pi.tools.get('agents')!.execute!(
    'tc', { action: 'stop', target: 't3' }, undefined, undefined, {},
  ) as { details: { action: string; outcome: string } };
  assert.equal(interrupted.details.action, 'interrupt');
  assert.equal(interrupted.details.outcome, 'stopped');

  const second = make();
  const removed = await second.pi.tools.get('agents')!.execute!(
    'tc', { action: 'rm', target: 't3' }, undefined, undefined, {},
  ) as { details: { removed: boolean } };
  assert.equal(removed.details.removed, true);
  assert.deepEqual(second.calls, ['kill:t3', 'rm:t3']);

  const third = make();
  const killed = await third.pi.tools.get('agents')!.execute!(
    'tc', { action: 'stop', target: 't3', stop_action: 'kill' }, undefined, undefined, {},
  ) as { details: { action: string } };
  assert.equal(killed.details.action, 'kill');
  assert.deepEqual(third.calls, ['kill:t3']);
});

test('agents send uses hc terminal.send, reports parent deliveries, and notifies the parent on sibling failure', async () => {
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
    },
  });
  let reports = 0;
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
    onParentReport: () => { reports += 1; },
  });
  const execute = pi.tools.get('agents')!.execute!;
  const delivered = await execute('tc', { action: 'send', message: 'to parent' }, undefined, undefined, {}) as {
    details: { target: string; sent: boolean };
  };
  assert.equal(delivered.details.target, 't1');
  assert.equal(delivered.details.sent, true);
  assert.deepEqual(sent, [{ target: 't1', text: 'to parent' }], 'the raw text goes through core; core adds <hc from>');
  assert.equal(reports, 1);

  failSibling = true;
  await assert.rejects(
    execute('tc', { action: 'send', target: 't4', message: 'hello sibling' }, undefined, undefined, {}) as Promise<unknown>,
    /could not send message: blocked: waiting for input Your parent has been told/,
  );
  assert.equal(sent.at(-1)!.target, 't1');
  assert.match(sent.at(-1)!.text, /\[Automatic notice from the pi-hc extension\] t2 could not deliver a message to its sibling t4: blocked: waiting for input/);
  assert.equal(reports, 1, 'a failure notice is not a parent report');
  await assert.rejects(
    execute('tc', { action: 'send', message: '   ' }, undefined, undefined, {}) as Promise<unknown>,
    /Message must not be empty/,
  );
});
