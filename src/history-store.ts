/**
 * Delegation ledger: append-only JSONL partitioned by cwd, mirroring pi's session partitioning
 * (<agentRoot>/pi-hc/history/--<cwd>--/history.jsonl). Rows are immutable, so GC can drop panes
 * without losing history; recovery keeps both the sessionFile and launchCommand snapshots.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { historyFilePath, preferredHistoryFile } from './storage-layout.ts';
import type { AgentLaunch } from './agent-profiles.ts';
import type { ModelUsageTotal } from './agent-metrics.ts';
import type { ThinkingLevel } from './thinking.ts';

export { historyFilePath, preferredHistoryFile };

/** Legacy short/resident entries normalize to task, as do missing values; role names pass through. */
export function normalizeEntryKind(kind: string | null | undefined): string {
  if (!kind || kind === 'short' || kind === 'resident') return 'task';
  return kind;
}

/** Only a .jsonl path is accepted, so an invalid report cannot overwrite a valid one. */
export function applyReportedSessionFile(
  current: string | null,
  reported: string | null | undefined,
): string | null {
  if (typeof reported === 'string' && /\.jsonl$/i.test(reported)) return reported;
  return current;
}

/** Watermark for usage already mirrored to the parent: one field so file, scan position and totals stay consistent. */
export interface UsageCounted {
  /** Child session file whose entries produced this watermark. */
  sessionFile: string;
  /** Number of session lines scanned at the last successful mirror. */
  lines: number;
  /** Cumulative own per-model usage already appended to the parent session. */
  byModel: Record<string, ModelUsageTotal['usage']>;
}

/** Git worktree metadata persisted so resume returns the agent to the checkout's Herdr space. */
export interface HistoryWorktree {
  mode: 'create' | 'open';
  path: string;
  branch: string | null;
  base: string | null;
  repoRoot: string;
  space: string;
  tab: string;
}

export interface HistoryEntry {
  taskId: string;
  kind: string;
  paneId: string;
  tabId: string;
  /** Phase 2 task slug — carried so resume-from-history keeps the tool-facing reference stable. */
  slug?: string;
  tabName?: string;
  workspaceId: string;
  cwd: string;
  description: string;
  /** Session that delegated this generation and the worker's own session identity. */
  parentSessionId?: string;
  sessionId?: string;
  /** Explicit plugin recovery metadata. Never infer this from the original launch command. */
  resumeArgv?: string[];
  /** Child-agent session file, preferred when resuming. */
  sessionFile: string | null;
  /** Agent harness id (pi first-class; external harnesses from configured harness plugins). */
  harness?: string;
  /** Launch command snapshot, used to rebuild an empty continuation when sessionFile is missing. */
  launchCommand: string[];
  /** Profile/scope launch identity, restored when a revived worker is relaunched. */
  agentProfile?: AgentLaunch;
  /** Optional per-subagent context window override (tokens), restored on resume. */
  contextWindow?: number;
  /** Worktree binding when the agent was spawned/forked into a git worktree checkout. */
  worktree?: HistoryWorktree;
  /** Model/thinking chosen at spawn; restored on resume when the session file is missing. */
  model?: string;
  thinking?: ThinkingLevel;
  /** Non-terminating run limits; the worker reports once when either is reached. */
  maxTurns?: number;
  maxSteps?: number;
  /** Full-session fork lineage (the new Pi header also records parentSession). */
  forkedFrom?: string;
  forkedFromTaskId?: string;
  status: 'running' | 'settled' | 'consumed' | 'closed';
  outcome?: string | null;
  createdAt: number;
  consumedAt?: number | null;
  closedAt?: number | null;
  revivedFrom?: string | null;
  /** Last mirrored own usage per `provider/model` (cumulative), with its session file and scan position. */
  usageCounted?: UsageCounted;
  /** Writer marker (spawn / poll-settle / poll-timeout / gc / zombie-sweep …) for auditability. */
  via?: string;
}

/**
 * When a patch omits `outcome`, inherit the latest non-empty value for the taskId: GC bookkeeping
 * must not erase a settlement result under the "latest row is state" rule.
 */
export function inheritOutcome(lastOutcome: string | null | undefined, patchOutcome: string | null | undefined): string | null {
  if (patchOutcome !== undefined) return patchOutcome;
  return lastOutcome ?? null;
}



const HISTORY_STATUSES: Record<string, true> = {
  running: true,
  settled: true,
  consumed: true,
  closed: true,
};

function coerceHistoryEntry(obj: unknown): HistoryEntry | null {
  if (obj === null || typeof obj !== 'object') return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.taskId !== 'string' || rec.taskId.trim() === '') return null;
  if (typeof rec.status !== 'string' || HISTORY_STATUSES[rec.status] !== true) return null;
  if (rec.createdAt !== undefined && !Number.isFinite(rec.createdAt)) return null;
  const raw = rec as unknown as HistoryEntry;
  return { ...raw, kind: normalizeEntryKind(raw.kind) };
}

export function parseHistoryEntries(text: string): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  for (const line of (text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const next = coerceHistoryEntry(JSON.parse(t));
      if (next) entries.push(next);
    } catch {
      /* Skip malformed records. */
    }
  }
  return entries;
}

function serializeEntry(entry: HistoryEntry): string {
  return JSON.stringify(entry);
}

export type HistoryReadResult =
  | { status: 'ok'; entries: HistoryEntry[] }
  | { status: 'missing' }
  | { status: 'unreadable'; error: Error };

/** Distinguish missing vs permission/IO failure; readHistory still returns [] for both. */
export function inspectHistory(file: string): HistoryReadResult {
  try {
    if (!fs.existsSync(file)) return { status: 'missing' };
    return { status: 'ok', entries: parseHistoryEntries(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    return { status: 'unreadable', error: err };
  }
}

export function readHistory(file: string): HistoryEntry[] {
  const r = inspectHistory(file);
  return r.status === 'ok' ? r.entries : [];
}

/** Every ledger under `<agentRoot>/pi-hc/history`. Resume must see tasks spawned into another checkout. */
export function readHistoryTree(agentRoot: string): HistoryEntry[] {
  const root = path.join(agentRoot, 'pi-hc', 'history');
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const all: HistoryEntry[] = [];
  for (const name of names) {
    let isDir = false;
    try {
      isDir = fs.statSync(path.join(root, name)).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    all.push(...readHistory(path.join(root, name, 'history.jsonl')));
  }
  return all;
}

export type HistoryWriteResult = { ok: true } | { ok: false; error: Error };

/** Failures are logged and returned so the ledger is not silently lost. */
export function appendHistory(file: string, entry: HistoryEntry): HistoryWriteResult {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, serializeEntry(entry) + '\n');
    return { ok: true };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    console.error(`[pi-hc] history append failed: ${file}: ${err.message}`);
    return { ok: false, error: err };
  }
}

export function generationsByTask(entries: readonly HistoryEntry[]): Map<string, HistoryEntry[]> {
  const map = new Map<string, HistoryEntry[]>();
  for (const e of entries) {
    const arr = map.get(e.taskId) ?? [];
    arr.push(e);
    map.set(e.taskId, arr);
  }
  for (const arr of map.values()) arr.sort((a, b) => a.createdAt - b.createdAt);
  return map;
}

/** Newest generation for taskId — the one used for resume. */
export function latestGeneration(entries: readonly HistoryEntry[], taskId: string): HistoryEntry | null {
  const gens = generationsByTask(entries).get(taskId);
  if (!gens || gens.length === 0) return null;
  return gens.at(-1) ?? null;
}
