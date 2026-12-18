/** Non-terminating maxTurns/maxSteps notices, driven by Pi turn events (never polling/killing). */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { formatAgentCostStats, readAgentCost, type AgentCostStats } from './agent-status.ts';
import type { CoreClientLike, CoreEnv, TerminalInfo } from './core-client.ts';
import { MAX_STEPS_ENV, MAX_TURNS_ENV, positiveLimit } from './agent-policy.ts';
import { deliverAgentMessage } from './message-journal.ts';
import { swallow } from './swallow.ts';

export interface LimitConfig {
  maxTurns: number | null;
  maxSteps: number | null;
}

export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): LimitConfig {
  return {
    maxTurns: positiveLimit(env[MAX_TURNS_ENV], 'maxTurns'),
    maxSteps: positiveLimit(env[MAX_STEPS_ENV], 'maxSteps'),
  };
}

export function reachedLimit(
  cost: AgentCostStats,
  config: LimitConfig,
): 'max_turns' | 'max_steps' | null {
  if (config.maxTurns !== null && cost.turns >= config.maxTurns) return 'max_turns';
  if (config.maxSteps !== null && cost.steps >= config.maxSteps) return 'max_steps';
  return null;
}

interface LimitPi extends Pick<ExtensionAPI, 'on' | 'sendMessage'> {}

interface LimitDeps {
  client: Pick<CoreClientLike, 'fileRead' | 'getTerminal' | 'send'>;
  env: CoreEnv;
  config?: LimitConfig;
  isSubagent: boolean;
}

export function registerAgentLimits(pi: LimitPi, deps: LimitDeps): void {
  const { client, env } = deps;
  if (!deps.isSubagent) return;
  const config = deps.config ?? limitsFromEnv();
  if (config.maxTurns === null && config.maxSteps === null) return;
  const reported = new Set<'max_turns' | 'max_steps'>();
  let chain: Promise<void> = Promise.resolve();

  async function notify(
    reason: 'max_turns' | 'max_steps',
    self: TerminalInfo,
    cost: AgentCostStats,
  ): Promise<void> {
    if (reported.has(reason)) return;
    reported.add(reason);
    const isTurns = reason === 'max_turns';
    const current = isTurns ? cost.turns : cost.steps;
    const limit = (isTurns ? config.maxTurns : config.maxSteps)!;
    const summary = {
      stopReason: reason,
      limit: isTurns ? 'maxTurns' : 'maxSteps',
      limitValue: limit,
      current,
      turns: cost.turns,
      steps: cost.steps,
      cost,
    };
    const text = `[Automatic notice from the pi-hc extension] ${self.id} reached ${summary.limit}=${limit}; it is still running. ${JSON.stringify(summary)}\n${formatAgentCostStats(cost)}`;
    if (self.parent) {
      try { await deliverAgentMessage(client, env.terminalId, self.parent, text); } catch (error) { swallow('agent-limits.parentNotice', error); }
    }
    try {
      pi.sendMessage({
        customType: 'pi-hc.limit',
        content: `You reached ${summary.limit}=${limit}. Do not stop or kill yourself. Wrap up the current bounded work, avoid new side effects, and send a concise parent report with hc_agents action send, including remaining work.`,
        display: false,
        details: summary,
      }, { deliverAs: 'steer' });
    } catch (error) { swallow('agent-limits.steer', error); }
  }

  async function check(): Promise<void> {
    const self = await client.getTerminal(env.terminalId);
    if (!self || self.state !== 'live') return;
    const cost = await readAgentCost(client, self);
    if (!cost.available) return;
    // Check both independently: reaching both in one persisted turn produces one notice per limit.
    if (config.maxTurns !== null && cost.turns >= config.maxTurns) await notify('max_turns', self, cost);
    if (config.maxSteps !== null && cost.steps >= config.maxSteps) await notify('max_steps', self, cost);
  }

  const onTurn = (): Promise<void> => {
    chain = chain.then(check).catch((error) => { swallow('agent-limits.check', error); });
    return chain;
  };
  // turn_start observes the persisted user message; turn_end runs after assistant/tool results persist.
  pi.on('turn_start', onTurn);
  pi.on('turn_end', onTurn);
}
