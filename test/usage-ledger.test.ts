/** Usage ledger: mirror a child's own per-model usage into the parent session via history watermarks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FileReadOptions, FileReadResult } from '../src/core-client.ts';
import {
  appendHistory,
  latestGeneration,
  preferredHistoryFile,
  readHistoryTree,
  type HistoryEntry,
} from '../src/history-store.ts';
import { createUsageLedger } from '../src/usage-ledger.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from '../src/transcript-core.ts';
import { fakePi, terminalInfo, withCleanup } from './test-utils.ts';

function readerFor(files: Record<string, string[]>) {
  return {
    fileRead: async (path: string, opts: FileReadOptions = {}): Promise<FileReadResult> => {
      const lines = files[path] ?? [];
      const total = lines.length;
      const offset = Math.max(1, opts.offset ?? 1);
      const limit = opts.limit ?? total;
      if (offset > total && offset > 1) throw new Error(`offset ${offset}: the file has ${total} lines`);
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return {
        text: slice.length ? slice.map((line) => `${line}\n`).join('') : '',
        first: offset,
        last: offset + slice.length - 1,
        lines: total,
      };
    },
  };
}

function header(id: string, over: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'session',
    version: 3,
    id,
    timestamp: '2026-12-17T07:00:00.000Z',
    cwd: '/repo',
    ...over,
  });
}

function assistant(id: string, parentId: string | null, provider: string, model: string, usage: {
  input: number; output: number; cacheRead?: number; cacheWrite?: number;
  cost: { input: number; output: number; cacheRead?: number; cacheWrite?: number; total: number };
}, timestamp = '2026-12-17T07:01:00.000Z'): string {
  const totalTokens = usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return JSON.stringify({
    type: 'message',
    id,
    parentId,
    timestamp,
    message: {
      role: 'assistant',
      provider,
      model,
      stopReason: 'stop',
      content: 'done',
      usage: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
        totalTokens,
        cost: {
          input: usage.cost.input,
          output: usage.cost.output,
          cacheRead: usage.cost.cacheRead ?? 0,
          cacheWrite: usage.cost.cacheWrite ?? 0,
          total: usage.cost.total,
        },
      },
    },
  });
}

function subagentLedgerLine(id: string, parentId: string): string {
  return JSON.stringify({
    type: 'usage',
    id,
    parentId,
    timestamp: '2026-12-17T07:01:05.000Z',
    kind: 'subagent',
    provider: 'magpie',
    model: 'm1',
    note: 'grandchild',
    usage: {
      input: 9_999,
      output: 9_999,
      cacheRead: 9_999,
      cacheWrite: 0,
      totalTokens: 29_997,
      cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 0, total: 27 },
    },
  });
}

function childTerminal(id: string, sessionFile: string, sessionId: string) {
  return terminalInfo({
    id,
    parent: 't1',
    status: 'done',
    statusApp: 'pi',
    labels: {
      'pihc.agent': '1',
      [SESSION_FILE_LABEL_KEY]: sessionFile,
      [SESSION_ID_LABEL_KEY]: sessionId,
    },
  });
}

function seedTask(home: string, taskId: string, paneId: string, sessionFile: string | null): HistoryEntry {
  const row: HistoryEntry = {
    taskId,
    kind: 'task',
    paneId,
    tabId: 'tb1',
    workspaceId: '',
    cwd: '/repo',
    description: `task ${taskId}`,
    sessionFile,
    launchCommand: [],
    status: 'running',
    createdAt: 1,
  };
  appendHistory(preferredHistoryFile(home, '/repo'), row);
  return row;
}

test('usage ledger appends per-model deltas and stores watermarks in the history ledger', withCleanup(async (cleanup) => {
  const home = cleanup.tempDir('usage-ledger');
  cleanup.env().set('PI_CODING_AGENT_DIR', home.path);
  const childFile = '/sessions/child.jsonl';
  const files: Record<string, string[]> = {
    [childFile]: [
      header('sess-c1'),
      assistant('a1', null, 'magpie', 'm1', {
        input: 100, output: 50, cacheRead: 1_000,
        cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, total: 0.0035 },
      }),
      assistant('a2', 'a1', 'other', 'm2', {
        input: 10, output: 5,
        cost: { input: 0.1, output: 0.2, total: 0.3 },
      }),
      subagentLedgerLine('u1', 'a2'),
    ],
  };
  seedTask(home.path, 'task-9', 't2', childFile);
  const terminal = childTerminal('t2', childFile, 'sess-c1');
  const pi = fakePi();
  const ledger = createUsageLedger({
    pi: pi as never,
    client: readerFor(files),
    getParentSessionFile: () => '/sessions/parent.jsonl',
  });

  const first = await ledger.account(terminal, { taskId: 'task-9' });
  assert.equal(first.appended, 2);
  assert.deepEqual(first.models, ['magpie/m1', 'other/m2']);
  assert.equal(pi.usage.length, 2);
  assert.deepEqual(pi.usage[0], {
    kind: 'subagent',
    provider: 'magpie',
    model: 'm1',
    note: 'task task-9 (t2)',
    usage: {
      input: 100,
      output: 50,
      cacheRead: 1_000,
      cacheWrite: 0,
      totalTokens: 1_150,
      cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, cacheWrite: 0, total: 0.0035 },
    },
  });
  assert.deepEqual(pi.usage[1], {
    kind: 'subagent',
    provider: 'other',
    model: 'm2',
    note: 'task task-9 (t2)',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
    },
  });

  // Watermark is now part of the task's history row (same ledger, no sidecar file).
  const rows = readHistoryTree(home.path);
  const row = latestGeneration(rows, 'task-9')!;
  assert.equal(row.usageCounted?.sessionFile, childFile);
  assert.equal(row.usageCounted?.lines, files[childFile]!.length);
  assert.deepEqual(Object.keys(row.usageCounted?.byModel ?? {}).sort(), ['magpie\u0000m1', 'other\u0000m2']);
  assert.equal(row.via, 'usage-account');

  const repeat = await ledger.account(terminal, { taskId: 'task-9' });
  assert.equal(repeat.appended, 0);
  assert.equal(repeat.skipped, 'already accounted');
  assert.equal(pi.usage.length, 2);

  // The child keeps working on the same model: only the new delta is appended.
  files[childFile]!.push(assistant('a3', 'a2', 'magpie', 'm1', {
    input: 20, output: 10, cacheRead: 300, cacheWrite: 5,
    cost: { input: 0.0002, output: 0.0004, cacheRead: 0.00015, total: 0.00075 },
  }));
  const delta = await ledger.account(terminal, { taskId: 'task-9' });
  assert.equal(delta.appended, 1);
  assert.equal(delta.models?.[0], 'magpie/m1');
  const deltaRecord = pi.usage[2]!;
  assert.equal(deltaRecord.kind, 'subagent');
  assert.equal(deltaRecord.provider, 'magpie');
  assert.equal(deltaRecord.model, 'm1');
  assert.equal(deltaRecord.note, 'task task-9 (t2)');
  const deltaUsage = deltaRecord.usage as { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: Record<string, number> };
  assert.equal(deltaUsage.input, 20);
  assert.equal(deltaUsage.output, 10);
  assert.equal(deltaUsage.cacheRead, 300);
  assert.equal(deltaUsage.cacheWrite, 5);
  assert.equal(deltaUsage.totalTokens, 335);
  for (const [key, expected] of Object.entries({ input: 0.0002, output: 0.0004, cacheRead: 0.00015, cacheWrite: 0, total: 0.00075 })) {
    assert.ok(Math.abs(deltaUsage.cost[key]! - expected) < 1e-12, `${key} delta ${deltaUsage.cost[key]}`);
  }
  assert.equal(latestGeneration(readHistoryTree(home.path), 'task-9')!.usageCounted?.lines, files[childFile]!.length);

  // Parent restart (fresh Pi surface, fresh reader): the history watermark prevents double counting.
  const pi2 = fakePi();
  const restarted = createUsageLedger({
    pi: pi2 as never,
    client: readerFor(files),
    getParentSessionFile: () => '/sessions/parent.jsonl',
  });
  const afterRestart = await restarted.account(terminal, { taskId: 'task-9' });
  assert.equal(afterRestart.appended, 0);
  assert.equal(pi2.usage.length, 0);
  files[childFile]!.push(assistant('a4', 'a3', 'other', 'm2', {
    input: 1, output: 1,
    cost: { input: 0.01, output: 0.02, total: 0.03 },
  }));
  const resumed = await restarted.account(terminal, { taskId: 'task-9' });
  assert.equal(resumed.appended, 1);
  const restartedUsage = pi2.usage[0]!.usage as { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: Record<string, number> };
  assert.deepEqual(
    { input: restartedUsage.input, output: restartedUsage.output, cacheRead: restartedUsage.cacheRead, cacheWrite: restartedUsage.cacheWrite, totalTokens: restartedUsage.totalTokens },
    { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
  );
  for (const [key, expected] of Object.entries({ input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 })) {
    assert.ok(Math.abs(restartedUsage.cost[key]! - expected) < 1e-12, `${key} delta ${restartedUsage.cost[key]}`);
  }
}));

test('fork copies inherited usage before the header but the ledger only mirrors post-fork own usage', withCleanup(async (cleanup) => {
  const home = cleanup.tempDir('usage-ledger-fork');
  cleanup.env().set('PI_CODING_AGENT_DIR', home.path);
  const childFile = '/sessions/fork.jsonl';
  const files: Record<string, string[]> = {
    [childFile]: [
      header('sess-fork', { timestamp: '2026-12-17T08:00:00.000Z', parentSession: '/sessions/parent.jsonl' }),
      // Copied from the parent's history: same timestamps, earlier than the fork header.
      assistant('p1', null, 'magpie', 'm1', {
        input: 9_000, output: 9_000, cost: { input: 9, output: 9, total: 18 },
      }, '2026-12-17T07:00:10.000Z'),
      subagentLedgerLine('p2', 'p1'),
      // Fork's own work after the header timestamp.
      assistant('f1', 'p2', 'magpie', 'm1', {
        input: 7, output: 3, cost: { input: 0.01, output: 0.02, total: 0.03 },
      }, '2026-12-17T08:00:05.000Z'),
    ],
  };
  seedTask(home.path, 'task-fork', 't2', childFile);
  const terminal = childTerminal('t2', childFile, 'sess-fork');
  const pi = fakePi();
  const ledger = createUsageLedger({
    pi: pi as never,
    client: readerFor(files),
    getParentSessionFile: () => '/sessions/parent.jsonl',
  });
  const result = await ledger.account(terminal, { taskId: 'task-fork' });
  assert.equal(result.appended, 1);
  assert.equal(pi.usage.length, 1);
  const usage = pi.usage[0]!.usage as { input: number; output: number; totalTokens: number; cost: { total: number } };
  assert.equal(usage.input, 7, 'inherited parent usage is not mirrored again');
  assert.equal(usage.output, 3);
  assert.equal(usage.totalTokens, 10);
  assert.ok(Math.abs(usage.cost.total - 0.03) < 1e-12);
  assert.equal(pi.usage[0]!.note, 'task task-fork (t2)');
}));

test('usage ledger skips missing identity, unreadable sessions and retries after an appendUsage failure', withCleanup(async (cleanup) => {
  const home = cleanup.tempDir('usage-ledger-faults');
  cleanup.env().set('PI_CODING_AGENT_DIR', home.path);
  const childFile = '/sessions/child-2.jsonl';
  const files: Record<string, string[]> = {
    [childFile]: [
      header('sess-c2'),
      assistant('a1', null, 'magpie', 'm1', { input: 5, output: 5, cost: { input: 0.01, output: 0.01, total: 0.02 } }),
    ],
    '/sessions/bad.jsonl': [JSON.stringify({ type: 'session', version: 3, id: 'someone-else', timestamp: '2026-12-17T07:00:00.000Z' })],
  };
  seedTask(home.path, 'task-retry', 't2', childFile);
  const client = readerFor(files);
  const pi = fakePi();
  const good = createUsageLedger({ pi: pi as never, client, getParentSessionFile: () => '/sessions/parent.jsonl' });

  const noLabels = terminalInfo({ id: 't2', labels: { 'pihc.agent': '1' } });
  assert.match((await good.account(noLabels)).skipped ?? '', /session labels/);

  const unknownParent = createUsageLedger({ pi: pi as never, client, getParentSessionFile: () => null });
  assert.match((await unknownParent.account(childTerminal('t2', childFile, 'sess-c2'))).skipped ?? '', /parent session file/);

  const broken = childTerminal('t2', '/sessions/bad.jsonl', 'sess-c2');
  const unreadable = await good.account(broken);
  assert.equal(unreadable.appended, 0);
  assert.match(unreadable.skipped ?? '', /unreadable/);

  const throwingPi = { appendUsage: () => { throw new Error('session manager closed'); } };
  const failing = createUsageLedger({ pi: throwingPi, client, getParentSessionFile: () => '/sessions/parent.jsonl' });
  const terminal = childTerminal('t2', childFile, 'sess-c2');
  const failed = await failing.account(terminal, { taskId: 'task-retry' });
  assert.equal(failed.appended, 0, 'appendUsage failure leaves the watermark untouched');
  assert.match(failed.skipped ?? '', /appendUsage failed/);
  const unchanged = latestGeneration(readHistoryTree(home.path), 'task-retry')!;
  assert.equal(unchanged.usageCounted, undefined, 'failed accounting does not write a history watermark');
  const retried = await good.account(terminal, { taskId: 'task-retry' });
  assert.equal(retried.appended, 1, 'a later settle retries the un-accounted delta');
  assert.equal(pi.usage[0]!.note, 'task task-retry (t2)');
  assert.equal(latestGeneration(readHistoryTree(home.path), 'task-retry')!.usageCounted?.lines, files[childFile]!.length);
}));
