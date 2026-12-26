/** Local family view: label publication, root/worker relationship projection, and tool wiring. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CoreError, type CoreClientLike } from '../src/core-client.ts';
import {
  AGENT_LABEL_KEY,
  AGENT_LABEL_VALUE,
  PEER_LABEL_KEY,
  PEER_LABEL_VALUE,
  agentLabels,
  buildFamily,
  loadFamily,
} from '../src/family-core.ts';
import { createSpawner, terminalNameForTask } from '../src/subagent-spawn.ts';
import { registerAgentsTool } from '../src/agents-tool.ts';
import { SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';
import { assertStructured, fakeCore, fakePi, fakeWatch, terminalInfo } from './test-utils.ts';

test('agentLabels: every pi-hc Pi is an agent, only roots publish the peer label', () => {
  assert.deepEqual(agentLabels(true), { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE, [PEER_LABEL_KEY]: PEER_LABEL_VALUE });
  assert.deepEqual(agentLabels(false), { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE });
});

test('buildFamily: root lists live children and other live root peers, excluding finished by default', () => {
  const self = terminalInfo({
    id: 't1', name: 'master', cwd: '/repo', status: 'working', statusApp: 'pi',
    labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE, [PEER_LABEL_KEY]: PEER_LABEL_VALUE },
  });
  const child = terminalInfo({ id: 't2', parent: 't1', cwd: '/wt', status: 'idle', statusApp: 'pi',
    labels: { ...agentLabels(false), 'pihc.task-id': 'task-2', 'pihc.launch-model': 'p/m', 'pihc.launch-thinking': 'high' } });
  const finishedChild = terminalInfo({ id: 't3', parent: 't1', state: 'finished', exitCode: 0, labels: agentLabels(false) });
  const peer = terminalInfo({ id: 't4', name: 'review', status: 'blocked', statusApp: 'pi', labels: agentLabels(true) });
  const finishedPeer = terminalInfo({ id: 't5', state: 'finished', labels: agentLabels(true) });
  const nonAgent = terminalInfo({ id: 't6', labels: {} });
  const peerChild = terminalInfo({ id: 't7', parent: 't4', labels: agentLabels(false) });

  const family = buildFamily({ self, parent: null, agents: [self, child, finishedChild, peer, finishedPeer, nonAgent, peerChild] });
  assert.deepEqual(family.self, {
    address: 't1', name: 'master', cwd: '/repo', parent: null, state: 'live', status: 'working', agent: 'pi', task: null, activity: null, exit_code: null,
  });
  assert.equal(family.parent, null);
  assert.deepEqual(family.children.map((t) => t.address), ['t2']);
  assert.deepEqual(family.siblings, []);
  assert.deepEqual(family.peers.map((t) => t.address), ['t4']);
  assert.equal(family.peers[0]?.status, 'blocked');
  assert.equal(family.children[0]?.parent, 't1');
  assert.equal(family.children[0]?.lifecycle, 'reusable');
  assert.equal(family.children[0]?.taskId, 'task-2');
  assert.equal(family.children[0]?.launchModel, 'p/m');
  assert.equal(family.children[0]?.launchThinking, 'high');

  const all = buildFamily({ self, parent: null, agents: [self, child, finishedChild, peer, finishedPeer], includeFinished: true });
  assert.deepEqual(all.children.map((t) => t.address), ['t2', 't3']);
  assert.equal(all.children[1]?.lifecycle, 'finished');
  assert.deepEqual(all.peers.map((t) => t.address), ['t4', 't5']);
});

test('buildFamily: a worker sees its parent, children and siblings, never peers', () => {
  const self = terminalInfo({ id: 't2', parent: 't1', status: 'unknown', labels: agentLabels(false) });
  const parent = terminalInfo({ id: 't1', labels: agentLabels(true) });
  const sibling = terminalInfo({ id: 't3', parent: 't1', status: 'done', statusApp: 'pi', labels: agentLabels(false) });
  const child = terminalInfo({ id: 't4', parent: 't2', labels: agentLabels(false) });
  const peer = terminalInfo({ id: 't9', labels: agentLabels(true) });

  const family = buildFamily({ self, parent, agents: [self, parent, sibling, child, peer] });
  assert.equal(family.parent?.address, 't1');
  assert.equal(family.self.status, null, 'an unreported status is omitted, not printed as unknown');
  assert.deepEqual(family.children.map((t) => t.address), ['t4']);
  assert.deepEqual(family.siblings.map((t) => t.address), ['t3']);
  assert.deepEqual(family.peers, []);

  const orphan = buildFamily({ self, parent: null, agents: [self] });
  assert.equal(orphan.parent, null);
});

test('loadFamily: queries the agent label on this core and passes --all only with include_finished', async () => {
  const calls: Array<Record<string, unknown> | undefined> = [];
  const self = terminalInfo({ id: 't2', parent: 't1', labels: agentLabels(false) });
  const parent = terminalInfo({ id: 't1', labels: agentLabels(true) });
  const child = terminalInfo({ id: 't3', parent: 't2', labels: agentLabels(false) });
  const client = fakeCore({
    getTerminal: async (id) => (id === 't2' ? self : id === 't1' ? parent : null),
    listTerminals: async (opts) => { calls.push(opts); return [self, parent, child]; },
  }) as CoreClientLike;
  const env = { socketPath: '/tmp/hc-test.sock', terminalId: 't2' };

  const live = await loadFamily(client, env);
  assert.deepEqual(calls[0], { labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE } });
  assert.equal(live.parent?.address, 't1');
  assert.deepEqual(live.children.map((t) => t.address), ['t3']);

  await loadFamily(client, env, true);
  assert.deepEqual(calls[1], { labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE }, all: true });
});

test('spawnWorker labels the child as a pi-hc agent without any app placement labels', async () => {
  const runLabels: Array<Record<string, string> | undefined> = [];
  const runNames: Array<string | undefined> = [];
  const runNoNotify: Array<boolean | undefined> = [];
  let placementCalls = 0;
  const client = fakeCore({
    placementLabels: async () => {
      placementCalls += 1;
      return { 'herdr.space': 'sp0', 'herdr.tab': 'tb0' };
    },
    run: async (opts) => {
      runLabels.push(opts.labels);
      runNames.push(opts.name);
      runNoNotify.push(opts.noNotify);
      return terminalInfo({ id: 't2', labels: { ...opts.labels } });
    },
  });
  const spawner = createSpawner({
    client,
    env: { socketPath: '/tmp/hc-test.sock', terminalId: 't0' },
  });

  const spawned = await spawner.spawnWorker({ description: 'Fix  Bug' }, '/w', {}, ['pi']);
  assert.deepEqual(runLabels[0], {
    [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
    'pihc.task': 'Fix Bug',
  });
  assert.equal(runNames[0], 'fix-bug');
  assert.equal(runNoNotify[0], undefined, 'hc child notes stay enabled for the parent PTY');
  assert.equal(spawned.tabId, '', 'normal subagents get no Herdr tab placement');
  assert.equal(spawned.tabName, '');
  await spawner.spawnWorker({ description: 'Another task' }, '/w', {}, ['pi']);
  assert.equal(runLabels[1]?.['herdr.space'], undefined, 'children never join the parent space as panes');
  assert.equal(runLabels[1]?.['herdr.tab'], undefined, 'children never join the parent tab as panes');
  assert.equal(placementCalls, 0, 'spawn never reads the parent placement labels');
  assert.ok(runNames[1] && runNames[1].length <= 32);
});

test('terminalNameForTask sanitizes descriptions and spawnWorker retries name_taken', async () => {
  assert.equal(terminalNameForTask('Fix  Bug'), 'fix-bug');
  assert.equal(terminalNameForTask('/repo/src/package.json'), 'repo-src-package-json');
  assert.equal(terminalNameForTask('t7'), 'task-t7');
  assert.match(terminalNameForTask('修复这个问题'), /^task-[0-9a-f]{8}$/);
  assert.equal(terminalNameForTask('A'.repeat(80)).length, 32);

  const names: Array<string | undefined> = [];
  let calls = 0;
  const client = fakeCore({
    run: async (opts) => {
      calls += 1;
      names.push(opts.name);
      if (calls === 1) throw new CoreError('terminal.run', 'name_taken', 'taken', null);
      return terminalInfo({ id: 't2', labels: { ...opts.labels } });
    },
  });
  const spawner = createSpawner({ client, env: { socketPath: '/tmp/hc-test.sock', terminalId: 't0' } });
  const spawned = await spawner.spawnWorker({ description: 'fix bug' }, '/w', {}, ['pi']);
  assert.deepEqual(names, ['fix-bug', 'fix-bug-2']);
  assert.equal(spawned.paneId, 't2');
});

test('waitForSession uses the shared watch events and never closes it', async () => {
  const env = { socketPath: '/tmp/hc-test.sock', terminalId: 't0' };
  let current = terminalInfo({ id: 't2', parent: 't0', status: 'idle', labels: {} });
  const watch = fakeWatch({
    connected: true,
    terminals: () => [current],
    park: async () => {
      current = terminalInfo({ id: 't2', parent: 't0', status: 'idle', labels: { [SESSION_ID_LABEL_KEY]: 'child-session' } });
      watch.notify();
      return true;
    },
  });
  let watches = 0;
  const client = fakeCore({
    getTerminal: async (id) => (id === 't2' ? current : null),
    watchChildren: () => {
      watches += 1;
      return watch;
    },
  });
  const spawner = createSpawner({ client, env, readinessTimeoutMs: 500 });
  const ready = await spawner.waitForSession('t2');
  assert.equal(ready.labels[SESSION_ID_LABEL_KEY], 'child-session');
  assert.equal(watches, 1);
  assert.equal(watch.parks.length, 1, 'waited on the core child watch instead of the poll fallback');
  assert.ok(watch.parks[0]! > 0 && watch.parks[0]! <= 1_000);
  assert.equal(watch.closed, false, 'the shared watch stays open for later spawns and the widget');
});

test('hc_agents tool action list returns the local family view and honors include_finished', async () => {
  const self = terminalInfo({ id: 't0', labels: agentLabels(true), status: 'idle', statusApp: 'pi' });
  const peer = terminalInfo({ id: 't9', state: 'finished', labels: agentLabels(true) });
  const child = terminalInfo({ id: 't2', parent: 't0', labels: agentLabels(false) });
  const listCalls: Array<Record<string, unknown> | undefined> = [];
  const client = fakeCore({
    getTerminal: async (id) => (id === 't0' ? self : id === 't2' ? child : null),
    listTerminals: async (opts) => {
      listCalls.push(opts);
      return [self, peer, child];
    },
  });
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client,
    env: { socketPath: '/tmp/hc-test.sock', terminalId: 't0' },
  });
  const execute = pi.tools.get('hc_agents')!.execute!;
  const live = await execute('tc', { action: 'list' }, undefined, undefined, {}) as {
    content: Array<{ text: string }>;
    details: { children: Array<{ address: string }>; peers: unknown[] };
  };
  assert.deepEqual(live.details.children.map((t) => t.address), ['t2']);
  assert.deepEqual(live.details.peers, []);
  assertStructured(pi.tools.get('hc_agents')!, live);
  assert.match(live.content[0]!.text, /"address": "t0"/);
  assert.deepEqual(listCalls[0], { labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE } });

  const all = await execute('tc', { action: 'list', include_finished: true }, undefined, undefined, {}) as {
    details: { peers: Array<{ address: string }> };
  };
  assert.deepEqual(all.details.peers.map((t) => t.address), ['t9']);
  assertStructured(pi.tools.get('hc_agents')!, all);
  assert.ok(listCalls.some((call) => {
    try {
      assert.deepEqual(call, { labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE }, all: true });
      return true;
    } catch { return false; }
  }), 'family query still uses agent labels + all; capacity adds a separate all-terminal query');
});
