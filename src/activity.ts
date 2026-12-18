/**
 * Subagent activity reporting: the worker watches Pi lifecycle/tool events and publishes a short
 * human-readable phrase to its herdr terminal label (pihc.activity); the parent's TUI widget and
 * any core client can read it. Label writes are best effort and serialized latest-wins.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { CoreClientLike } from './core-client.ts';
import { ACTIVITY_LABEL_KEY, TOOL_ACTIVE_LABEL_KEY } from './family-core.ts';
import { activityMessages, resolveLocale, type ActivityMessages, type Locale } from './i18n.ts';
import { swallow } from './swallow.ts';

const MAX_ACTIVITY_LABEL = 80;
const MAX_TARGET = 48;

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function baseName(value: unknown): string {
  const raw = oneLine(value);
  if (!raw) return '.';
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  const tail = parts.length ? parts[parts.length - 1]! : raw;
  return truncate(tail, MAX_TARGET);
}

function commandLabel(value: unknown): string {
  return truncate(oneLine(value) || '…', MAX_TARGET);
}

function patternLabel(value: unknown): string {
  return truncate(oneLine(value) || '.', MAX_TARGET);
}

/** Translate a Pi tool invocation into a compact activity phrase. */
export function describeToolActivity(
  toolName: string,
  args: unknown,
  locale: Locale = resolveLocale(),
): string {
  const m: ActivityMessages = activityMessages(locale);
  const r = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
  switch (toolName) {
    case 'read':
      return m.reading(baseName(r.path));
    case 'write':
      return m.writing(baseName(r.path));
    case 'edit':
      return m.editing(baseName(r.path));
    case 'bash':
      return m.running(commandLabel(r.command));
    case 'grep':
      return m.searching(patternLabel(r.pattern));
    case 'find':
      return m.finding(patternLabel(r.pattern));
    case 'ls':
      return m.listing(baseName(r.path ?? '.'));
    case 'ask_user_question':
      return m.waitingForAnswer;
    case 'codemode':
      return m.executingCode;
    case 'hc_agents': {
      const action = oneLine(r.action);
      if (action === 'list') return m.listingAgents;
      if (action === 'send') return m.sendingToAgent;
      if (action === 'read') return m.readingAgent;
      return m.managingAgents;
    }
    default:
      return m.usingTool(toolName);
  }
}

export function clipActivity(text: string | null): string | null {
  const normalized = oneLine(text ?? '');
  return normalized ? truncate(normalized, MAX_ACTIVITY_LABEL) : null;
}

export interface ActivityReporter {
  set(text: string | null): void;
  setToolActive(active: boolean): void;
  flush(): Promise<void>;
}

export function createActivityReporter(client: Pick<CoreClientLike, 'setLabels'>): ActivityReporter {
  let current: string | null = null;
  let currentToolActive = false;
  const pending: Record<string, string | null> = {};
  let hasPending = false;
  let draining: Promise<void> | null = null;

  function queue(labels: Record<string, string | null>): void {
    Object.assign(pending, labels);
    hasPending = true;
    if (!draining) draining = drain();
  }

  const drain = async (): Promise<void> => {
    try {
      // Let same-tick activity/tool-state changes coalesce into one label write.
      await Promise.resolve();
      while (hasPending) {
        hasPending = false;
        const labels = { ...pending };
        for (const key of Object.keys(labels)) delete pending[key];
        try {
          await client.setLabels(labels);
        } catch (error) {
          swallow('activity.setLabels', error);
        }
      }
    } finally {
      draining = null;
    }
  };

  return {
    set(text: string | null): void {
      const next = clipActivity(text);
      if (next === current) return;
      current = next;
      queue({ [ACTIVITY_LABEL_KEY]: next });
    },
    setToolActive(active: boolean): void {
      if (active === currentToolActive) return;
      currentToolActive = active;
      queue({ [TOOL_ACTIVE_LABEL_KEY]: active ? '1' : null });
    },
    async flush(): Promise<void> {
      while (draining) await draining;
    },
  };
}

export interface ActivityDeps {
  client: Pick<CoreClientLike, 'setLabels'>;
  locale?: Locale;
}

export interface ActivityRuntime {
  flush(): Promise<void>;
}

export function registerActivity(
  pi: Pick<ExtensionAPI, 'on'>,
  deps: ActivityDeps,
): ActivityRuntime {
  const locale = deps.locale ?? resolveLocale();
  const m = activityMessages(locale);
  const reporter = createActivityReporter(deps.client);
  const active = new Map<string, string>();
  let lastToolId: string | null = null;
  let busy = false;
  let waiting = false;

  function refresh(): void {
    reporter.setToolActive(active.size > 0);
    if (waiting) {
      reporter.set(m.waitingForInput);
      return;
    }
    if (active.size > 0) {
      const chosen = (lastToolId ? active.get(lastToolId) : undefined) ?? active.values().next().value;
      reporter.set(chosen ?? m.thinking);
      return;
    }
    reporter.set(busy ? m.thinking : null);
  }

  function clear(): void {
    busy = false;
    waiting = false;
    active.clear();
    lastToolId = null;
    reporter.set(null);
    reporter.setToolActive(false);
  }

  pi.on('session_start', () => {
    reporter.set(null);
  });
  pi.on('agent_start', () => {
    busy = true;
    waiting = false;
    refresh();
  });
  pi.on('turn_start', () => {
    if (busy) refresh();
  });
  pi.on('tool_execution_start', (event) => {
    const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool';
    active.set(event.toolCallId, describeToolActivity(toolName, event.args, locale));
    lastToolId = event.toolCallId;
    refresh();
  });
  pi.on('tool_execution_end', (event) => {
    active.delete(event.toolCallId);
    if (lastToolId === event.toolCallId) {
      const keys = [...active.keys()];
      lastToolId = keys.length ? keys[keys.length - 1]! : null;
    }
    refresh();
  });
  pi.on('ui_prompt_start', () => {
    waiting = true;
    refresh();
  });
  pi.on('ui_prompt_end', () => {
    waiting = false;
    refresh();
  });
  pi.on('agent_settled', () => {
    clear();
  });
  pi.on('session_shutdown', () => {
    clear();
  });

  return { flush: () => reporter.flush() };
}
