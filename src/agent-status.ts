/** Shared stopReason and token-cost projection for control, wait and automatic notifications. */
import type { AgentMetrics } from './agent-metrics.ts';
import { formatAgentTokenStats, SessionMetricsReader } from './agent-metrics.ts';
import type { CoreClientLike, TerminalInfo } from './core-client.ts';
import { CONTEXT_WINDOW_LABEL_KEY } from './family-core.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from './transcript-core.ts';

export type AgentStopReason =
  | 'completed'
  | 'error'
  | 'aborted'
  | 'max_turns'
  | 'max_steps'
  | 'removed'
  | 'stopped'
  | 'blocked'
  | 'running'
  | 'unknown';

export interface AgentCostStats {
  available: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  cost: number | null;
  turns: number;
  steps: number;
  error?: string;
}

export function costStatsFromMetrics(metrics: AgentMetrics): AgentCostStats {
  const { usage } = metrics;
  return {
    available: true,
    inputTokens: usage.input,
    outputTokens: usage.output,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    cacheHitRate: metrics.cacheHitRate,
    cost: metrics.cost ?? null,
    turns: metrics.turns,
    steps: metrics.steps,
  };
}

export function emptyCostStats(error?: string): AgentCostStats {
  return {
    available: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: null,
    cost: null,
    turns: 0,
    steps: 0,
    ...(error ? { error } : {}),
  };
}

export function stopReasonForTerminal(
  terminal: TerminalInfo | null,
  override?: AgentStopReason,
): AgentStopReason {
  if (override) return override;
  if (!terminal) return 'removed';
  if (terminal.state === 'finished') {
    if (terminal.reason && /kill|stop|lost|shutdown|restart/i.test(terminal.reason)) return 'stopped';
    if (terminal.exitCode !== null && terminal.exitCode !== 0) return 'error';
    return terminal.exitCode === 0 || terminal.reason === 'exited' ? 'completed' : 'stopped';
  }
  if (terminal.status === 'error') return 'error';
  if (terminal.status === 'blocked') return 'blocked';
  if (terminal.status === 'done' || terminal.status === 'idle') return 'completed';
  if (terminal.status === 'working') return 'running';
  return 'unknown';
}

function metricsTarget(terminal: TerminalInfo) {
  const rawWindow = Number(terminal.labels[CONTEXT_WINDOW_LABEL_KEY]);
  return {
    sessionFile: terminal.labels[SESSION_FILE_LABEL_KEY] ?? null,
    sessionId: terminal.labels[SESSION_ID_LABEL_KEY] ?? null,
    createdMs: terminal.createdMs,
    turn: terminal.turn,
    contextWindow: Number.isSafeInteger(rawWindow) && rawWindow > 0 ? rawWindow : null,
  };
}

const readers = new WeakMap<object, SessionMetricsReader>();

/** Reads only through hc file.read. Missing labels/files produce an explicit unavailable result. */
export async function readAgentCost(
  client: Pick<CoreClientLike, 'fileRead'>,
  terminal: TerminalInfo,
): Promise<AgentCostStats> {
  const target = metricsTarget(terminal);
  if (!target.sessionFile || !target.sessionId) return emptyCostStats('session labels are unavailable');
  try {
    let reader = readers.get(client);
    if (!reader) {
      reader = new SessionMetricsReader(client);
      readers.set(client, reader);
    }
    return costStatsFromMetrics(await reader.read(target));
  } catch (error) {
    return emptyCostStats(error instanceof Error ? error.message : String(error));
  }
}

/** Aggregate direct + nested task costs; monetary cost stays null if any available view omits it. */
export function aggregateCostStats(costs: readonly AgentCostStats[]): AgentCostStats {
  const available = costs.filter((cost) => cost.available);
  if (available.length === 0) return emptyCostStats(costs.map((cost) => cost.error).filter(Boolean).join('; ') || 'no session costs');
  const money = available.every((cost) => cost.cost !== null)
    ? available.reduce((sum, cost) => sum + (cost.cost ?? 0), 0)
    : null;
  return {
    available: true,
    inputTokens: available.reduce((sum, cost) => sum + cost.inputTokens, 0),
    outputTokens: available.reduce((sum, cost) => sum + cost.outputTokens, 0),
    cacheReadTokens: available.reduce((sum, cost) => sum + cost.cacheReadTokens, 0),
    cacheWriteTokens: available.reduce((sum, cost) => sum + cost.cacheWriteTokens, 0),
    totalTokens: available.reduce((sum, cost) => sum + cost.totalTokens, 0),
    cacheHitRate: null,
    cost: money,
    turns: available.reduce((sum, cost) => sum + cost.turns, 0),
    steps: available.reduce((sum, cost) => sum + cost.steps, 0),
  };
}

/** Human-readable, stable summary; structured `cost` remains available in tool details. */
export function formatAgentCostStats(cost: AgentCostStats): string {
  if (!cost.available) return `cost unavailable (${cost.error ?? 'unknown error'})`;
  const usage: AgentMetrics = {
    createdAtMs: null,
    turns: cost.turns,
    steps: cost.steps,
    model: null,
    contextWindow: null,
    contextTokens: null,
    contextPercent: null,
    usage: {
      input: cost.inputTokens,
      output: cost.outputTokens,
      cacheRead: cost.cacheReadTokens,
      cacheWrite: cost.cacheWriteTokens,
    },
    cacheHitRate: cost.cacheHitRate,
    cost: cost.cost,
  };
  const tokens = formatAgentTokenStats(usage) || 'no tokens reported';
  return `${tokens}; total ${cost.totalTokens}; monetary cost ${cost.cost === null ? 'unavailable' : `$${cost.cost.toFixed(6)}`}; turns ${cost.turns}; steps ${cost.steps}`;
}

export async function agentStatusDetails(
  client: Pick<CoreClientLike, 'fileRead'>,
  terminal: TerminalInfo | null,
  stopReason?: AgentStopReason,
): Promise<{ stopReason: AgentStopReason; cost: AgentCostStats }> {
  return {
    stopReason: stopReasonForTerminal(terminal, stopReason),
    cost: terminal ? await readAgentCost(client, terminal) : emptyCostStats('terminal was removed'),
  };
}
