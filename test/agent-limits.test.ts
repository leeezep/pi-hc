import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FileReadOptions, FileReadResult } from '../src/core-client.ts';
import { limitsFromEnv, reachedLimit, registerAgentLimits } from '../src/agent-limits.ts';
import { costStatsFromMetrics } from '../src/agent-status.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';
import { fakeCore, fakePi, fire, terminalInfo, withCleanup } from './test-utils.ts';

test('limits validate positive integers and independently select maxTurns/maxSteps', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.delete('PI_HC_MAX_TURNS');
  env.delete('PI_HC_MAX_STEPS');
  assert.deepEqual(limitsFromEnv(), { maxTurns: null, maxSteps: null });
  env.set('PI_HC_MAX_TURNS', '2');
  env.set('PI_HC_MAX_STEPS', '3');
  assert.deepEqual(limitsFromEnv(), { maxTurns: 2, maxSteps: 3 });
  const cost = costStatsFromMetrics({
    createdAtMs: null, turns: 2, steps: 3, model: null, contextWindow: null,
    contextTokens: null, contextPercent: null,
    usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, cacheHitRate: null, cost: 0.01,
  });
  assert.equal(reachedLimit(cost, { maxTurns: 2, maxSteps: 3 }), 'max_turns');
  assert.equal(reachedLimit(cost, { maxTurns: 3, maxSteps: 3 }), 'max_steps');
  env.set('PI_HC_MAX_TURNS', '0');
  assert.throws(() => limitsFromEnv(), /positive integer/);
}));

test('Pi turn events send one parent notice and one wrap-up cue per limit without killing', withCleanup(async (cleanup) => {
  cleanup.env().set('PI_CODING_AGENT_DIR', cleanup.tempDir('limits').path);
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'work' } }),
    JSON.stringify({
      type: 'message', id: 'a1', parentId: 'u1',
      message: {
        role: 'assistant', provider: 'p', model: 'm', stopReason: 'stop',
        content: [{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.125 } },
      },
    }),
  ];
  const self = terminalInfo({
    id: 'child', parent: 'parent', status: 'working',
    labels: { [SESSION_FILE_LABEL_KEY]: '/s1.jsonl', [SESSION_ID_LABEL_KEY]: 's1' },
  });
  const sent: Array<{ target: string; text: string }> = [];
  const client = fakeCore({
    getTerminal: async () => self,
    send: async (target, text) => { sent.push({ target, text }); },
    fileRead: async (_path, opts: FileReadOptions = {}): Promise<FileReadResult> => {
      const offset = Math.max(1, opts.offset ?? 1);
      const slice = lines.slice(offset - 1, offset - 1 + (opts.limit ?? lines.length));
      return {
        text: slice.map((line) => `${line}\n`).join(''), first: offset,
        last: offset + slice.length - 1, lines: lines.length,
      };
    },
  });
  const pi = fakePi();
  registerAgentLimits(pi as never, {
    client,
    env: { socketPath: '/sock', terminalId: 'child' },
    config: { maxTurns: 1, maxSteps: 1 },
    isSubagent: true,
  });
  await fire(pi, 'turn_start', {});
  await fire(pi, 'turn_end', {});
  await fire(pi, 'turn_end', {});
  assert.equal(sent.length, 2, 'one notice for each limit, never per event');
  assert.match(sent[0]!.text, /maxTurns=1/);
  assert.match(sent[0]!.text, /monetary cost \$0\.125000/);
  assert.match(sent[1]!.text, /maxSteps=1/);
  assert.equal(pi.sent.length, 2);
  assert.ok(pi.sent.every((message) => /Do not stop or kill yourself/.test(String(message.msg.content))));
}));
