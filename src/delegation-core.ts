/**
 * Delegation identity: a worker knows who delegated it, for what task, and reports back through
 * the hc PTY messaging channel (`hc_agents action send`).
 */
export const DELEGATION_ENV = 'PI_HC_DELEGATION';
export const DELEGATION_CUSTOM_TYPE = 'pi-hc.delegation';

export interface DelegationContext {
  readonly parentPaneId: string;
  readonly parentSessionId: string;
  readonly taskId: string;
  readonly description: string;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export function delegationFromRecord(parsed: unknown): DelegationContext | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>;
  const taskId = str(rec.taskId);
  const description = str(rec.description);
  if (!taskId || !description) return null;
  return {
    parentPaneId: str(rec.parentPaneId) ?? '',
    parentSessionId: str(rec.parentSessionId) ?? '',
    taskId,
    description,
  };
}

export function parseDelegationContext(raw: string | undefined | null): DelegationContext | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return delegationFromRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function delegationEnv(ctx: DelegationContext): Record<string, string> {
  return { [DELEGATION_ENV]: JSON.stringify(ctx) };
}

export function foldDelegation(
  entries: ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>,
): DelegationContext | null {
  let found: DelegationContext | null = null;
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== DELEGATION_CUSTOM_TYPE) continue;
    const next = delegationFromRecord(entry.data);
    if (next) found = next;
  }
  return found;
}

export function buildDelegationSection(ctx: DelegationContext, ownPaneId: string): string {
  const parent = ctx.parentPaneId || 'unknown pane';
  const session = ctx.parentSessionId || 'unknown session';
  const self = ownPaneId ? ` You are pane ${ownPaneId}.` : '';
  return [
    `You are a delegated subagent of the master pane ${parent} (session ${session}); you were not started by a human.`,
    `Task: ${ctx.description}.${self}`,
    'Coordination: use hc_agents action list to discover sibling workers and hc_agents action send to message a sibling. Siblings cannot read each other’s transcripts with hc_agents action read (only direct children and peers are readable).',
    'A sibling worker’s direct children are outside your family view; the master agent decides from the user task whether such coordination is needed and should include the route in your task prompt.',
    'Contract: when finished, send your final answer to your parent with hc_agents action send (omit target; hc send wraps it as <hc from="..."> in the parent terminal).',
    'Send one completion report per assignment covering outcome, changed files or findings, checks and results, remaining risks or blockers. Then end the turn. Send updates only for decisions, blockers, shared dependencies or requested progress. Skip courtesy replies and repeated summaries.',
    'If you cannot finish, report exactly what blocks you with the same tool instead of stopping silently. Do not ask who requested the work.',
  ].join('\n');
}
