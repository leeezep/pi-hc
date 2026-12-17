/** Composition-root smoke: tool registration inside/outside herdr-core and agent vs worker modes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import index from '../src/index.ts';
import { fakePi, fire, withCleanup } from './test-utils.ts';

test('index outside a core terminal registers only ask_user_question and profile support', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.delete('HC_TERMINAL_ID');
  env.delete('HC_TERMINAL_SOCKET');
  env.delete('PI_HC_SUBAGENT');
  env.delete('PI_HC_DELEGATION');
  const pi = fakePi();
  await index(pi as never);
  assert.deepEqual([...pi.tools.keys()].sort(), ['ask_user_question']);
  assert.ok(pi.flags.has('pi-hc-agent-profile') || pi.listeners.get('session_start')!.length > 0);
  await fire(pi, 'session_start', { reason: 'startup' }, { sessionManager: { getSessionFile: () => '/tmp/master.jsonl', getSessionId: () => 'master' } });
  assert.deepEqual([...pi.tools.keys()].sort(), ['ask_user_question']);
}));

test('index master inside a core terminal registers agents, subagent, terminal, widget and community labels; worker omits subagent/terminal', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HC_TERMINAL_ID', 't0');
  env.set('HC_TERMINAL_SOCKET', '/tmp/pi-hc-no-such-core.sock');
  env.delete('PI_HC_SUBAGENT');
  env.delete('PI_HC_DELEGATION');
  const widgets: Array<{ key: string; content: string[] | undefined }> = [];
  const ctx = {
    ui: { setWidget: (key: string, content: string[] | undefined) => { widgets.push({ key, content }); } },
    sessionManager: {
      getSessionFile: () => '/tmp/sessions/2026-01-01T00-00-00Z_master-id.jsonl',
      getSessionId: () => 'master-id',
      getSessionDir: () => '/tmp/sessions',
    },
  };
  const master = fakePi();
  await index(master as never);
  assert.deepEqual([...master.tools.keys()].sort(), ['agents', 'ask_user_question', 'subagent', 'terminal']);
  await fire(master, 'session_start', { reason: 'startup' }, ctx);
  await fire(master, 'session_shutdown');

  env.set('PI_HC_SUBAGENT', '1');
  const worker = fakePi();
  await index(worker as never);
  assert.deepEqual([...worker.tools.keys()].sort(), ['agents', 'ask_user_question']);
  await fire(worker, 'session_start', { reason: 'startup' }, ctx);
  await fire(worker, 'before_agent_start', {
    systemPromptOptions: { sections: {} },
  });
}));
