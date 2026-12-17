import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CapacityLimitError,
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

test('capacity is tree-wide, counts done-but-live residents, rejects at 8 and releases on exit', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('PI_CODING_AGENT_DIR', cleanup.tempDir('capacity').path);
  env.delete('PI_HC_MAX_ACTIVE_SUBAGENTS');
  const root = terminalInfo({ id: 'root', parent: null });
  const children = Array.from({ length: 8 }, (_, index) => terminalInfo({
    id: `c${index}`, parent: 'root', status: index === 0 ? 'done' : 'working',
  }));
  const nested = terminalInfo({ id: 'nested', parent: 'c0', status: 'idle' });
  const records = [root, ...children.slice(0, 7), nested]; // seven direct + one nested = 8
  const client = fakeCore({ listTerminals: async () => records });
  const fromNested = await observeCapacity(client, 'c1', 8);
  assert.equal(fromNested.root, 'root');
  assert.equal(fromNested.running, 8);
  assert.equal(fromNested.residents, 8);
  assert.equal(fromNested.remaining, 0);
  await assert.rejects(reserveCapacity(client, 'c1', 8, 'blocked'), (error) => {
    assert.ok(error instanceof CapacityLimitError);
    assert.equal(error.code, 'ACTIVATION_LIMIT_REACHED');
    assert.equal(error.snapshot.running, 8);
    return true;
  });

  records[1] = terminalInfo({ ...children[0]!, state: 'finished', exitCode: 0 });
  const reservation = await reserveCapacity(client, 'c1', 8, 'admitted');
  assert.equal((await observeCapacity(client, 'root', 8)).running, 8, 'reservation covers materialization');
  reservation.release();
  assert.equal((await observeCapacity(client, 'root', 8)).running, 7);

  const lowered = await observeCapacity(client, 'root', 2);
  assert.equal(lowered.running, 7);
  assert.equal(lowered.remaining, 0, 'lowering never kills residents and refuses new admissions');
  const raised = await observeCapacity(client, 'root', 9);
  assert.equal(raised.remaining, 2);
}));
