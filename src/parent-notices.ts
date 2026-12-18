/**
 * Runtime adapter for parent-side automatic notices. All transition/recovery decisions live in
 * the pure state machine (`parent-notice-state.ts`); this module owns only runtime concerns:
 * the core children watch, session/agent events, stall timers, inbox reads, notice batcher delivery
 * and usage-accounting callbacks. Session shutdown resets state and drops pending notices.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { CoreClientLike, CoreEnv, TerminalInfo, WorkerWatch } from './core-client.ts';
import type { HistoryEntry } from './history-store.ts';
import { listInbox } from './message-journal.ts';
import {
  createNoticeBatcher,
  type NoticeBatchPayload,
  type NoticeProgress,
  type NoticeProgressChild,
  type NoticeTimers,
} from './notice-batcher.ts';
import { createNoticeKeyStore, type NoticeKeyStore } from './notice-store.ts';
import {
  createParentNoticeState,
  reduceParentNotice,
  type ParentNoticeResult,
  type ParentNoticeState,
} from './parent-notice-state.ts';
import { swallow } from './swallow.ts';

export type { NoticeEntry, NoticeKind, NoticeProgress } from './notice-batcher.ts';
export {
  STALL_BASE_MS,
  STALL_TOOL_ACTIVE_MS,
  stallThresholdMs,
} from './parent-notice-state.ts';

export interface ParentNoticesDeps {
  client: Pick<CoreClientLike, 'watchChildren'>;
  env: CoreEnv;
  /** Delegation ledger rows (`history.jsonl` tree) for taskId/thinking identity lookup. */
  readHistory?: () => readonly HistoryEntry[];
  /** Mirror a settled child's own usage into this parent session (see `usage-ledger`). */
  accountUsage?: (terminal: TerminalInfo, meta: { taskId: string | null }) => Promise<unknown> | unknown;
  /** Delivered notice key persistence; defaults to `<agentRoot>/pi-hc/notices/<agent>.jsonl`. */
  noticeStore?: NoticeKeyStore;
  now?: () => number;
  timers?: NoticeTimers;
  debounceMs?: number;
  maxWaitMs?: number;
  /** Fixed stall threshold override (tests); default scales 60s by the child's thinking level. */
  stallAfterMs?: number;
  /** Fixed tool-active stall threshold override (tests). */
  stallToolAfterMs?: number;
}

export interface ParentNoticesRuntime {
  /** Re-evaluate from the current watch snapshot and emit any due stalls. */
  tick(): void;
  dispose(): void;
}

export function registerParentNotices(
  pi: Pick<ExtensionAPI, 'on' | 'sendMessage'>,
  deps: ParentNoticesDeps,
): ParentNoticesRuntime {
  const { client, env } = deps;
  const now = deps.now ?? (() => Date.now());
  const timers = deps.timers ?? {
    setTimeout(handler: () => void, ms: number): unknown {
      const timer = setTimeout(handler, ms);
      timer.unref?.();
      return timer;
    },
    clearTimeout(handle: unknown): void {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
  const store = deps.noticeStore ?? createNoticeKeyStore(env.terminalId);
  const unsubscribers: Array<() => void> = [];
  let state: ParentNoticeState = createParentNoticeState(now());
  let disposed = false;
  let parentBusy = false;
  let watch: WorkerWatch | null = null;
  let unsubscribeWatch: (() => void) | null = null;
  let stallTimer: unknown = null;

  function loadSeenKeys(): string[] {
    try {
      return store.load();
    } catch (error) {
      swallow('parent-notices.loadSeenKeys', error);
      return [];
    }
  }

  function progressSnapshot(): NoticeProgress | null {
    let total = 0;
    let settled = 0;
    let working = 0;
    let blocked = 0;
    let idle = 0;
    const children: NoticeProgressChild[] = [];
    for (const child of Object.values(state.children)) {
      const terminal = child.terminal;
      if (terminal.parent !== env.terminalId) continue;
      const isSettled = terminal.state === 'finished' || terminal.status === 'done' || terminal.status === 'error';
      total += 1;
      if (isSettled) settled += 1;
      else if (terminal.status === 'working') working += 1;
      else if (terminal.status === 'blocked') blocked += 1;
      else idle += 1;
      children.push({
        address: terminal.id,
        taskId: child.taskId,
        status: terminal.status === 'unknown' ? null : terminal.status,
        state: terminal.state,
        settled: isSettled,
      });
    }
    if (total === 0) return null;
    children.sort((a, b) => a.address.localeCompare(b.address));
    return { settled, total, working, blocked, idle, children };
  }

  const batcher = createNoticeBatcher({
    send: (payload: NoticeBatchPayload) => {
      pi.sendMessage(
        {
          customType: 'pi-hc-notice',
          content: payload.content,
          display: true,
          details: payload.details,
        },
        { triggerTurn: true, deliverAs: 'followUp' },
      );
    },
    busy: () => parentBusy,
    progress: () => progressSnapshot(),
    seenKeys: loadSeenKeys(),
    onDelivered: (keys) => store.record(keys),
    ...(deps.timers ? { timers: deps.timers } : {}),
    ...(deps.debounceMs !== undefined ? { debounceMs: deps.debounceMs } : {}),
    ...(deps.maxWaitMs !== undefined ? { maxWaitMs: deps.maxWaitMs } : {}),
    now,
  });

  function clearStallTimer(): void {
    if (stallTimer !== null) {
      timers.clearTimeout(stallTimer);
      stallTimer = null;
    }
  }

  function scheduleStallTimer(deadline: number | null, nowMs: number): void {
    clearStallTimer();
    if (disposed || !state.active || deadline === null) return;
    stallTimer = timers.setTimeout(() => {
      stallTimer = null;
      refresh();
    }, Math.max(0, deadline - nowMs));
  }

  function applyResult(result: ParentNoticeResult): void {
    state = result.state;
    for (const effect of result.effects) {
      if (effect.type === 'notice') {
        batcher.queue(effect.entry);
        continue;
      }
      if (!deps.accountUsage) continue;
      try {
        void Promise.resolve(deps.accountUsage(effect.terminal, { taskId: effect.taskId })).catch((error) => {
          swallow('parent-notices.accountUsage', error);
        });
      } catch (error) { swallow('parent-notices.accountUsage', error); }
    }
    scheduleStallTimer(result.stallDeadline, now());
  }

  function historyRows(): readonly HistoryEntry[] {
    try {
      return deps.readHistory?.() ?? [];
    } catch (error) {
      swallow('parent-notices.readHistory', error);
      return [];
    }
  }

  function refresh(): void {
    if (disposed || !state.active || !watch || !watch.connected) return;
    let inbox: ReturnType<typeof listInbox> | null = null;
    const reportTimes = (paneId: string): readonly number[] => {
      try {
        if (inbox === null) inbox = listInbox(env.terminalId, true);
        return inbox
          .filter((record) => record.source === paneId)
          .map((record) => Date.parse(record.timestamp))
          .filter((ms) => Number.isFinite(ms));
      } catch (error) {
        swallow('parent-notices.reportTimes', error);
        return [];
      }
    };
    const result = reduceParentNotice(state, {
      type: 'snapshot',
      now: now(),
      connected: watch.connected,
      terminals: watch.list(),
      history: historyRows(),
      reportTimes,
      parentId: env.terminalId,
      ...(deps.stallAfterMs !== undefined ? { stallAfterMs: deps.stallAfterMs } : {}),
      ...(deps.stallToolAfterMs !== undefined ? { stallToolAfterMs: deps.stallToolAfterMs } : {}),
    });
    applyResult(result);
  }

  function onWatchChange(): void {
    if (disposed || !state.active || !watch) return;
    if (!watch.connected) {
      applyResult(reduceParentNotice(state, { type: 'disconnected', now: now() }));
      return;
    }
    refresh();
  }

  function detachWatch(): void {
    if (unsubscribeWatch) {
      unsubscribeWatch();
      unsubscribeWatch = null;
    }
    watch = null;
  }

  function resetRuntimeSession(): void {
    parentBusy = false;
    clearStallTimer();
    batcher.reset();
  }

  function startSession(): void {
    if (disposed) return;
    detachWatch();
    resetRuntimeSession();
    applyResult(reduceParentNotice(state, { type: 'session_start', now: now() }));
    const nextWatch = client.watchChildren();
    watch = nextWatch;
    unsubscribeWatch = nextWatch.onChange(onWatchChange);
    void nextWatch.ready().then((ok) => {
      if (!ok || disposed || watch !== nextWatch || !state.active) return;
      refresh();
    });
  }

  function stopSession(): void {
    detachWatch();
    resetRuntimeSession();
    applyResult(reduceParentNotice(state, { type: 'session_stop' }));
  }

  const addListener = (event: string, handler: (...args: unknown[]) => unknown): void => {
    const off = (pi.on as (name: string, fn: (...args: unknown[]) => unknown) => unknown)(event, handler);
    if (typeof off === 'function') unsubscribers.push(off as () => void);
  };
  addListener('session_start', () => startSession());
  addListener('session_shutdown', () => stopSession());
  addListener('agent_start', () => {
    parentBusy = true;
  });
  addListener('agent_settled', () => {
    parentBusy = false;
    if (!state.active) return;
    batcher.onParentSettled();
    refresh();
  });

  return {
    tick() {
      refresh();
    },
    dispose() {
      disposed = true;
      detachWatch();
      clearStallTimer();
      batcher.dispose();
      applyResult(reduceParentNotice(state, { type: 'session_stop' }));
      for (const off of unsubscribers) {
        try { off(); } catch (error) { swallow('parent-notices.unsubscribe', error); }
      }
      unsubscribers.length = 0;
    },
  };
}
