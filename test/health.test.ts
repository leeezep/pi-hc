/** Automatic parent notices: error, blocked dialog, and one-shot silent_done via hc terminal.send. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHealth, runError } from '../src/health.ts';
import { fakeCore, fakePi, fire, terminalInfo } from './test-utils.ts';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

test('runError picks the last assistant error message and bounds its length', () => {
  assert.equal(runError([]), undefined);
  assert.equal(runError([{ role: 'assistant', stopReason: 'stop', errorMessage: 'ignored' }]), undefined);
  assert.equal(
    runError([
      { role: 'assistant', stopReason: 'error', errorMessage: '  first  ' },
      { role: 'user', content: 'next' },
    ]),
    'first',
  );
  const long = runError([{ role: 'assistant', stopReason: 'error', errorMessage: 'x'.repeat(2_500) }]);
  assert.equal(long?.length, 2_001);
  assert.ok(long?.endsWith('…'));
  assert.equal(runError([{ role: 'assistant', stopReason: 'error', errorMessage: ' ' }]), 'The model request failed without an error message.');
});

test('health sends error, silent_done and blocked dialog notices to the local parent via hc send', async () => {
  const sent: Array<{ target: string; text: string }> = [];
  const self = terminalInfo({ id: 't2', name: 'worker', parent: 't1', status: 'working', statusApp: 'pi' });
  const parent = terminalInfo({ id: 't1', statusApp: 'pi', labels: { 'pihc.agent': '1', 'pihc.peer': '1' } });
  const client = fakeCore({
    getTerminal: async (id) => (id === 't2' ? self : id === 't1' ? parent : null),
    send: async (target, text) => { sent.push({ target, text }); },
  });
  const pi = fakePi();
  const health = registerHealth(pi as never, {
    client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
  });

  await fire(pi, 'agent_start', {});
  await fire(pi, 'agent_end', { messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'provider exploded' }] });
  await fire(pi, 'agent_settled', { aborted: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.target, 't1');
  assert.match(sent[0]!.text, /^\[Automatic notice from the pi-hc extension\] t2 \(worker\) stopped with an error/);
  assert.match(sent[0]!.text, /provider exploded/);

  await fire(pi, 'agent_start', {});
  await fire(pi, 'agent_end', { messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] });
  await fire(pi, 'agent_settled', { aborted: false });
  await flush();
  assert.equal(sent.length, 2, 'a run without a parent report sends silent_done');
  assert.match(sent[1]!.text, /\[silent_done\]/);

  await fire(pi, 'agent_start', {});
  await fire(pi, 'agent_end', { messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] });
  await fire(pi, 'agent_settled', { aborted: false });
  await flush();
  assert.equal(sent.length, 2, 'silent_done is sent once until the child reports to its parent');

  await fire(pi, 'agent_start', {});
  health.markParentReported();
  await fire(pi, 'agent_end', { messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] });
  await fire(pi, 'agent_settled', { aborted: false });
  await flush();
  assert.equal(sent.length, 2, 'a run that reported to its parent sends no silent_done');
  await fire(pi, 'agent_start', {});
  await fire(pi, 'agent_end', { messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] });
  await fire(pi, 'agent_settled', { aborted: false });
  await flush();
  assert.equal(sent.length, 3, 'a later run without a report sends silent_done again');

  await fire(pi, 'agent_start', {});
  await fire(pi, 'agent_end', { messages: [{ role: 'assistant', stopReason: 'stop', content: [] }] });
  await fire(pi, 'agent_settled', { aborted: true });
  await flush();
  assert.equal(sent.length, 4, 'aborted runs report stopReason=aborted');
  assert.match(sent.at(-1)!.text, /aborted/);

  await fire(pi, 'ui_prompt_start', { kind: 'confirm', title: 'Allow tool?' });
  await flush();
  assert.equal(sent.length, 5);
  assert.match(sent[4]!.text, /is blocked on a confirm dialog: Allow tool\?/);
});

test('health does not report without a parent or into a non-agent parent terminal', async () => {
  const sent: Array<{ target: string; text: string }> = [];
  const orphan = terminalInfo({ id: 't2', parent: null, statusApp: 'pi' });
  const pi = fakePi();
  registerHealth(pi as never, {
    client: fakeCore({
      getTerminal: async () => orphan,
      send: async (target, text) => { sent.push({ target, text }); },
    }),
    env: { socketPath: '/tmp/hc.sock', terminalId: 't2' },
  });
  await fire(pi, 'ui_prompt_start', { kind: 'confirm' });
  await fire(pi, 'agent_start', {});
  await fire(pi, 'agent_end', { messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'boom' }] });
  await fire(pi, 'agent_settled', { aborted: false });
  await flush();
  assert.deepEqual(sent, []);

  const sentToShell: Array<{ target: string; text: string }> = [];
  const child = terminalInfo({ id: 't3', parent: 'shell', statusApp: 'pi' });
  const shell = terminalInfo({ id: 'shell', labels: {} });
  const pi2 = fakePi();
  registerHealth(pi2 as never, {
    client: fakeCore({
      getTerminal: async (id) => (id === 't3' ? child : id === 'shell' ? shell : null),
      send: async (target, text) => { sentToShell.push({ target, text }); },
    }),
    env: { socketPath: '/tmp/hc.sock', terminalId: 't3' },
  });
  await fire(pi2, 'ui_prompt_start', { kind: 'confirm' });
  await flush();
  assert.deepEqual(sentToShell, [], 'a parent without pihc.agent is a human shell, not an agent');
});
