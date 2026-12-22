/**
 * Persistence helpers for the `pi-hc.subagent` allowlist policy.
 *
 * Pure settings-object mutation and target resolution are separated from file I/O so the
 * `/pi-hc-settings` command can be tested without touching real user settings. The system
 * level lives in `<agentDir>/settings.json`; a trusted project `.pi/settings.json` override
 * takes precedence and is written back when it already defines `pi-hc.subagent`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent';
import { isPositiveContextWindow, isRecord, sanitizeModelIds, sanitizeThinkingLevels, subagentSettingsPath, type SubagentPolicy } from './subagent-policy.ts';
import { swallow } from './swallow.ts';

export type PolicySettingsScope = 'system' | 'project';

export interface PolicyWriteTarget {
  scope: PolicySettingsScope;
  path: string;
}

/** Canonical settings section written for a policy (explicit null clears any inherited contextWindow). */
export function policySettingsSection(policy: SubagentPolicy): Record<string, unknown> {
  const section: Record<string, unknown> = policy.models.length === 1
    ? { model: policy.models[0] }
    : { models: [...policy.models] };
  section.thinkingLevels = [...policy.thinkingLevels];
  section.contextWindow = policy.contextWindow;
  return section;
}

/** Return a copy of `settings` with `pi-hc.subagent` set (or removed when policy is null). */
export function withSubagentPolicyInSettings(settings: unknown, policy: SubagentPolicy | null): Record<string, unknown> {
  if (settings !== undefined && settings !== null && !isRecord(settings)) {
    throw new Error('Pi settings must be a JSON object');
  }
  const base: Record<string, unknown> = isRecord(settings) ? structuredClone(settings) : {};
  const existingRoot = base['pi-hc'];
  if (existingRoot !== undefined && existingRoot !== null && !isRecord(existingRoot)) {
    throw new Error('pi-hc settings must be an object');
  }
  const root: Record<string, unknown> = isRecord(existingRoot) ? { ...existingRoot } : {};
  if (policy === null) {
    delete root.subagent;
    if (Object.keys(root).length === 0) delete base['pi-hc'];
    else base['pi-hc'] = root;
    return base;
  }
  root.subagent = policySettingsSection(policy);
  base['pi-hc'] = root;
  return base;
}

/** Read a JSON settings object from disk; missing or blank files yield undefined. */
export function readSettingsObject(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`cannot parse ${path}: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${path} must contain a JSON object`);
  return parsed;
}

/** Persist `pi-hc.subagent` in a settings file while preserving every other key. */
export function writePolicySettingsFile(path: string, policy: SubagentPolicy | null): void {
  const current = readSettingsObject(path) ?? {};
  const next = withSubagentPolicyInSettings(current, policy);
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  try {
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch (cleanupError) {
      swallow('subagent-policy-store.writeCleanup', cleanupError);
    }
    throw error;
  }
}

export function projectSettingsPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, 'settings.json');
}

/** Whether a settings file already defines a non-null `pi-hc.subagent` section. */
export function settingsFileHasSubagentPolicy(path: string): boolean {
  let current: Record<string, unknown> | undefined;
  try {
    current = readSettingsObject(path);
  } catch (error) {
    // A malformed project settings file still counts as a project-level override attempt.
    swallow('subagent-policy-store.project-check', error);
    return existsSync(path);
  }
  const root = current?.['pi-hc'];
  if (!isRecord(root)) return false;
  return root.subagent !== undefined && root.subagent !== null;
}

/**
 * Choose which settings layer the command writes to. The effective layer is the project file
 * when it is trusted and already overrides `pi-hc.subagent`; otherwise the system-level file.
 */
export function resolvePolicyWriteTarget(opts: {
  cwd: string;
  projectTrusted: boolean;
  env?: NodeJS.ProcessEnv;
  systemSettingsPath?: string;
}): PolicyWriteTarget {
  const system = opts.systemSettingsPath ?? subagentSettingsPath(opts.env);
  const project = projectSettingsPath(opts.cwd);
  if (opts.projectTrusted && settingsFileHasSubagentPolicy(project)) {
    return { scope: 'project', path: project };
  }
  return { scope: 'system', path: system };
}

/**
 * Best-effort draft from possibly invalid effective settings, used to prefill the interactive
 * editor when only some fields are valid. Falls back to sensible defaults for missing fields.
 */
export function draftPolicyFromSettings(settings: unknown): SubagentPolicy {
  const root = isRecord(settings) ? settings['pi-hc'] : undefined;
  const section = isRecord(root) ? root.subagent : undefined;
  if (!isRecord(section)) {
    return { models: [], thinkingLevels: ['low', 'medium', 'high'], contextWindow: null };
  }
  const rawModels = section.models !== undefined && section.models !== null && section.models !== ''
    ? section.models
    : section.model;
  const thinkingLevels = sanitizeThinkingLevels(section.thinkingLevels);
  return {
    models: sanitizeModelIds(rawModels),
    thinkingLevels: thinkingLevels.length > 0 ? thinkingLevels : ['low', 'medium', 'high'],
    contextWindow: isPositiveContextWindow(section.contextWindow) ? section.contextWindow : null,
  };
}
