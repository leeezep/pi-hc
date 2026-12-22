/**
 * Subagent allowlist policy for `hc_agent`.
 *
 * The policy is read from Pi's effective merged settings (`pi.getSettings()`) under
 * `pi-hc.subagent`: system-level settings live in `<agentDir>/settings.json` (usually
 * `~/.pi/agent/settings.json`), and a project `.pi/settings.json` overrides the system-level
 * value when present, matching Pi's normal settings precedence. When the policy is missing or
 * invalid, spawn/fork/resume fail before any terminal work and tell the caller to ask the user
 * to configure it first.
 */
import { join } from 'node:path';
import { platformPaths } from './platform-paths.ts';
import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from './thinking.ts';

export interface SubagentPolicy {
  /** Exact allowed `provider/model` ids (or bare model ids when that is how Pi names them). */
  models: string[];
  /** Explicit thinking levels the caller may request. */
  thinkingLevels: ThinkingLevel[];
  /** Default and maximum context window in tokens; null leaves the model default uncapped. */
  contextWindow: number | null;
}

export type SubagentPolicyParseResult =
  | { ok: true; policy: SubagentPolicy }
  | { ok: false; kind: 'unconfigured' }
  | { ok: false; kind: 'invalid'; error: string };

export type SubagentPolicyLoadResult =
  | { ok: true; path: string; policy: SubagentPolicy }
  | { ok: false; kind: 'unconfigured' | 'invalid'; path: string; message: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isPositiveContextWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Parse comma/whitespace separated model ids, trimming and de-duplicating while keeping order. */
export function parseModelIdList(raw: string): string[] {
  const entries = raw.split(/[,\s]+/).map((entry) => entry.trim()).filter(Boolean);
  return [...new Set(entries)];
}

export type ContextWindowInputResult =
  | { ok: true; value: number | null }
  | { ok: false; error: string };

/** Parse the CLI/UI contextWindow input (`none`/blank clears the cap). */
export function parseContextWindowInput(raw: string): ContextWindowInputResult {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'none' || trimmed === 'off' || trimmed === 'clear' || trimmed === 'unlimited' || trimmed === '-') {
    return { ok: true, value: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: `contextWindow must be a positive integer (tokens) or "none"; got "${raw.trim()}"` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return { ok: false, error: `contextWindow must be a positive integer (tokens); got "${raw.trim()}"` };
  }
  return { ok: true, value };
}

export type ThinkingCeilingInputResult =
  | { ok: true; ceiling: ThinkingLevel }
  | { ok: false; error: string };

/** Parse one thinking strength ceiling input (all levels at or below it are allowed). */
export function parseThinkingCeilingInput(raw: string): ThinkingCeilingInputResult {
  const entries = raw.split(/[,\s]+/).map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) {
    return { ok: false, error: `expected one thinking level (${THINKING_LEVELS.join('/')})` };
  }
  if (entries.length > 1) {
    return { ok: false, error: 'expected a single thinking level (the maximum allowed strength; every level below it is allowed)' };
  }
  const level = entries[0]!;
  if (!isThinkingLevel(level)) {
    return { ok: false, error: `invalid thinking level "${level}"; expected one of ${THINKING_LEVELS.join(', ')}` };
  }
  return { ok: true, ceiling: level };
}

/** Best-effort models for prefilling the editor from possibly invalid settings. */
export function sanitizeModelIds(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const models: string[] = [];
  for (const entry of list) {
    if (typeof entry === 'string' && entry.trim() && !models.includes(entry.trim())) models.push(entry.trim());
  }
  return models;
}

/** Best-effort thinking allowlist in canonical order for prefilling the editor. */
export function sanitizeThinkingLevels(raw: unknown): ThinkingLevel[] {
  if (!Array.isArray(raw)) return [];
  const levels = new Set<ThinkingLevel>();
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const level = entry.trim();
      if (isThinkingLevel(level)) levels.add(level);
    }
  }
  return THINKING_LEVELS.filter((level) => levels.has(level));
}

function parseModelList(section: Record<string, unknown>): { ok: true; models: string[] } | { ok: false; error: string } {
  const hasModels = section.models !== undefined && section.models !== null && section.models !== '';
  const hasModel = section.model !== undefined && section.model !== null && section.model !== '';
  if (hasModels && hasModel) {
    return { ok: false, error: 'use either pi-hc.subagent.models or pi-hc.subagent.model, not both' };
  }
  const raw = hasModels ? section.models : section.model;
  if (raw === undefined || raw === null || raw === '') {
    return { ok: false, error: 'pi-hc.subagent.models is required (array of allowed provider/model ids; e.g. ["magpie/auto/deepseek-v4.1-flash"])' };
  }
  const entries = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
  if (!entries || entries.length === 0) {
    return { ok: false, error: 'pi-hc.subagent.models must be a non-empty array of model ids (or use pi-hc.subagent.model as a single string)' };
  }
  const models: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.trim()) {
      return { ok: false, error: 'pi-hc.subagent.models entries must be non-empty model id strings' };
    }
    const trimmed = entry.trim();
    if (!models.includes(trimmed)) models.push(trimmed);
  }
  return { ok: true, models };
}

function parseThinkingLevels(section: Record<string, unknown>): { ok: true; levels: ThinkingLevel[] } | { ok: false; error: string } {
  const raw = section.thinkingLevels;
  if (raw === undefined || raw === null || raw === '') {
    return { ok: false, error: `pi-hc.subagent.thinkingLevels is required (non-empty array of ${THINKING_LEVELS.join('/')})` };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: `pi-hc.subagent.thinkingLevels must be a non-empty array of ${THINKING_LEVELS.join('/')}` };
  }
  const levels: ThinkingLevel[] = [];
  for (const entry of raw) {
    const trimmed = typeof entry === 'string' ? entry.trim() : '';
    if (!isThinkingLevel(trimmed)) {
      return { ok: false, error: `pi-hc.subagent.thinkingLevels contains invalid level "${String(entry)}"; expected one of ${THINKING_LEVELS.join(', ')}` };
    }
    if (!levels.includes(trimmed)) levels.push(trimmed);
  }
  return { ok: true, levels };
}

function parseContextWindow(section: Record<string, unknown>): { ok: true; contextWindow: number | null } | { ok: false; error: string } {
  const raw = section.contextWindow;
  if (raw === undefined || raw === null || raw === '') return { ok: true, contextWindow: null };
  if (!isPositiveContextWindow(raw)) {
    return { ok: false, error: 'pi-hc.subagent.contextWindow must be a positive integer (tokens)' };
  }
  return { ok: true, contextWindow: raw };
}

/** Parse the `pi-hc.subagent` section from a parsed system settings object. */
export function parseSubagentPolicySettings(settings: unknown): SubagentPolicyParseResult {
  if (settings === undefined || settings === null) return { ok: false, kind: 'unconfigured' };
  if (!isRecord(settings)) return { ok: false, kind: 'invalid', error: 'system settings must be a JSON object' };
  const root = settings['pi-hc'];
  if (root === undefined || root === null) return { ok: false, kind: 'unconfigured' };
  if (!isRecord(root)) return { ok: false, kind: 'invalid', error: 'pi-hc must be an object' };
  const section = root.subagent;
  if (section === undefined || section === null) return { ok: false, kind: 'unconfigured' };
  if (!isRecord(section)) return { ok: false, kind: 'invalid', error: 'pi-hc.subagent must be an object' };

  const models = parseModelList(section);
  if (!models.ok) return { ok: false, kind: 'invalid', error: models.error };
  const thinking = parseThinkingLevels(section);
  if (!thinking.ok) return { ok: false, kind: 'invalid', error: thinking.error };
  const context = parseContextWindow(section);
  if (!context.ok) return { ok: false, kind: 'invalid', error: context.error };
  return {
    ok: true,
    policy: {
      models: models.models,
      thinkingLevels: thinking.levels,
      contextWindow: context.contextWindow,
    },
  };
}

export function subagentSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = typeof env.PI_CODING_AGENT_DIR === 'string' && env.PI_CODING_AGENT_DIR.trim()
    ? env.PI_CODING_AGENT_DIR.trim()
    : platformPaths.agentDataDir;
  return join(root, 'settings.json');
}

export function subagentPolicyExample(): string {
  return JSON.stringify({
    'pi-hc': {
      subagent: {
        models: ['magpie/auto/deepseek-v4.1-flash'],
        thinkingLevels: ['low', 'medium', 'high'],
        contextWindow: 200_000,
      },
    },
  }, null, 2);
}

export function unconfiguredPolicyMessage(path: string): string {
  return `Error: pi-hc subagent policy is not configured. Ask the user to configure "pi-hc.subagent" in Pi settings before delegating (the user can also run /pi-hc-settings in Pi's input box to configure it interactively): system-level settings live at ${path}, and a project .pi/settings.json override takes precedence when present. Set "models" (array of exact provider/model ids; or "model" as a single string), "thinkingLevels" (allowed levels), and optional "contextWindow" (default and maximum tokens). Example:\n${subagentPolicyExample()}`;
}

function invalidPolicyMessage(path: string, reason: string): string {
  return `Error: invalid pi-hc subagent policy in effective Pi settings (system-level ${path}; project .pi/settings.json overrides it when present): ${reason}. Ask the user to fix the effective Pi settings before delegating (the user can also run /pi-hc-settings in Pi's input box to configure it interactively). Expected shape:\n${subagentPolicyExample()}`;
}

/** Evaluate the policy from Pi's effective settings (`pi.getSettings()`: system + project override). */
export function evaluateSubagentPolicySettings(
  settings: unknown,
  opts: { settingsPath?: string } = {},
): SubagentPolicyLoadResult {
  const path = opts.settingsPath ?? subagentSettingsPath();
  const result = parseSubagentPolicySettings(settings);
  if (result.ok) return { ok: true, path, policy: result.policy };
  if (result.kind === 'unconfigured') {
    return { ok: false, kind: 'unconfigured', path, message: unconfiguredPolicyMessage(path) };
  }
  return { ok: false, kind: 'invalid', path, message: invalidPolicyMessage(path, result.error) };
}

/** All thinking levels at or below the selected ceiling (intensity): e.g. high → off..high. */
export function thinkingLevelsUpTo(ceiling: ThinkingLevel): ThinkingLevel[] {
  const index = THINKING_LEVELS.indexOf(ceiling);
  return index < 0 ? [] : THINKING_LEVELS.slice(0, index + 1);
}

/** Highest thinking level present in an allowlist, or null when empty. */
export function highestThinkingLevel(levels: readonly ThinkingLevel[]): ThinkingLevel | null {
  for (let index = THINKING_LEVELS.length - 1; index >= 0; index -= 1) {
    const level = THINKING_LEVELS[index]!;
    if (levels.includes(level)) return level;
  }
  return null;
}

/** True when the allowlist is exactly the ceiling and every lower level. */
export function isThinkingAllowlistUpTo(levels: readonly ThinkingLevel[], ceiling: ThinkingLevel): boolean {
  const expected = thinkingLevelsUpTo(ceiling);
  return levels.length === expected.length && expected.every((level) => levels.includes(level));
}

/** Human-readable thinking allowlist: a ceiling range, a custom subset, or unset. */
export function formatThinkingAllowlist(levels: readonly ThinkingLevel[]): string {
  const ceiling = highestThinkingLevel(levels);
  if (!ceiling) return '(未设置)';
  const allowed = THINKING_LEVELS.filter((level) => levels.includes(level));
  if (isThinkingAllowlistUpTo(levels, ceiling)) return `<= ${ceiling}（${allowed.join(', ')}）`;
  return `自定义（${allowed.join(', ')}）`;
}

export function assertPolicyModel(model: string, policy: SubagentPolicy, context = 'model'): void {
  if (policy.models.includes(model)) return;
  throw new Error(
    `${context} "${model}" is not allowed by pi-hc.subagent policy; allowed models: ${policy.models.join(', ')}.`,
  );
}

/** Explicit profile/model choices must be allowed; otherwise use the allowed parent model or the first configured model. */
export function resolveSpawnPolicyModel(
  policy: SubagentPolicy,
  opts: { profileModel?: string | null; explicitModel?: string | null; masterModel?: string | null },
): string {
  const chosen = opts.profileModel ?? opts.explicitModel ?? null;
  if (chosen) {
    assertPolicyModel(chosen, policy, opts.profileModel ? 'agent profile model' : 'model');
    return chosen;
  }
  const master = typeof opts.masterModel === 'string' ? opts.masterModel.trim() : '';
  if (master && policy.models.includes(master)) return master;
  return policy.models[0]!;
}

export function assertPolicyThinking(thinking: ThinkingLevel, policy: SubagentPolicy): void {
  if (policy.thinkingLevels.includes(thinking)) return;
  throw new Error(
    `Thinking level "${thinking}" is not allowed by pi-hc.subagent policy; allowed thinking levels: ${policy.thinkingLevels.join(', ')}.`,
  );
}

export function resolveResumePolicyModel(policy: SubagentPolicy, storedModel: string | null): string {
  if (storedModel) {
    assertPolicyModel(storedModel, policy);
    return storedModel;
  }
  return policy.models[0]!;
}

export function resolveResumePolicyThinking(policy: SubagentPolicy, storedThinking: ThinkingLevel | null): ThinkingLevel {
  if (storedThinking) {
    assertPolicyThinking(storedThinking, policy);
    return storedThinking;
  }
  return policy.thinkingLevels[0]!;
}

/** Configured contextWindow is both the default when omitted and the maximum accepted request. */
export function resolvePolicyContextWindow(policy: SubagentPolicy, requested: number | null): number | null {
  if (policy.contextWindow === null) return requested;
  if (requested !== null && requested > policy.contextWindow) {
    throw new Error(
      `contextWindow ${requested} exceeds configured pi-hc.subagent.contextWindow limit ${policy.contextWindow}.`,
    );
  }
  return requested ?? policy.contextWindow;
}
