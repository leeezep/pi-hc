import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerAgentsTool } from '../src/agents-tool.ts';
import type { WaitResult } from '../src/core-client.ts';
import { fakeCore, fakePi, terminalInfo } from './test-utils.ts';

function result(over: Partial<WaitResult>): WaitResult {
  return { terminal: 'parent', ended: false, reason: 'timeout', turn: 0, children: [], ...over };
}

test('agents wait uses native children:any/all and returns immediately for parent messages', async () => {
  const parent = terminalInfo({ id: 'parent' });
  const child = terminalInfo({ id: 'child', parent: 'parent', status: 'working' });
  const calls: Array<{ id: string; opts?: Record<string, unknown> }> = [];
  const client = fakeCore({
    getTerminal: async (id) => id === 'parent' ? parent : id === 'child' ? child : null,
    listTerminals: async () => [parent, child],
    wait: async (id, opts) => {
      calls.push({ id, opts: opts as Record<string, unknown> });
      return result({ reason: 'message', from: 'child', children: [{ terminal: 'child', ended: false, reason: 'status', turn: 2, children: [] }] });
    },
  });
  const pi = fakePi();
  registerAgentsTool(pi as never, { client, env: { socketPath: '/sock', terminalId: 'parent' } });
  const execute = pi.tools.get('agents')!.execute!;
  const message = await execute('tc', { action: 'wait', timeout: 30 }, undefined, undefined, {}) as {
    details: { messageWake: boolean; from: string; timedOut: boolean; stopReason: string; agents: unknown[] };
  };
  assert.equal(calls[0]!.id, 'parent');
  assert.deepEqual(calls[0]!.opts, { timeout: 30, children: 'any', signal: undefined });
  assert.equal(message.details.messageWake, true);
  assert.equal(message.details.from, 'child');
  assert.equal(message.details.timedOut, false);
  assert.equal(message.details.stopReason, 'running');
  assert.equal(message.details.agents.length, 1);

  await execute('tc', { action: 'wait', children: 'all', timeout: 5 }, undefined, undefined, {});
  assert.deepEqual(calls[1]!.opts, { timeout: 5, children: 'all', signal: undefined });
});

test('agents wait targets direct children, projects stopReason/cost and validates timeout', async () => {
  const parent = terminalInfo({ id: 'parent' });
  const child = terminalInfo({ id: 'child', parent: 'parent', state: 'finished', status: 'done', exitCode: 0, labels: { 'pihc.agent': '1' } });
  const client = fakeCore({
    getTerminal: async (id) => id === 'parent' ? parent : id === 'child' ? child : null,
    listTerminals: async () => [parent, child],
    wait: async (id) => result({ terminal: id, ended: true, reason: 'exit', exit_code: 0 }),
  });
  const pi = fakePi();
  registerAgentsTool(pi as never, { client, env: { socketPath: '/sock', terminalId: 'parent' } });
  const execute = pi.tools.get('agents')!.execute!;
  const completed = await execute('tc', { action: 'wait', target: 'child' }, undefined, undefined, {}) as {
    details: { stopReason: string; cost: { available: boolean }; timedOut: boolean };
  };
  assert.equal(completed.details.stopReason, 'completed');
  assert.equal(completed.details.cost.available, false);
  assert.equal(completed.details.timedOut, false);
  await assert.rejects(execute('tc', { action: 'wait', timeout: 0 }, undefined, undefined, {}) as Promise<unknown>, /timeout/);
  await assert.rejects(execute('tc', { action: 'wait', target: 'other' }, undefined, undefined, {}) as Promise<unknown>, /not a managed direct child/);
});

test('depth-2 agents can wait/read but cannot renew, stop, or rm', async () => {
  const parent = terminalInfo({ id: 'parent' });
  const child = terminalInfo({ id: 'child', parent: 'parent' });
  const client = fakeCore({
    getTerminal: async (id) => id === 'parent' ? parent : id === 'child' ? child : null,
    listTerminals: async () => [parent, child],
  });
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client,
    env: { socketPath: '/sock', terminalId: 'parent' },
    getDepthPolicy: () => ({ depth: 2, maxDepth: 2, readOnly: true, canSpawn: false }),
  });
  const execute = pi.tools.get('agents')!.execute!;
  for (const action of ['renew', 'stop', 'rm']) {
    await assert.rejects(execute('tc', { action, target: 'child', task: 'x' }, undefined, undefined, {}) as Promise<unknown>, /read-only/);
  }
});
