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
import { fileURLToPath } from 'node:url';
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
import { loadFamily, HARNESS_LABEL_KEY, piLaunchLabels } from './family-core.ts';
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
  evaluateExternalPolicySettings,
  evaluateSubagentPolicySettings,
  resolveExternalSpawnPolicyModel,
  resolvePolicyContextWindow,
  resolveResumePolicyModel,
  resolveResumePolicyThinking,
  resolveSpawnPolicyModel,
  type ExternalSubagentPolicy,
  type SubagentPolicy,
} from './subagent-policy.ts';
import {
  buildExternalHarnessPrompt,
  externalLaunchArgv,
  PI_HARNESS_ID,
  type HarnessDefinition,
} from './harness.ts';
import { prepareHarnessLaunch, resolveHarness } from './harness-plugins.ts';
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
import { instrumentToolDefinition, type TelemetryContext } from './telemetry-store.ts';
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

const SETTINGS_SCRIPT_PATH = fileURLToPath(new URL('../bin/pi-hc-settings.mjs', import.meta.url));

const SUBAGENT_DESCRIPTION =
  'hc_agent (works with Herdr): delegate a self-contained task to a worker in a herdr-core child terminal (separate context; a human can watch or talk to it in the Herdr app). '
  + 'Actions: spawn | resume | fork | list | help. '
  + 'Agent harnesses: harness "pi" (default) is the first-class Pi worker: full Pi policy, profiles, required explicit thinking, contextWindow, usage/notices, resume/fork and renew. '
  + 'Other harnesses are second-class external agents supplied by harness plugins configured in Pi settings pi-hc.harnessPlugins or PI_HC_HARNESS_PLUGINS (plugin modules or JSON configs define run argv, optional model flag/discovery, readiness and prepareLaunch); they support simple terminal interaction, optional per-harness model allowlists, and receive a prompt explaining they can use hc directly (hc ls/send/read/wait) to coordinate with the parent or other agents. External harnesses do not support thinking/contextWindow/agent profiles/maxTurns/maxSteps/fork/resume/renew. '
  + 'Per-harness policy lives under `pi-hc.subagent.harnesses.<harness>` in Pi settings (system-level ~/.pi/agent/settings.json; project .pi/settings.json overrides it when present); the legacy flat `pi-hc.subagent.models/thinkingLevels/contextWindow` shape is no longer supported (breaking change). '
  + 'For the pi harness the policy is REQUIRED: `pi-hc.subagent.harnesses.pi` must define allowed `models` (or `model`), `thinkingLevels`, and optional `contextWindow`. Missing or invalid policy fails before spawning. Never bypass policy via temporary changes or another Pi process. Configure missing or invalid policy ONLY through the bundled script `node bin/pi-hc-settings.mjs` (never edit Pi settings files directly; see promptGuidelines for the absolute script path and commands), or ask the user to configure it first (the user can run the `/pi-hc-settings` slash command in Pi\'s input box to configure it interactively; harnesses can be switched in the menu). '
  + 'For plugin-provided external harnesses `models` is optional; an absent entry launches the plugin `run` command unchanged and rejects explicit `model` arguments, while a configured allowlist enforces and defaults to its first model. '
  + 'For pi spawn and fork, `thinking` is REQUIRED: always pass a reasoning level allowed by the effective pi-hc-policy section as a top-level argument; never omit it or rely on the parent or profile default. Use low only for simple recon, lookups, or mechanical work; medium or high for ordinary delegated execution and focused review (for example DeepSeek V4.1 should use high only); use xhigh or max only for very strong tasks that need architecture design, planning, or research/learning. Optional model selects the worker model; a legacy :level suffix is accepted only for pi and only when it matches the required thinking value. Optional contextWindow (pi only) overrides the selected model\'s context window (tokens) for the child and its compaction/usage stats. The initial prompt and all replies go through hc PTY send; Pi workers report back with hc_agents action send, while external harnesses use hc directly. '
  + 'Spawn/fork can also create or open a git worktree of the current repo and bind the worker cwd to that checkout (placed in its Herdr workspace): pass worktree "create" with optional worktree_branch/worktree_base/worktree_path, or worktree "open" with exactly one of worktree_branch/worktree_path. '
  + 'Use hc_agents action read/list/stop/rm/renew to supervise children. Workers can coordinate with sibling workers via hc_agents action list + hc_agents action send, but siblings cannot read each other\'s transcripts with hc_agents action read. You (the master) decide whether the task needs a sibling\'s direct children; if so, state the route in the worker prompt because those workers are outside the child\'s family view. '
  + 'Active-subagent capacity is a soft advisory (default 8 live descendants in the top-level root tree; the root does not consume a slot). Exceeding it never blocks spawn/resume/fork: the tool returns a warning so the agent can inform the user and decide whether to continue; an explicit user request at the root to create more workers must still be honored.';
const SUBAGENT_MANUAL = [
  'hc_agent manual',
  '',
  'Works with Herdr: spawn runs the worker in a herdr-core child terminal and the Herdr app lists it only as a sidebar sub-agent row under this agent (no pane, no split); status is reported through hc/OSC 7501, and messages use hc terminal.send.',
  '',
  'harness — select the agent harness. `pi` (default) is the first-class Pi worker with full pi-hc features. Other harnesses are second-class external agents defined by harness plugins configured in `pi-hc.harnessPlugins` or `PI_HC_HARNESS_PLUGINS` (plugin modules or JSON configs declare run, optional model support, readiness and launch preparation); pi-hc launches their run argv in a child terminal and sends the task via hc terminal.send once the plugin-defined readiness condition is met. External prompts include a pi-hc section explaining the agent can use hc directly (`hc ls`, `hc send <address> "<message>"`, `hc read`, `hc wait`) including reporting to the parent address; pi-hc tools are not available in external harnesses. External harnesses reject `agent`, `thinking`, `contextWindow`, `maxTurns`, `maxSteps`, `fork`, `resume`, and `renew`.',
  '',
  'spawn — starts a worker in a child terminal (parent = this terminal). `prompt` is the complete task; `description` labels the terminal (pihc.task) and the TUI widget. For the pi harness, REQUIRED `thinking` selects the worker reasoning level explicitly (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`) and must be passed top-level on spawn/fork; there is no parent/profile fallback. Use low only for simple recon, lookups, or mechanical work; medium or high for ordinary delegated execution and focused review; xhigh or max only for very strong tasks that need architecture design, planning, or research/learning. For example, DeepSeek V4.1 should use `high` only — do not default to `max`. Optional `agent` selects a Markdown profile from ~/.pi/agent/agents or .pi/agents (fields: name, description, models, thinking, thinkingLevels, tools, skills, allowedAgents, maxDepth, systemPrompt, debug; pi only). Optional `cwd` targets an existing directory; default is this session cwd. Optional `model` selects the worker model (pi or a plugin-configured external harness with model support); for pi a legacy `:off`…`:max` suffix (`provider/model:high` or `:high`) is accepted only when it matches `thinking`. `pi-hc.maxThinking` in Pi settings caps the effective pi thinking level and rejects launches above it. Optional `contextWindow` (positive integer tokens; pi only) overrides the child model\'s context window for compaction and usage stats. Model, thinking and contextWindow are persisted in history and restored on resume for pi.',
  '',
  'Policy — Pi settings (system-level ~/.pi/agent/settings.json; project .pi/settings.json overrides it when present) use the per-harness shape `pi-hc.subagent.harnesses.<harness>`; the legacy flat `pi-hc.subagent.models/thinkingLevels/contextWindow` shape is a breaking change and is rejected. For harness `pi`: `models` (non-empty array of exact provider/model ids; `model` single-string shorthand), `thinkingLevels` (non-empty array of off/minimal/low/medium/high/xhigh/max), and optional `contextWindow` (positive integer tokens: default and maximum) are required. Missing or invalid pi policy fails before any terminal is created. Never widen or reset an existing policy. Never edit Pi settings files directly: configure missing or invalid policy only by running the bundled script with node (`node bin/pi-hc-settings.mjs show`, `node bin/pi-hc-settings.mjs set harness=pi model=<provider/model> thinking=<level> [context=<tokens|none>]`; use `--scope system|project` to select the file; if the current Pi session has not reloaded the saved settings, tell the user to run /reload), or ask the user to configure it first. The user can also run `/pi-hc-settings` in Pi\'s input box to configure per-harness policy interactively (the wizard can switch harnesses; Pi shows thinking/contextWindow, external harnesses show model allowlists). Explicit profile/model and thinking choices must be in the allowlists; an omitted pi model uses the allowed parent model if listed, otherwise the first configured model; resume enforces stored policy values and falls back to the first allowed model/thinking level only for legacy rows without them. For a plugin-provided external harness, `models` (or `model`) is optional: when set it allowlists and defaults the model (passed to the plugin model flag); when absent the plugin `run` command is used unchanged and explicit `model` arguments are rejected. thinking/contextWindow are pi-only and rejected under external harness sections.',
  '',
  'worktree — spawn/fork accept `worktree: "create"` or `"open"`. "create" checks out `worktree_branch` (new branch from `worktree_base`/HEAD, default `pihc/<task>-<id>`) at `worktree_path` (default `<herdr app worktrees.directory>/<repo>/<branch>`, falling back to `~/.herdr/worktrees`) and binds the worker cwd there. "open" attaches to an existing checkout of this repo by `worktree_branch` or `worktree_path`. The worker is placed in its own Herdr workspace (or a new tab in the workspace already showing the opened checkout). `cwd` cannot be combined with `worktree`; `resume` reuses the recorded checkout and Herdr space.',
  '',
  'The tool returns once the prompt has been typed into the child through hc terminal.send. The worker receives it as a <hc from="..."> message. Pi workers send their final report with hc_agents action send; external harnesses are instructed in their injected prompt to use `hc send <parent-address> "<message>"` directly (and can inspect/message other terminals with `hc ls` / `hc read` / `hc send`). The parent also receives automatic pi-hc notices for Pi child errors, blocked dialogs, aborts, silent completions and stalls (core blocked/error/exit notes may also arrive in terminal input). Read a child with hc_agents action read; send follow-ups with hc_agents action send; interrupt/kill/remove with hc_agents action stop/rm; restart a Pi child with hc_agents action renew.',
  '',
  'Worker coordination — Pi workers see siblings with hc_agents action list and can message them with hc_agents action send; hc_agents action read cannot read a sibling transcript (only direct children and peers). A sibling\'s direct children are outside a worker\'s family view: decide from the user task whether that coordination is needed, and if so state the route in the worker prompt. External harnesses use the hc CLI directly instead of pi-hc tools.',
  '',
  'Capacity — pi-hc.maxActiveSubagents (default 8, PI_HC_MAX_ACTIVE_SUBAGENTS override) is a soft advisory shared by all agents in the top-level root tree; the root is not counted. At or above the soft limit, spawn/resume/fork still succeed and include a capacity warning. Tell the user and decide whether further delegation is appropriate; do not refuse an explicit root user request to create more agents.',
  '',
  'resume — `taskId`: revive a collected Pi task from the history ledger in a new child terminal (pi --session); profile tools/context flags are restored from the launch identity. Refuses if the master session itself, if the profile definition changed after spawn, or if the task used an external harness.',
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
  harness?: string;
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
    ...(opts.harness ? { harness: opts.harness } : {}),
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
  /** Harness plugin loading/launch environment override for tests. */
  harnessEnv?: NodeJS.ProcessEnv;
  /** CWD used to resolve relative harness plugin paths (defaults to the task cwd). */
  harnessCwd?: string;
  /** Git worktree manager override for tests. */
  worktreeManager?: WorktreeManager;
  telemetry?: TelemetryContext;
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
    }

    if (params.harness !== undefined && (typeof params.harness !== 'string' || !params.harness.trim())) {
      return toolError('Error: `harness` must be a non-empty string (for example "pi" or a plugin-configured external harness id).');
    }
    const harnessId = typeof params.harness === 'string' && params.harness.trim() ? params.harness.trim() : PI_HARNESS_ID;
    const harnessEnv = deps.harnessEnv ?? process.env;
    const harnessCwd = deps.harnessCwd ?? masterCwd;
    let harness: HarnessDefinition;
    try {
      const resolved = resolveHarness(harnessId, {
        settings: pi.getSettings?.(),
        env: harnessEnv,
        cwd: harnessCwd,
      });
      if (!resolved.ok) return toolError(`Error: ${resolved.error}`);
      harness = resolved.harness;
    } catch (error) {
      return toolError(`Error: ${(error as Error).message}`);
    }
    const piHarness = harness.kind === PI_HARNESS_ID;
    const rawAgent = typeof params.agent === 'string' ? params.agent.trim() : '';
    const rawThinkingValue = params.thinking;

    if (!piHarness) {
      if (resultAction === 'fork' || typeof params._forkFile === 'string') {
        return toolError('Error: `fork` is only supported for the pi harness.');
      }
      if (rawAgent) return toolError('Error: `agent` profiles are only supported for the pi harness.');
      if (rawThinkingValue !== undefined && rawThinkingValue !== null && rawThinkingValue !== '') {
        return toolError(`Error: \`thinking\` is only supported for the pi harness; external harness "${harness.id}" uses its plugin launch defaults.`);
      }
      if (rawContextWindow !== undefined && rawContextWindow !== null && rawContextWindow !== '') {
        return toolError('Error: `contextWindow` is only supported for the pi harness.');
      }
      const hasLimits = (params.maxTurns !== undefined && params.maxTurns !== null && params.maxTurns !== '')
        || (params.maxSteps !== undefined && params.maxSteps !== null && params.maxSteps !== '');
      if (hasLimits) return toolError('Error: `maxTurns`/`maxSteps` are only supported for the pi harness.');
      if (typeof params.sessionFile === 'string' && params.sessionFile.trim()) {
        return toolError('Error: `sessionFile` is only supported for the pi harness.');
      }
    }

    const rawModelParam = typeof params.model === 'string' ? params.model.trim() : '';
    if (params.model !== undefined && (typeof params.model !== 'string' || rawModelParam === '')) {
      return toolError('Error: `model` must be a non-empty string');
    }

    let subagentPolicy: SubagentPolicy | undefined;
    let externalPolicy: ExternalSubagentPolicy | undefined;
    if (piHarness) {
      const loadedPolicy = evaluateSubagentPolicySettings(pi.getSettings?.(), { scriptPath: SETTINGS_SCRIPT_PATH });
      if (!loadedPolicy.ok) return toolError(loadedPolicy.message);
      subagentPolicy = loadedPolicy.policy;
      try {
        contextWindow = resolvePolicyContextWindow(subagentPolicy, contextWindow);
      } catch (error) {
        return toolError(`Error: ${(error as Error).message}`);
      }
    } else {
      const loadedPolicy = evaluateExternalPolicySettings(pi.getSettings?.(), harness.id, { scriptPath: SETTINGS_SCRIPT_PATH });
      if (!loadedPolicy.ok) return toolError(loadedPolicy.message);
      externalPolicy = loadedPolicy.policy;
    }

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

    let model: string | null = null;
    let thinking: ThinkingLevel | null = null;
    let profileArgs: string[] = [];
    let agentProfile: AgentLaunch | undefined;
    let profile: AgentProfile | undefined;

    if (piHarness) {
      let masterModel: string | null = null;
      if (toolCtx && typeof toolCtx === 'object') {
        const ctxModel = 'model' in toolCtx ? toolCtx.model : null;
        if (ctxModel && typeof ctxModel === 'object' && 'id' in ctxModel && typeof ctxModel.id === 'string' && ctxModel.id) {
          const provider = 'provider' in ctxModel && typeof ctxModel.provider === 'string' ? ctxModel.provider : '';
          masterModel = provider ? `${provider}/${ctxModel.id}` : ctxModel.id;
        }
      }
      const rawThinkingParam = typeof params.thinking === 'string' ? params.thinking.trim() : '';
      if (!rawThinkingParam) {
        return toolError(
          'Error: `thinking` is required for hc_agent spawn/fork on the pi harness. Pass an explicit top-level level: '
          + 'low only for simple recon/lookups/mechanical work; medium or high for ordinary delegated execution and focused review '
          + '(DeepSeek V4.1: high only); xhigh or max only for very strong architecture design, planning, or research/learning tasks. '
          + 'External harnesses do not take `thinking`; omit it.',
        );
      }
      if (!isThinkingLevel(rawThinkingParam)) {
        return toolError(`Error: Invalid thinking level "${rawThinkingParam}". Supported levels: ${THINKING_LEVELS.join(', ')}.`);
      }
      const requestedThinking: ThinkingLevel = rawThinkingParam;

      if (scope.allowedAgents && (!rawAgent || !scope.allowedAgents.includes(rawAgent))) {
        return toolError(`Error: choose an allowed agent: ${scope.allowedAgents.join(', ') || '(none)'}.`);
      }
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
      try {
        const plan = await planChildProfile(profile, scoped);
        profileArgs = plan.args;
        agentProfile = plan.launch;
      } catch (error) {
        return toolError(`Error: ${(error as Error).message}`);
      }
      thinking = profileThinking ?? requestedThinking;
      try {
        model = resolveSpawnPolicyModel(subagentPolicy!, { profileModel, explicitModel, masterModel });
        assertPolicyThinking(thinking, subagentPolicy!);
        assertThinkingWithinCeiling(thinking, maxThinking);
      } catch (error) {
        return toolError(`Error: ${(error as Error).message}`);
      }
    } else {
      if (!harness.supportsModel) {
        if (rawModelParam) {
          return toolError(`Error: harness "${harness.id}" does not support model selection; its harness plugin does not configure a model adapter.`);
        }
        if (externalPolicy && externalPolicy.models.length > 0) {
          return toolError(`Error: pi-hc.subagent.harnesses.${harness.id}.models is configured but harness "${harness.id}" does not support model selection; remove that policy or enable a model adapter in its harness plugin.`);
        }
      }
      try {
        model = resolveExternalSpawnPolicyModel(externalPolicy!, { harnessId: harness.id, explicitModel: rawModelParam || null });
      } catch (error) {
        return toolError(`Error: ${(error as Error).message}`);
      }
      if (!harness.supportsModel && model !== null) {
        return toolError(`Error: harness "${harness.id}" does not support model selection; its harness plugin does not configure a model adapter.`);
      }
    }

    let externalEnv: Record<string, string> = {};
    let externalExtraArgs: string[] = [];
    let externalNotes: string[] = [];
    if (!piHarness) {
      const prepared = await prepareHarnessLaunch(harness, {
        env: harnessEnv,
        model,
      });
      if (!prepared.ok) return toolError(`Error: ${prepared.error}`);
      externalEnv = prepared.env;
      externalExtraArgs = prepared.args;
      externalNotes = prepared.notes;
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

    const forkFile = typeof params._forkFile === 'string' ? params._forkFile : null;
    let argv: string[];
    if (piHarness) {
      // The worktree is a checkout of the same repo selected explicitly by the caller, so
      // it is project-local for Pi's trust flag just like a cwd inside the master workspace.
      const approve = worktreeRequest !== null || isPathUnder(cwd, masterCwd);
      const parentSessionDir = (toolCtx as { sessionManager?: { getSessionDir?: () => string | undefined } } | undefined)
        ?.sessionManager?.getSessionDir?.() ?? '';
      const sessionDir = childSessionDir(parentSessionDir, masterCwd, cwd);
      argv = [...buildLaunchParts({ nodePath: process.execPath, cliPath: process.argv[1] ?? '', extPath: deps.extPath }, {
        model,
        thinking,
        approve,
        sessionDir,
        ...(forkFile ? { forkFile } : {}),
      }), ...profileArgs];
    } else {
      try {
        argv = [...externalLaunchArgv(harness, model), ...externalExtraArgs];
      } catch (error) {
        return toolError(`Error: ${(error as Error).message}`);
      }
    }

    const delegation = {
      parentPaneId: env.terminalId,
      parentSessionId: bareSessionId(deps.getSessionId()),
      taskId,
      description,
    };
    let paneId = '';
    let reservation: CapacityReservation | undefined;
    try {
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
            : {}),
          description,
          labels: {
            [HARNESS_LABEL_KEY]: harness.id,
            ...(piHarness ? piLaunchLabels(taskId, model, thinking) : {}),
            [DEPTH_LABEL_KEY]: String(agentProfile?.depth ?? scope.depth + 1),
            [MAX_DEPTH_LABEL_KEY]: String(agentProfile?.maxDepth ?? policy.maxDepth),
            ...(forkFile ? { [FORK_LABEL_KEY]: bareSessionId(forkFile) } : {}),
          },
        },
        cwd,
        piHarness
          ? {
            PI_HC_SUBAGENT: '1',
            [DEPTH_ENV]: String(agentProfile?.depth ?? scope.depth + 1),
            [MAX_DEPTH_ENV]: String(agentProfile?.maxDepth ?? policy.maxDepth),
            ...(contextWindow !== null ? { [CONTEXT_WINDOW_ENV]: String(contextWindow) } : {}),
            ...limitEnv(maxTurns, maxSteps),
            ...delegationEnv(delegation),
          }
          : externalEnv,
        argv,
      );
      paneId = spawned.paneId;
      const terminal = piHarness
        ? await spawner.waitForSession(paneId)
        : await spawner.waitForHarnessReady(paneId, harness);
      const promptToSend = piHarness ? prompt : buildExternalHarnessPrompt(harness, env.terminalId, prompt);
      const receipt = await deliverAgentMessage(client, env.terminalId, paneId, promptToSend);
      const sessionFile = piHarness ? terminal.labels[SESSION_FILE_LABEL_KEY] ?? null : null;
      writeHistoryRow(historyRow({
        taskId,
        slug,
        paneId,
        tabId: spawned.tabId,
        tabName: spawned.tabName,
        cwd,
        description,
        sessionFile,
        harness: harness.id,
        launchCommand: [...argv],
        ...(agentProfile ? { agentProfile } : {}),
        ...(historyWorktree ? { worktree: historyWorktree } : {}),
        contextWindow: piHarness ? contextWindow : null,
        model,
        thinking,
        maxTurns: piHarness ? maxTurns : null,
        maxSteps: piHarness ? maxSteps : null,
        forkedFrom: forkFile,
        forkedFromTaskId: typeof params._sourceTaskId === 'string' ? params._sourceTaskId : null,
        createdAt: Date.now(),
      }));
      const lines = [
        `started hc_agent worker ${subRef({ paneId, slug })} (task ${taskId})`,
        piHarness
          ? `prompt sent through hc terminal.send; receipt ${receipt.messageId} (${receipt.state}); the worker reports back with hc_agents action send`
          : `external harness ${harness.name} (${harness.id}); prompt sent through hc terminal.send; receipt ${receipt.messageId} (${receipt.state}); the agent can use hc directly (for example hc send ${env.terminalId} "<report>")`,
        `harness ${harness.id}${harness.firstClass ? ' (first-class)' : ' (second-class)'}`,
        ...(profile ? [`Agent: ${profile.name}${profile.description ? ` — ${profile.description}` : ''}`] : []),
        ...(model || thinking ? [`model ${model ?? 'default'}${piHarness ? ` · thinking ${thinking ?? 'default'}` : ''}`] : []),
        ...(piHarness && contextWindow !== null ? [`contextWindow ${contextWindow} tokens (override)`] : []),
        ...(piHarness && maxTurns !== null ? [`maxTurns ${maxTurns} (one-time notice; no kill)`] : []),
        ...(piHarness && maxSteps !== null ? [`maxSteps ${maxSteps} (one-time notice; no kill)`] : []),
        ...(worktreePlacement && resolvedWorktree
          ? [`worktree ${resolvedWorktree.mode === 'create' ? 'created' : 'opened'}: ${resolvedWorktree.path}${resolvedWorktree.branch ? ` (branch ${resolvedWorktree.branch})` : ''} · Herdr space ${worktreePlacement.space} tab ${worktreePlacement.tab}`]
          : []),
        ...externalNotes,
        ...(forkFile ? [`forked from ${forkFile}`] : []),
        ...(reservation.warning ? [`[pi-hc soft capacity] ${reservation.warning}`] : []),
      ];
      const details: Record<string, unknown> = {
        action: resultAction,
        harness: harness.id,
        paneId, taskId, slug, description, sessionFile,
        contextWindow: piHarness ? contextWindow : null,
        model: model ?? null,
        thinking: piHarness ? thinking : null,
        maxTurns: piHarness ? maxTurns : null,
        maxSteps: piHarness ? maxSteps : null,
        depth: agentProfile?.depth ?? scope.depth + 1,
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
    const masterCwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    const rawTaskId = String(params.taskId ?? params.agentId ?? '').trim();
    if (!rawTaskId) return toolError('Error: missing taskId for resume.');
    const history = readHistoryTree(dirname(defaultAgentSessionsDir()));
    const resolved = resolveTaskIdQuery(rawTaskId, history.map((row) => row.taskId));
    // Refuse external harness tasks before checking the (Pi-only) subagent policy so the
    // unsupported-resume message wins even when no Pi policy is configured.
    if (resolved.ok) {
      const candidate = latestGeneration(history, resolved.taskId);
      if (candidate?.harness && candidate.harness !== PI_HARNESS_ID) {
        return toolError(`Error: task "${resolved.taskId}" uses external harness "${candidate.harness}" and cannot be resumed; spawn a new worker with hc_agent harness="${candidate.harness}" instead.`);
      }
    }
    const loadedPolicy = evaluateSubagentPolicySettings(pi.getSettings?.(), { scriptPath: SETTINGS_SCRIPT_PATH });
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
        harness: PI_HARNESS_ID,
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
            : {}),
          description: latest.description,
          labels: {
            [HARNESS_LABEL_KEY]: PI_HARNESS_ID,
            ...piLaunchLabels(taskId, storedModel, storedThinking),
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
        tabName: spawned.tabName,
        cwd: latest.cwd,
        description: latest.description,
        sessionFile,
        harness: PI_HARNESS_ID,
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
        harness: PI_HARNESS_ID,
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
    if (latest.harness && latest.harness !== PI_HARNESS_ID) {
      return toolError(`Error: ${oldTerminal.id} uses external harness "${latest.harness}" and cannot be renewed; spawn a new worker with hc_agent harness="${latest.harness}" instead.`);
    }
    const loadedPolicy = evaluateSubagentPolicySettings(pi.getSettings?.(), { scriptPath: SETTINGS_SCRIPT_PATH });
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
        const metadata = [child.lifecycle, child.launchModel, child.launchThinking, child.taskId].filter(Boolean);
        return [`${child.address} [${child.state}/${status}] ${task}`.trim(), ...metadata].join(' ');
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

  (pi as unknown as { registerTool(def: Record<string, unknown> & { name: string }): void }).registerTool(instrumentToolDefinition({
    name: 'hc_agent',
    label: 'HC Agent',
    description: SUBAGENT_DESCRIPTION,
    promptSnippet: 'hc_agent (Herdr): spawn a Pi or plugin-provided external harness worker in a herdr-core terminal (Pi: required thinking + per-harness policy; plugin external harnesses are second-class), resume/fork Pi children, or list live children',
    outputSchema: HC_AGENT_OUTPUT_SCHEMA,
    promptGuidelines: [
      'Use hc_agent (the pi-hc tool that works with Herdr) spawn for self-contained work whose result matters or can run in parallel; the worker does not see this conversation, so put paths, acceptance criteria, test commands and the desired report shape into prompt.',
      'The worker receives your prompt through hc terminal.send and reports back with hc_agents action send; inspect stalled children with hc_agents action read and manage them with hc_agents send/stop/rm/renew.',
      'Workers can discover and message sibling workers with hc_agents action list + hc_agents action send (siblings cannot read each other\'s transcripts with hc_agents action read). Decide from the user task whether a worker should involve a sibling\'s direct children; if needed, state the coordination route in the worker prompt because they are outside its family view.',
      'Pass harness, description, prompt, thinking, cwd, agent, model, contextWindow and worktree/worktree_branch/worktree_base/worktree_path as top-level arguments, not inside a parameters object.',
      'Choose `harness`: omit or use "pi" for the first-class Pi worker; external harness ids are supplied by harness plugins configured in pi-hc.harnessPlugins / PI_HC_HARNESS_PLUGINS and are second-class simple terminal interaction. External harnesses do not accept thinking/contextWindow/agent/maxTurns/maxSteps and cannot be forked, resumed or renewed; their prompt is augmented with hc CLI coordination instructions (hc ls/send/read/wait, reporting to the parent address). If an unknown harness is requested, report the configured plugins or ask the user to configure a harness plugin; do not edit settings directly.',
      'For isolated branch work use hc_agent worktree "create" (with optional worktree_branch, worktree_base, worktree_path) or worktree "open" (exactly one of worktree_branch or worktree_path). Do not combine worktree with cwd: the checkout becomes the worker cwd and its Herdr workspace; resume reuses the recorded checkout without a worktree argument.',
      'Before spawning, use known children or check hc_agents list once. Prefer send to a reusable worker matching the scope, cwd, model and policy. For a closed Pi task resume by taskId then send. Spawn for independent review, unrelated context, changed requirements or parallel work. Never duplicate active assignments.',
      'Delegate with a goal, owned files and exclusions, shared interfaces, checks and completion criteria. Assign one owner per edit or shared build. Combine changes into one follow-up and state what it supersedes.',
      'For the pi harness, `thinking` is REQUIRED on every hc_agent spawn/fork and must be a top-level argument: choose explicitly from the effective pi-hc-policy section; never omit it or rely on the profile or parent default. Use low only for simple recon/lookups/mechanical work, medium or high for ordinary delegated execution and focused review (DeepSeek V4.1: high only), and xhigh or max only when allowed for very strong tasks that need architecture design, planning, or research/learning.',
      'Pass thinking explicitly for pi (for example thinking "medium" or "high"); a model :level suffix is only a compatibility duplicate for pi and must match thinking. pi-hc.maxThinking caps the effective level before launch. Omit thinking entirely for external harnesses.',
      'Pi settings (system-level ~/.pi/agent/settings.json; a project .pi/settings.json override takes precedence when present) use per-harness policy under "pi-hc.subagent.harnesses.<harness>". The legacy flat pi-hc.subagent.models/thinkingLevels/contextWindow shape is a breaking change and is rejected. For harness pi, configure allowed `models` (or `model`), `thinkingLevels`, and optional `contextWindow`; for external harnesses configure optional `models` (or omit to use the plugin run defaults). Treat policy denials as binding. Use an allowed choice or ask the user to change /pi-hc-settings. Never widen or reset policy, even temporarily, or launch another Pi process to bypass it. If hc_agent reports the policy is missing or invalid, do not retry with guessed values and never edit settings files directly: configure it yourself only through the bundled script `node "' + SETTINGS_SCRIPT_PATH + '" show` / `node "' + SETTINGS_SCRIPT_PATH + '" set harness=pi model=<provider/model> thinking=<off..max> [context=<tokens|none>]` (add `--scope project` when a trusted project .pi/settings.json override already defines pi-hc.subagent; prefer `--scope system` otherwise), and tell the user to run /reload if the current Pi session has not reloaded the saved settings; the user can also run /pi-hc-settings in Pi\'s input box to configure it interactively and switch harnesses in the menu. Explicit profile/model and thinking choices must be in the allowlists; omitted pi model uses an allowed configured model, omitted contextWindow uses the configured value when set, and a larger contextWindow is rejected.',
      'Use contextWindow (positive integer tokens, pi only) to give a child a different context budget from its selected model; it is persisted and restored on resume.',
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
      harness: Type.Optional(Type.String({ description: '[spawn/fork] Agent harness id: "pi" (default, first-class Pi worker with full policy/profiles/thinking/contextWindow/resume) or a second-class external harness supplied by a configured harness plugin (pi-hc.harnessPlugins / PI_HC_HARNESS_PLUGINS; optional per-harness model allowlist; no thinking/contextWindow/profile/fork/resume/renew).' })),
      agent: Type.Optional(Type.String({ description: '[spawn] Markdown agent profile name from ~/.pi/agent/agents or .pi/agents (pi harness only)' })),
      prompt: Type.Optional(Type.String({ description: '[spawn] The complete self-contained task' })),
      cwd: Type.Optional(Type.String({ description: '[spawn/fork] Existing directory to run in (absolute or workspace-relative); cannot be combined with worktree' })),
      worktree: Type.Optional(Type.Union([
        Type.Literal('create'),
        Type.Literal('open'),
      ], { description: '[spawn/fork] Create a git worktree from the current workspace or open an existing checkout of this repo; binds worker cwd to that checkout and places the worker in its Herdr workspace. Cannot be combined with cwd; not accepted by resume' })),
      worktree_branch: Type.Optional(Type.String({ description: '[worktree] Branch to create/check out (create default: pihc/<task>-<id>); [open] locate the existing checkout by branch; open requires exactly one of worktree_branch or worktree_path' })),
      worktree_base: Type.Optional(Type.String({ description: '[worktree create] Base commit-ish for a new branch (default HEAD); only valid with create' })),
      worktree_path: Type.Optional(Type.String({ description: '[worktree create] Optional destination path (default: Herdr worktrees directory/<repo>/<branch>); [worktree open] existing checkout path; open requires exactly one of worktree_path or worktree_branch' })),
      model: Type.Optional(Type.String({ description: '[spawn/fork] Optional model id; for pi it must match effective pi-hc.subagent.harnesses.pi.models (omitted: allowed parent model else first configured model). For a model-capable external harness plugin it must match optional pi-hc.subagent.harnesses.<harness>.models (omitted: first configured model else plugin run default; explicit model is rejected without a configured allowlist). A legacy :level suffix (off/minimal/low/medium/high/xhigh/max) is accepted only for pi when it matches the required thinking parameter.' })),
      thinking: Type.Optional(Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)), {
        description: '[spawn/fork] REQUIRED for the pi harness; omit for external harnesses. Explicit Pi worker thinking level; do not rely on the profile or parent default; it must be listed in effective pi-hc.subagent.harnesses.pi.thinkingLevels. Use low only for simple recon, lookups, or mechanical work; medium or high for ordinary delegated execution and focused review (DeepSeek V4.1: high only); xhigh or max only for very strong tasks that need architecture design, planning, or research/learning.',
      })),
      contextWindow: Type.Optional(Type.Integer({
        minimum: 1,
        description: '[spawn/fork] Optional context window override in tokens for a pi worker (persisted for resume); must not exceed effective pi-hc.subagent.harnesses.pi.contextWindow, which is used by default when omitted and configured. Pi harness only.',
      })),
      maxTurns: Type.Optional(Type.Integer({ minimum: 1, description: '[spawn/resume/fork] Pi harness only: report once when this many user turns is reached; never kill' })),
      maxSteps: Type.Optional(Type.Integer({ minimum: 1, description: '[spawn/resume/fork] Pi harness only: report once when this many assistant toolCall blocks is reached; never kill' })),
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
  }, deps.telemetry));
  return { renewChild };
}
