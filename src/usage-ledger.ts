/**
 * Parent-side usage ledger: mirrors a settled child's own per-model usage into the parent Pi
 * session with `pi.appendUsage({ kind: "subagent", ... })`. The watermark lives in the child's
 * task history row (`usageCounted` = session file + scan lines + cumulative per-model usage), so
 * history, identity and accounting share one append-only ledger — no sidecar file. A small in-memory cache
 * keeps retries idempotent within the parent process if a history append fails. Own usage scans
 * exclude forked history before the header and `kind: "subagent"` entries, so deltas never double
 * count across fork/resume or nested trees.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { SessionMetricsReader, type ModelUsageTotal } from './agent-metrics.ts';
import type { CoreClientLike, TerminalInfo } from './core-client.ts';
import {
  appendHistory,
  latestGeneration,
  preferredHistoryFile,
  readHistoryTree,
  type HistoryEntry,
} from './history-store.ts';
import { platformPaths } from './platform-paths.ts';
import { swallow } from './swallow.ts';
import { SESSION_FILE_LABEL_KEY, SESSION_ID_LABEL_KEY } from './transcript-core.ts';

type ModelUsage = ModelUsageTotal['usage'];

export interface UsageAccountResult {
  /** Number of `appendUsage` records added to the parent session. */
  appended: number;
  /** Present when nothing was appended, with a short reason. */
  skipped?: string;
  /** `provider/model` labels of the records appended in this call. */
  models?: string[];
}

export interface UsageAccountMeta {
  /** Child task id (identity qualifier in the ledger note and history row lookup). */
  taskId?: string | null;
}

export interface UsageLedgerDeps {
  pi: Pick<ExtensionAPI, 'appendUsage'>;
  client: Pick<CoreClientLike, 'fileRead'>;
  getParentSessionFile: () => string | null;
  /** History rows (default: read the real ledger under agentRoot). */
  readHistory?: () => readonly HistoryEntry[];
  agentRoot?: () => string;
}

interface AppliedWatermark {
  sessionFile: string;
  lines: number | null;
  byModel: Record<string, ModelUsage>;
}

function usagePairKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

function modelKey(model: Pick<ModelUsageTotal, 'provider' | 'model'>): string {
  return usagePairKey(model.provider, model.model);
}

function copyUsage(usage: ModelUsage): ModelUsage {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost: { ...usage.cost },
  };
}

function isNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function coerceUsage(raw: unknown): ModelUsage | null {
  if (raw === null || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const cost = rec.cost !== null && typeof rec.cost === 'object' ? rec.cost as Record<string, unknown> : null;
  if (!cost) return null;
  if (!isNonNegative(rec.input) || !isNonNegative(rec.output) || !isNonNegative(rec.cacheRead)
    || !isNonNegative(rec.cacheWrite) || !isNonNegative(rec.totalTokens)) return null;
  if (!isNonNegative(cost.input) || !isNonNegative(cost.output) || !isNonNegative(cost.cacheRead)
    || !isNonNegative(cost.cacheWrite) || !isNonNegative(cost.total)) return null;
  return {
    input: rec.input,
    output: rec.output,
    cacheRead: rec.cacheRead,
    cacheWrite: rec.cacheWrite,
    totalTokens: rec.totalTokens,
    cost: {
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      total: cost.total,
    },
  };
}

function coerceByModel(raw: unknown): Record<string, ModelUsage> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, ModelUsage> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const usage = coerceUsage(value);
    if (usage) out[key] = usage;
  }
  return out;
}

/** Cumulative growth only; a truncated/rewritten child session restarts from zero. */
function deltaUsage(current: ModelUsage, previous: ModelUsage | undefined): ModelUsage | null {
  if (!previous) return copyUsage(current);
  if (
    current.totalTokens < previous.totalTokens
    || current.cost.total < previous.cost.total
    || current.input < previous.input
    || current.output < previous.output
  ) {
    return copyUsage(current);
  }
  const delta: ModelUsage = {
    input: current.input - previous.input,
    output: current.output - previous.output,
    cacheRead: current.cacheRead - previous.cacheRead,
    cacheWrite: current.cacheWrite - previous.cacheWrite,
    totalTokens: current.totalTokens - previous.totalTokens,
    cost: {
      input: current.cost.input - previous.cost.input,
      output: current.cost.output - previous.cost.output,
      cacheRead: current.cost.cacheRead - previous.cost.cacheRead,
      cacheWrite: current.cost.cacheWrite - previous.cost.cacheWrite,
      total: current.cost.total - previous.cost.total,
    },
  };
  const empty = delta.input === 0 && delta.output === 0 && delta.cacheRead === 0 && delta.cacheWrite === 0
    && delta.totalTokens === 0 && delta.cost.total === 0;
  return empty ? null : delta;
}

function findTaskRow(
  rows: readonly HistoryEntry[],
  terminal: TerminalInfo,
  sessionFile: string,
  taskId: string | null,
): HistoryEntry | null {
  if (taskId) {
    const latest = latestGeneration(rows, taskId);
    if (latest) return latest;
  }
  let best: HistoryEntry | null = null;
  for (const row of rows) {
    if (row.paneId !== terminal.id && row.sessionFile !== sessionFile) continue;
    if (!best || row.createdAt > best.createdAt) best = row;
  }
  return best;
}

export interface UsageLedger {
  /** Read the child's own per-model usage and append only the not-yet-counted delta. Serialized. */
  account(terminal: TerminalInfo, meta?: UsageAccountMeta): Promise<UsageAccountResult>;
}

export function createUsageLedger(deps: UsageLedgerDeps): UsageLedger {
  const reader = new SessionMetricsReader(deps.client);
  const agentRoot = deps.agentRoot ?? (() => process.env.PI_CODING_AGENT_DIR || platformPaths.agentDataDir);
  // In-process fallback/accelerator: protects retries even if the history append failed or the
  // task row is missing (unmanaged child). Across restarts the history row is authoritative.
  const applied = new Map<string, AppliedWatermark>();
  let chain: Promise<unknown> = Promise.resolve();

  function loadRows(): readonly HistoryEntry[] {
    try {
      return deps.readHistory?.() ?? readHistoryTree(agentRoot());
    } catch (error) {
      swallow('usage-ledger.readHistory', error);
      return [];
    }
  }

  async function accountNow(terminal: TerminalInfo, meta?: UsageAccountMeta): Promise<UsageAccountResult> {
    const parentFile = deps.getParentSessionFile();
    if (!parentFile) return { appended: 0, skipped: 'parent session file is unknown' };
    const sessionFile = terminal.labels[SESSION_FILE_LABEL_KEY];
    const sessionId = terminal.labels[SESSION_ID_LABEL_KEY];
    if (!sessionFile || !sessionId) return { appended: 0, skipped: 'child session labels are unavailable' };
    const target = { sessionFile, sessionId, createdMs: terminal.createdMs, turn: terminal.turn };
    let metrics;
    try {
      metrics = await reader.read(target);
    } catch (error) {
      return {
        appended: 0,
        skipped: `child session is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const models = metrics.usageByModel ?? [];
    if (models.length === 0) return { appended: 0, skipped: 'no billable usage yet' };

    const rows = loadRows();
    const row = findTaskRow(rows, terminal, sessionFile, meta?.taskId ?? null);
    const taskId = row?.taskId ?? meta?.taskId ?? null;
    const stateKey = taskId ?? `pane:${terminal.id}`;
    const cached = applied.get(stateKey);
    let previous: Record<string, ModelUsage> = {};
    if (cached && cached.sessionFile === sessionFile) {
      previous = cached.byModel;
    } else if (row && row.usageCounted?.sessionFile === sessionFile) {
      previous = coerceByModel(row.usageCounted.byModel);
    }

    const nextModels: Record<string, ModelUsage> = { ...previous };
    const note = taskId ? `task ${taskId} (${terminal.id})` : terminal.id;
    const appendedModels: string[] = [];
    let failed = 0;
    for (const model of models) {
      const key = modelKey(model);
      const delta = deltaUsage(model.usage, previous[key]);
      if (!delta) continue;
      try {
        deps.pi.appendUsage({
          kind: 'subagent',
          provider: model.provider,
          model: model.model,
          usage: delta,
          note,
        });
      } catch (error) {
        // Leave the watermark untouched for this model so a later settle can retry it.
        swallow('usage-ledger.appendUsage', error);
        failed += 1;
        continue;
      }
      nextModels[key] = copyUsage(model.usage);
      appendedModels.push(`${model.provider}/${model.model}`);
    }
    if (appendedModels.length === 0) {
      return { appended: 0, skipped: failed > 0 ? 'appendUsage failed; will retry' : 'already accounted' };
    }

    const lines = reader.scannedLines(target);
    applied.set(stateKey, { sessionFile, lines, byModel: nextModels });
    if (row) {
      const nextRow: HistoryEntry = {
        ...row,
        createdAt: Math.max(Date.now(), row.createdAt + 1),
        via: 'usage-account',
        usageCounted: {
          sessionFile,
          lines: lines ?? row.usageCounted?.lines ?? 0,
          byModel: nextModels,
        },
      };
      appendHistory(preferredHistoryFile(agentRoot(), row.cwd), nextRow);
    }
    return { appended: appendedModels.length, models: appendedModels };
  }

  return {
    account(terminal, meta) {
      const run = chain.then(() => accountNow(terminal, meta), () => accountNow(terminal, meta));
      chain = run.catch((error) => { swallow('usage-ledger.account', error); });
      return run;
    },
  };
}
