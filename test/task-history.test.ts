import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { HistoryEntry } from '../src/history-store.ts';
import { queryTaskHistory } from '../src/task-history.ts';
import { writeWorkerMarker } from '../src/worker-marker.ts';
import { withCleanup } from './test-utils.ts';

function row(taskId: string, createdAt: number, over: Partial<HistoryEntry> = {}): HistoryEntry {
  return { taskId, createdAt, parentSessionId: 'parent', kind: 'task', paneId: 't1', tabId: '', workspaceId: '',
    description: 'investigate', cwd: '/repo', sessionFile: null, launchCommand: ['private-flag'], status: 'running', ...over };
}

test('history pages only the latest own launches, keeping details behind a unique task lookup', () => {
  const rows = [row('task-one', 1), row('task-two', 2, { harness: 'external' }),
    row('task-one', 3, { paneId: 't3' }), row('task-one', 4, { via: 'usage-account' }),
    row('task-other', 5, { parentSessionId: 'unrelated' })];
  const query = (params: Record<string, unknown>) => queryTaskHistory(params, 'parent', () => rows,
    () => assert.fail('task lookup must not load the session transcript'));
  const first = query({ limit: 1 });
  assert.equal(first.view, 'tasks');
  assert.equal(first.total, 2);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.tasks[0]!.lastPaneId, 't3');
  assert.doesNotMatch(JSON.stringify(first), /sessionFile|private-flag|resumeArgv|\/repo/);
  const next = query({ offset: 1 });
  assert.equal(next.view, 'tasks');
  assert.equal(next.tasks[0]!.taskId, 'task-two');
  assert.equal(next.nextOffset, null);
  assert.throws(() => query({ taskId: 'task-' }), /ambiguous/);
  assert.throws(() => query({ taskId: 'task-other' }), /unknown/);
  assert.throws(() => query({ limit: 51 }), /limit/);
  const detail = query({ taskId: 'task-t' });
  assert.equal(detail.view, 'task');
  assert.equal(detail.task.method, 'unavailable');
  assert.doesNotMatch(JSON.stringify(detail), /private-flag|resumeArgv/);
});

test('old session metadata requires a matching worker marker for both parent and task', withCleanup(cleanup => {
  const sessionFile = join(cleanup.tempDir('legacy-worker').path, 'child.jsonl');
  const legacy = row('task-legacy', 1, { sessionFile });
  delete legacy.parentSessionId;
  writeWorkerMarker(sessionFile, { taskId: legacy.taskId, parentSessionId: 'parent', parentPaneId: 'old', description: 'old' });
  const rows = [legacy, { ...legacy, taskId: 'different' }];
  const result = queryTaskHistory({}, 'parent', () => rows, () => []);
  assert.equal(result.view, 'tasks');
  assert.deepEqual(result.tasks.map(t => t.taskId), ['task-legacy']);
  const other = queryTaskHistory({}, 'other-parent', () => rows, () => []);
  assert.equal(other.view, 'tasks');
  assert.equal(other.total, 0);
}));
