/**
 * Agent profiles for pi-hc: Markdown definitions in `~/.pi/agent/agents/` and `<workspace>/.pi/agents/`
 * drive a child's prompt, skills, model/thinking defaults, tools and delegation scope. The child
 * receives only a launch identity (path, digest, depth, scope) and reloads the definition itself.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  applyAgentProfile,
  delegationDepthLimit,
  delegationScopeEvent,
  narrowAllowedAgents,
  parseAgentProfile,
  parseDelegationScope,
  selectAgentModel,
  type AgentProfile,
  type DelegationScope,
} from '@johnnywu/pi-agent-profiles';
import { isThinkingLevel, type ThinkingLevel } from './thinking.ts';
import { READ_ONLY_TOOLS } from './agent-policy.ts';
import { swallow } from './swallow.ts';

export const AGENT_PROFILE_FLAG = 'pi-hc-agent-profile';

export interface AgentScope {
  depth: number;
  maxDepth?: number;
  allowedAgents?: string[];
}

export interface AgentLaunch extends AgentScope {
  filePath?: string;
  digest?: string;
}

export interface AgentProfileRuntime {
  getLaunch: () => AgentLaunch | undefined;
  getProfile: () => AgentProfile | undefined;
  /** Launch scope narrowed by any external `pi --agent` delegation scope event. */
  getScope: () => AgentScope | undefined;
}

/** Validate a persisted/flag launch identity; returns undefined on malformed metadata. */
export function parseAgentLaunch(value: unknown): AgentLaunch | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.depth !== 'number' || !Number.isInteger(raw.depth) || raw.depth < 0) return undefined;
  if (raw.maxDepth !== undefined && (typeof raw.maxDepth !== 'number' || !Number.isInteger(raw.maxDepth) || raw.maxDepth < -1)) {
    return undefined;
  }
  if (raw.allowedAgents !== undefined && (!Array.isArray(raw.allowedAgents) || !raw.allowedAgents.every((name) => typeof name === 'string'))) {
    return undefined;
  }
  if (raw.filePath !== undefined && (typeof raw.filePath !== 'string' || !raw.filePath)) return undefined;
  if (raw.digest !== undefined && (typeof raw.digest !== 'string' || !raw.digest)) return undefined;
  const launch: AgentLaunch = { depth: raw.depth };
  if (typeof raw.maxDepth === 'number') launch.maxDepth = raw.maxDepth;
  if (Array.isArray(raw.allowedAgents)) launch.allowedAgents = [...new Set(raw.allowedAgents as string[])];
  if (typeof raw.filePath === 'string') launch.filePath = raw.filePath;
  if (typeof raw.digest === 'string') launch.digest = raw.digest;
  return launch;
}

function digestSource(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

async function launchDigest(profile: AgentProfile): Promise<string> {
  if (!profile.filePath) throw new Error('Agent profile has no file path.');
  const source = await readFile(profile.filePath, 'utf8');
  let parsed: AgentProfile;
  try {
    parsed = parseAgentProfile(source, profile.filePath, profile.source);
  } catch (error) {
    throw new Error(`Agent definition changed during launch: ${(error as Error).message}`);
  }
  if (JSON.stringify(parsed) !== JSON.stringify(profile)) {
    throw new Error('The agent definition changed during launch. Retry with the updated definition.');
  }
  return digestSource(source);
}

export async function readLaunchedAgent(filePath: string, digest: string | undefined): Promise<AgentProfile> {
  if (!filePath || !digest) throw new Error('Agent launch metadata is incomplete.');
  const source = await readFile(filePath, 'utf8');
  if (digestSource(source) !== digest) {
    throw new Error('The agent definition changed after launch. Start a new child with the updated definition.');
  }
  return parseAgentProfile(source, filePath);
}

/** Choose a profile's thinking level, including per-call `model:level` overrides (pi-hc includes `max`). */
export function selectProfileThinking(profile: AgentProfile | undefined, requested: unknown): ThinkingLevel | null {
  const raw = typeof requested === 'string' ? requested.trim() : '';
  if (raw) {
    if (!isThinkingLevel(raw)) {
      throw new Error(`Invalid thinking level "${raw}". Supported levels: off, minimal, low, medium, high, xhigh, max.`);
    }
    const allowed = profile?.thinkingLevels;
    if (allowed?.length && !(allowed as readonly string[]).includes(raw)) {
      throw new Error(`Thinking level "${raw}" is not allowed for agent "${profile!.name}". Allowed levels: ${allowed.join(', ')}.`);
    }
    return raw;
  }
  if (!profile) return null;
  if (profile.thinkingLevels?.length && !profile.thinkingLevels.includes(profile.thinking)) {
    throw new Error(`Agent "${profile.name}" thinking "${profile.thinking}" is not in its thinkingLevels.`);
  }
  return profile.thinking as ThinkingLevel;
}

/** Select and validate a profile's model list; null when the profile allows the normal route. */
export function selectProfileModel(
  profile: AgentProfile | undefined,
  requested: string | undefined,
  getAvailable: () => readonly { provider: string; id: string }[],
): string | null {
  if (!profile?.models?.length) return null;
  const selected = selectAgentModel(profile, requested || undefined, getAvailable);
  if (!selected) throw new Error(`Agent "${profile.name}" did not select a model.`);
  return selected;
}

function wildcardMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`).test(value);
}

/** Translate profile tools: keep coordination and (except at the leaf) nested spawning available. */
export function piHcAgentTools(entries: readonly string[]): string[] {
  if (entries.length === 0) return [];
  // Accept the old `agents` name in existing profiles while emitting only the renamed tool.
  const normalized = entries.map((entry) => {
    if (entry === 'agents') return 'hc_agents';
    if (entry === '+agents') return '+hc_agents';
    if (entry === '-agents') return '-hc_agents';
    return entry;
  });
  const tools = [...normalized];
  const modifierMode = normalized[0]!.startsWith('+') || normalized[0]!.startsWith('-');
  const exact = (name: string): boolean => normalized.includes(name);
  if (modifierMode) {
    if (!exact('+hc_agents') && !exact('-hc_agents')) tools.push('+hc_agents');
    if (!exact('+hc_agent') && !exact('-hc_agent')) tools.push('+hc_agent');
  } else {
    if (!normalized.some((entry) => entry === 'hc_agents' || (entry.includes('*') && wildcardMatch(entry, 'hc_agents')))) tools.push('hc_agents');
    if (!normalized.some((entry) => entry === 'hc_agent' || (entry.includes('*') && wildcardMatch(entry, 'hc_agent')))) tools.push('hc_agent');
  }
  return tools;
}

function profileArgsFor(profile: AgentProfile | undefined, launch: AgentLaunch): string[] {
  const args = [`--${AGENT_PROFILE_FLAG}`, JSON.stringify(launch)];
  if (profile?.systemPromptMode === 'replace-all') args.push('--no-context-files');
  const readOnly = launch.maxDepth !== undefined && launch.maxDepth >= 0 && launch.depth >= launch.maxDepth;
  if (readOnly) args.push('--tools', READ_ONLY_TOOLS.join(','));
  else if (profile?.tools?.length) args.push('--tools', piHcAgentTools(profile.tools).join(','));
  return args;
}

export interface ChildProfilePlan {
  launch: AgentLaunch;
  args: string[];
}

/** Compute the child's scope and argv once so the caller can persist the exact launch identity. */
export async function planChildProfile(
  profile: AgentProfile | undefined,
  scope: AgentScope | undefined,
): Promise<ChildProfilePlan> {
  const depth = (scope?.depth ?? 0) + 1;
  const maxDepth = delegationDepthLimit(depth, profile?.maxDepth, scope?.maxDepth);
  const allowedAgents = narrowAllowedAgents(profile?.allowedAgents, scope?.allowedAgents);
  const launch: AgentLaunch = {
    ...(profile?.filePath ? { filePath: profile.filePath, digest: await launchDigest(profile) } : {}),
    depth,
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(allowedAgents !== undefined ? { allowedAgents } : {}),
  };
  return { launch, args: profileArgsFor(profile, launch) };
}

export async function childProfileArgs(
  profile: AgentProfile | undefined,
  scope: AgentScope | undefined,
): Promise<string[]> {
  return (await planChildProfile(profile, scope)).args;
}

/** Recreate profile args on revive from the launch identity persisted at spawn time. */
export async function reviveProfileArgs(launch: AgentLaunch | undefined): Promise<string[]> {
  if (!launch) return [];
  const profile = launch.filePath ? await readLaunchedAgent(launch.filePath, launch.digest) : undefined;
  return profileArgsFor(profile, launch);
}

/** Install the launch-flag loader and prompt application for every pi-hc session. */
export function installAgentProfile(
  pi: Pick<ExtensionAPI, 'on' | 'registerFlag' | 'getFlag'> & {
    events?: { on(channel: string, handler: (data: unknown) => void): () => void };
  },
): AgentProfileRuntime {
  pi.registerFlag(AGENT_PROFILE_FLAG, {
    type: 'string',
    description: 'Agent profile selected by pi-hc subagent delegation',
  });
  let launch: AgentLaunch | undefined;
  let profile: AgentProfile | undefined;
  let startupError: string | undefined;
  let configured: DelegationScope = {};
  const warnedSkills = new Set<string>();
  if (typeof pi.events?.on === 'function') {
    pi.events.on(delegationScopeEvent, (value: unknown) => {
      configured = parseDelegationScope(value);
    });
  }

  pi.on('session_start', async (_event, ctx) => {
    const flag = pi.getFlag(AGENT_PROFILE_FLAG);
    if (typeof flag !== 'string') {
      launch = undefined;
      profile = undefined;
      startupError = undefined;
      return;
    }
    try {
      launch = JSON.parse(flag) as AgentLaunch;
      profile = launch.filePath ? await readLaunchedAgent(launch.filePath, launch.digest) : undefined;
      startupError = undefined;
    } catch (error) {
      launch = undefined;
      profile = undefined;
      startupError = `Could not load pi-hc agent profile: ${error instanceof Error ? error.message : String(error)}`;
      try {
        (ctx as { ui?: { notify?: (message: string, level?: string) => void } })?.ui?.notify?.(startupError, 'error');
      } catch (error) {
        swallow('agent-profiles.notify', error);
      }
    }
  });

  pi.on('before_agent_start', async (event, ctx) => {
    if (startupError) {
      try {
        (ctx as { ui?: { notify?: (message: string, level?: string) => void } })?.ui?.notify?.(startupError, 'error');
      } catch (error) {
        swallow('agent-profiles.notify', error);
      }
      (ctx as { abort?: () => void })?.abort?.();
      return;
    }
    if (!profile) return;
    const options = (event as { systemPromptOptions?: Parameters<typeof applyAgentProfile>[1] }).systemPromptOptions;
    if (!options) return;
    const { missingSkills } = applyAgentProfile(profile, options);
    for (const name of missingSkills) {
      if (warnedSkills.has(name)) continue;
      warnedSkills.add(name);
      try {
        (ctx as { ui?: { notify?: (message: string, level?: string) => void } })?.ui?.notify?.(
          `Agent skill not found: ${name}`,
          'warning',
        );
      } catch (error) {
        swallow('agent-profiles.notify', error);
      }
    }
    if (profile.debug) {
      try {
        const cwd = (ctx as { cwd?: string })?.cwd;
        if (cwd) {
          await writeFile(join(cwd, 'debug-system-prompt.md'), event.systemPrompt, { mode: 0o600 });
        }
      } catch (error) {
        swallow('agent-profiles.debugPrompt', error);
      }
    }
  });

  const getScope = (): AgentScope | undefined => {
    const { allowedAgents, maxDepth } = configured;
    if (allowedAgents === undefined && maxDepth === undefined) return launch;
    const depth = launch?.depth ?? 0;
    const limit = delegationDepthLimit(depth, maxDepth, launch?.maxDepth);
    const narrowed = narrowAllowedAgents(allowedAgents, launch?.allowedAgents);
    return {
      ...(launch ?? {}),
      depth,
      ...(limit !== undefined ? { maxDepth: limit } : {}),
      ...(narrowed !== undefined ? { allowedAgents: narrowed } : {}),
    };
  };

  return {
    getLaunch: () => launch,
    getProfile: () => profile,
    getScope,
  };
}
