/**
 * Automatic parent notices: when this child run ends in an error, blocks on a dialog, or settles
 * without reporting to its parent, send a notice to the local parent through hc `terminal.send`
 * (core wraps it as `<hc from="...">` in the parent PTY).
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { CoreClientLike, CoreEnv } from './core-client.ts';
import { deliverAgentMessage } from './message-journal.ts';
import { AGENT_LABEL_KEY, AGENT_LABEL_VALUE } from './family-core.ts';
import { validateAgentMessage } from './message-core.ts';
import { agentStatusDetails, formatAgentCostStats, type AgentStopReason } from './agent-status.ts';

const MAX_ERROR_LENGTH = 2_000;
const MAX_DIALOG_TITLE_LENGTH = 500;

interface RunMessage {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
}

/** The error that ended a run, or undefined when its last assistant message did not fail. */
export function runError(messages: readonly unknown[]): string | undefined {
  const last = [...messages]
    .reverse()
    .find((message) => (message as RunMessage | undefined)?.role === 'assistant') as RunMessage | undefined;
  if (last?.stopReason !== 'error') return undefined;
  const error = last.errorMessage?.trim() || 'The model request failed without an error message.';
  return error.length > MAX_ERROR_LENGTH ? `${error.slice(0, MAX_ERROR_LENGTH)}…` : error;
}

export interface HealthRuntime {
  /** Call after this session sends a message to its parent, resetting silent_done until the next miss. */
  markParentReported(): void;
}

export interface HealthDeps {
  client: Pick<CoreClientLike, 'getTerminal' | 'send' | 'fileRead'>;
  env: CoreEnv;
}

export function registerHealth(pi: Pick<ExtensionAPI, 'on'>, deps: HealthDeps): HealthRuntime {
  const { client, env } = deps;
  let self: Promise<{ name: string; parent: string } | null> | undefined;
  const lookup = () =>
    (self ??= client.getTerminal(env.terminalId)
      .then(async (terminal) => {
        if (!terminal?.parent || terminal.parent.includes('/')) return null;
        const parent = await client.getTerminal(terminal.parent);
        // Never inject automatic notices into a non-agent terminal (e.g. a human shell): only pi-hc
        // Pi sessions carry the agent label.
        if (!parent || parent.labels[AGENT_LABEL_KEY] !== AGENT_LABEL_VALUE) return null;
        return { name: terminal.name ?? env.terminalId, parent: terminal.parent };
      })
      .catch(() => {
        self = undefined;
        return null;
      }));

  async function report(news: string, stopReason: AgentStopReason): Promise<boolean> {
    const me = await lookup();
    if (!me) return false;
    const current = await client.getTerminal(env.terminalId).catch(() => null);
    const details = await agentStatusDetails(client, current, stopReason);
    const label = me.name === env.terminalId ? env.terminalId : `${env.terminalId} (${me.name})`;
    let message: string;
    try {
      message = validateAgentMessage(
        `[Automatic notice from the pi-hc extension] ${label} ${news}\n[pi-hc status] ${JSON.stringify(details)}\n${formatAgentCostStats(details.cost)}`,
      );
    } catch {
      return false;
    }
    try {
      await deliverAgentMessage(client, env.terminalId, me.parent, message);
      return true;
    } catch {
      return false;
    }
  }

  let lastRun: readonly unknown[] = [];
  let reportedToParent = false;
  let silentNoticeSent = false;

  pi.on('agent_start', () => {
    lastRun = [];
  });
  pi.on('agent_end', (event) => {
    lastRun = Array.isArray(event.messages) ? event.messages : [];
  });
  pi.on('agent_settled', async ({ aborted }) => {
    const error = runError(lastRun);
    const missingReport = lastRun.length > 0 && !reportedToParent;
    lastRun = [];
    reportedToParent = false;
    if (aborted) {
      await report('was aborted. The terminal remains available for resume.', 'aborted');
    } else if (error) {
      await report(`stopped with an error and cannot report on its own:\n\n${error}`, 'error');
    } else if (missingReport && !silentNoticeSent) {
      silentNoticeSent = true;
      await report(
        '[silent_done] finished its run without reporting to its parent with hc_agents action send. Read its transcript with hc_agents action read. No further silent_done notice is sent until it reports to its parent.',
        'completed',
      );
    }
  });
  pi.on('ui_prompt_start', (event) => {
    const title = event.title ? `: ${event.title.slice(0, MAX_DIALOG_TITLE_LENGTH)}` : '';
    void report(`is blocked on a ${event.kind} dialog${title}. Read its screen with hc_agents action read.`, 'blocked');
  });

  return {
    markParentReported() {
      reportedToParent = true;
      silentNoticeSent = false;
    },
  };
}
