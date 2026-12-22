/**
 * Minimal FleetView-style static Pi TUI widget listing live direct subagents. It sits above the
 * editor by default (configurable with pi-hc.widgetPlacement) and shows a compact summary line
 * plus one static row per child with elapsed time, task/activity, turns, tool-call steps and
 * footer-style token/cache/context stats. No interactive navigation or actions. Herdr itself
 * shows the full app sidebar from hc status; this widget only mirrors the current session's
 * direct children. Elapsed freezes once a child reports a completion state.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  SessionMetricsReader,
  baseAgentMetrics,
  formatAgentTokenStats,
  formatElapsed,
  type AgentMetrics,
  type MetricsTarget,
} from './agent-metrics.ts';
import type { CoreClientLike, CoreEnv, TerminalInfo, WorkerWatch } from './core-client.ts';
import { parseContextWindow } from './context-window.ts';
import {
  AGENT_LABEL_KEY,
  AGENT_LABEL_VALUE,
  CONTEXT_WINDOW_LABEL_KEY,
  summarizeFamilyTerminal,
  type FamilyTerminal,
} from './family-core.ts';
import {
  SESSION_FILE_LABEL_KEY,
  SESSION_ID_LABEL_KEY,
} from './transcript-core.ts';
import { swallow } from './swallow.ts';

export const AGENTS_WIDGET_KEY = 'pi-hc-agents';
export const AGENTS_WIDGET_REFRESH_MS = 1_500;
export type WidgetPlacement = 'aboveEditor' | 'belowEditor';
export const DEFAULT_WIDGET_PLACEMENT: WidgetPlacement = 'aboveEditor';
/** Pi truncates string-array widgets at 10 lines: header + up to 9 rows, or 8 rows + overflow. */
const MAX_WIDGET_LINES = 10;
/** Fold larger child lists: keep at most five agent rows (plus header and overflow line). */
export const AGENTS_WIDGET_MAX_ROWS = 5;
const WIDGET_ROW_LIMIT = Math.min(AGENTS_WIDGET_MAX_ROWS, MAX_WIDGET_LINES - 2);
/** Status display priority and stable summary order: working first, attention states next. */
const WIDGET_STATUS_ORDER = ['working', 'blocked', 'error', 'unknown', 'done', 'idle', 'finished'] as const;
const KNOWN_WIDGET_STATUSES = new Set<string>(WIDGET_STATUS_ORDER);

export interface LiveChild extends FamilyTerminal {
  createdMs: number | null;
  statusMs: number | null;
  finishedMs: number | null;
  turn: number;
  contextWindow: number | null;
  sessionFile: string | null;
  sessionId: string | null;
}

/** Completion states stop the elapsed clock at the state change instead of counting idle time. */
function elapsedEndMs(child: LiveChild, nowMs: number): number {
  if (child.state === 'finished') return child.finishedMs ?? child.statusMs ?? nowMs;
  if (child.status === 'done' || child.status === 'idle' || child.status === 'error') {
    return child.statusMs ?? nowMs;
  }
  return nowMs;
}

function metricsTarget(child: LiveChild): MetricsTarget {
  return {
    sessionFile: child.sessionFile,
    sessionId: child.sessionId,
    createdMs: child.createdMs,
    turn: child.turn,
    contextWindow: child.contextWindow,
  };
}

function isActiveChild(child: LiveChild): boolean {
  if (child.state === 'finished') return false;
  return child.status !== 'done' && child.status !== 'idle' && child.status !== 'error';
}

function widgetStatus(child: LiveChild): string {
  return child.status ?? (child.state === 'finished' ? 'finished' : 'unknown');
}

function statusRank(status: string): number {
  const rank = WIDGET_STATUS_ORDER.indexOf(status as (typeof WIDGET_STATUS_ORDER)[number]);
  return rank >= 0 ? rank : WIDGET_STATUS_ORDER.length;
}

function childElapsedMs(child: LiveChild, metrics: AgentMetrics, nowMs: number): number | null {
  const startMs = metrics.createdAtMs ?? child.createdMs;
  if (startMs === null) return null;
  return Math.max(0, elapsedEndMs(child, nowMs) - startMs);
}

/**
 * Stable widget ordering: working agents first, then blocked/error/unknown/done/idle/finished;
 * within a status, longest elapsed runtime first (null elapsed after timed rows).
 */
export function sortLiveChildrenForWidget(
  children: readonly LiveChild[],
  metricsByAddress?: ReadonlyMap<string, AgentMetrics>,
  nowMs = Date.now(),
): LiveChild[] {
  return children
    .map((child, index) => {
      const metrics = metricsByAddress?.get(child.address) ?? baseAgentMetrics(metricsTarget(child));
      return {
        child,
        index,
        rank: statusRank(widgetStatus(child)),
        elapsedMs: childElapsedMs(child, metrics, nowMs),
      };
    })
    .sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank;
      if (left.elapsedMs !== right.elapsedMs) {
        if (left.elapsedMs === null) return 1;
        if (right.elapsedMs === null) return -1;
        return right.elapsedMs - left.elapsedMs;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.child);
}

function widgetStatusCounts(children: readonly LiveChild[]): string[] {
  const counts = new Map<string, number>();
  for (const child of children) {
    const status = widgetStatus(child);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const ordered: string[] = [...WIDGET_STATUS_ORDER.filter((status) => counts.has(status))];
  for (const status of [...counts.keys()].sort()) {
    if (!KNOWN_WIDGET_STATUSES.has(status)) ordered.push(status);
  }
  return ordered.map((status) => `${counts.get(status) ?? 0} ${status}`);
}

/** Terminal display width: CJK/emoji count as two columns, combining marks as zero. */
function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1f64f)
    || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (/\p{Mark}/u.test(ch) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    width += codePointWidth(cp);
  }
  return width;
}

function padEndDisplay(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

/** Keep the leading task column compact without cutting CJK text in half. */
const MAX_TASK_COLUMN_WIDTH = 24;

function truncateDisplay(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) return text;
  const limit = Math.max(0, maxWidth - 1);
  let out = '';
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const charWidth = /\p{Mark}/u.test(ch) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)
      ? 0
      : codePointWidth(cp);
    if (width + charWidth > limit) break;
    out += ch;
    width += charWidth;
  }
  return `${out}…`;
}

/** FleetView-style static lines; undefined hides the widget when no child is alive. */
export function formatAgentWidgetLines(
  children: readonly LiveChild[],
  metricsByAddress?: ReadonlyMap<string, AgentMetrics>,
  nowMs = Date.now(),
): string[] | undefined {
  if (children.length === 0) return undefined;
  const sorted = sortLiveChildrenForWidget(children, metricsByAddress, nowMs);
  const shown = sorted.slice(0, WIDGET_ROW_LIMIT);
  const active = children.filter(isActiveChild).length;
  const statusSummary = widgetStatusCounts(children);
  const summary = [
    `${active} active ${active === 1 ? 'agent' : 'agents'}`,
    `${children.length} ${children.length === 1 ? 'subagent' : 'subagents'}`,
    ...statusSummary,
  ].join(' · ');
  const lines: string[] = [`  ${summary}`];

  // Fixed-width columns keep rows comparable even when tasks/activities use CJK text.
  const rows = shown.map((child) => {
    const status = widgetStatus(child);
    const taskLabel = truncateDisplay((child.task || child.name || '').trim(), MAX_TASK_COLUMN_WIDTH);
    const activity = child.activity?.trim() || '';
    const metrics = metricsByAddress?.get(child.address) ?? baseAgentMetrics(metricsTarget(child));
    const elapsed = childElapsedMs(child, metrics, nowMs);
    return [
      taskLabel,
      status,
      metrics.model ?? '',
      activity,
      elapsed === null ? '' : formatElapsed(elapsed),
      `${metrics.turns} ${metrics.turns === 1 ? 'turn' : 'turns'}`,
      `${metrics.steps} ${metrics.steps === 1 ? 'step' : 'steps'}`,
      formatAgentTokenStats(metrics) ?? '',
    ];
  });
  const columnCount = rows[0]?.length ?? 0;
  const widths = Array.from({ length: columnCount }, () => 0);
  for (const row of rows) {
    for (let index = 0; index < columnCount; index += 1) {
      widths[index] = Math.max(widths[index] ?? 0, displayWidth(row[index] ?? ''));
    }
  }
  const leadingColumns = Array.from({ length: Math.max(0, columnCount - 1) }, (_, index) => index)
    .filter((index) => (widths[index] ?? 0) > 0);
  const statsColumn = columnCount - 1;
  const hasStats = rows.some((row) => (row[statsColumn] ?? '') !== '');
  for (const row of rows) {
    const cells = leadingColumns.map((index) => padEndDisplay(row[index] ?? '', widths[index] ?? 0));
    const stats = hasStats ? row[statsColumn] ?? '' : '';
    if (stats) cells.push(stats);
    lines.push(`    ${cells.join('  ').trimEnd()}`);
  }
  if (children.length > shown.length) {
    lines.push(`  … +${children.length - shown.length} more`);
  }
  return lines;
}

export function resolveWidgetPlacement(value: unknown): WidgetPlacement {
  return typeof value === 'string' && value.trim() === 'belowEditor' ? 'belowEditor' : DEFAULT_WIDGET_PLACEMENT;
}

/** Resolve optional `pi-hc.widgetPlacement` from Pi's merged settings. */
export function widgetPlacementFromSettings(settings: unknown): WidgetPlacement {
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return DEFAULT_WIDGET_PLACEMENT;
  const section = (settings as Record<string, unknown>)['pi-hc'];
  if (section === null || typeof section !== 'object' || Array.isArray(section)) return DEFAULT_WIDGET_PLACEMENT;
  return resolveWidgetPlacement((section as Record<string, unknown>).widgetPlacement);
}

function liveChildrenFromTerminals(terminals: readonly TerminalInfo[], env: CoreEnv): LiveChild[] {
  return terminals
    .filter((terminal) =>
      terminal.state === 'live'
      && terminal.parent === env.terminalId
      && terminal.labels[AGENT_LABEL_KEY] === AGENT_LABEL_VALUE)
    .map((terminal) => ({
      ...summarizeFamilyTerminal(terminal),
      createdMs: terminal.createdMs,
      statusMs: terminal.statusMs,
      finishedMs: terminal.finishedMs,
      turn: terminal.turn,
      contextWindow: parseContextWindow(terminal.labels[CONTEXT_WINDOW_LABEL_KEY]),
      sessionFile: terminal.labels[SESSION_FILE_LABEL_KEY] ?? null,
      sessionId: terminal.labels[SESSION_ID_LABEL_KEY] ?? null,
    }));
}

export async function loadLiveChildren(
  client: Pick<CoreClientLike, 'listTerminals'>,
  env: CoreEnv,
): Promise<LiveChild[]> {
  const terminals = await client.listTerminals({ labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE } });
  return liveChildrenFromTerminals(terminals, env);
}

/** Project the shared child watch snapshot without another terminal.list RPC. */
export function liveChildrenFromWatch(watch: WorkerWatch, env: CoreEnv): LiveChild[] {
  return liveChildrenFromTerminals(watch.list(), env);
}

interface WidgetUi {
  setWidget?: (key: string, content: string[] | undefined, options?: { placement?: string }) => void;
}

interface ModelLookupRegistry {
  find(provider: string, modelId: string): { contextWindow?: number } | undefined;
}

export interface AgentsWidgetDeps {
  client: Pick<CoreClientLike, 'listTerminals' | 'fileRead' | 'watchChildren'>;
  env: CoreEnv;
  /** Periodic metrics/elapsed cadence; terminal snapshots are event-driven via watch. Pass null in tests. */
  refreshMs?: number | null;
  /** Clock override for creation/elapsed formatting tests. */
  now?: () => number;
}

export interface AgentsWidgetRuntime {
  refresh(): Promise<void>;
  stop(): void;
}

export function registerAgentsWidget(
  pi: Pick<ExtensionAPI, 'on'> & { getSettings?: () => unknown },
  deps: AgentsWidgetDeps,
): AgentsWidgetRuntime {
  const refreshMs = deps.refreshMs === undefined ? AGENTS_WIDGET_REFRESH_MS : deps.refreshMs;
  const now = deps.now ?? (() => Date.now());
  let ui: WidgetUi | null = null;
  let placement: WidgetPlacement = DEFAULT_WIDGET_PLACEMENT;
  let registry: ModelLookupRegistry | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = true;
  let lastSignature: string | null = null;
  let lastMetrics = new Map<string, AgentMetrics>();
  let watch: WorkerWatch | null = null;
  let unsubscribeWatch: (() => void) | null = null;
  let refreshPromise: Promise<void> | null = null;
  let refreshQueued = false;
  const reader = new SessionMetricsReader(deps.client, {
    resolveContextWindow: (provider, modelId) => {
      try {
        const contextWindow = registry?.find(provider, modelId)?.contextWindow;
        return typeof contextWindow === 'number' && contextWindow > 0 ? contextWindow : null;
      } catch (error) {
        swallow('widget.resolveContextWindow', error);
        return null;
      }
    },
  });

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function detachWatch(): void {
    unsubscribeWatch?.();
    unsubscribeWatch = null;
    watch = null;
  }

  function readPlacement(): WidgetPlacement {
    try {
      return widgetPlacementFromSettings(pi.getSettings?.());
    } catch (error) {
      swallow('widget.readPlacement', error);
      return DEFAULT_WIDGET_PLACEMENT;
    }
  }

  function setWidget(lines: string[] | undefined): void {
    if (!ui || typeof ui.setWidget !== 'function') return;
    try {
      ui.setWidget(AGENTS_WIDGET_KEY, lines, { placement });
    } catch (error) {
      swallow('widget.setWidget', error);
    }
  }

  function captureContext(ctx: unknown): void {
    const context = ctx as { ui?: WidgetUi; modelRegistry?: ModelLookupRegistry } | undefined;
    if (context?.ui) ui = context.ui;
    if (context?.modelRegistry) registry = context.modelRegistry;
  }

  async function collectMetrics(children: readonly LiveChild[]): Promise<Map<string, AgentMetrics>> {
    const next = new Map<string, AgentMetrics>();
    await Promise.all(children.map(async (child) => {
      const target = metricsTarget(child);
      try {
        next.set(child.address, await reader.read(target));
      } catch (error) {
        swallow('widget.readMetrics', error);
        next.set(child.address, lastMetrics.get(child.address) ?? baseAgentMetrics(target));
      }
    }));
    reader.retain(children.map((child) => SessionMetricsReader.key(metricsTarget(child))));
    return next;
  }

  async function refreshOnce(): Promise<void> {
    if (!ui || typeof ui.setWidget !== 'function') return;
    if (stopped) return;
    let children: LiveChild[];
    try {
      children = watch?.connected
        ? liveChildrenFromWatch(watch, deps.env)
        : await loadLiveChildren(deps.client, deps.env);
    } catch (error) {
      swallow('widget.refresh', error);
      return; // core unreachable: keep the last rendered view
    }
    if (stopped) return;
    const metrics = await collectMetrics(children);
    if (stopped) return;
    lastMetrics = metrics;
    const lines = formatAgentWidgetLines(children, metrics, now());
    const signature = lines?.join('\n') ?? '';
    if (signature === lastSignature) return;
    lastSignature = signature;
    setWidget(lines);
  }

  function refresh(): Promise<void> {
    if (refreshPromise) {
      refreshQueued = true;
      return refreshPromise;
    }
    const run = (async () => {
      try {
        do {
          refreshQueued = false;
          await refreshOnce();
        } while (refreshQueued && !stopped);
      } finally {
        refreshPromise = null;
      }
    })();
    refreshPromise = run;
    return run;
  }

  function schedule(): void {
    if (stopped || timer !== null || refreshMs === null || refreshMs <= 0) return;
    if (!ui || typeof ui.setWidget !== 'function') return;
    timer = setTimeout(async () => {
      timer = null;
      await refresh();
      schedule();
    }, refreshMs);
    timer.unref?.();
  }

  pi.on('session_start', (_event: unknown, ctx: unknown) => {
    detachWatch();
    captureContext(ctx);
    placement = readPlacement();
    stopped = false;
    lastSignature = null;
    const nextWatch = deps.client.watchChildren();
    watch = nextWatch;
    unsubscribeWatch = nextWatch.onChange(() => {
      if (!stopped) void refresh();
    });
    void refresh();
    schedule();
  });
  pi.on('session_tree', (_event: unknown, ctx: unknown) => {
    captureContext(ctx);
    void refresh();
  });
  pi.on('session_shutdown', () => {
    stopped = true;
    clearTimer();
    detachWatch();
    if (lastSignature !== '') setWidget(undefined);
    lastSignature = null;
    lastMetrics = new Map();
    registry = null;
    reader.retain([]);
  });

  return {
    refresh,
    stop() {
      stopped = true;
      clearTimer();
      detachWatch();
    },
  };
}
