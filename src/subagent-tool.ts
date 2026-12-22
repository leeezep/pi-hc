/**
 * Lightweight `hc_agent` tool (works with Herdr): spawn a Pi worker in a herdr-core child terminal, resume a collected
 * task from the history ledger, or list live direct children. Prompts and reports use hc PTY
 * messaging (`terminal.send` / `hc_agents`), and workers are shown by Herdr status + the TUI widget.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve as pathResolve } from 'node:path';
import { Type } from 'typebox';
import { loadAgentDefinitions, type AgentProfile } from '@johnnywu/pi-agent-profiles';
import {
  parseAgentLaunch,
  planChildProfile,
  reviveProfileArgs,
  selectProfileModel,
  selectProfileThinking,
  type AgentLaunch,
  type AgentScope,
} from './agent-profiles.ts';
import { CONTEXT_WINDOW_ENV, parseContextWindow } from './context-window.ts';
import type { CoreClientLike, CoreEnv, TerminalInfo } from './core-client.ts';
import { delegationEnv } from './delegation-core.ts';
import { loadFamily } from './family-core.ts';
import {
  appendHistory,
  latestGeneration,
  preferredHistoryFile,
  readHistoryTree,
  type HistoryEntry,
  type HistoryWorktree,
} from './history-store.ts';
import { platformPaths } from './platform-paths.ts';
import { bareSessionId } from './session-utils.ts';
import {
  allocateSubSlug,
  buildLaunchParts,
  createSpawner,
  isPathUnder,
  subRef,
  type Spawner,
} from './subagent-spawn.ts';
import {
  assertThinkingWithinCeiling,
  isThinkingLevel,
  maxThinkingFromSettings,
  splitModelThinkingSuffix,
  THINKING_LEVELS,
  type ThinkingLevel,
} from './thinking.ts';
import {
  assertPolicyThinking,
  evaluateSubagentPolicySettings,
  resolvePolicyContextWindow,
  resolveResumePolicyModel,
  resolveResumePolicyThinking,
  resolveSpawnPolicyModel,
} from './subagent-policy.ts';
import { toolError } from './tool-error.ts';
import {
  configuredMaxDepth,
  DEPTH_LABEL_KEY,
  DEPTH_ENV,
  depthPolicy,
  FORK_LABEL_KEY,
  limitEnv,
  MAX_DEPTH_ENV,
  MAX_DEPTH_LABEL_KEY,
  positiveLimit,
} from './agent-policy.ts';
import { deliverAgentMessage } from './message-journal.ts';
import {
  DEFAULT_MAX_ACTIVE_SUBAGENTS,
  configuredMaxActiveSubagents,
  reserveCapacity,
  type CapacityReservation,
} from './agent-capacity.ts';
import {
  childSessionDir,
  SESSION_FILE_LABEL_KEY,
} from './transcript-core.ts';
import { HC_AGENT_OUTPUT_SCHEMA } from './output-schemas.ts';
import { swallow } from './swallow.ts';
import {
  createWorktreeManager,
  freshHerdrId,
  parseWorktreeParams,
  planWorktreePlacement,
  type ResolvedWorktree,
  type WorktreeManager,
  type WorktreePlacement,
} from './worktree.ts';

type ToolParams = Record<string, unknown> | undefined;

const SUBAGENT_DESCRIPTION =
  'hc_agent (works with Herdr): delegate a self-contained task to a Pi worker in a herdr-core child terminal (separate context; a human can watch or talk to it in the Herdr app). '
  + 'Actions: spawn | resume | fork | list | help. System policy is REQUIRED: configure allowed subagent `models` (or `model`), `thinkingLevels`, and optional `contextWindow` under `pi-hc.subagent` in Pi settings (system-level ~/.pi/agent/settings.json; project `.pi/settings.json` overrides it when present). If the policy is missing, hc_agent fails before spawning and you must ask the user to configure it first (the user can run the /pi-hc-settings slash command in Pi\'s input box to configure it interactively). Explicit profile/model or thinking choices outside the allowlists are rejected; an omitted model uses an allowed configured model, and a configured contextWindow is the default and maximum. For spawn and fork, `thinking` is REQUIRED: always pass the worker reasoning level explicitly (off/minimal/low/medium/high/xhigh/max) as a top-level argument; never omit it or rely on the parent or profile default. Use low only for simple recon, lookups, or mechanical work; medium or high for ordinary delegated execution and focused review (for example DeepSeek V4.1 should use high only); use xhigh or max only for very strong tasks that need architecture design, planning, or research/learning. Optional model selects the worker model; a legacy :level suffix is accepted only when it matches the required thinking value. Optional contextWindow overrides the selected model\'s context window (tokens) for the child and its compaction/usage stats. The initial prompt and all replies go through hc PTY send; the worker reports back with hc_agents action send. '
  + 'Spawn/fork can also create or open a git worktree of the current repo and bind the worker cwd to that checkout (placed in its Herdr workspace): pass worktree "create" with optional worktree_branch/worktree_base/worktree_path, or worktree "open" with exactly one of worktree_branch/worktree_path. '
  + 'Use hc_agents action read/list/stop/rm/renew to supervise children. Workers can coordinate with sibling workers via hc_agents action list + hc_agents action send, but siblings cannot read each other\'s transcripts with hc_agents action read. You (the master) decide whether the task needs a sibling\'s direct children; if so, state the route in the worker prompt because those workers are outside the child\'s family view. '
  + 'Active-subagent capacity is a soft advisory (default 8 live descendants in the top-level root tree; the root does not consume a slot). Exceeding it never blocks spawn/resume/fork: the tool returns a warning so the agent can inform the user and decide whether to continue; an explicit user request at the root to create more workers must still be honored.';
const SUBAGENT_MANUAL = [
  'hc_agent manual',
  '',
  'Works with Herdr: spawn runs the worker in a herdr-core child terminal and the Herdr app lists it under this agent (or in the requested tab); status is reported through hc/OSC 7501, and messages use hc terminal.send.',
  '',
  'spawn — starts a Pi worker in a child terminal (parent = this terminal). `prompt` is the complete task; `description` labels the terminal (pihc.task) and the TUI widget. REQUIRED `thinking` selects the worker reasoning level explicitly (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`) and must be passed top-level on spawn/fork; there is no parent/profile fallback. Use low only for simple recon, lookups, or mechanical work; medium or high for ordinary delegated execution and focused review; xhigh or max only for very strong tasks that need architecture design, planning, or research/learning. For example, DeepSeek V4.1 should use `high` only — do not default to `max`. Optional `agent` selects a Markdown profile from ~/.pi/agent/agents or .pi/agents (fields: name, description, models, thinking, thinkingLevels, tools, skills, allowedAgents, maxDepth, systemPrompt, debug). Optional `cwd` targets an existing directory; default is this session cwd. `tab` places the child in a named app tab (`main` = your tab); omit it to keep it as a sub-agent row under your agent. Optional `model` selects the worker model; a legacy `:off`…`:max` suffix (`provider/model:high` or `:high`) is accepted only when it matches `thinking`. `pi-hc.maxThinking` in Pi settings caps the effective thinking level and rejects launches above it. Optional `contextWindow` (positive integer tokens) overrides the child model\'s context window for compaction and usage stats. Model, thinking and contextWindow are persisted in history and restored on resume.',
  '',
  'Policy — Pi settings (system-level ~/.pi/agent/settings.json; project .pi/settings.json overrides it when present) must define pi-hc.subagent before spawn/fork/resume: models (non-empty array of exact provider/model ids; model as a single-string shorthand), thinkingLevels (non-empty array of off/minimal/low/medium/high/xhigh/max allowed for explicit requests), and optional contextWindow (positive integer tokens: used by default when omitted and enforced as the maximum). Missing or invalid policy fails before any terminal is created with instructions to ask the user to configure it first; the user can also run the `/pi-hc-settings` slash command in Pi\'s input box to configure models, thinking levels and contextWindow interactively. Explicit profile/model and thinking choices must be in the allowlists; an omitted model uses the allowed parent model if listed, otherwise the first configured model; resume enforces the stored policy values and falls back to the first allowed model/thinking level only for legacy rows without them.',
  '',
  'worktree — spawn/fork accept `worktree: "create"` or `"open"`. "create" checks out `worktree_branch` (new branch from `worktree_base`/HEAD, default `pihc/<task>-<id>`) at `worktree_path` (default `<herdr app worktrees.directory>/<repo>/<branch>`, falling back to `~/.herdr/worktrees`) and binds the worker cwd there. "open" attaches to an existing checkout of this repo by `worktree_branch` or `worktree_path`. The worker is placed in its own Herdr workspace (or a new tab in the workspace already showing the opened checkout). `cwd` and `tab` cannot be combined with `worktree`; `resume` reuses the recorded checkout and Herdr space.',
  '',
  'The tool returns once the prompt has been typed into the child through hc terminal.send. The worker receives it as a <hc from="..."> message. Instruct it (or let the delegation section tell it) to send its final report with hc_agents action send; the parent also receives automatic pi-hc notices for child errors, blocked dialogs, aborts, silent completions and stalls (core blocked/error/exit notes may also arrive in terminal input). Read a child with hc_agents action read; send follow-ups with hc_agents action send; interrupt/kill/remove with hc_agents action stop/rm; restart it with hc_agents action renew.',
  '',
  'Worker coordination — workers see siblings with hc_agents action list and can message them with hc_agents action send; hc_agents action read cannot read a sibling transcript (only direct children and peers). A sibling\'s direct children are outside a worker\'s family view: decide from the user task whether that coordination is needed, and if so state the route in the worker prompt.',
  '',
  'Capacity — pi-hc.maxActiveSubagents (default 8, PI_HC_MAX_ACTIVE_SUBAGENTS override) is a soft advisory shared by all agents in the top-level root tree; the root is not counted. At or above the soft limit, spawn/resume/fork still succeed and include a capacity warning. Tell the user and decide whether further delegation is appropriate; do not refuse an explicit root user request to create more agents.',
  '',
  'resume — `taskId`: revive a collected task from the history ledger in a new child terminal (pi --session); profile tools/context flags are restored from the launch identity. Refuses if the master session itself or if the profile definition changed after spawn.',
  '',
  'list — live direct children with address, status, task and session file. Use `hc_agents action list` for the full local family (parent, siblings, peers).',
  '',
  'History rows live under ~/.pi/agent/pi-hc/history/<cwd>/history.jsonl.',
].join('\n');

function capacityDetails(reservation: CapacityReservation) {
  return {
    root: reservation.root,
    limit: reservation.limit,
    soft: true,
    running: reservation.runningAfter,
    exceeded: reservation.exceeded,
    ...(reservation.warning ? { warning: reservation.warning } : {}),
  };
}

function flattenToolParams(params: ToolParams): ToolParams {
  if (!params) return params;
  const nested = params.parameters;
  if (nested === null || typeof nested !== 'object' || Array.isArray(nested)) return params;
  const out: Record<string, unknown> = { ...params };
  for (const [key, value] of Object.entries(nested as Record<string, unknown>)) {
    if (key === 'parameters') continue;
    const current = out[key];
    if (current == null || current === '') out[key] = value;
  }
  return out;
}

function defaultAgentSessionsDir(): string {
  const base = process.env.PI_CODING_AGENT_DIR || platformPaths.agentDataDir;
  return join(base, 'sessions');
}

function historyFileFor(cwd: string): string {
  return preferredHistoryFile(dirname(defaultAgentSessionsDir()), cwd);
}

function resolveTaskIdQuery(
  query: string,
  candidates: Iterable<string>,
): { ok: true; taskId: string } | { ok: false; error: string } {
  const trimmed = query.trim();
  if (!trimmed) return { ok: false, error: 'taskId is required.' };
  const unique = Array.from(new Set(candidates));
  const exact = unique.find((candidate) => candidate === trimmed);
  if (exact) return { ok: true, taskId: exact };
  if (trimmed.length < 4) return { ok: false, error: `task id prefix "${trimmed}" is too short (minimum 4 characters).` };
  const lower = trimmed.toLowerCase();
  const matches = unique.filter((candidate) => candidate.toLowerCase().startsWith(lower));
  if (matches.length === 1) return { ok: true, taskId: matches[0]! };
  if (matches.length > 1) return { ok: false, error: `ambiguous task id "${trimmed}" matches ${matches.slice(0, 5).join(', ')}${matches.length > 5 ? `, ... (+${matches.length - 5} more)` : ''}.` };
  return { ok: false, error: `unknown task id "${trimmed}".` };
}

function writeHistoryRow(entry: HistoryEntry): void {
  appendHistory(historyFileFor(entry.cwd), entry);
}

function historyRow(opts: {
  taskId: string;
  slug?: string;
  paneId: string;
  tabId: string;
  tabName: string;
  cwd: string;
  description: string;
  sessionFile: string | null;
  launchCommand: string[];
  agentProfile?: AgentLaunch;
  createdAt: number;
  revivedFrom?: string | null;
  status?: HistoryEntry['status'];
  outcome?: string | null;
  contextWindow?: number | null;
  model?: string | null;
  thinking?: ThinkingLevel | null;
  maxTurns?: number | null;
  maxSteps?: number | null;
  forkedFrom?: string | null;
  forkedFromTaskId?: string | null;
  worktree?: HistoryWorktree;
}): HistoryEntry {
  return {
    taskId: opts.taskId,
    kind: 'task',
    paneId: opts.paneId,
    tabId: opts.tabId,
    workspaceId: '',
    cwd: opts.cwd,
    description: opts.description,
    sessionFile: opts.sessionFile,
    launchCommand: opts.launchCommand,
    ...(opts.slug ? { slug: opts.slug } : {}),
    ...(opts.tabName ? { tabName: opts.tabName } : {}),
    ...(opts.agentProfile ? { agentProfile: opts.agentProfile } : {}),
    ...(opts.contextWindow ? { contextWindow: opts.contextWindow } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
    ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
    ...(opts.maxSteps ? { maxSteps: opts.maxSteps } : {}),
    ...(opts.forkedFrom ? { forkedFrom: opts.forkedFrom } : {}),
    ...(opts.forkedFromTaskId ? { forkedFromTaskId: opts.forkedFromTaskId } : {}),
    ...(opts.worktree ? { worktree: opts.worktree } : {}),
    status: opts.status ?? 'running',
    outcome: opts.outcome ?? null,
    createdAt: opts.createdAt,
    consumedAt: null,
    closedAt: null,
    revivedFrom: opts.revivedFrom ?? null,
  };
}

export interface SubagentToolDeps {
  client: CoreClientLike;
  env: CoreEnv;
  extPath: string;
  getSessionId: () => string;
  getSessionFile?: () => string | null;
  getAgentLaunch?: () => AgentScope | undefined;
  /** Readiness wait override for tests. */
  readinessTimeoutMs?: number;
  /** Git worktree manager override for tests. */
  worktreeManager?: WorktreeManager;
}

export interface RenewedChildResult {
  content: Array<{ type: 'text'; text: string }>;
  details: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
}

export interface SubagentToolRuntime {
  renewChild(
    terminal: TerminalInfo,
    task: string,
    limits: { maxTurns?: unknown; maxSteps?: unknown },
    toolCtx?: unknown,
  ): Promise<RenewedChildResult>;
}

function recordedWorktree(entry: HistoryEntry): HistoryWorktree | null {
  const wt = entry.worktree;
  if (!wt || typeof wt !== 'object') return null;
  if (wt.mode !== 'create' && wt.mode !== 'open') return null;
  if (typeof wt.path !== 'string' || !wt.path || wt.path !== entry.cwd) return null;
  if (typeof wt.repoRoot !== 'string' || !wt.repoRoot) return null;
  if (typeof wt.space !== 'string' || !wt.space) return null;
  if (typeof wt.tab !== 'string' || !wt.tab) return null;
  if (typeof wt.branch !== 'string' && wt.branch !== null) return null;
  if (typeof wt.branch === 'string' && !wt.branch) return null;
  if (typeof wt.base !== 'string' && wt.base !== null) return null;
  if (typeof wt.base === 'string' && !wt.base) return null;
  return wt;
}

function worktreeDetails(worktree: HistoryWorktree, created: boolean) {
  return {
    mode: worktree.mode,
    path: worktree.path,
    branch: worktree.branch,
    base: worktree.base,
    created,
    repo_root: worktree.repoRoot,
    space: worktree.space,
    tab: worktree.tab,
  };
}

export function registerSubagentTool(
  pi: Pick<ExtensionAPI, 'registerTool'> & { getSettings?: () => unknown },
  deps: SubagentToolDeps,
): SubagentToolRuntime {
  const { client, env } = deps;
  const worktrees: WorktreeManager = deps.worktreeManager ?? createWorktreeManager();
  const spawner: Spawner = createSpawner({
    client,
    env,
    ...(deps.readinessTimeoutMs !== undefined ? { readinessTimeoutMs: deps.readinessTimeoutMs } : {}),
  });

  async function cleanupPane(paneId: string): Promise<void> {
    try { await client.kill(paneId); } catch (error) { swallow('subagent-tool.cleanupKill', error); }
    try { await client.remove(paneId); } catch (error) { swallow('subagent-tool.cleanupRemove', error); }
  }

  async function executeSpawn(params: Record<string, unknown>, toolCtx: unknown, resultAction: 'spawn' | 'fork' = 'spawn') {
    if (!client.available) return toolError('Error: hc_agent requires pi to run inside a herdr-core terminal (HC_TERMINAL_ID not set).');
    const description = String(params.description ?? 'hc-agent').trim() || 'hc-agent';
    const prompt = String(params.prompt ?? '').trim();
    if (!prompt) return toolError('Error: `prompt` must be a non-empty string');
    let maxTurns: number | null = null;
    let maxSteps: number | null = null;
    try {
      maxTurns = positiveLimit(params.maxTurns, 'maxTurns');
      maxSteps = positiveLimit(params.maxSteps, 'maxSteps');
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const rawContextWindow = params.contextWindow;
    let contextWindow: number | null = rawContextWindow === undefined || rawContextWindow === null || rawContextWindow === ''
      ? null
      : parseContextWindow(rawContextWindow);
    if (rawContextWindow !== undefined && rawContextWindow !== null && rawContextWindow !== '' && contextWindow === null) {
      return toolError('Error: `contextWindow` must be a positive integer (tokens).');
    }
    const masterCwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    const taskId = randomUUID();
    const worktreeParsed = parseWorktreeParams(params, { description, taskId });
    if (!worktreeParsed.ok) return toolError(`Error: ${worktreeParsed.error}`);
    const worktreeRequest = worktreeParsed.request;
    if (worktreeRequest) {
      const rawCwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : null;
      if (rawCwd) return toolError('Error: `cwd` cannot be combined with `worktree`; the worktree checkout becomes the worker cwd.');
      const rawTab = typeof params.tab === 'string' && params.tab.trim() ? params.tab.trim() : null;
      if (rawTab) return toolError('Error: `tab` cannot be combined with `worktree`; the worker is placed in its Herdr worktree workspace.');
    }
    const loadedPolicy = evaluateSubagentPolicySettings(pi.getSettings?.());
    if (!loadedPolicy.ok) return toolError(loadedPolicy.message);
    const subagentPolicy = loadedPolicy.policy;
    try {
      contextWindow = resolvePolicyContextWindow(subagentPolicy, contextWindow);
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    let masterModel: string | null = null;
    if (toolCtx && typeof toolCtx === 'object') {
      const model = 'model' in toolCtx ? toolCtx.model : null;
      if (model && typeof model === 'object' && 'id' in model && typeof model.id === 'string' && model.id) {
        const provider = 'provider' in model && typeof model.provider === 'string' ? model.provider : '';
        masterModel = provider ? `${provider}/${model.id}` : model.id;
      }
    }
    const rawThinkingParam = typeof params.thinking === 'string' ? params.thinking.trim() : '';
    if (!rawThinkingParam) {
      return toolError(
        'Error: `thinking` is required for hc_agent spawn/fork. Pass an explicit top-level level: '
        + 'low only for simple recon/lookups/mechanical work; medium or high for ordinary delegated execution and focused review '
        + '(DeepSeek V4.1: high only); xhigh or max only for very strong architecture design, planning, or research/learning tasks.',
      );
    }
    if (!isThinkingLevel(rawThinkingParam)) {
      return toolError(`Error: Invalid thinking level "${rawThinkingParam}". Supported levels: ${THINKING_LEVELS.join(', ')}.`);
    }
    const requestedThinking: ThinkingLevel = rawThinkingParam;
    const rawAgent = typeof params.agent === 'string' ? params.agent.trim() : '';
    let fallbackMaxDepth: number;
    let maxActive: number;
    try {
      fallbackMaxDepth = configuredMaxDepth(pi.getSettings?.());
      maxActive = configuredMaxActiveSubagents(pi.getSettings?.());
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const scope = deps.getAgentLaunch?.() ?? { depth: 0 };
    const policy = depthPolicy(scope, fallbackMaxDepth);
    if (!policy.canSpawn) {
      return toolError(`Error: delegation depth ${policy.depth} cannot spawn beyond maxDepth ${policy.maxDepth}.`);
    }
    const scoped = { ...scope, maxDepth: policy.maxDepth };
    if (scope.allowedAgents && (!rawAgent || !scope.allowedAgents.includes(rawAgent))) {
      return toolError(`Error: choose an allowed agent: ${scope.allowedAgents.join(', ') || '(none)'}.`);
    }
    let profile: AgentProfile | undefined;
    if (rawAgent) {
      const { agents, warnings } = await loadAgentDefinitions({ cwd: masterCwd });
      profile = agents.find((candidate) => candidate.name === rawAgent);
      if (!profile) {
        const available = agents
          .filter(({ name }) => !scope.allowedAgents || scope.allowedAgents.includes(name))
          .map(({ name, description: desc }) => (desc ? `${name} (${desc})` : name))
          .sort()
          .join(', ');
        const warningText = warnings.map(({ filePath, message }) => `\n${filePath}: ${message}`).join('');
        return toolError(`Error: unknown agent profile "${rawAgent}". Available: ${available || '(none)'}.${warningText}`);
      }
    }
    let maxThinking: ThinkingLevel | null = null;
    try {
      maxThinking = maxThinkingFromSettings(pi.getSettings?.());
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const rawModelParam = typeof params.model === 'string' ? params.model.trim() : '';
    if (params.model !== undefined && (typeof params.model !== 'string' || rawModelParam === '')) {
      return toolError('Error: `model` must be a non-empty string');
    }
    let requestedModel: string | undefined;
    let suffixThinking: ThinkingLevel | null = null;
    if (rawModelParam) {
      try {
        const parsed = splitModelThinkingSuffix(rawModelParam);
        requestedModel = parsed.model ?? undefined;
        suffixThinking = parsed.thinking;
      } catch (error) {
        return toolError(`Error: ${(error as Error).message}`);
      }
    }
    if (suffixThinking && suffixThinking !== requestedThinking) {
      return toolError(
        `Error: model suffix ":${suffixThinking}" conflicts with thinking "${requestedThinking}"; `
        + 'omit the model suffix or use the same level as `thinking`.',
      );
    }
    let profileThinking: ThinkingLevel | null = null;
    try {
      profileThinking = selectProfileThinking(profile, requestedThinking);
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    let profileModel: string | null = null;
    try {
      profileModel = selectProfileModel(profile, requestedModel, () => {
        const registry = (toolCtx as { modelRegistry?: { getAvailable?: () => readonly { provider: string; id: string }[] } } | undefined)?.modelRegistry;
        return registry?.getAvailable?.() ?? [];
      });
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const explicitModel = requestedModel ?? null;
    let profileArgs: string[] = [];
    let agentProfile: AgentLaunch | undefined;
    try {
      const plan = await planChildProfile(profile, scoped);
      profileArgs = plan.args;
      agentProfile = plan.launch;
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const thinking = profileThinking ?? requestedThinking;
    let model: string;
    try {
      model = resolveSpawnPolicyModel(subagentPolicy, { profileModel, explicitModel, masterModel });
      assertPolicyThinking(thinking, subagentPolicy);
      assertThinkingWithinCeiling(thinking, maxThinking);
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const cwdParam = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : null;
    let cwd = masterCwd;
    let resolvedWorktree: ResolvedWorktree | null = null;
    let worktreePlacement: WorktreePlacement | null = null;
    if (worktreeRequest) {
      const prepared = await worktrees.prepare(masterCwd, worktreeRequest);
      if (!prepared.ok || !prepared.worktree) {
        return toolError(`Error: ${prepared.error ?? 'failed to prepare worktree'}`);
      }
      resolvedWorktree = prepared.worktree;
      cwd = prepared.worktree.path;
      worktreePlacement = await planWorktreePlacement(client, prepared.worktree);
    } else if (cwdParam) {
      cwd = pathResolve(masterCwd, cwdParam);
      try {
        if (!(await stat(cwd)).isDirectory()) throw new Error('not a directory');
      } catch {
        return toolError(`Error: \`cwd\` is not an existing directory: ${cwdParam}`);
      }
    }
    let paneId = '';
    let reservation: CapacityReservation | undefined;
    try {
      // The worktree is a checkout of the same repo selected explicitly by the caller, so
      // it is project-local for Pi's trust flag just like a cwd inside the master workspace.
      const approve = worktreeRequest !== null || isPathUnder(cwd, masterCwd);
      const tab = typeof params.tab === 'string' ? params.tab : null;
      const parentSessionDir = (toolCtx as { sessionManager?: { getSessionDir?: () => string | undefined } } | undefined)
        ?.sessionManager?.getSessionDir?.() ?? '';
      const sessionDir = childSessionDir(parentSessionDir, masterCwd, cwd);
      const forkFile = typeof params._forkFile === 'string' ? params._forkFile : null;
      const argv = [...buildLaunchParts({ nodePath: process.execPath, cliPath: process.argv[1] ?? '', extPath: deps.extPath }, {
        model,
        thinking,
        approve,
        sessionDir,
        ...(forkFile ? { forkFile } : {}),
      }), ...profileArgs];
      const delegation = {
        parentPaneId: env.terminalId,
        parentSessionId: bareSessionId(deps.getSessionId()),
        taskId,
        description,
      };
      const history = readHistoryTree(dirname(defaultAgentSessionsDir()));
      const takenSlugs = new Set(history.map((row) => row.slug ?? '').filter(Boolean));
      const slug = allocateSubSlug(description, taskId, takenSlugs);
      const historyWorktree: HistoryWorktree | null = resolvedWorktree && worktreePlacement
        ? {
          mode: resolvedWorktree.mode,
          path: resolvedWorktree.path,
          branch: resolvedWorktree.branch,
          base: resolvedWorktree.base,
          repoRoot: resolvedWorktree.repoRoot,
          space: worktreePlacement.space,
          tab: worktreePlacement.tab,
        }
        : null;
      const outputWorktree = historyWorktree ? worktreeDetails(historyWorktree, resolvedWorktree?.created === true) : null;
      reservation = await reserveCapacity(client, env.terminalId, maxActive, taskId);
      const spawned = await spawner.spawnWorker(
        {
          ...(worktreePlacement
            ? { herdr: { space: worktreePlacement.space, tab: worktreePlacement.tab } }
            : { desiredTab: tab }),
          description,
          labels: {
            [DEPTH_LABEL_KEY]: String(agentProfile?.depth ?? scope.depth + 1),
            [MAX_DEPTH_LABEL_KEY]: String(agentProfile?.maxDepth ?? policy.maxDepth),
            ...(forkFile ? { [FORK_LABEL_KEY]: bareSessionId(forkFile) } : {}),
          },
        },
        cwd,
        {
          PI_HC_SUBAGENT: '1',
          [DEPTH_ENV]: String(agentProfile?.depth ?? scope.depth + 1),
          [MAX_DEPTH_ENV]: String(agentProfile?.maxDepth ?? policy.maxDepth),
          ...(contextWindow !== null ? { [CONTEXT_WINDOW_ENV]: String(contextWindow) } : {}),
          ...limitEnv(maxTurns, maxSteps),
          ...delegationEnv(delegation),
        },
        argv,
      );
      paneId = spawned.paneId;
      const terminal = await spawner.waitForSession(paneId);
      const receipt = await deliverAgentMessage(client, env.terminalId, paneId, prompt);
      const sessionFile = terminal.labels[SESSION_FILE_LABEL_KEY] ?? null;
      writeHistoryRow(historyRow({
        taskId,
        slug,
        paneId,
        tabId: spawned.tabId,
        tabName: spawned.tabName,
        cwd,
        description,
        sessionFile,
        launchCommand: [...argv],
        ...(agentProfile ? { agentProfile } : {}),
        ...(historyWorktree ? { worktree: historyWorktree } : {}),
        contextWindow,
        model,
        thinking,
        maxTurns,
        maxSteps,
        forkedFrom: forkFile,
        forkedFromTaskId: typeof params._sourceTaskId === 'string' ? params._sourceTaskId : null,
        createdAt: Date.now(),
      }));
      const lines = [
        `started hc_agent worker ${subRef({ paneId, slug })} (task ${taskId})`,
        `prompt sent through hc terminal.send; receipt ${receipt.messageId} (${receipt.state}); the worker reports back with hc_agents action send`,
        ...(profile ? [`Agent: ${profile.name}${profile.description ? ` — ${profile.description}` : ''}`] : []),
        ...(model || thinking ? [`model ${model ?? 'default'} · thinking ${thinking ?? 'default'}`] : []),
        ...(contextWindow !== null ? [`contextWindow ${contextWindow} tokens (override)`] : []),
        ...(maxTurns !== null ? [`maxTurns ${maxTurns} (one-time notice; no kill)`] : []),
        ...(maxSteps !== null ? [`maxSteps ${maxSteps} (one-time notice; no kill)`] : []),
        ...(worktreePlacement && resolvedWorktree
          ? [`worktree ${resolvedWorktree.mode === 'create' ? 'created' : 'opened'}: ${resolvedWorktree.path}${resolvedWorktree.branch ? ` (branch ${resolvedWorktree.branch})` : ''} · Herdr space ${worktreePlacement.space} tab ${worktreePlacement.tab}`]
          : []),
        ...(forkFile ? [`forked from ${forkFile}`] : []),
        ...(reservation.warning ? [`[pi-hc soft capacity] ${reservation.warning}`] : []),
      ];
      const details: Record<string, unknown> = {
        action: resultAction,
        paneId, taskId, slug, description, sessionFile, contextWindow, model, thinking,
        maxTurns, maxSteps, depth: agentProfile?.depth ?? scope.depth + 1,
        readOnly: depthPolicy(agentProfile).readOnly,
        receipt,
        ...(forkFile ? { forkedFrom: forkFile } : {}),
        ...(outputWorktree ? { worktree: outputWorktree } : {}),
        capacity: capacityDetails(reservation),
      };
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        details,
        structuredContent: details,
      };
    } catch (error) {
      if (paneId) await cleanupPane(paneId);
      let rollbackNote = '';
      if (resolvedWorktree?.created) {
        const rolledBack = await worktrees.rollback(resolvedWorktree);
        if (!rolledBack.ok) {
          swallow('subagent-tool.worktreeRollback', new Error(rolledBack.error ?? 'worktree rollback failed'));
          rollbackNote = ` (worktree rollback failed: ${rolledBack.error ?? 'unknown error'})`;
        }
      }
      return toolError(`Error: failed to spawn hc_agent "${description}": ${(error as Error).message}${rollbackNote}`);
    } finally {
      reservation?.release();
    }
  }

  async function executeResume(params: Record<string, unknown>, toolCtx: unknown) {
    if (!client.available) return toolError('Error: hc_agent requires pi to run inside a herdr-core terminal.');
    const worktreeParsed = parseWorktreeParams(params, { description: '', taskId: '' });
    if (!worktreeParsed.ok) return toolError(`Error: ${worktreeParsed.error}`);
    if (worktreeParsed.request) {
      return toolError('Error: `worktree` is only supported with action spawn or fork; resume uses the task checkout.');
    }
    const loadedPolicy = evaluateSubagentPolicySettings(pi.getSettings?.());
    if (!loadedPolicy.ok) return toolError(loadedPolicy.message);
    const subagentPolicy = loadedPolicy.policy;
    let maxThinking: ThinkingLevel | null = null;
    let maxActive = DEFAULT_MAX_ACTIVE_SUBAGENTS;
    try {
      maxThinking = maxThinkingFromSettings(pi.getSettings?.());
      maxActive = configuredMaxActiveSubagents(pi.getSettings?.());
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const masterCwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    const rawTaskId = String(params.taskId ?? params.agentId ?? '').trim();
    if (!rawTaskId) return toolError('Error: missing taskId for resume.');
    const history = readHistoryTree(dirname(defaultAgentSessionsDir()));
    const resolved = resolveTaskIdQuery(rawTaskId, history.map((row) => row.taskId));
    if (!resolved.ok) return toolError(`Error: ${resolved.error}`);
    const taskId = resolved.taskId;
    const latest = latestGeneration(history, taskId);
    if (!latest) return toolError(`Error: no history for task "${taskId}".`);
    if (latest.sessionFile && bareSessionId(latest.sessionFile) === bareSessionId(deps.getSessionId())) {
      return toolError('Error: this task is attributed to the master\'s own session; spawn a fresh hc_agent worker instead.');
    }
    const historyWorktree = recordedWorktree(latest);
    const rawStoredModel = typeof latest.model === 'string' && latest.model.trim() ? latest.model.trim() : null;
    const rawStoredThinking = isThinkingLevel(latest.thinking) ? latest.thinking : null;
    let storedModel = subagentPolicy.models[0]!;
    let storedThinking = subagentPolicy.thinkingLevels[0]!;
    let contextWindow: number | null = null;
    try {
      storedModel = resolveResumePolicyModel(subagentPolicy, rawStoredModel);
      storedThinking = resolveResumePolicyThinking(subagentPolicy, rawStoredThinking);
      contextWindow = resolvePolicyContextWindow(subagentPolicy, parseContextWindow(latest.contextWindow));
      assertThinkingWithinCeiling(storedThinking, maxThinking);
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const existing = await spawner.findExistingPane(latest.sessionFile);
    if (existing && existing.paneId !== env.terminalId) {
      const details: Record<string, unknown> = {
        action: 'resume',
        reused: true,
        paneId: existing.paneId,
        taskId,
        slug: latest.slug ?? null,
        ...(historyWorktree ? { worktree: worktreeDetails(historyWorktree, false) } : {}),
      };
      return {
        content: [{ type: 'text', text: `resumed subagent ${subRef({ paneId: existing.paneId, slug: latest.slug })} from task ${taskId} (reused existing pane; pi still running there).` }],
        details,
        structuredContent: details,
      };
    }
    let launch = parseAgentLaunch(latest.agentProfile);
    let profileArgs: string[];
    try {
      if (launch) {
        profileArgs = await reviveProfileArgs(launch);
      } else {
        const scope = deps.getAgentLaunch?.() ?? { depth: 0 };
        const plan = await planChildProfile(undefined, {
          ...scope,
          maxDepth: scope.maxDepth ?? configuredMaxDepth(pi.getSettings?.()),
        });
        launch = plan.launch;
        profileArgs = plan.args;
      }
    } catch (error) {
      return toolError(`Error: failed to resume task "${taskId}": ${(error as Error).message}`);
    }
    let maxTurns: number | null;
    let maxSteps: number | null;
    try {
      maxTurns = params.maxTurns !== undefined
        ? positiveLimit(params.maxTurns, 'maxTurns')
        : positiveLimit(latest.maxTurns, 'maxTurns');
      maxSteps = params.maxSteps !== undefined
        ? positiveLimit(params.maxSteps, 'maxSteps')
        : positiveLimit(latest.maxSteps, 'maxSteps');
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const approve = historyWorktree !== null || isPathUnder(latest.cwd, masterCwd);
    const resumeFile = latest.sessionFile && existsSync(latest.sessionFile) ? latest.sessionFile : null;
    const parentSessionDir = (toolCtx as { sessionManager?: { getSessionDir?: () => string | undefined } } | undefined)
      ?.sessionManager?.getSessionDir?.() ?? '';
    const sessionDir = resumeFile ? null : childSessionDir(parentSessionDir, masterCwd, latest.cwd);
    const argv = [...buildLaunchParts({ nodePath: process.execPath, cliPath: process.argv[1] ?? '', extPath: deps.extPath }, {
      resumeFile,
      approve,
      ...(resumeFile ? {} : { model: storedModel, thinking: storedThinking }),
      ...(sessionDir ? { sessionDir } : {}),
    }), ...profileArgs];
    const resumeWorktreePlacement: WorktreePlacement | null = historyWorktree
      ? { space: historyWorktree.space, tab: freshHerdrId('tb'), reused: true }
      : null;
    const resumedWorktree: HistoryWorktree | null = historyWorktree && resumeWorktreePlacement
      ? { ...historyWorktree, tab: resumeWorktreePlacement.tab }
      : null;
    const delegation = {
      parentPaneId: env.terminalId,
      parentSessionId: bareSessionId(deps.getSessionId()),
      taskId,
      description: latest.description,
    };
    let paneId = '';
    let reservation: CapacityReservation | undefined;
    try {
      reservation = await reserveCapacity(client, env.terminalId, maxActive, taskId);
      const spawned = await spawner.spawnWorker(
        {
          ...(resumeWorktreePlacement
            ? { herdr: { space: resumeWorktreePlacement.space, tab: resumeWorktreePlacement.tab } }
            : { desiredTab: latest.tabName || null }),
          description: latest.description,
          labels: {
            [DEPTH_LABEL_KEY]: String(launch?.depth ?? 1),
            [MAX_DEPTH_LABEL_KEY]: String(launch?.maxDepth ?? configuredMaxDepth(pi.getSettings?.())),
            ...(latest.forkedFrom ? { [FORK_LABEL_KEY]: bareSessionId(latest.forkedFrom) } : {}),
          },
        },
        latest.cwd,
        {
          PI_HC_SUBAGENT: '1',
          [DEPTH_ENV]: String(launch?.depth ?? 1),
          [MAX_DEPTH_ENV]: String(launch?.maxDepth ?? configuredMaxDepth(pi.getSettings?.())),
          ...(contextWindow !== null ? { [CONTEXT_WINDOW_ENV]: String(contextWindow) } : {}),
          ...limitEnv(maxTurns, maxSteps),
          ...delegationEnv(delegation),
        },
        argv,
      );
      paneId = spawned.paneId;
      const terminal = await spawner.waitForSession(paneId);
      const sessionFile = terminal.labels[SESSION_FILE_LABEL_KEY] ?? resumeFile ?? latest.sessionFile;
      writeHistoryRow(historyRow({
        taskId,
        slug: latest.slug,
        paneId,
        tabId: spawned.tabId,
        tabName: spawned.tabName || latest.tabName || '',
        cwd: latest.cwd,
        description: latest.description,
        sessionFile,
        launchCommand: [...argv],
        ...(launch ? { agentProfile: launch } : {}),
        contextWindow,
        model: storedModel,
        thinking: storedThinking,
        maxTurns,
        maxSteps,
        ...(resumedWorktree ? { worktree: resumedWorktree } : {}),
        forkedFrom: latest.forkedFrom,
        forkedFromTaskId: latest.forkedFromTaskId,
        createdAt: Date.now(),
        revivedFrom: latest.paneId,
      }));
      const details: Record<string, unknown> = {
        action: 'resume',
        reused: false,
        paneId, taskId, slug: latest.slug ?? null, contextWindow, model: storedModel, thinking: storedThinking,
        maxTurns, maxSteps, sessionFile, sessionRestored: resumeFile !== null,
        ...(resumedWorktree ? { worktree: worktreeDetails(resumedWorktree, false) } : {}),
        depth: launch?.depth ?? 1,
        readOnly: depthPolicy(launch).readOnly,
        capacity: capacityDetails(reservation),
      };
      return {
        content: [{ type: 'text', text: `resumed subagent ${subRef({ paneId, slug: latest.slug })} from task ${taskId} (${resumeFile ? 'session restored' : 'session file missing; fresh conversation'})${contextWindow !== null ? ` · contextWindow ${contextWindow} tokens` : ''}${storedThinking ? ` · thinking ${storedThinking}` : ''}${storedModel ? ` · model ${storedModel}` : ''}.${reservation.warning ? `\n[pi-hc soft capacity] ${reservation.warning}` : ''}` }],
        details,
        structuredContent: details,
      };
    } catch (error) {
      if (paneId) await cleanupPane(paneId);
      return toolError(`Error: failed to resume task "${taskId}": ${(error as Error).message}`);
    } finally {
      reservation?.release();
    }
  }

  async function executeFork(params: Record<string, unknown>, toolCtx: unknown) {
    const masterCwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    const target = typeof params.target === 'string' ? params.target.trim() : '';
    const explicit = typeof params.sessionFile === 'string' ? params.sessionFile.trim() : '';
    if (target && explicit) return toolError('Error: fork accepts only one of target and sessionFile.');
    let source = explicit ? pathResolve(masterCwd, explicit) : null;
    let sourceTaskId: string | null = null;
    if (target) {
      const family = await loadFamily(client, env, true);
      if (!family.children.some((child) => child.address === target)) {
        return toolError(`Error: ${target} is not a managed direct child.`);
      }
      const terminal = await client.getTerminal(target);
      source = terminal?.labels[SESSION_FILE_LABEL_KEY] ?? null;
      const rows = readHistoryTree(dirname(defaultAgentSessionsDir()));
      sourceTaskId = rows.filter((row) => row.paneId === target).at(-1)?.taskId ?? null;
    }
    if (!source) source = deps.getSessionFile?.() ?? null;
    if (!source || !existsSync(source)) {
      return toolError('Error: fork requires an existing Pi session file from this session, a direct child, or sessionFile.');
    }
    const description = String(params.description ?? `fork ${bareSessionId(source)}`).trim();
    const prompt = String(params.prompt ?? 'Continue from the forked conversation. Review its context, then report your findings and next steps to your parent.').trim();
    return executeSpawn({
      ...params,
      action: 'spawn',
      description,
      prompt,
      _forkFile: source,
      ...(sourceTaskId ? { _sourceTaskId: sourceTaskId } : {}),
    }, toolCtx, 'fork');
  }

  async function renewChild(
    oldTerminal: TerminalInfo,
    task: string,
    limits: { maxTurns?: unknown; maxSteps?: unknown },
    toolCtx?: unknown,
  ): Promise<RenewedChildResult> {
    const rows = readHistoryTree(dirname(defaultAgentSessionsDir()));
    const latest = rows.filter((row) => row.paneId === oldTerminal.id).at(-1);
    if (!latest) return toolError(`Error: ${oldTerminal.id} has no pi-hc launch history; use hc_agent spawn instead.`);
    const loadedPolicy = evaluateSubagentPolicySettings(pi.getSettings?.());
    if (!loadedPolicy.ok) return toolError(loadedPolicy.message);
    try {
      const storedModel = typeof latest.model === 'string' && latest.model.trim() ? latest.model.trim() : null;
      const storedThinking = isThinkingLevel(latest.thinking) ? latest.thinking : null;
      resolveResumePolicyModel(loadedPolicy.policy, storedModel);
      const thinking = resolveResumePolicyThinking(loadedPolicy.policy, storedThinking);
      resolvePolicyContextWindow(loadedPolicy.policy, parseContextWindow(latest.contextWindow));
      assertThinkingWithinCeiling(thinking, maxThinkingFromSettings(pi.getSettings?.()));
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    await client.kill(oldTerminal.id);
    await client.remove(oldTerminal.id);
    const resumed = await executeResume({
      taskId: latest.taskId,
      ...(limits.maxTurns !== undefined ? { maxTurns: limits.maxTurns } : {}),
      ...(limits.maxSteps !== undefined ? { maxSteps: limits.maxSteps } : {}),
    }, toolCtx) as RenewedChildResult;
    const paneId = String(resumed.details.paneId ?? '');
    if (!paneId) return toolError('Error: resumed child did not report a terminal.');
    const receipt = await deliverAgentMessage(client, env.terminalId, paneId, task);
    const details: Record<string, unknown> = {
      ...resumed.details,
      action: 'renew',
      receipt,
      previousPaneId: oldTerminal.id,
      renewed: true,
    };
    return {
      content: [{ type: 'text', text: `${resumed.content[0]?.text ?? 'resumed child'}\nnext task sent; receipt ${receipt.messageId} (${receipt.state})` }],
      details,
      structuredContent: details,
    };
  }

  async function executeList() {
    if (!client.available) return toolError('Error: hc_agent requires pi to run inside a herdr-core terminal.');
    try {
      const family = await loadFamily(client, env, true);
      const lines = family.children.map((child) => {
        const status = child.status ?? (child.state === 'finished' ? 'finished' : 'unknown');
        const task = child.task ?? child.name ?? '';
        return `${child.address} [${child.state}/${status}] ${task}`.trim();
      });
      const details: Record<string, unknown> = { action: 'list', children: family.children };
      return {
        content: [{ type: 'text', text: lines.length ? lines.join('\n') : 'No direct subagents on this core terminal.' }],
        details,
        structuredContent: details,
      };
    } catch (error) {
      return toolError(`Error: failed to list subagents: ${(error as Error).message}`);
    }
  }

  (pi as unknown as { registerTool(def: Record<string, unknown> & { name: string }): void }).registerTool({
    name: 'hc_agent',
    label: 'HC Agent',
    description: SUBAGENT_DESCRIPTION,
    promptSnippet: 'hc_agent (Herdr): spawn a Pi worker in a herdr-core terminal (optionally in a git worktree; thinking is required; system subagent policy required), resume or fork it, or list live children',
    outputSchema: HC_AGENT_OUTPUT_SCHEMA,
    promptGuidelines: [
      'Use hc_agent (the pi-hc tool that works with Herdr) spawn for self-contained work whose result matters or can run in parallel; the worker does not see this conversation, so put paths, acceptance criteria, test commands and the desired report shape into prompt.',
      'The worker receives your prompt through hc terminal.send and reports back with hc_agents action send; inspect stalled children with hc_agents action read and manage them with hc_agents send/stop/rm/renew.',
      'Workers can discover and message sibling workers with hc_agents action list + hc_agents action send (siblings cannot read each other\'s transcripts with hc_agents action read). Decide from the user task whether a worker should involve a sibling\'s direct children; if needed, state the coordination route in the worker prompt because they are outside its family view.',
      'Pass description, prompt, thinking, cwd, tab, agent, model, contextWindow and worktree/worktree_branch/worktree_base/worktree_path as top-level arguments, not inside a parameters object.',
      'For isolated branch work use hc_agent worktree "create" (with optional worktree_branch, worktree_base, worktree_path) or worktree "open" (exactly one of worktree_branch or worktree_path). Do not combine worktree with cwd or tab: the checkout becomes the worker cwd and its Herdr workspace; resume reuses the recorded checkout without a worktree argument.',
      '`thinking` is REQUIRED on every hc_agent spawn/fork and must be a top-level argument: choose it explicitly from off/minimal/low/medium/high/xhigh/max; never omit it or rely on the profile or parent default. Use low only for simple recon/lookups/mechanical work, medium or high for ordinary delegated execution and focused review (DeepSeek V4.1: high only), and xhigh or max only for very strong tasks that need architecture design, planning, or research/learning.',
      'Pass thinking explicitly (for example thinking "medium" or "high"); a model :level suffix is only a compatibility duplicate and must match thinking. pi-hc.maxThinking caps the effective level before launch.',
      'Pi settings (system-level ~/.pi/agent/settings.json; a project .pi/settings.json override takes precedence when present) must define "pi-hc.subagent" with allowed `models` (or `model`), `thinkingLevels`, and optional `contextWindow` before hc_agent spawn/fork/resume. If hc_agent reports the subagent policy is not configured, do not retry with guessed values: ask the user to configure it first (tell the user they can run /pi-hc-settings in Pi\'s input box to configure it interactively). Explicit profile/model and thinking choices must be in the allowlists; omitted model uses an allowed configured model, omitted contextWindow uses the configured value when set, and a larger contextWindow is rejected.',
      'Use contextWindow (positive integer tokens) to give a child a different context budget from its selected model; it is persisted and restored on resume.',
      'Capacity is a soft tree-wide advisory (default 8 live descendants below the top-level root; the root is not counted). When spawn/resume/fork returns a capacity warning, tell the user and decide whether continuing is appropriate; never refuse an explicit user instruction to create more workers.',
      'Codemode scripts can call hc_agent directly and receive action-tagged structuredContent; batch independent spawns with Promise.allSettled and coordinate children with hc_agents.',
    ],
    parameters: Type.Object({
      action: Type.Optional(Type.Union([
        Type.Literal('spawn'),
        Type.Literal('resume'),
        Type.Literal('fork'),
        Type.Literal('list'),
        Type.Literal('help'),
      ], { description: 'Default spawn' })),
      description: Type.Optional(Type.String({ description: '[spawn] Short task label shown in Herdr and the TUI widget' })),
      agent: Type.Optional(Type.String({ description: '[spawn] Markdown agent profile name from ~/.pi/agent/agents or .pi/agents' })),
      prompt: Type.Optional(Type.String({ description: '[spawn] The complete self-contained task' })),
      cwd: Type.Optional(Type.String({ description: '[spawn/fork] Existing directory to run in (absolute or workspace-relative); cannot be combined with worktree' })),
      worktree: Type.Optional(Type.Union([
        Type.Literal('create'),
        Type.Literal('open'),
      ], { description: '[spawn/fork] Create a git worktree from the current workspace or open an existing checkout of this repo; binds worker cwd to that checkout and places the worker in its Herdr workspace. Cannot be combined with cwd or tab; not accepted by resume' })),
      worktree_branch: Type.Optional(Type.String({ description: '[worktree] Branch to create/check out (create default: pihc/<task>-<id>); [open] locate the existing checkout by branch; open requires exactly one of worktree_branch or worktree_path' })),
      worktree_base: Type.Optional(Type.String({ description: '[worktree create] Base commit-ish for a new branch (default HEAD); only valid with create' })),
      worktree_path: Type.Optional(Type.String({ description: '[worktree create] Optional destination path (default: Herdr worktrees directory/<repo>/<branch>); [worktree open] existing checkout path; open requires exactly one of worktree_path or worktree_branch' })),
      tab: Type.Optional(Type.String({ description: '[spawn/fork] Optional app tab name ("main" = your tab); omit for no pane; cannot be combined with worktree' })),
      model: Type.Optional(Type.String({ description: '[spawn/fork] Optional model id; when provided it must match the effective pi-hc.subagent allowlist. If omitted, an allowed configured model is used (the parent model when allowed, otherwise the first configured model). A legacy :level suffix (off/minimal/low/medium/high/xhigh/max) is accepted only when it matches the required thinking parameter.' })),
      thinking: Type.Optional(Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)), {
        description: '[spawn/fork] REQUIRED. Explicit worker thinking level; do not rely on the profile or parent default; it must be listed in effective pi-hc.subagent.thinkingLevels. Use low only for simple recon, lookups, or mechanical work; medium or high for ordinary delegated execution and focused review (DeepSeek V4.1: high only); xhigh or max only for very strong tasks that need architecture design, planning, or research/learning.',
      })),
      contextWindow: Type.Optional(Type.Integer({
        minimum: 1,
        description: '[spawn/fork] Optional context window override in tokens for this hc_agent worker (persisted for resume); must not exceed effective pi-hc.subagent.contextWindow, which is used by default when omitted and configured.',
      })),
      maxTurns: Type.Optional(Type.Integer({ minimum: 1, description: '[spawn/resume/fork] Report once when this many user turns is reached; never kill' })),
      maxSteps: Type.Optional(Type.Integer({ minimum: 1, description: '[spawn/resume/fork] Report once when this many assistant toolCall blocks is reached; never kill' })),
      taskId: Type.Optional(Type.String({ description: '[resume] Task id (or unique prefix) from the history ledger' })),
      target: Type.Optional(Type.String({ description: '[fork] Fork this managed direct child session instead of the current session' })),
      sessionFile: Type.Optional(Type.String({ description: '[fork] Existing Pi JSONL session to fork (alternative to target)' })),
    }),
    prepareArguments: (args: unknown) => {
      const flat = flattenToolParams(args && typeof args === 'object' ? args as Record<string, unknown> : {}) ?? {};
      const hasAction = typeof flat.action === 'string' && flat.action.trim() !== '';
      return hasAction ? flat : { ...flat, action: 'spawn' };
    },
    async execute(_toolCallId: string, rawParams: ToolParams, _signal?: AbortSignal, _onUpdate?: unknown, toolCtx?: unknown) {
      const flat = flattenToolParams(rawParams) ?? {};
      const action = typeof flat.action === 'string' && flat.action.trim() ? flat.action.trim() : 'spawn';
      if (action === 'spawn') return executeSpawn(flat, toolCtx);
      if (action === 'resume') return executeResume(flat, toolCtx);
      if (action === 'fork') return executeFork(flat, toolCtx);
      if (action === 'list') return executeList();
      if (action === 'help') {
        const details = { action: 'help' };
        return { content: [{ type: 'text', text: SUBAGENT_MANUAL }], details, structuredContent: details };
      }
      return toolError(`Error: unknown action "${action}" (valid: spawn, resume, fork, list, help)`);
    },
  });
  return { renewChild };
}
