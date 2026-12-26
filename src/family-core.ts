/**
 * Local family view: pi-hc marks every Pi it runs with `pihc.agent=1`, the task description in
 * `pihc.task`, and root Pi sessions with `pihc.peer=1`. The herdr terminal parent chain + labels
 * answer who is around without any cross-machine addressing.
 */
import type { CoreClientLike, CoreEnv, CoreStatus, TerminalInfo } from './core-client.ts';

export const AGENT_LABEL_KEY = 'pihc.agent';
export const AGENT_LABEL_VALUE = '1';
export const PEER_LABEL_KEY = 'pihc.peer';
export const PEER_LABEL_VALUE = '1';
export const TASK_ID_LABEL_KEY = 'pihc.task-id';
const MODEL_LABEL_KEY = 'pihc.launch-model';
const THINKING_LABEL_KEY = 'pihc.launch-thinking';

export function piLaunchLabels(taskId: string, model: string | null, thinking: string | null): Record<string, string> {
  return {
    [TASK_ID_LABEL_KEY]: taskId,
    ...(model ? { [MODEL_LABEL_KEY]: model } : {}),
    ...(thinking ? { [THINKING_LABEL_KEY]: thinking } : {}),
  };
}

export const TASK_LABEL_KEY = 'pihc.task';
export const ACTIVITY_LABEL_KEY = 'pihc.activity';
/** Set to `1` while a tool call is executing; parent-side stall detection uses a longer threshold. */
export const TOOL_ACTIVE_LABEL_KEY = 'pihc.tool-active';
export const CONTEXT_WINDOW_LABEL_KEY = 'pihc.context-window';
export const HARNESS_LABEL_KEY = 'pihc.harness';

/** Labels every pi-hc Pi publishes at session start; only root sessions opt into the peer list. */
export function agentLabels(isRoot: boolean): Record<string, string> {
  return {
    [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
    ...(isRoot ? { [PEER_LABEL_KEY]: PEER_LABEL_VALUE } : {}),
  };
}

/** Keep the task label compact (single line, bounded) for the Herdr app and TUI widget. */
export function taskLabel(description: string): string {
  return description.replace(/\s+/g, ' ').trim().slice(0, 80);
}

export interface FamilyTerminal {
  address: string;
  name: string | null;
  cwd: string;
  parent: string | null;
  state: TerminalInfo['state'];
  status: CoreStatus | null;
  agent: string | null;
  task: string | null;
  taskId?: string;
  launchModel?: string;
  launchThinking?: string;
  lifecycle?: 'reusable' | 'working' | 'inspect' | 'finished';
  activity: string | null;
  exit_code: number | null;
}

export interface FamilyView {
  self: FamilyTerminal;
  parent: FamilyTerminal | null;
  children: FamilyTerminal[];
  siblings: FamilyTerminal[];
  peers: FamilyTerminal[];
}

export function summarizeFamilyTerminal(terminal: TerminalInfo): FamilyTerminal {
  return {
    address: terminal.id,
    name: terminal.name,
    cwd: terminal.cwd,
    parent: terminal.parent,
    state: terminal.state,
    status: terminal.status === 'unknown' ? null : terminal.status,
    agent: terminal.statusApp,
    task: terminal.labels[TASK_LABEL_KEY] ?? null,
    activity: terminal.labels[ACTIVITY_LABEL_KEY] ?? null,
    exit_code: terminal.exitCode,
  };
}

/**
 * Pure projection of core terminal facts. `agents` may come from a broad list (it is filtered
 * here too); a child never gets peers, mirroring the root-only peer label.
 */
export function buildFamily(opts: {
  self: TerminalInfo;
  parent: TerminalInfo | null;
  agents: readonly TerminalInfo[];
  includeFinished?: boolean;
}): FamilyView {
  const includeFinished = opts.includeFinished === true;
  const visible = (t: TerminalInfo): boolean => includeFinished || t.state === 'live';
  const agents = opts.agents.filter((t) => t.labels[AGENT_LABEL_KEY] === AGENT_LABEL_VALUE && visible(t));
  const children = agents.filter((t) => t.parent === opts.self.id && t.id !== opts.self.id);
  const siblings = opts.self.parent
    ? agents.filter((t) => t.parent === opts.self.parent && t.id !== opts.self.id)
    : [];
  const peers = opts.self.parent
    ? []
    : agents.filter((t) => t.parent === null && t.id !== opts.self.id && t.labels[PEER_LABEL_KEY] === PEER_LABEL_VALUE);
  return {
    self: summarizeFamilyTerminal(opts.self),
    parent: opts.parent ? summarizeFamilyTerminal(opts.parent) : null,
    children: children.map((child): FamilyTerminal => ({
      ...summarizeFamilyTerminal(child),
      ...(child.labels[TASK_ID_LABEL_KEY] ? { taskId: child.labels[TASK_ID_LABEL_KEY] } : {}),
      ...(child.labels[MODEL_LABEL_KEY] ? { launchModel: child.labels[MODEL_LABEL_KEY] } : {}),
      ...(child.labels[THINKING_LABEL_KEY] ? { launchThinking: child.labels[THINKING_LABEL_KEY] } : {}),
      lifecycle: child.state === 'finished' ? 'finished'
        : child.labels[TOOL_ACTIVE_LABEL_KEY] === '1' || child.status === 'working' ? 'working'
        : child.statusApp === 'pi' && (child.status === 'idle' || child.status === 'done') ? 'reusable'
        : 'inspect',
    })),
    siblings: siblings.map(summarizeFamilyTerminal),
    peers: peers.map(summarizeFamilyTerminal),
  };
}

/** Query core for this terminal, its parent and all pi-hc-labelled agents on this machine. */
export async function loadFamily(
  client: Pick<CoreClientLike, 'getTerminal' | 'listTerminals'>,
  env: CoreEnv,
  includeFinished = false,
): Promise<FamilyView> {
  const self = await client.getTerminal(env.terminalId);
  if (!self) throw new Error(`terminal ${env.terminalId} not found`);
  const [parent, agents] = await Promise.all([
    self.parent ? client.getTerminal(self.parent) : Promise.resolve(null),
    client.listTerminals({
      labels: { [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE },
      ...(includeFinished ? { all: true } : {}),
    }),
  ]);
  return buildFamily({ self, parent, agents, includeFinished });
}
