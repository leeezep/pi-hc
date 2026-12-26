/** Read-only history projection. Never return the stored launch command or child environment. */
import { existsSync } from 'node:fs';
import { branchReports } from './child-reports.ts';
import type { HistoryEntry } from './history-store.ts';
import { bareSessionId } from './session-utils.ts';
import { readWorkerMarker } from './worker-marker.ts';
import { toolError } from './tool-error.ts';

export function resolveTaskIdQuery(
  query: string,
  candidates: Iterable<string>,
): { ok: true; taskId: string } | { ok: false; error: string } {
  const trimmed = query.trim();
  if (!trimmed) return { ok: false, error: 'taskId is required.' };
  const unique = Array.from(new Set(candidates));
  const exact = unique.find((candidate) => candidate === trimmed);
  if (exact) return { ok: true, taskId: exact };
  if (trimmed.length < 4) return { ok: false, error: `task id prefix "${trimmed}" is too short (minimum 4 characters).` };
  const lower = trimmed.toLowerCase();
  const matches = unique.filter((candidate) => candidate.toLowerCase().startsWith(lower));
  if (matches.length === 1) return { ok: true, taskId: matches[0]! };
  if (matches.length > 1) return { ok: false, error: `ambiguous task id "${trimmed}" matches ${matches.slice(0, 5).join(', ')}${matches.length > 5 ? `, ... (+${matches.length - 5} more)` : ''}.` };
  return { ok: false, error: `unknown task id "${trimmed}".` };
}

function belongsToSession(row: HistoryEntry, parent: string): boolean {
  if (!parent || row.via === 'usage-account') return false;
  if (row.parentSessionId) return row.parentSessionId === parent;
  // Older Pi launches have a delegation marker next to the worker session.
  if ((row.harness ?? 'pi') !== 'pi' || typeof row.sessionFile !== 'string') return false;
  const identity = readWorkerMarker(row.sessionFile)?.delegation;
  return identity?.parentSessionId === parent && identity.taskId === row.taskId;
}

function recovery(row: HistoryEntry) {
  const pi = (row.harness ?? 'pi') === 'pi';
  const sessionFile = pi && typeof row.sessionFile === 'string' ? row.sessionFile : null;
  const sessionId = row.sessionId ?? (sessionFile ? bareSessionId(sessionFile) : null);
  const argv = row.resumeArgv;
  const plugin = !pi && Array.isArray(argv) && argv.length > 0 && argv.every(arg => typeof arg === 'string');
  const available = sessionFile && existsSync(sessionFile);
  return {
    cwd: row.cwd, model: row.model ?? null, thinking: row.thinking ?? null, sessionId, sessionFile,
    method: pi ? (available ? 'pi-session' : 'session-missing') : (plugin ? 'plugin' : 'unavailable'),
    ...(available ? { resume: { action: 'resume', taskId: row.taskId } } : {}),
    ...(plugin ? { resumeArgv: argv } : {}),
  };
}

export function queryTaskHistory(
  params: Record<string, unknown>,
  parent: string,
  readRows: () => HistoryEntry[],
  readBranch: () => readonly unknown[],
) {
  const limit = params.limit ?? 10;
  const offset = params.offset ?? 0;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50 ||
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    return toolError('Error: history requires limit 1..50 and a nonnegative offset.');
  }
  const query = typeof params.taskId === 'string' ? params.taskId.trim() : '';
  const page = <T>(rows: T[]) => ({
    total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null,
    items: rows.slice(offset, offset + limit),
  });
  if (params.reports === true) {
    const reports = branchReports(readBranch(), parent).sort((a, b) => b.position - a.position);
    let selected = reports;
    if (query) {
      const resolved = resolveTaskIdQuery(query, reports.flatMap(row => row.taskId ? [row.taskId] : []));
      if (!resolved.ok) return toolError(`Error: ${resolved.error}`);
      selected = reports.filter(row => row.taskId === resolved.taskId);
    }
    const { items, ...meta } = page(selected);
    return { action: 'history', view: 'reports' as const, ...meta, reports: items.map(({ id, taskId, source, receivedAt, committed, text }) =>
      ({ id, taskId: taskId ?? null, source, receivedAt, committed, text })) };
  }
  const latest = new Map<string, HistoryEntry>();
  for (const row of readRows()) {
    if (!belongsToSession(row, parent)) continue;
    const previous = latest.get(row.taskId);
    if (!previous || row.createdAt >= previous.createdAt) latest.set(row.taskId, row);
  }
  const summary = (row: HistoryEntry) => ({
    taskId: row.taskId, description: row.description, harness: row.harness ?? 'pi',
    lastPaneId: row.paneId, createdAt: row.createdAt,
  });
  if (query) {
    const resolved = resolveTaskIdQuery(query, latest.keys());
    if (!resolved.ok) return toolError(`Error: ${resolved.error}`);
    const row = latest.get(resolved.taskId)!;
    return { action: 'history', view: 'task' as const, task: { ...summary(row), ...recovery(row) } };
  }
  const { items, ...meta } = page([...latest.values()].sort((a, b) => b.createdAt - a.createdAt));
  return { action: 'history', view: 'tasks' as const, ...meta, tasks: items.map(summary) };
}
