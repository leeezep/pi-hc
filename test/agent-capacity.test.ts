import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  configuredMaxActiveSubagents,
  observeCapacity,
  reserveCapacity,
} from '../src/agent-capacity.ts';
import { fakeCore, terminalInfo, withCleanup } from './test-utils.ts';

test('maxActiveSubagents defaults to 8, uses nested Pi settings/env, and validates safe integers', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.delete('PI_HC_MAX_ACTIVE_SUBAGENTS');
  assert.equal(configuredMaxActiveSubagents({}), 8);
  assert.equal(configuredMaxActiveSubagents({ 'pi-hc': { maxActiveSubagents: 12 } }), 12);
  env.set('PI_HC_MAX_ACTIVE_SUBAGENTS', '3');
  assert.equal(configuredMaxActiveSubagents({ 'pi-hc': { maxActiveSubagents: 12 } }), 3);
  for (const value of ['0', '-1', '1.5', '9007199254740992', 'nope']) {
    env.set('PI_HC_MAX_ACTIVE_SUBAGENTS', value);
    assert.throws(() => configuredMaxActiveSubagents({}), /positive safe integer/);
  }
}));

test('capacity is a tree-wide soft advisory: root excluded, done-but-live counted, over-limit never blocks', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('PI_CODING_AGENT_DIR', cleanup.tempDir('capacity').path);
  env.delete('PI_HC_MAX_ACTIVE_SUBAGENTS');
  const root = terminalInfo({ id: 'root', parent: null });
  const children = Array.from({ length: 7 }, (_, index) => terminalInfo({
    id: `c${index}`, parent: 'root', status: index === 0 ? 'done' : 'working',
  }));
  const nested = terminalInfo({ id: 'nested', parent: 'c0', status: 'idle' });
  const records = [root, ...children, nested]; // seven direct children + one nested = 8 live descendants
  const client = fakeCore({ listTerminals: async () => records });

  const fromNested = await observeCapacity(client, 'c1', 8);
  assert.equal(fromNested.root, 'root', 'the pool is shared by the whole tree from any descendant');
  assert.equal(fromNested.running, 8);
  assert.equal(fromNested.residents, 8);
  assert.equal(fromNested.limit, 8);
  assert.equal(fromNested.soft, true);
  assert.equal(fromNested.exceeded, false);
  assert.equal(fromNested.warning, null);

  const first = await reserveCapacity(client, 'c1', 8, 'ninth');
  assert.equal(first.root, 'root');
  assert.equal(first.runningAfter, 9);
  assert.equal(first.exceeded, true);
  assert.match(first.warning ?? '', /advisory only and never blocks creation/i);
  assert.equal((await observeCapacity(client, 'root', 8)).running, 9, 'reservation covers materialization');
  assert.equal((await observeCapacity(client, 'root', 8)).exceeded, true);
  first.release();
  assert.equal((await observeCapacity(client, 'root', 8)).running, 8);

  // Lowering the soft limit warns but still allows spawn/resume/fork admission.
  const lowered = await reserveCapacity(client, 'root', 2, 'over-lowered-limit');
  assert.equal(lowered.runningAfter, 9);
  assert.equal(lowered.exceeded, true);
  assert.match(lowered.warning ?? '', /soft limit 2/i);
  lowered.release();

  // Concurrent admissions never reject or block each other.
  const [parallelA, parallelB] = await Promise.all([
    reserveCapacity(client, 'root', 8, 'parallel-a'),
    reserveCapacity(client, 'root', 8, 'parallel-b'),
  ]);
  assert.ok(parallelA.exceeded && parallelB.exceeded);
  parallelA.release();
  parallelB.release();

  records[1] = terminalInfo({ ...children[0]!, state: 'finished', exitCode: 0 });
  assert.equal((await observeCapacity(client, 'root', 8)).running, 7);
  const within = await observeCapacity(client, 'root', 8);
  assert.equal(within.remaining, 1);
  assert.equal(within.exceeded, false);
  const raised = await observeCapacity(client, 'root', 20);
  assert.equal(raised.remaining, 13);
}));
