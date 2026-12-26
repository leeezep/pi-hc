/** Composition-root smoke: tool registration inside/outside herdr-core and agent vs worker modes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import index, { resolveSessionFile, resolveSessionId } from '../src/index.ts';
import { fakePi, fire, withCleanup } from './test-utils.ts';

test('index outside a core terminal registers only ask_user_question and profile support', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.delete('HC_TERMINAL_ID');
  env.delete('HC_TERMINAL_SOCKET');
  env.delete('PI_HC_SUBAGENT');
  env.delete('PI_HC_DELEGATION');
  const notices: Array<{ message: string; level?: string }> = [];
  const pi = fakePi();
  await index(pi as never);
  assert.deepEqual([...pi.tools.keys()].sort(), ['ask_user_question']);
  assert.ok(pi.tools.get('ask_user_question')!.outputSchema, 'ask_user_question declares outputSchema');
  assert.equal(pi.commands.has('pi-hc-settings'), true, 'root session registers the policy command');
  assert.ok(pi.flags.has('pi-hc-agent-profile') || pi.listeners.get('session_start')!.length > 0);
  const ctx = {
    ui: { notify: (message: string, level?: string) => { notices.push({ message, level }); } },
    sessionManager: { getSessionFile: () => '/tmp/master.jsonl', getSessionId: () => 'master' },
  };
  await fire(pi, 'session_start', { reason: 'startup' }, ctx);
  assert.deepEqual([...pi.tools.keys()].sort(), ['ask_user_question']);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.level, 'warning');
  assert.match(notices[0]!.message, /Herdr\/hc/);
  assert.match(notices[0]!.message, /hc_agent/);
  await fire(pi, 'session_start', { reason: 'resume' }, ctx);
  assert.equal(notices.length, 1, 'missing Herdr warning is emitted once per startup');
}));

test('index master and depth-1 workers register hc_agent and hc_terminal; depth-2 leaves are read-only', withCleanup(async (cleanup) => {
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
  assert.deepEqual([...master.tools.keys()].sort(), ['ask_user_question', 'hc_agent', 'hc_agents', 'hc_terminal']);
  for (const name of ['ask_user_question', 'hc_agent', 'hc_agents', 'hc_terminal']) {
    assert.ok(master.tools.get(name)!.outputSchema, `${name} declares outputSchema`);
  }
  await fire(master, 'session_start', { reason: 'startup' }, ctx);
  await fire(master, 'session_shutdown');

  env.set('PI_HC_SUBAGENT', '1');
  const worker = fakePi();
  await index(worker as never);
  assert.deepEqual([...worker.tools.keys()].sort(), ['ask_user_question', 'hc_agent', 'hc_agents', 'hc_terminal']);
  assert.equal(worker.commands.has('pi-hc-settings'), false, 'worker sessions do not register the policy command');
  await fire(worker, 'session_start', { reason: 'startup' }, ctx);
  await fire(worker, 'before_agent_start', {
    systemPromptOptions: { sections: {} },
  });

  env.set('PI_HC_DEPTH', '2');
  env.set('PI_HC_MAX_DEPTH', '2');
  const leaf = fakePi();
  await index(leaf as never);
  assert.deepEqual([...leaf.tools.keys()].sort(), ['hc_agents']);
  assert.ok(leaf.tools.get('hc_agents')!.outputSchema, 'hc_agents declares outputSchema');
}));

test('policy prompt follows merged settings, respects sparse levels and maxThinking, and clears stale values', withCleanup(async cleanup => {
  const env = cleanup.env();
  env.set('HC_TERMINAL_ID', 't0');
  env.set('HC_TERMINAL_SOCKET', '/tmp/pi-hc-no-such-core.sock');
  env.delete('PI_HC_SUBAGENT');
  const pi = fakePi();
  await index(pi as never);
  const sections: Record<string, string> = {};
  const render = async () => {
    await fire(pi, 'before_agent_start', { systemPromptOptions: { sections } });
    return sections['pi-hc-policy']!;
  };
  assert.match(await render(), /unavailable/);
  const settings = { maxThinking: 'high', subagent: { harnesses: {
    pi: { models: ['p/m', 'p/n'], thinkingLevels: ['low', 'high', 'xhigh'], contextWindow: 262144 },
    other: { model: 'external/model' },
  } } };
  pi.settings['pi-hc'] = settings;
  const first = await render();
  assert.match(first, /"p\/m","p\/n".*"low","high".*262144/);
  assert.match(first, /external\/model/);
  assert.doesNotMatch(first, /xhigh|medium/);
  assert.equal(await render(), first);
  settings.maxThinking = 'medium';
  assert.doesNotMatch(await render(), /high/);
  settings.maxThinking = 'off';
  assert.match(await render(), /unavailable/);
  settings.maxThinking = 'oops';
  assert.match(await render(), /unavailable/);
  delete pi.settings['pi-hc'];
  assert.doesNotMatch(await render(), /p\/m/);
}));

test('Pi in an hc_terminal shell cannot register a root or reuse a worker identity', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HC_TERMINAL_ID', 't2');
  env.set('HC_TERMINAL_SOCKET', '/tmp/pi-hc-no-such-core.sock');
  env.set('PI_HC_TOOL_SHELL', '1');
  for (const worker of ['0', '1']) {
    env.set('PI_HC_SUBAGENT', worker);
    const pi = fakePi();
    await index(pi as never);
    assert.equal(pi.tools.has('hc_agent'), false);
    assert.equal(pi.tools.has('hc_agents'), false);
    assert.equal(pi.commands.has('pi-hc-settings'), false);
  }
}));

test('session id is never substituted for a JSONL session file', withCleanup(async (cleanup) => {
  cleanup.env().delete('PI_SESSION_FILE');
  cleanup.env().delete('PI_SESSION_ID');
  const ctx = { sessionManager: { getSessionId: () => 'abc' } };
  assert.equal(resolveSessionFile(ctx), null);
  assert.equal(resolveSessionId(ctx, null), 'abc');
  assert.equal(resolveSessionId(ctx, '/tmp/renamed.jsonl'), 'abc');
}));
