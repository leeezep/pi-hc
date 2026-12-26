/**
 * Per-harness subagent policy for `hc_agent`.
 *
 * Pi is the first-class harness and keeps the rich policy (models, thinkingLevels, contextWindow)
 * under `pi-hc.subagent.harnesses.pi`. External harnesses are supplied by harness plugins and may
 * optionally allowlist models under `pi-hc.subagent.harnesses.<harness>.models`. Legacy flat
 * `pi-hc.subagent.models` settings are intentionally not supported (breaking change).
 *
 * The policy comes from Pi's effective merged settings (`pi.getSettings()`): system-level
 * `<agentDir>/settings.json` with project `.pi/settings.json` overriding it when present.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isThinkingLevel, maxThinkingFromSettings, THINKING_LEVELS, type ThinkingLevel } from './thinking.ts';

export const PI_HARNESS_ID = 'pi';

/** Pi first-class harness policy. */
export interface SubagentPolicy {
  /** Exact allowed `provider/model` ids (or bare model ids when that is how Pi names them). */
  models: string[];
  /** Explicit thinking levels the caller may request. */
  thinkingLevels: ThinkingLevel[];
  /** Default and maximum context window in tokens; null leaves the model default uncapped. */
  contextWindow: number | null;
}

/** Second-class external harness policy (optional model allowlist). */
export interface ExternalSubagentPolicy {
  models: string[];
}

export interface ParsedSubagentSettings {
  pi: SubagentPolicy | null;
  external: Record<string, ExternalSubagentPolicy>;
}

export type SubagentSettingsParseResult =
  | { ok: true; settings: ParsedSubagentSettings }
  | { ok: false; kind: 'unconfigured' }
  | { ok: false; kind: 'invalid'; error: string };

export type SubagentPolicyParseResult =
  | { ok: true; policy: SubagentPolicy }
  | { ok: false; kind: 'unconfigured' }
  | { ok: false; kind: 'invalid'; error: string };

export type SubagentPolicyLoadResult =
  | { ok: true; path: string; policy: SubagentPolicy }
  | { ok: false; kind: 'unconfigured' | 'invalid'; path: string; message: string };

export type ExternalPolicyLoadResult =
  | { ok: true; path: string; configured: boolean; policy: ExternalSubagentPolicy }
  | { ok: false; kind: 'invalid'; path: string; message: string };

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

function parseModelEntries(
  raw: unknown,
  prefix: string,
  opts: { required: boolean; singleModelField?: boolean },
): { ok: true; models: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    if (opts.required) {
      return { ok: false, error: `${prefix} is required (array of allowed provider/model ids; e.g. ["magpie/auto/deepseek-v4.1-flash"])` };
    }
    return { ok: true, models: [] };
  }
  if (opts.singleModelField && typeof raw !== 'string') {
    return { ok: false, error: `${prefix} must be a non-empty string` };
  }
  const entries = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
  if (!entries || entries.length === 0) {
    return { ok: false, error: `${prefix} must be a non-empty array of model ids (or use ${prefix.replace(/s$/, '')} as a single string)` };
  }
  const models: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.trim()) {
      return { ok: false, error: `${prefix} entries must be non-empty model id strings` };
    }
    const trimmed = entry.trim();
    if (!models.includes(trimmed)) models.push(trimmed);
  }
  return { ok: true, models };
}

function parsePiModelList(section: Record<string, unknown>, prefix: string): { ok: true; models: string[] } | { ok: false; error: string } {
  const hasModels = section.models !== undefined && section.models !== null && section.models !== '';
  const hasModel = section.model !== undefined && section.model !== null && section.model !== '';
  if (hasModels && hasModel) {
    return { ok: false, error: `use either ${prefix}.models or ${prefix}.model, not both` };
  }
  if (!hasModels && !hasModel) {
    return { ok: false, error: `${prefix}.models is required (array of allowed provider/model ids; e.g. ["magpie/auto/deepseek-v4.1-flash"])` };
  }
  return parseModelEntries(hasModels ? section.models : section.model, hasModels ? `${prefix}.models` : `${prefix}.model`, { required: true });
}

function parseThinkingLevels(section: Record<string, unknown>, prefix: string): { ok: true; levels: ThinkingLevel[] } | { ok: false; error: string } {
  const raw = section.thinkingLevels;
  if (raw === undefined || raw === null || raw === '') {
    return { ok: false, error: `${prefix}.thinkingLevels is required (non-empty array of ${THINKING_LEVELS.join('/')})` };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: `${prefix}.thinkingLevels must be a non-empty array of ${THINKING_LEVELS.join('/')}` };
  }
  const levels: ThinkingLevel[] = [];
  for (const entry of raw) {
    const trimmed = typeof entry === 'string' ? entry.trim() : '';
    if (!isThinkingLevel(trimmed)) {
      return { ok: false, error: `${prefix}.thinkingLevels contains invalid level "${String(entry)}"; expected one of ${THINKING_LEVELS.join(', ')}` };
    }
    if (!levels.includes(trimmed)) levels.push(trimmed);
  }
  return { ok: true, levels };
}

function parseContextWindow(section: Record<string, unknown>, prefix: string): { ok: true; contextWindow: number | null } | { ok: false; error: string } {
  const raw = section.contextWindow;
  if (raw === undefined || raw === null || raw === '') return { ok: true, contextWindow: null };
  if (!isPositiveContextWindow(raw)) {
    return { ok: false, error: `${prefix}.contextWindow must be a positive integer (tokens)` };
  }
  return { ok: true, contextWindow: raw };
}

function parsePiSection(section: Record<string, unknown>): { ok: true; policy: SubagentPolicy } | { ok: false; error: string } {
  const prefix = `pi-hc.subagent.harnesses.${PI_HARNESS_ID}`;
  const models = parsePiModelList(section, prefix);
  if (!models.ok) return { ok: false, error: models.error };
  const thinking = parseThinkingLevels(section, prefix);
  if (!thinking.ok) return { ok: false, error: thinking.error };
  const context = parseContextWindow(section, prefix);
  if (!context.ok) return { ok: false, error: context.error };
  return {
    ok: true,
    policy: {
      models: models.models,
      thinkingLevels: thinking.levels,
      contextWindow: context.contextWindow,
    },
  };
}

function parseExternalSection(harnessId: string, section: Record<string, unknown>): { ok: true; policy: ExternalSubagentPolicy } | { ok: false; error: string } {
  const prefix = `pi-hc.subagent.harnesses.${harnessId}`;
  const piOnly = ['thinkingLevels', 'contextWindow', 'maxThinking'].filter((key) => section[key] !== undefined && section[key] !== null);
  if (piOnly.length > 0) {
    return { ok: false, error: `${prefix}.${piOnly.join('/')} are only supported for the "pi" harness` };
  }
  const hasModels = section.models !== undefined && section.models !== null && section.models !== '';
  const hasModel = section.model !== undefined && section.model !== null && section.model !== '';
  if (hasModels && hasModel) {
    return { ok: false, error: `use either ${prefix}.models or ${prefix}.model, not both` };
  }
  if (!hasModels && !hasModel) return { ok: true, policy: { models: [] } };
  const parsed = parseModelEntries(
    hasModels ? section.models : section.model,
    hasModels ? `${prefix}.models` : `${prefix}.model`,
    { required: false, singleModelField: !hasModels },
  );
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, policy: { models: parsed.models } };
}

/** Parse per-harness policies from the effective settings object. */
export function parseSubagentSettings(settings: unknown): SubagentSettingsParseResult {
  if (settings === undefined || settings === null) return { ok: false, kind: 'unconfigured' };
  if (!isRecord(settings)) return { ok: false, kind: 'invalid', error: 'system settings must be a JSON object' };
  const root = settings['pi-hc'];
  if (root === undefined || root === null) return { ok: false, kind: 'unconfigured' };
  if (!isRecord(root)) return { ok: false, kind: 'invalid', error: 'pi-hc must be an object' };
  const section = root.subagent;
  if (section === undefined || section === null) return { ok: false, kind: 'unconfigured' };
  if (!isRecord(section)) return { ok: false, kind: 'invalid', error: 'pi-hc.subagent must be an object' };

  if (section.harnesses === undefined || section.harnesses === null) {
    const legacy = ['model', 'models', 'thinkingLevels', 'contextWindow'].some((key) => section[key] !== undefined);
    return {
      ok: false,
      kind: 'invalid',
      error: legacy
        ? 'pi-hc.subagent.harnesses is required; legacy flat pi-hc.subagent settings are no longer supported'
        : 'pi-hc.subagent.harnesses is required',
    };
  }
  if (!isRecord(section.harnesses)) return { ok: false, kind: 'invalid', error: 'pi-hc.subagent.harnesses must be an object' };

  let pi: SubagentPolicy | null = null;
  const external: Record<string, ExternalSubagentPolicy> = {};
  for (const [harnessId, raw] of Object.entries(section.harnesses)) {
    if (!harnessId.trim()) return { ok: false, kind: 'invalid', error: 'pi-hc.subagent.harnesses keys must be non-empty harness ids' };
    if (!isRecord(raw)) return { ok: false, kind: 'invalid', error: `pi-hc.subagent.harnesses.${harnessId} must be an object` };
    if (harnessId === PI_HARNESS_ID) {
      const parsed = parsePiSection(raw);
      if (!parsed.ok) return { ok: false, kind: 'invalid', error: parsed.error };
      pi = parsed.policy;
    } else {
      const parsed = parseExternalSection(harnessId, raw);
      if (!parsed.ok) return { ok: false, kind: 'invalid', error: parsed.error };
      external[harnessId] = parsed.policy;
    }
  }
  return { ok: true, settings: { pi, external } };
}

/** Parse just the Pi policy section (kept as a focused helper for tests/other code). */
export function parseSubagentPolicySettings(settings: unknown): SubagentPolicyParseResult {
  const parsed = parseSubagentSettings(settings);
  if (!parsed.ok) return parsed;
  if (!parsed.settings.pi) return { ok: false, kind: 'unconfigured' };
  return { ok: true, policy: parsed.settings.pi };
}

/** Stable per-turn projection of the same merged settings used for launch checks. */
export function delegationPolicyPrompt(settings: unknown): string {
  const parsed = parseSubagentSettings(settings);
  const lines = ['Effective worker policy. Use only allowed choices. A profile can restrict these further.'];
  const pi = parsed.ok ? parsed.settings.pi : null;
  let levels = pi?.thinkingLevels ?? [];
  try {
    const cap = maxThinkingFromSettings(settings);
    if (cap) levels = levels.filter(level => THINKING_LEVELS.indexOf(level) <= THINKING_LEVELS.indexOf(cap));
  } catch {
    levels = [];
  }
  if (pi && levels.length) {
    lines.push(`Pi models ${JSON.stringify(pi.models)}, thinking ${JSON.stringify(levels)}, contextWindow ${pi.contextWindow ?? 'model default (no policy cap)'}.`);
  } else {
    lines.push('Pi delegation unavailable. Check missing, invalid or conflicting settings with /pi-hc-settings.');
  }
  if (parsed.ok) {
    for (const [id, policy] of Object.entries(parsed.settings.external)) {
      lines.push(`External ${JSON.stringify(id)} models ${policy.models.length ? JSON.stringify(policy.models) : 'omit model'}. Omit thinking.`);
    }
  }
  return lines.join('\n');
}

export function subagentSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.PI_CODING_AGENT_DIR === 'string' && env.PI_CODING_AGENT_DIR.trim()
    ? env.PI_CODING_AGENT_DIR.trim()
    : '';
  const root = override || join(homedir(), '.pi', 'agent');
  return join(root, 'settings.json');
}

export function subagentPolicyExample(): string {
  return JSON.stringify({
    'pi-hc': {
      subagent: {
        harnesses: {
          pi: {
            models: ['magpie/auto/deepseek-v4.1-flash'],
            thinkingLevels: ['low', 'medium', 'high'],
            contextWindow: 200_000,
          },
          'example-external': {
            models: ['example/model-a'],
          },
        },
      },
    },
  }, null, 2);
}

export interface PolicyEvaluateOptions {
  settingsPath?: string;
  /** Absolute path to the bundled non-interactive settings script (`bin/pi-hc-settings.mjs`). */
  scriptPath?: string;
}

function scriptHint(scriptPath: string | undefined): string {
  if (!scriptPath) return '';
  return ` Do not edit settings files directly; the only supported self-service configuration is the bundled script (run with node): ${scriptPath} show | harnesses | set harness=<id> model=<provider/model> ... | reset [harness].`;
}

export function unconfiguredPolicyMessage(
  path: string,
  harnessId: string = PI_HARNESS_ID,
  scriptPath?: string,
): string {
  const key = `pi-hc.subagent.harnesses.${harnessId}`;
  const settingHint = harnessId === PI_HARNESS_ID
    ? 'Set "models" (array of exact provider/model ids; or "model" as a single string), "thinkingLevels" (allowed levels), and optional "contextWindow" (default and maximum tokens).'
    : 'Set optional "models" (array of allowed provider/model ids).';
  return `Error: pi-hc subagent policy for harness "${harnessId}" is not configured. Ask the user to configure "${key}" in Pi settings before delegating, or if the user asked you to configure it yourself, use the bundled script only (never edit settings files directly):${scriptHint(scriptPath)} The user can also run /pi-hc-settings in Pi's input box to configure it interactively. System-level settings live at ${path}, and a project .pi/settings.json override takes precedence when present. ${settingHint}\nPolicy shape:\n${subagentPolicyExample()}`;
}

function invalidPolicyMessage(path: string, reason: string, scriptPath?: string): string {
  return `Error: invalid pi-hc subagent policy in effective Pi settings (system-level ${path}; project .pi/settings.json overrides it when present): ${reason}. Ask the user to fix the effective Pi settings before delegating (the user can also run /pi-hc-settings in Pi's input box to configure it interactively), or repair it yourself only through the bundled script and never by editing settings files directly:${scriptHint(scriptPath)} Expected shape:\n${subagentPolicyExample()}`;
}

/** Evaluate the Pi policy from Pi's effective settings (`pi.getSettings()`: system + project override). */
export function evaluateSubagentPolicySettings(
  settings: unknown,
  opts: PolicyEvaluateOptions = {},
): SubagentPolicyLoadResult {
  const path = opts.settingsPath ?? subagentSettingsPath();
  const result = parseSubagentSettings(settings);
  if (!result.ok) {
    if (result.kind === 'unconfigured') {
      return { ok: false, kind: 'unconfigured', path, message: unconfiguredPolicyMessage(path, PI_HARNESS_ID, opts.scriptPath) };
    }
    return { ok: false, kind: 'invalid', path, message: invalidPolicyMessage(path, result.error, opts.scriptPath) };
  }
  if (!result.settings.pi) {
    return { ok: false, kind: 'unconfigured', path, message: unconfiguredPolicyMessage(path, PI_HARNESS_ID, opts.scriptPath) };
  }
  return { ok: true, path, policy: result.settings.pi };
}

/**
 * Evaluate an external harness policy. External policy is optional: an absent entry yields an
 * empty allowlist (launch Herdr `run` unchanged, reject explicit models). Invalid policy
 * structure still fails before any terminal side effect.
 */
export function evaluateExternalPolicySettings(
  settings: unknown,
  harnessId: string,
  opts: PolicyEvaluateOptions = {},
): ExternalPolicyLoadResult {
  const path = opts.settingsPath ?? subagentSettingsPath();
  const result = parseSubagentSettings(settings);
  if (!result.ok) {
    if (result.kind === 'unconfigured') {
      return { ok: true, path, configured: false, policy: { models: [] } };
    }
    return { ok: false, kind: 'invalid', path, message: invalidPolicyMessage(path, result.error, opts.scriptPath) };
  }
  const policy = result.settings.external[harnessId];
  if (!policy) return { ok: true, path, configured: false, policy: { models: [] } };
  return { ok: true, path, configured: true, policy };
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
    `${context} "${model}" is not allowed by pi-hc.subagent.harnesses.pi policy; allowed models: ${policy.models.join(', ')}.`,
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
    `Thinking level "${thinking}" is not allowed by pi-hc.subagent.harnesses.pi policy; allowed thinking levels: ${policy.thinkingLevels.join(', ')}.`,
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
      `contextWindow ${requested} exceeds configured pi-hc.subagent.harnesses.pi.contextWindow limit ${policy.contextWindow}.`,
    );
  }
  return requested ?? policy.contextWindow;
}

export function assertExternalPolicyModel(model: string, policy: ExternalSubagentPolicy, harnessId: string): void {
  if (policy.models.includes(model)) return;
  const allowed = policy.models.length > 0
    ? `allowed models: ${policy.models.join(', ')}`
    : `configure models under pi-hc.subagent.harnesses.${harnessId}.models with /pi-hc-settings, or omit "model" to use the Herdr launch command`;
  throw new Error(`model "${model}" is not allowed by pi-hc.subagent.harnesses.${harnessId} policy; ${allowed}.`);
}

/** External harness model resolution: explicit model must be allowlisted; else first allowed or null (Herdr default). */
export function resolveExternalSpawnPolicyModel(
  policy: ExternalSubagentPolicy,
  opts: { harnessId: string; explicitModel?: string | null },
): string | null {
  const chosen = typeof opts.explicitModel === 'string' ? opts.explicitModel.trim() : '';
  if (chosen) {
    assertExternalPolicyModel(chosen, policy, opts.harnessId);
    return chosen;
  }
  return policy.models[0] ?? null;
}
