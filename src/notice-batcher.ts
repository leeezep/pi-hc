/**
 * Automatic parent-notice batching: normal completion notices are coalesced (debounce + max wait),
 * attention notices (error, blocked dialog, abort, stalled) bypass the debounce, duplicate keys are
 * dropped, nothing is injected while the parent agent is busy (callers flush on `agent_settled`),
 * and every message carries child identity (taskId/pane/session) plus `n/m` child progress.
 */
import { randomUUID } from 'node:crypto';
import type { CoreStatus } from './core-client.ts';
import { formatElapsed } from './agent-metrics.ts';
import { swallow } from './swallow.ts';

export type NoticeKind = 'error' | 'blocked' | 'aborted' | 'silent_done' | 'stalled';

export interface NoticeEntry {
  /** Stable dedupe key, e.g. `error:t8w:17345...` or `silent_done:t8w:...`. */
  key: string;
  kind: NoticeKind;
  paneId: string;
  name: string | null;
  /** Delegation task id from the history ledger (the child's "identity card"). */
  taskId: string | null;
  sessionId: string | null;
  sessionFile: string | null;
  error?: string;
  dialogKind?: string | null;
  dialogTitle?: string | null;
  elapsedMs?: number;
  thresholdMs?: number;
  thinking?: string | null;
  /** True when a tool call is currently executing in the child. */
  toolActive?: boolean;
}

export interface NoticeProgressChild {
  address: string;
  taskId: string | null;
  status: CoreStatus | null;
  state: 'live' | 'finished';
  settled: boolean;
}

export interface NoticeProgress {
  settled: number;
  total: number;
  working: number;
  blocked: number;
  idle: number;
  children: NoticeProgressChild[];
}

export interface NoticeDetails {
  version: 1;
  type: 'pi-hc-notice';
  messageId: string;
  ts: string;
  notices: Array<Record<string, unknown>>;
  omitted: number;
  progress: NoticeProgress | null;
}

export interface NoticeBatchPayload {
  content: string;
  details: NoticeDetails;
}

export interface NoticeTimers {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const DEFAULT_NOTICE_DEBOUNCE_MS = 300;
export const DEFAULT_NOTICE_MAX_WAIT_MS = 1_000;
export const MAX_NOTICES_PER_MESSAGE = 20;

const defaultTimers: NoticeTimers = {
  setTimeout(handler, ms) {
    const timer = setTimeout(handler, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export function isUrgentNotice(kind: NoticeKind): boolean {
  return kind !== 'silent_done';
}

function identityLabel(entry: NoticeEntry): string {
  const name = entry.name && entry.name !== entry.paneId ? ` (${entry.name})` : '';
  const task = entry.taskId ? ` [task ${entry.taskId}]` : '';
  return `${entry.paneId}${name}${task}`;
}

export function formatNoticeEntry(entry: NoticeEntry): string {
  const label = identityLabel(entry);
  switch (entry.kind) {
    case 'error':
      return `${label} stopped with an error and cannot report on its own:\n\n${entry.error ?? 'The model request failed without an error message.'}`;
    case 'blocked': {
      const kind = entry.dialogKind?.trim() || 'dialog';
      const title = entry.dialogTitle?.trim() ? `: ${entry.dialogTitle.trim()}` : '';
      return `${label} is blocked on a ${kind} dialog${title}. Read its screen with hc_agents action read.`;
    }
    case 'aborted':
      return `${label} was aborted. The terminal remains available for resume.`;
    case 'silent_done':
      return `[silent_done] ${label} finished its run without reporting to its parent with hc_agents action send. Read its transcript with hc_agents action read. No further silent_done notice is sent until it reports to its parent.`;
    case 'stalled': {
      const elapsed = formatElapsed(entry.elapsedMs ?? 0);
      const threshold = entry.thresholdMs !== undefined ? ` (threshold ${formatElapsed(entry.thresholdMs)}${entry.thinking ? `, thinking ${entry.thinking}` : ''})` : '';
      const activity = entry.toolActive ? 'has had a tool call running' : 'has been working';
      return `${label} ${activity} for ${elapsed} without visible progress or a report${threshold}. Check it with hc_agents action read or hc_agents action stats; no action was taken.`;
    }
  }
}

export function formatNoticeProgress(progress: NoticeProgress): string | null {
  if (progress.total === 0) return null;
  const noun = progress.total === 1 ? 'child' : 'children';
  const parts = [`${progress.working} working`, `${progress.blocked} blocked`];
  if (progress.idle > 0) parts.push(`${progress.idle} idle`);
  return `[pi-hc progress] ${progress.settled}/${progress.total} ${noun} settled (${parts.join(', ')})`;
}

function entryDetails(entry: NoticeEntry): Record<string, unknown> {
  return {
    noticeId: randomUUID(),
    key: entry.key,
    kind: entry.kind,
    identity: {
      taskId: entry.taskId,
      paneId: entry.paneId,
      name: entry.name,
      sessionId: entry.sessionId,
      sessionFile: entry.sessionFile,
    },
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    ...(entry.dialogKind ? { dialogKind: entry.dialogKind } : {}),
    ...(entry.dialogTitle ? { dialogTitle: entry.dialogTitle } : {}),
    ...(entry.elapsedMs !== undefined ? { elapsedMs: entry.elapsedMs } : {}),
    ...(entry.thresholdMs !== undefined ? { thresholdMs: entry.thresholdMs } : {}),
    ...(entry.thinking ? { thinking: entry.thinking } : {}),
    ...(entry.toolActive ? { toolActive: true } : {}),
  };
}

export interface NoticeBatcherDeps {
  send(payload: NoticeBatchPayload): void;
  /** True while the parent agent is running; queued notices wait for `onParentSettled`. */
  busy: () => boolean;
  progress?: () => NoticeProgress | null;
  timers?: NoticeTimers;
  debounceMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  maxNotices?: number;
  /** Previously delivered keys (persisted across parent restarts). */
  seenKeys?: Iterable<string>;
  /** Called after a message is delivered so callers can persist the delivered keys. */
  onDelivered?: (keys: readonly string[]) => void;
}

export interface NoticeBatcher {
  /** Returns 'sent' when delivered immediately, 'queued' while busy/debouncing, 'duplicate' for seen keys. */
  queue(entry: NoticeEntry): 'sent' | 'queued' | 'duplicate';
  /** Deliver pending notices now when the parent is idle; false when busy or empty. */
  flush(): boolean;
  /** Call from `agent_settled`: parent is idle again, deliver whatever accumulated. */
  onParentSettled(): boolean;
  /** Drop pending notices/timers on session shutdown while keeping delivered-key dedupe. */
  reset(): void;
  pendingCount(): number;
  dispose(): void;
}

export function createNoticeBatcher(deps: NoticeBatcherDeps): NoticeBatcher {
  const timers = deps.timers ?? defaultTimers;
  const now = deps.now ?? (() => Date.now());
  const debounceMs = Math.max(0, deps.debounceMs ?? DEFAULT_NOTICE_DEBOUNCE_MS);
  const maxWaitMs = Math.max(debounceMs, deps.maxWaitMs ?? DEFAULT_NOTICE_MAX_WAIT_MS);
  const maxNotices = Math.max(1, deps.maxNotices ?? MAX_NOTICES_PER_MESSAGE);
  let pending: NoticeEntry[] = [];
  let debounceTimer: unknown = null;
  let maxWaitTimer: unknown = null;
  let disposed = false;
  // Bounded insertion-ordered set: duplicate status events never double-notify.
  const seen = new Set<string>();
  const SEEN_LIMIT = 2_048;

  function remember(key: string): void {
    seen.add(key);
    if (seen.size > SEEN_LIMIT) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  }

  function clearTimers(): void {
    if (debounceTimer !== null) {
      timers.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      timers.clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  /** Trailing debounce: every new notice pushes the short timer out, capped by the first-notice max wait. */
  function armTimers(): void {
    if (debounceTimer !== null) {
      timers.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    debounceTimer = timers.setTimeout(() => {
      debounceTimer = null;
      if (maxWaitTimer !== null) {
        timers.clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      flush();
    }, debounceMs);
    if (maxWaitTimer === null) {
      maxWaitTimer = timers.setTimeout(() => {
        maxWaitTimer = null;
        if (debounceTimer !== null) {
          timers.clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        flush();
      }, maxWaitMs);
    }
  }

  function flush(): boolean {
    if (disposed) return false;
    if (deps.busy()) return false;
    if (pending.length === 0) {
      clearTimers();
      return false;
    }
    clearTimers();
    const entries = pending.slice(0, maxNotices);
    const omitted = pending.length - entries.length;
    const progress = deps.progress?.() ?? null;
    const lines = ['[Automatic notice from the pi-hc extension]'];
    for (const entry of entries) lines.push(formatNoticeEntry(entry));
    if (omitted > 0) lines.push(`… +${omitted} more notices omitted; inspect children with hc_agents action list.`);
    const progressLine = progress ? formatNoticeProgress(progress) : null;
    if (progressLine) lines.push(progressLine);
    const details: NoticeDetails = {
      version: 1,
      type: 'pi-hc-notice',
      messageId: randomUUID(),
      ts: new Date(now()).toISOString(),
      notices: entries.map(entryDetails),
      omitted,
      progress,
    };
    try {
      deps.send({ content: lines.join('\n'), details });
    } catch (error) {
      swallow('notice-batcher.send', error);
      // Keep the notices queued for a later flush instead of losing them.
      pending = [...entries, ...pending.slice(maxNotices)];
      armTimers();
      return false;
    }
    pending = pending.slice(entries.length);
    if (pending.length > 0) armTimers();
    try {
      deps.onDelivered?.(entries.map((entry) => entry.key));
    } catch (error) { swallow('notice-batcher.onDelivered', error); }
    return true;
  }

  for (const key of deps.seenKeys ?? []) {
    if (typeof key === 'string' && key && !seen.has(key)) remember(key);
  }

  return {
    queue(entry) {
      if (disposed || seen.has(entry.key)) return 'duplicate';
      remember(entry.key);
      pending.push(entry);
      if (isUrgentNotice(entry.kind)) {
        if (deps.busy()) return 'queued';
        return flush() ? 'sent' : 'queued';
      }
      if (deps.busy()) return 'queued';
      armTimers();
      return 'queued';
    },
    flush,
    onParentSettled() {
      if (pending.length === 0) return false;
      return flush();
    },
    reset() {
      clearTimers();
      pending = [];
    },
    pendingCount: () => pending.length,
    dispose() {
      disposed = true;
      clearTimers();
      pending = [];
    },
  };
}
