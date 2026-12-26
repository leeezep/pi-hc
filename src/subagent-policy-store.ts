/**
 * Persistence helpers for the per-harness `pi-hc.subagent.harnesses` policy.
 *
 * Pure settings-object mutation and target resolution are separated from file I/O so the
 * `/pi-hc-settings` command can be tested without touching real user settings. The system
 * level lives in `<agentDir>/settings.json`; a trusted project `.pi/settings.json` override
 * takes precedence and is written back when it already defines `pi-hc.subagent`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  isPositiveContextWindow,
  isRecord,
  PI_HARNESS_ID,
  sanitizeModelIds,
  sanitizeThinkingLevels,
  subagentSettingsPath,
  type ExternalSubagentPolicy,
  type SubagentPolicy,
} from './subagent-policy.ts';
import { swallow } from './swallow.ts';

export type PolicySettingsScope = 'system' | 'project';
export type HarnessPolicy = SubagentPolicy | ExternalSubagentPolicy;

export interface PolicyWriteTarget {
  scope: PolicySettingsScope;
  path: string;
}

/** Canonical settings section for one harness. */
export function policySettingsSection(harnessId: string, policy: HarnessPolicy): Record<string, unknown> {
  if (harnessId === PI_HARNESS_ID) {
    const pi = policy as SubagentPolicy;
    const section: Record<string, unknown> = pi.models.length === 1
      ? { model: pi.models[0] }
      : { models: [...pi.models] };
    section.thinkingLevels = [...pi.thinkingLevels];
    section.contextWindow = pi.contextWindow;
    return section;
  }
  const ext = policy as ExternalSubagentPolicy;
  if (ext.models.length === 0) return {};
  return ext.models.length === 1
    ? { model: ext.models[0] }
    : { models: [...ext.models] };
}

function isPiPolicySection(section: Record<string, unknown>): boolean {
  return section.thinkingLevels !== undefined || section.contextWindow !== undefined;
}

/** Return a copy of `settings` with one harness policy updated/removed (or the whole section when harnessId is null). */
export function withSubagentPolicyInSettings(
  settings: unknown,
  harnessId: string | null,
  policy: HarnessPolicy | null,
): Record<string, unknown> {
  if (settings !== undefined && settings !== null && !isRecord(settings)) {
    throw new Error('Pi settings must be a JSON object');
  }
  const base: Record<string, unknown> = isRecord(settings) ? structuredClone(settings) : {};
  const existingRoot = base['pi-hc'];
  if (existingRoot !== undefined && existingRoot !== null && !isRecord(existingRoot)) {
    throw new Error('pi-hc settings must be an object');
  }
  const root: Record<string, unknown> = isRecord(existingRoot) ? { ...existingRoot } : {};

  const existingSubagent = root.subagent;
  if (existingSubagent !== undefined && existingSubagent !== null && !isRecord(existingSubagent)) {
    throw new Error('pi-hc.subagent settings must be an object');
  }
  const subagent: Record<string, unknown> = isRecord(existingSubagent) ? { ...existingSubagent } : {};

  if (policy === null && harnessId === null) {
    delete root.subagent;
  } else {
    if (policy !== null && (!harnessId || !harnessId.trim())) {
      throw new Error('harness id must be a non-empty string');
    }
    // Breaking schema: drop legacy flat keys so the next write is valid per-harness policy.
    for (const legacy of ['model', 'models', 'thinkingLevels', 'contextWindow']) delete subagent[legacy];

    const existingHarnesses = subagent.harnesses;
    if (existingHarnesses !== undefined && existingHarnesses !== null && !isRecord(existingHarnesses)) {
      throw new Error('pi-hc.subagent.harnesses must be an object');
    }
    const harnesses: Record<string, unknown> = isRecord(existingHarnesses) ? { ...existingHarnesses } : {};

    if (policy === null) {
      if (harnessId) delete harnesses[harnessId];
      if (Object.keys(harnesses).length > 0) subagent.harnesses = harnesses;
      else delete subagent.harnesses;
    } else {
      harnesses[harnessId!] = policySettingsSection(harnessId!, policy);
      subagent.harnesses = harnesses;
    }

    if (Object.keys(subagent).length > 0) root.subagent = subagent;
    else delete root.subagent;
  }

  if (Object.keys(root).length > 0) base['pi-hc'] = root;
  else delete base['pi-hc'];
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

/** Persist one harness policy (or remove it) in a settings file while preserving every other key. */
export function writePolicySettingsFile(
  path: string,
  harnessId: string | null,
  policy: HarnessPolicy | null,
  checkWrite?: (current: Record<string, unknown>, next: Record<string, unknown>) => void,
): void {
  const current = readSettingsObject(path) ?? {};
  const next = withSubagentPolicyInSettings(current, harnessId, policy);
  checkWrite?.(current, next);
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
  return join(cwd, '.pi', 'settings.json');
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

export function rawHarnessSection(settings: unknown, harnessId: string): Record<string, unknown> | null {
  const root = isRecord(settings) ? settings['pi-hc'] : undefined;
  const subagent = isRecord(root) ? root.subagent : undefined;
  const harnesses = isRecord(subagent) ? subagent.harnesses : undefined;
  const section = isRecord(harnesses) ? harnesses[harnessId] : undefined;
  return isRecord(section) ? section : null;
}

/**
 * Best-effort draft from possibly invalid effective settings, used to prefill the interactive
 * editor when only some fields are valid. Falls back to sensible defaults for missing fields.
 */
export function draftPiPolicyFromSettings(settings: unknown): SubagentPolicy {
  const section = rawHarnessSection(settings, PI_HARNESS_ID);
  if (!section) {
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

export function draftExternalPolicyFromSettings(settings: unknown, harnessId: string): ExternalSubagentPolicy {
  const section = rawHarnessSection(settings, harnessId);
  if (!section) return { models: [] };
  const rawModels = section.models !== undefined && section.models !== null && section.models !== ''
    ? section.models
    : section.model;
  return { models: sanitizeModelIds(rawModels) };
}

export function draftPolicyFromSettings(settings: unknown, harnessId: 'pi'): SubagentPolicy;
export function draftPolicyFromSettings(settings: unknown, harnessId: string): SubagentPolicy | ExternalSubagentPolicy;
export function draftPolicyFromSettings(settings: unknown, harnessId: string): SubagentPolicy | ExternalSubagentPolicy {
  return harnessId === PI_HARNESS_ID
    ? draftPiPolicyFromSettings(settings)
    : draftExternalPolicyFromSettings(settings, harnessId);
}

// Keep a small internal guard available for future migrations without using `in` on unions.
export function hasPiPolicyFields(section: unknown): boolean {
  return isRecord(section) && isPiPolicySection(section);
}
