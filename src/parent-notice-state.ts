/**
 * Pure state machine for parent-side automatic notices (no fs, timers, Pi events or socket I/O).
 *
 * `reduceParentNotice(state, event)` takes plain decoded snapshots and returns plain data plus a
 * description of effects (`notice` entries and `account_usage` requests) and the next stall deadline.
 * The runtime adapter in `parent-notices.ts` owns the watch, timers, Pi session events and journal
 * reads. Following Herdr's "state is separated from runtime" rule keeps all transition/recovery
 * decisions testable without PTYs, async or wall-clock timing.
 */
import type { CoreStatus, TerminalInfo } from './core-client.ts';
import {
  ACTIVITY_LABEL_KEY,
  AGENT_LABEL_KEY,
  AGENT_LABEL_VALUE,
  TOOL_ACTIVE_LABEL_KEY,
} from './family-core.ts';
import type { HistoryEntry } from './history-store.ts';
import type { NoticeEntry, NoticeKind } from './notice-batcher.ts';
import { isThinkingLevel, type ThinkingLevel } from './thinking.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from './transcript-core.ts';

const MAX_ERROR_LENGTH = 2_000;
const MAX_DIALOG_TITLE_LENGTH = 500;
const REPORT_SLACK_MS = 100;

/** Default stall threshold at the base thinking level (matches pi-subagents' 60s needs-attention base). */
export const STALL_BASE_MS = 60_000;
/** While a child tool call is executing, use a longer attention threshold (4 minutes). */
export const STALL_TOOL_ACTIVE_MS = 240_000;

const STALL_MULTIPLIER: Record<ThinkingLevel, number> = {
  off: 1,
  minimal: 1,
  low: 1,
  medium: 2,
  high: 5,
  xhigh: 10,
  max: 10,
};

/** `medium` ×2 (2m), `high` ×5 (5m), `xhigh`/`max` ×10 (10m); tool-active raises the floor to 4m. */
export function stallThresholdMs(
  thinking: ThinkingLevel | null,
  overrideMs?: number,
  toolActive = false,
  toolOverrideMs?: number,
): number {
  const base = typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs >= 0
    ? overrideMs
    : STALL_BASE_MS * (thinking ? STALL_MULTIPLIER[thinking] : 1);
  if (!toolActive) return base;
  const toolThreshold = typeof toolOverrideMs === 'number' && Number.isFinite(toolOverrideMs) && toolOverrideMs >= 0
    ? toolOverrideMs
    : STALL_TOOL_ACTIVE_MS;
  return Math.max(base, toolThreshold);
}

export interface ParentNoticeChild {
  terminal: TerminalInfo;
  status: CoreStatus;
  taskId: string | null;
  thinking: ThinkingLevel | null;
  runStartAt: number | null;
  lastProgressAt: number | null;
  stallNotified: boolean;
  lastSilentNoticeAt: number | null;
}

export interface ParentNoticeState {
  readonly active: boolean;
  readonly startedAt: number;
  readonly children: Readonly<Record<string, ParentNoticeChild>>;
  readonly hadSnapshot: boolean;
  readonly disconnectedAt: number | null;
  readonly recoveringGapStart: number | null;
}

export interface ParentNoticeSnapshotEvent {
  type: 'snapshot';
  now: number;
  connected: boolean;
  terminals: readonly TerminalInfo[];
  history: readonly HistoryEntry[];
  /** Report timestamps from a child pane in the parent's inbox (queried only for silent_done checks). */
  reportTimes: (paneId: string) => readonly number[];
  parentId: string;
  stallAfterMs?: number;
  stallToolAfterMs?: number;
}

export type ParentNoticeEvent =
  | { type: 'session_start'; now: number }
  | { type: 'session_stop' }
  | { type: 'disconnected'; now: number }
  | ParentNoticeSnapshotEvent;

export type ParentNoticeEffect =
  | { type: 'notice'; entry: NoticeEntry }
  | { type: 'account_usage'; terminal: TerminalInfo; taskId: string | null };

export interface ParentNoticeResult {
  state: ParentNoticeState;
  effects: readonly ParentNoticeEffect[];
  /** Absolute timestamp for the next stall reminder, or null when none is pending (or disconnected). */
  stallDeadline: number | null;
}

export function createParentNoticeState(now: number): ParentNoticeState {
  return {
    active: false,
    startedAt: now,
    children: {},
    hadSnapshot: false,
    disconnectedAt: null,
    recoveringGapStart: null,
  };
}

function isToolActive(terminal: TerminalInfo): boolean {
  return terminal.labels[TOOL_ACTIVE_LABEL_KEY] === '1';
}

interface NoticeExtras {
  error?: string;
  dialogKind?: string | null;
  dialogTitle?: string | null;
  elapsedMs?: number;
  thresholdMs?: number;
  thinking?: ThinkingLevel | null;
  toolActive?: boolean;
}

function makeEntry(
  kind: NoticeKind,
  key: string,
  terminal: TerminalInfo,
  child: ParentNoticeChild,
  extras: NoticeExtras = {},
): NoticeEntry {
  return {
    key,
    kind,
    paneId: terminal.id,
    name: terminal.name,
    taskId: child.taskId,
    sessionId: terminal.labels[SESSION_ID_LABEL_KEY] ?? null,
    sessionFile: terminal.labels[SESSION_FILE_LABEL_KEY] ?? null,
    ...(extras.error !== undefined ? { error: extras.error } : {}),
    ...(extras.dialogKind !== undefined ? { dialogKind: extras.dialogKind } : {}),
    ...(extras.dialogTitle !== undefined ? { dialogTitle: extras.dialogTitle } : {}),
    ...(extras.elapsedMs !== undefined ? { elapsedMs: extras.elapsedMs } : {}),
    ...(extras.thresholdMs !== undefined ? { thresholdMs: extras.thresholdMs } : {}),
    ...(extras.thinking !== undefined ? { thinking: extras.thinking } : {}),
    ...(extras.toolActive ? { toolActive: true } : {}),
  };
}

function emitError(child: ParentNoticeChild, terminal: TerminalInfo, effects: ParentNoticeEffect[]): void {
  const raw = terminal.statusMsg?.trim() || 'The model request failed without an error message.';
  const error = raw.length > MAX_ERROR_LENGTH ? `${raw.slice(0, MAX_ERROR_LENGTH)}…` : raw;
  effects.push({
    type: 'notice',
    entry: makeEntry('error', `error:${terminal.id}:${terminal.statusMs ?? terminal.turn}`, terminal, child, { error }),
  });
}

function emitBlocked(child: ParentNoticeChild, terminal: TerminalInfo, effects: ParentNoticeEffect[]): void {
  const raw = terminal.statusMsg?.trim() ?? '';
  // OSC 7501 carries the first line of the dialog title; bound and first-line it defensively.
  const title = raw ? raw.split(/\r?\n/, 1)[0]!.slice(0, MAX_DIALOG_TITLE_LENGTH) : null;
  effects.push({
    type: 'notice',
    entry: makeEntry(
      'blocked',
      `blocked:${terminal.id}:${terminal.statusMs ?? terminal.turn}:${terminal.statusKind ?? ''}`,
      terminal,
      child,
      { dialogKind: terminal.statusKind, dialogTitle: title },
    ),
  });
}

function emitAborted(child: ParentNoticeChild, terminal: TerminalInfo, effects: ParentNoticeEffect[]): void {
  effects.push({
    type: 'notice',
    entry: makeEntry('aborted', `aborted:${terminal.id}:${terminal.statusMs ?? terminal.turn}`, terminal, child),
  });
}

function settleUsage(child: ParentNoticeChild, terminal: TerminalInfo, effects: ParentNoticeEffect[]): void {
  effects.push({ type: 'account_usage', terminal, taskId: child.taskId });
}

function emitSilentDoneIfNeeded(
  child: ParentNoticeChild,
  terminal: TerminalInfo,
  runStartAt: number,
  nowMs: number,
  reportTimes: (paneId: string) => readonly number[],
  effects: ParentNoticeEffect[],
): ParentNoticeChild {
  const times = reportTimes(terminal.id);
  const lastReport = times.length > 0 ? Math.max(...times) : -Infinity;
  if (lastReport >= runStartAt - REPORT_SLACK_MS) return child;
  const lastSilent = child.lastSilentNoticeAt;
  // Once per child until it reports to its parent again.
  if (lastSilent !== null && !(lastReport > lastSilent)) return child;
  const next: ParentNoticeChild = { ...child, lastSilentNoticeAt: nowMs };
  effects.push({
    type: 'notice',
    entry: makeEntry('silent_done', `silent_done:${terminal.id}:${runStartAt}`, terminal, next),
  });
  return next;
}

interface HistoryIndex {
  byPane: Map<string, HistoryEntry>;
  bySessionFile: Map<string, HistoryEntry>;
}

function buildHistoryIndex(rows: readonly HistoryEntry[]): HistoryIndex {
  const byPane = new Map<string, HistoryEntry>();
  const bySessionFile = new Map<string, HistoryEntry>();
  for (const row of rows) {
    const pane = byPane.get(row.paneId);
    if (!pane || row.createdAt > pane.createdAt) byPane.set(row.paneId, row);
    if (row.sessionFile !== null) {
      const session = bySessionFile.get(row.sessionFile);
      if (!session || row.createdAt > session.createdAt) bySessionFile.set(row.sessionFile, row);
    }
  }
  return { byPane, bySessionFile };
}

/** Latest history row matching the terminal pane or session file, preserving old identity on missing rows. */
function resolveIdentity(
  index: HistoryIndex,
  terminal: TerminalInfo,
  fallback?: Pick<ParentNoticeChild, 'taskId' | 'thinking'>,
): Pick<ParentNoticeChild, 'taskId' | 'thinking'> {
  const pane = index.byPane.get(terminal.id) ?? null;
  const sessionFile = terminal.labels[SESSION_FILE_LABEL_KEY] ?? null;
  const session = sessionFile ? (index.bySessionFile.get(sessionFile) ?? null) : null;
  let row: HistoryEntry | null = null;
  if (pane && session) row = session.createdAt > pane.createdAt ? session : pane;
  else row = pane ?? session;
  return {
    taskId: row?.taskId ?? fallback?.taskId ?? null,
    thinking: row?.thinking && isThinkingLevel(row.thinking) ? row.thinking : (fallback?.thinking ?? null),
  };
}

function baseChild(
  terminal: TerminalInfo,
  identity: Pick<ParentNoticeChild, 'taskId' | 'thinking'>,
): ParentNoticeChild {
  return {
    terminal,
    status: terminal.status,
    ...identity,
    runStartAt: null,
    lastProgressAt: null,
    stallNotified: false,
    lastSilentNoticeAt: null,
  };
}

function observeBaseline(
  child: ParentNoticeChild,
  terminal: TerminalInfo,
  nowMs: number,
  startedAt: number,
  effects: ParentNoticeEffect[],
): ParentNoticeChild {
  if (terminal.state === 'finished') {
    settleUsage(child, terminal, effects);
    return { ...child, terminal, status: terminal.status };
  }
  const recent = terminal.statusMs !== null && terminal.statusMs >= startedAt - 1_000;
  if (terminal.status === 'working') {
    return { ...child, terminal, runStartAt: terminal.statusMs ?? nowMs, lastProgressAt: nowMs };
  }
  if (terminal.status === 'blocked') {
    const next = { ...child, terminal, runStartAt: terminal.statusMs ?? nowMs };
    if (recent) emitBlocked(next, terminal, effects);
    return next;
  }
  if (terminal.status === 'error') {
    const next = { ...child, terminal };
    if (recent) emitError(next, terminal, effects);
    settleUsage(next, terminal, effects);
    return next;
  }
  if (terminal.status === 'done' || terminal.status === 'idle') {
    const next = { ...child, terminal };
    // Reconcile usage idempotently after a parent restart; no notice for pre-existing states.
    settleUsage(next, terminal, effects);
    return next;
  }
  return { ...child, terminal, status: terminal.status };
}

/** First snapshot after a watch reconnect: reconstruct notices/accounting missed during the gap. */
function observeRecovered(
  child: ParentNoticeChild,
  terminal: TerminalInfo,
  gapStart: number,
  nowMs: number,
  reportTimes: (paneId: string) => readonly number[],
  effects: ParentNoticeEffect[],
): ParentNoticeChild {
  const base: ParentNoticeChild = { ...child, terminal, status: terminal.status };
  if (terminal.state === 'finished') {
    settleUsage(base, terminal, effects);
    return base;
  }
  if (terminal.status === 'working') {
    return {
      ...base,
      runStartAt: terminal.statusMs ?? nowMs,
      lastProgressAt: nowMs,
      stallNotified: false,
    };
  }
  if (terminal.status === 'blocked') {
    const next: ParentNoticeChild = { ...base, runStartAt: terminal.statusMs ?? gapStart, lastProgressAt: null };
    emitBlocked(next, terminal, effects);
    return next;
  }
  if (terminal.status === 'error') {
    const next: ParentNoticeChild = { ...base, runStartAt: null, lastProgressAt: null };
    emitError(next, terminal, effects);
    settleUsage(next, terminal, effects);
    return next;
  }
  if (terminal.status === 'done') {
    const runStartAt = terminal.createdMs !== null && terminal.createdMs >= gapStart
      ? terminal.createdMs
      : gapStart;
    let next: ParentNoticeChild = { ...base, runStartAt, lastProgressAt: null };
    next = emitSilentDoneIfNeeded(next, terminal, runStartAt, nowMs, reportTimes, effects);
    settleUsage(next, terminal, effects);
    return { ...next, runStartAt: null };
  }
  if (terminal.status === 'idle') {
    const next: ParentNoticeChild = { ...base, runStartAt: null, lastProgressAt: null };
    // A brand-new idle child may simply not have received its first task yet; only an already
    // existing child turning idle during the outage is treated as aborted.
    const existedBeforeGap = terminal.createdMs === null || terminal.createdMs < gapStart;
    if (existedBeforeGap) emitAborted(next, terminal, effects);
    settleUsage(next, terminal, effects);
    return next;
  }
  return base;
}

function observeTransition(
  child: ParentNoticeChild,
  terminal: TerminalInfo,
  nowMs: number,
  reportTimes: (paneId: string) => readonly number[],
  effects: ParentNoticeEffect[],
): ParentNoticeChild {
  const previous = child.terminal;
  const prevStatus = child.status;
  const nextBase: ParentNoticeChild = { ...child, terminal, status: terminal.status };
  if (terminal.state === 'finished') {
    const shouldAccount = previous.state === 'live';
    const next: ParentNoticeChild = {
      ...nextBase,
      runStartAt: null,
      lastProgressAt: null,
      stallNotified: false,
    };
    if (shouldAccount) settleUsage(next, terminal, effects);
    return next;
  }
  if (terminal.status === prevStatus) {
    let next = nextBase;
    if (terminal.status === 'working') {
      const activityChanged = (terminal.labels[ACTIVITY_LABEL_KEY] ?? null) !== (previous.labels[ACTIVITY_LABEL_KEY] ?? null);
      const toolActiveChanged = isToolActive(terminal) !== isToolActive(previous);
      const turnAdvanced = terminal.turn !== previous.turn;
      if (activityChanged || toolActiveChanged || turnAdvanced) {
        next = { ...next, lastProgressAt: nowMs, stallNotified: false };
      }
    }
    return next;
  }
  if (terminal.status === 'working') {
    if (prevStatus === 'blocked') {
      const runStartAt = child.runStartAt === null ? (terminal.statusMs ?? nowMs) : child.runStartAt;
      return { ...nextBase, runStartAt, lastProgressAt: nowMs, stallNotified: false };
    }
    return {
      ...nextBase,
      runStartAt: terminal.statusMs ?? nowMs,
      lastProgressAt: nowMs,
      stallNotified: false,
    };
  }
  if (terminal.status === 'blocked') {
    const runStartAt = child.runStartAt === null ? (terminal.statusMs ?? nowMs) : child.runStartAt;
    const next: ParentNoticeChild = { ...nextBase, runStartAt, lastProgressAt: null };
    emitBlocked(next, terminal, effects);
    return next;
  }
  if (terminal.status === 'error') {
    const next: ParentNoticeChild = {
      ...nextBase,
      runStartAt: null,
      lastProgressAt: null,
      stallNotified: false,
    };
    emitError(next, terminal, effects);
    settleUsage(next, terminal, effects);
    return next;
  }
  if (terminal.status === 'done' || terminal.status === 'idle') {
    const wasActive = prevStatus === 'working' || prevStatus === 'blocked'
      || (prevStatus !== 'done' && prevStatus !== 'idle' && prevStatus !== 'error' && child.runStartAt !== null);
    const runStartAt = child.runStartAt ?? terminal.statusMs ?? nowMs;
    let next: ParentNoticeChild = {
      ...nextBase,
      runStartAt: null,
      lastProgressAt: null,
      stallNotified: false,
    };
    if (wasActive) {
      if (terminal.status === 'idle') emitAborted(next, terminal, effects);
      else next = emitSilentDoneIfNeeded(next, terminal, runStartAt, nowMs, reportTimes, effects);
      settleUsage(next, terminal, effects);
    }
    return next;
  }
  return nextBase;
}

function checkStalls(
  children: Record<string, ParentNoticeChild>,
  event: ParentNoticeSnapshotEvent,
  effects: ParentNoticeEffect[],
): void {
  for (const [id, child] of Object.entries(children)) {
    if (child.terminal.state !== 'live' || child.status !== 'working') continue;
    if (child.runStartAt === null) continue;
    let current = child;
    if (current.lastProgressAt === null) {
      current = { ...current, lastProgressAt: current.runStartAt };
      children[id] = current;
    }
    const toolActive = isToolActive(current.terminal);
    const threshold = stallThresholdMs(current.thinking, event.stallAfterMs, toolActive, event.stallToolAfterMs);
    const lastProgressAt = current.lastProgressAt ?? current.runStartAt;
    if (lastProgressAt === null) continue;
    const elapsed = event.now - lastProgressAt;
    if (current.stallNotified || elapsed < threshold) continue;
    const notified: ParentNoticeChild = { ...current, stallNotified: true };
    children[id] = notified;
    effects.push({
      type: 'notice',
      entry: makeEntry(
        'stalled',
        `stalled:${current.terminal.id}:${lastProgressAt}`,
        current.terminal,
        notified,
        {
          elapsedMs: elapsed,
          thresholdMs: threshold,
          thinking: current.thinking,
          ...(toolActive ? { toolActive: true } : {}),
        },
      ),
    });
  }
}

function nextStallDeadline(
  children: Readonly<Record<string, ParentNoticeChild>>,
  event: ParentNoticeSnapshotEvent,
): number | null {
  let nextDeadline: number | null = null;
  for (const child of Object.values(children)) {
    if (child.status !== 'working' || child.terminal.state !== 'live') continue;
    if (child.stallNotified) continue;
    const last = child.lastProgressAt ?? child.runStartAt;
    if (last === null) continue;
    const threshold = stallThresholdMs(
      child.thinking,
      event.stallAfterMs,
      isToolActive(child.terminal),
      event.stallToolAfterMs,
    );
    const deadline = last + threshold;
    if (nextDeadline === null || deadline < nextDeadline) nextDeadline = deadline;
  }
  return nextDeadline;
}

function reduceSnapshot(state: ParentNoticeState, event: ParentNoticeSnapshotEvent): ParentNoticeResult {
  if (!state.active || !event.connected) return { state, effects: [], stallDeadline: null };
  const history = buildHistoryIndex(event.history);
  const effects: ParentNoticeEffect[] = [];
  let disconnectedAt = state.disconnectedAt;
  let recoveringGapStart = state.recoveringGapStart;
  if (disconnectedAt !== null) {
    if (state.hadSnapshot) recoveringGapStart = disconnectedAt;
    disconnectedAt = null;
  }
  const gapStart = state.hadSnapshot ? recoveringGapStart : null;

  const observed = event.terminals.filter((terminal) =>
    terminal.id !== event.parentId
    && terminal.parent === event.parentId
    && terminal.labels[AGENT_LABEL_KEY] === AGENT_LABEL_VALUE);
  const observedIds = new Set(observed.map((terminal) => terminal.id));
  const children: Record<string, ParentNoticeChild> = {};
  for (const [id, child] of Object.entries(state.children)) {
    if (observedIds.has(id)) children[id] = child;
  }
  for (const terminal of observed) {
    const existing = children[terminal.id];
    const identity = resolveIdentity(history, terminal, existing);
    if (!existing) {
      const base = baseChild(terminal, identity);
      children[terminal.id] = gapStart !== null
        ? observeRecovered(base, terminal, gapStart, event.now, event.reportTimes, effects)
        : observeBaseline(base, terminal, event.now, state.startedAt, effects);
    } else {
      children[terminal.id] = observeTransition({ ...existing, ...identity }, terminal, event.now, event.reportTimes, effects);
    }
  }

  const nextState: ParentNoticeState = {
    ...state,
    children,
    hadSnapshot: true,
    disconnectedAt,
    recoveringGapStart: gapStart !== null ? null : recoveringGapStart,
  };
  checkStalls(children, event, effects);
  const stallDeadline = nextStallDeadline(children, event);
  return { state: nextState, effects, stallDeadline };
}

export function reduceParentNotice(state: ParentNoticeState, event: ParentNoticeEvent): ParentNoticeResult {
  switch (event.type) {
    case 'session_start':
      return { state: { ...createParentNoticeState(event.now), active: true }, effects: [], stallDeadline: null };
    case 'session_stop':
      return {
        state: {
          ...state,
          active: false,
          children: {},
          hadSnapshot: false,
          disconnectedAt: null,
          recoveringGapStart: null,
        },
        effects: [],
        stallDeadline: null,
      };
    case 'disconnected': {
      if (!state.active || state.disconnectedAt !== null) {
        return { state, effects: [], stallDeadline: null };
      }
      return { state: { ...state, disconnectedAt: event.now }, effects: [], stallDeadline: null };
    }
    case 'snapshot':
      return reduceSnapshot(state, event);
  }
}
