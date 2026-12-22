/** TUI widget: FleetView-style rows, placement config, live-child filtering and cleanup. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentMetrics } from '../src/agent-metrics.ts';
import { AGENT_LABEL_KEY, AGENT_LABEL_VALUE, PEER_LABEL_KEY } from '../src/family-core.ts';
import {
  AGENTS_WIDGET_KEY,
  formatAgentWidgetLines,
  loadLiveChildren,
  registerAgentsWidget,
  resolveWidgetPlacement,
  widgetPlacementFromSettings,
  type LiveChild,
} from '../src/agents-widget.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';
import { fakeCore, fakePi, fakeWatch, fire, terminalInfo } from './test-utils.ts';

const created = new Date(2026, 11, 17, 15, 4, 5).getTime();
const now = created + 65_000;

const child = (over: Partial<LiveChild> = {}): LiveChild => ({
  address: 't2',
  name: null,
  cwd: '/repo',
  parent: 't0',
  state: 'live',
  status: 'working',
  agent: 'pi',
  task: 'fix bug',
  activity: null,
  exit_code: null,
  createdMs: created,
  statusMs: null,
  finishedMs: null,
  turn: 0,
  contextWindow: null,
  sessionFile: null,
  sessionId: null,
  ...over,
});

const metrics = (over: Partial<AgentMetrics> = {}): AgentMetrics => ({
  createdAtMs: created,
  turns: 0,
  steps: 0,
  model: null,
  contextWindow: null,
  contextTokens: null,
  contextPercent: null,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  cacheHitRate: null,
  ...over,
});

test('formatAgentWidgetLines: FleetView-style summary and aligned static rows, model suffix, max lines and hidden when empty', () => {
  assert.equal(formatAgentWidgetLines([]), undefined);
  assert.deepEqual(formatAgentWidgetLines([child()], undefined, now), [
    '  1 active agent · 1 subagent · 1 working',
    '    fix bug  working  1m05s  0 turns  0 steps',
  ]);
  assert.deepEqual(
    formatAgentWidgetLines([child({ status: null, task: null, name: 'worker-1', createdMs: null, turn: 3 })], undefined, now),
    ['  1 active agent · 1 subagent · 1 unknown', '    worker-1  unknown  3 turns  0 steps'],
  );
  assert.deepEqual(
    formatAgentWidgetLines([child()], new Map<string, AgentMetrics>([['t2', metrics({ steps: 1 })]]), now),
    ['  1 active agent · 1 subagent · 1 working', '    fix bug  working  1m05s  0 turns  1 step'],
  );

  const full = new Map<string, AgentMetrics>([[
    't2',
    metrics({
      createdAtMs: created + 55_000,
      turns: 7,
      steps: 12,
      model: 'auto/deepseek-v4.1-flash',
      contextWindow: 384_000,
      contextTokens: 329_088,
      contextPercent: 85.7,
      usage: { input: 3_200_000, output: 477_000, cacheRead: 58_000_000, cacheWrite: 0 },
      cacheHitRate: 99.7,
    }),
  ]]);
  assert.deepEqual(
    formatAgentWidgetLines([child({ createdMs: created + 55_000, activity: '正在读取 package.json' })], full, created + 175_000),
    [
      '  1 active agent · 1 subagent · 1 working',
      '    fix bug  working  auto/deepseek-v4.1-flash  正在读取 package.json  2m00s  7 turns  12 steps  ↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)',
    ],
  );

  // Completion freezes elapsed at the status change instead of counting idle time.
  assert.deepEqual(
    formatAgentWidgetLines([child({ status: 'done', statusMs: created + 120_000 })], undefined, created + 600_000),
    ['  0 active agents · 1 subagent · 1 done', '    fix bug  done  2m00s  0 turns  0 steps'],
  );
  assert.deepEqual(
    formatAgentWidgetLines(
      [child({ state: 'finished', status: 'done', statusMs: created + 25_000, finishedMs: created + 30_000 })],
      undefined,
      created + 600_000,
    ),
    ['  0 active agents · 1 subagent · 1 done', '    fix bug  done  30s  0 turns  0 steps'],
  );

  const many = Array.from({ length: 11 }, (_, index) => child({ address: `t${index + 2}` }));
  const lines = formatAgentWidgetLines(many, undefined, now)!;
  assert.equal(lines.length, 7);
  assert.equal(lines[0], '  11 active agents · 11 subagents · 11 working');
  assert.equal(lines.at(-1), '  … +6 more');
  assert.equal(lines.filter((line) => line.startsWith('    fix bug  ')).length, 5);
});

test('formatAgentWidgetLines: sorts working first and longest runtime first, folds after five rows, and counts every status in the header', () => {
  const rows = [
    child({ address: 't2', task: 'done-old', status: 'done', createdMs: now - 600_000, statusMs: now - 50_000 }),
    child({ address: 't3', task: 'work-new', status: 'working', createdMs: now - 60_000 }),
    child({ address: 't4', task: 'work-old', status: 'working', createdMs: now - 300_000 }),
    child({ address: 't5', task: 'blocked-task', status: 'blocked', createdMs: now - 10_000 }),
    child({ address: 't6', task: 'idle-task', status: 'idle', createdMs: now - 20_000, statusMs: now - 5_000 }),
    child({ address: 't7', task: 'error-task', status: 'error', createdMs: now - 400_000, statusMs: now - 100_000 }),
    child({ address: 't8', task: 'done-short', status: 'done', createdMs: now - 80_000, statusMs: now - 10_000 }),
  ];
  const lines = formatAgentWidgetLines(rows, undefined, now)!;
  assert.equal(lines.length, 7, 'header + five agent rows + overflow line');
  assert.equal(lines[0], '  3 active agents · 7 subagents · 2 working · 1 blocked · 1 error · 2 done · 1 idle');
  const visible = lines.slice(1, -1).map((line) => rows.find((entry) => line.includes(entry.task!))?.task);
  assert.deepEqual(visible, ['work-old', 'work-new', 'blocked-task', 'error-task', 'done-old']);
  assert.equal(lines.at(-1), '  … +2 more');
  assert.equal(lines.some((line) => line.includes('done-short') || line.includes('idle-task')), false);

  const finished = formatAgentWidgetLines([child({ state: 'finished', status: null })], undefined, now)!;
  assert.equal(finished[0], '  0 active agents · 1 subagent · 1 finished');
});

test('formatAgentWidgetLines: six working agents keep the five longest-running ones', () => {
  const rows = [60_000, 10_000, 50_000, 20_000, 40_000, 30_000].map((age, index) =>
    child({ address: `t${index + 2}`, task: `work-${age}`, createdMs: now - age }));
  const lines = formatAgentWidgetLines(rows, undefined, now)!;
  assert.equal(lines[0], '  6 active agents · 6 subagents · 6 working');
  const visible = lines.slice(1, -1).map((line) => rows.find((entry) => line.includes(entry.task!))?.task);
  assert.deepEqual(visible, ['work-60000', 'work-50000', 'work-40000', 'work-30000', 'work-20000']);
  assert.equal(lines.at(-1), '  … +1 more');
  assert.equal(lines.some((line) => line.includes('work-10000')), false);
});

test('formatAgentWidgetLines: fixed two-space column gaps align rows including CJK display widths', () => {
  const rows = [
    child({ address: 't2', status: 'done', task: 'short', activity: null }),
    child({ address: 't100', status: 'working', task: 'longer-task', activity: '正在思考' }),
  ];
  const byAddress = new Map<string, AgentMetrics>([
    ['t2', metrics({ model: 'auto/deepseek-v4.1-flash', turns: 1, steps: 2 })],
    ['t100', metrics({ model: 'kimi3.1pro', turns: 12, steps: 345 })],
  ]);
  assert.deepEqual(formatAgentWidgetLines(rows, byAddress, now), [
    '  1 active agent · 2 subagents · 1 working · 1 done',
    '    longer-task  working  kimi3.1pro                正在思考  1m05s  12 turns  345 steps',
    '    short        done     auto/deepseek-v4.1-flash            1m05s  1 turn    2 steps',
  ]);
});

test('formatAgentWidgetLines: task replaces address in the first column and long tasks are ellipsized by display width', () => {
  const long = 'this-task-name-is-way-too-long-for-the-widget';
  const lines = formatAgentWidgetLines([
    child({ address: 't999', task: long }),
    child({ address: 't998', task: '中文任务名称非常非常非常非常非常长需要省略' }),
  ], undefined, now);
  assert.deepEqual(lines, [
    '  2 active agents · 2 subagents · 2 working',
    '    this-task-name-is-way-t…  working  1m05s  0 turns  0 steps',
    '    中文任务名称非常非常非…   working  1m05s  0 turns  0 steps',
  ]);
  assert.ok(lines!.every((line) => !line.includes('t999') && !line.includes('t998')), 'addresses are not rendered');
  assert.ok(lines![1]!.includes('…'));
  assert.deepEqual(formatAgentWidgetLines([child({ address: 't997', task: null, name: null })], undefined, now), [
    '  1 active agent · 1 subagent · 1 working',
    '    working  1m05s  0 turns  0 steps',
  ]);
});

test('loadLiveChildren: only live direct children carrying the pihc.agent label, with session metrics fields', async () => {
  const env = { socketPath: '/tmp/hc.sock', terminalId: 't0' };
  const calls: Array<Record<string, unknown> | undefined> = [];
  const client = fakeCore({
    listTerminals: async (opts) => {
      calls.push(opts);
      return [
        terminalInfo({
          id: 't2', parent: 't0', status: 'working', createdMs: created, turn: 2,
          statusMs: created + 1_000,
          finishedMs: created + 2_000,
          labels: {
            [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
            'pihc.task': 'real task',
            'pihc.activity': '正在读取 README.md',
            'pihc.context-window': '200000',
            [SESSION_FILE_LABEL_KEY]: '/sessions/s1.jsonl',
            [SESSION_ID_LABEL_KEY]: 'sess-1',
          },
        }),
        terminalInfo({ id: 't3', parent: 't0', state: 'finished', labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE } }),
        terminalInfo({ id: 't4', parent: 't1', labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE } }),
        terminalInfo({ id: 't5', parent: null, labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE, [PEER_LABEL_KEY]: '1' } }),
        terminalInfo({ id: 't6', parent: 't0', labels: {} }),
      ];
    },
  });
  const live = await loadLiveChildren(client, env);
  assert.deepEqual(live.map((item) => item.address), ['t2']);
  assert.equal(live[0]?.task, 'real task');
  assert.equal(live[0]?.activity, '正在读取 README.md');
  assert.equal(live[0]?.createdMs, created);
  assert.equal(live[0]?.statusMs, created + 1_000);
  assert.equal(live[0]?.finishedMs, created + 2_000);
  assert.equal(live[0]?.turn, 2);
  assert.equal(live[0]?.contextWindow, 200_000);
  assert.equal(live[0]?.sessionFile, '/sessions/s1.jsonl');
  assert.equal(live[0]?.sessionId, 'sess-1');
  assert.deepEqual(calls[0], { labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE } });
});

test('registerAgentsWidget renders session metrics aboveEditor by default, hides when no child remains and clears on shutdown', async () => {
  const env = { socketPath: '/tmp/hc.sock', terminalId: 't0' };
  const sessionLines = [
    { type: 'session', version: 3, id: 'sess-1', timestamp: '2026-12-17T07:04:05.000Z', cwd: '/repo' },
    { type: 'model_change', id: 'm1', parentId: null, provider: 'magpie', modelId: 'auto/deepseek-v4.1-flash' },
    { type: 'message', id: 'u1', parentId: 'm1', timestamp: '2026-12-17T07:04:10.000Z', message: { role: 'user', content: 'task' } },
    {
      type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-17T07:05:00.000Z',
      message: {
        role: 'assistant', provider: 'magpie', model: 'auto/deepseek-v4.1-flash', stopReason: 'stop',
        usage: { input: 1_000, output: 100, cacheRead: 99_000, cacheWrite: 0, totalTokens: 100_100 },
        content: 'ok',
      },
    },
  ];
  let terminals = [
    terminalInfo({
      id: 't2', parent: 't0', status: 'working', createdMs: created, turn: 1,
      labels: {
        [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
        'pihc.task': 'task one',
        'pihc.activity': '正在读取 package.json',
        'pihc.context-window': '256000',
        [SESSION_FILE_LABEL_KEY]: '/sessions/s1.jsonl',
        [SESSION_ID_LABEL_KEY]: 'sess-1',
      },
    }),
  ];
  const watch = fakeWatch({ terminals: () => terminals });
  let listCalls = 0;
  const fileReadCalls: Array<{ offset?: number; limit?: number }> = [];
  const client = fakeCore({
    listTerminals: async () => {
      listCalls += 1;
      return terminals;
    },
    watchChildren: () => watch,
    fileRead: async (_path, opts = {}) => {
      fileReadCalls.push({ offset: opts.offset, limit: opts.limit });
      const offset = Math.max(1, opts.offset ?? 1);
      const total = sessionLines.length;
      const count = Math.min(opts.limit ?? total, total - offset + 1);
      const slice = count > 0 ? sessionLines.slice(offset - 1, offset - 1 + count).map((line) => JSON.stringify(line)) : [];
      return {
        text: slice.length ? `${slice.join('\n')}\n` : '',
        first: offset,
        last: offset + slice.length - 1,
        lines: total,
      };
    },
  });
  const pi = fakePi();
  const widgets: Array<{ key: string; content: string[] | undefined; placement?: string }> = [];
  const ctx = {
    ui: { setWidget: (key: string, content: string[] | undefined, options?: { placement?: string }) => { widgets.push({ key, content, ...(options ?? {}) }); } },
    modelRegistry: {
      find: (provider: string, modelId: string) =>
        provider === 'magpie' && modelId === 'auto/deepseek-v4.1-flash' ? { contextWindow: 384_000 } : undefined,
    },
  };
  const runtime = registerAgentsWidget(pi as never, { client, env, refreshMs: null, now: () => now });
  await fire(pi, 'session_start', {}, ctx);
  await runtime.refresh();
  assert.equal(widgets.at(-1)?.key, AGENTS_WIDGET_KEY);
  assert.equal(widgets.at(-1)?.placement, 'aboveEditor');
  assert.deepEqual(widgets.at(-1)?.content, [
    '  1 active agent · 1 subagent · 1 working',
    '    task one  working  auto/deepseek-v4.1-flash  正在读取 package.json  1m05s  1 turn  0 steps  ↑1.0k ↓100 R99k CH99.0% 39.1%/256k (auto)',
  ]);
  assert.equal(listCalls, 0, 'a connected shared watch supplies terminal snapshots without terminal.list polling');
  assert.equal(watch.listenerCount(), 1);
  assert.ok(fileReadCalls.every((call) => call.offset !== undefined && call.limit !== undefined));
  assert.ok(fileReadCalls.every((call) => call.limit !== undefined && call.limit <= 401));

  // Unchanged snapshots at a frozen clock do not repaint repeatedly.
  const count = widgets.length;
  await runtime.refresh();
  assert.equal(widgets.length, count);

  terminals = [];
  await runtime.refresh();
  assert.equal(widgets.at(-1)?.content, undefined, 'the widget hides when no child is alive');

  terminals = [terminalInfo({ id: 't3', parent: 't0', status: 'idle', createdMs: created + 5_000, statusMs: created + 10_000, labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE, 'pihc.task': 'idle task' } })];
  await runtime.refresh();
  assert.deepEqual(widgets.at(-1)?.content, [
    '  0 active agents · 1 subagent · 1 idle',
    '    idle task  idle  5s  0 turns  0 steps',
  ]);

  await fire(pi, 'session_shutdown');
  assert.equal(widgets.at(-1)?.content, undefined);
  assert.equal(watch.listenerCount(), 0, 'shutdown unsubscribes from the shared watch');
  runtime.stop();
});

test('registerAgentsWidget refreshes immediately on shared watch events without polling terminal.list', async () => {
  const env = { socketPath: '/tmp/hc.sock', terminalId: 't0' };
  let terminals = [terminalInfo({
    id: 't2', parent: 't0', status: 'working', createdMs: created, labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE, 'pihc.task': 'first task' },
  })];
  const watch = fakeWatch({ terminals: () => terminals });
  let listCalls = 0;
  const client = fakeCore({
    listTerminals: async () => {
      listCalls += 1;
      return terminals;
    },
    watchChildren: () => watch,
  });
  const pi = fakePi();
  const widgets: Array<{ content: string[] | undefined }> = [];
  const ctx = { ui: { setWidget: (_key: string, content: string[] | undefined) => { widgets.push({ content }); } } };
  const runtime = registerAgentsWidget(pi as never, { client, env, refreshMs: null, now: () => now });
  await fire(pi, 'session_start', {}, ctx);
  await runtime.refresh();
  assert.equal(listCalls, 0);
  assert.equal(widgets.at(-1)?.content?.[1]?.includes('first task'), true);

  terminals = [terminalInfo({
    id: 't2', parent: 't0', status: 'done', statusMs: created + 10_000, createdMs: created,
    labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE, 'pihc.task': 'updated task' },
  })];
  watch.notify();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(widgets.at(-1)?.content?.[1]?.includes('updated task'), true, 'watch notification drives a refresh');
  assert.equal(listCalls, 0, 'event-driven refresh does not call terminal.list');
  await fire(pi, 'session_shutdown');
  runtime.stop();
});

test('widget placement config defaults to aboveEditor and supports belowEditor', async () => {
  assert.equal(resolveWidgetPlacement(undefined), 'aboveEditor');
  assert.equal(resolveWidgetPlacement('belowEditor'), 'belowEditor');
  assert.equal(resolveWidgetPlacement('invalid'), 'aboveEditor');
  assert.equal(widgetPlacementFromSettings(undefined), 'aboveEditor');
  assert.equal(widgetPlacementFromSettings({ 'pi-hc': { widgetPlacement: 'belowEditor' } }), 'belowEditor');
  assert.equal(widgetPlacementFromSettings({ 'pi-hc': { widgetPlacement: 'bad' } }), 'aboveEditor');

  const env = { socketPath: '/tmp/hc.sock', terminalId: 't0' };
  const child = terminalInfo({ id: 't2', parent: 't0', status: 'working', labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE } });
  const client = fakeCore({
    listTerminals: async () => [child],
    watchChildren: () => fakeWatch({ terminals: () => [child] }),
  });
  const pi = fakePi();
  pi.settings['pi-hc'] = { widgetPlacement: 'belowEditor' };
  const widgets: Array<{ placement?: string }> = [];
  const runtime = registerAgentsWidget(pi as never, { client, env, refreshMs: null, now: () => now });
  await fire(pi, 'session_start', {}, {
    ui: { setWidget: (_key: string, _content: string[] | undefined, options?: { placement?: string }) => { widgets.push({ ...(options ?? {}) }); } },
  });
  await runtime.refresh();
  assert.equal(widgets.at(-1)?.placement, 'belowEditor');
  await fire(pi, 'session_shutdown');
  runtime.stop();
});
