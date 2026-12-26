/** Receive direct-child PTY reports without putting each one in Pi's steering queue. */
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, TurnEndEvent } from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { isRecord } from './subagent-policy.ts';
import type { CoreClientLike, CoreEnv } from './core-client.ts';
import { AGENT_LABEL_KEY, AGENT_LABEL_VALUE, TASK_ID_LABEL_KEY, TASK_LABEL_KEY } from './family-core.ts';
import type { NoticeTimers } from './notice-batcher.ts';
import { resolveLocale } from './i18n.ts';
import { readWorkerMarker } from './worker-marker.ts';
import { SESSION_FILE_LABEL_KEY } from './transcript-core.ts';
import { swallow } from './swallow.ts';

const RECEIVED = 'pi-hc-report-received';
const BATCH = 'pi-hc-reports';

interface Report {
  id: string;
  receivedAt: number;
  sessionId: string;
  position: number;
  source: string;
  taskId: string | undefined;
  task: string | undefined;
  text: string;
}

/** Reconstruct from the active branch, including entries before a compaction.
 * A committed batch is the receipt. A proposed boundary or wake is not. */
export function branchReports(entries: readonly unknown[], sessionId: string) {
  const received = new Map<string, Report>();
  const committed = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry.type === 'custom_message' && entry.customType === BATCH && isRecord(entry.details)) {
      const ids = entry.details.reportIds;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') committed.add(id);
    }
    if (entry.type !== 'custom' || entry.customType !== RECEIVED) continue;
    const data = entry.data;
    if (!isRecord(data) || data.sessionId !== sessionId || typeof data.id !== 'string' ||
      typeof data.source !== 'string' || typeof data.text !== 'string' ||
      typeof data.position !== 'number' || typeof data.receivedAt !== 'number') continue;
    received.set(data.id, {
      id: data.id, sessionId, source: data.source, text: data.text, position: data.position,
      receivedAt: data.receivedAt, taskId: typeof data.taskId === 'string' ? data.taskId : undefined,
      task: typeof data.task === 'string' ? data.task : undefined,
    });
  }
  return Array.from(received.values(), report => ({ ...report, committed: committed.has(report.id) }));
}

function aggregate(reports: Report[]) {
  const groups = new Map<string, Report[]>();
  for (const report of reports) {
    const key = report.taskId ? `task:${report.taskId}` : `pane:${report.source}`;
    const group = groups.get(key) ?? [];
    group.push(report);
    groups.set(key, group);
  }
  const lines = [resolveLocale() === 'zh'
    ? `子 Agent 汇报 · ${groups.size} 个任务 · ${reports.length} 条消息`
    : `Worker reports · Tasks ${groups.size} · Messages ${reports.length}`];
  for (const group of groups.values()) {
    const first = group[0]!;
    const sources = new Set(group.map(report => report.source));
    const title = first.task?.replace(/\s+/g, ' ').trim() || first.taskId?.slice(0, 8);
    lines.push('', [title, sources.size === 1 ? first.source : undefined].filter(Boolean).join(' · '));
    for (const report of group) {
      const prefix = sources.size > 1 ? `[${report.source}] ` : '';
      lines.push(prefix + report.text);
    }
  }
  return {
    customType: BATCH, display: true, content: lines.join('\n'),
    details: { messages: reports.length, tasks: groups.size, reportIds: reports.map(report => report.id) },
  };
}

const timers: NoticeTimers = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function registerChildReports(pi: Pick<ExtensionAPI, 'on' | 'sendMessage' | 'appendEntry'>, deps: {
  client: Pick<CoreClientLike, 'getTerminal'>;
  env: CoreEnv;
  timers?: NoticeTimers;
}): void {
  const clock = deps.timers ?? timers;
  let pending: Report[] = [];
  let timer: unknown;
  let held = false;
  let waking = false;
  let generation = 0;
  let sequence = 0;

  function cancelTimer() {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  }
  function reset() {
    generation++;
    cancelTimer();
    pending = [];
    held = waking = false;
  }
  function restore(_: unknown, ctx: ExtensionContext) {
    reset();
    const manager = ctx.sessionManager;
    if (!manager?.getBranch) return;
    const reports = branchReports(manager.getBranch(), manager.getSessionId());
    for (const report of reports) {
      sequence = Math.max(sequence, report.position);
      if (!report.committed) pending.push(report);
    }
    // Opening a transcript alone must never start work or spend tokens.
    held = pending.length > 0;
  }
  function take() {
    cancelTimer();
    // Parallel input callbacks can finish their core lookups out of order.
    const batch = aggregate(pending.sort((a, b) => a.position - b.position));
    pending = [];
    return batch;
  }
  function scheduleIdle(ctx: ExtensionContext) {
    if (!pending.length || held || waking || timer !== undefined) return;
    // A fixed window from the first arrival also bounds latency under sustained input.
    timer = clock.setTimeout(() => {
      timer = undefined;
      if (held || waking || !pending.length || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      waking = true;
      const batch = pending;
      try {
        pi.sendMessage(take(), { triggerTurn: true, deliverAs: 'followUp' });
      } catch (error) {
        waking = false;
        pending = batch;
        swallow('child-reports.wake', error);
      }
    }, 200);
  }

  pi.on('input', async (event, ctx) => {
    if (event.source !== 'interactive' || event.images?.length) return;
    const match = /^<hc from="(t[a-z0-9]+)(?: [^"\r\n]+)?">([\s\S]+)<\/hc>$/.exec(event.text.trim());
    if (!match || match[2]!.includes('</hc>') || !match[2]!.trim()) return;
    const source = match[1]!;
    const session = generation;
    const position = ++sequence;
    const receivedAt = Date.now();
    try {
      const child = await deps.client.getTerminal(source);
      if (session !== generation || !child || child.id !== source || child.parent !== deps.env.terminalId ||
        child.labels[AGENT_LABEL_KEY] !== AGENT_LABEL_VALUE) return;
      const sessionId = ctx.sessionManager.getSessionId();
      const taskId = child.labels[TASK_ID_LABEL_KEY];
      const legacy = taskId ? undefined : readWorkerMarker(child.labels[SESSION_FILE_LABEL_KEY])?.delegation;
      const report: Report = {
        id: randomUUID(), sessionId, position, receivedAt, source,
        taskId: taskId ?? (legacy?.parentSessionId === sessionId ? legacy.taskId : undefined),
        task: child.labels[TASK_LABEL_KEY], text: match[2]!,
      };
      // Use a local receipt ID: hc PTY text has no sender journal ID.
      pi.appendEntry(RECEIVED, report);
      pending.push(report);
      scheduleIdle(ctx);
      return { action: 'handled' };
    } catch (error) {
      // An unresolved envelope must still reach Pi through the original input path.
      swallow('child-reports.receive', error);
      return;
    }
  });

  function deliver(event: TurnEndEvent | AgentBeforeSettleEvent) {
    if (event.outcome !== 'completed') {
      held = true;
      cancelTimer();
      return;
    }
    if (held || !pending.length || event.context.pendingMessages.some(message => message.role === 'user')) return;
    return {
      entries: [...event.entries, { type: 'custom_message' as const, ...take() }],
      continue: true,
    };
  }
  pi.on('turn_end', deliver);
  // Catch reports arriving after the last tool boundary, before final settlement.
  pi.on('agent_before_settle', deliver);
  pi.on('agent_start', () => {
    cancelTimer();
    held = waking = false;
  });
  pi.on('agent_settled', (event, ctx) => {
    waking = false;
    if (event.aborted) held = true;
    scheduleIdle(ctx);
  });
  pi.on('session_shutdown', reset);
  pi.on('session_start', restore);
  pi.on('session_tree', restore);
}
