/**
 * Harness plugin loader and registry.
 *
 * Pi is always available and is the only built-in harness. External harnesses are supplied by
 * plugins listed in effective Pi settings (`pi-hc.harnessPlugins`) or the environment
 * (`PI_HC_HARNESS_PLUGINS`, separated by the platform path delimiter). A plugin entry may be:
 *   - an absolute/relative path (or `~/...`) to a `.json` config or JS/ESM module;
 *   - a package specifier resolved from the current working directory or pi-hc;
 *   - an inline JSON plugin object inside `pi-hc.harnessPlugins`.
 *
 * Plugin modules export (default, named `plugin`, or CommonJS) a `HarnessPluginDefinition`.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PI_HARNESS_ID,
  piHarnessDefinition,
  type HarnessDefinition,
  type HarnessLaunchPreparation,
  type HarnessModelAdapter,
  type HarnessPrepareLaunch,
  type HarnessReadySpec,
} from './harness.ts';
import { isRecord } from './subagent-policy.ts';

export const HARNESS_PLUGINS_SETTING = 'harnessPlugins';
export const HARNESS_PLUGINS_ENV = 'PI_HC_HARNESS_PLUGINS';

export interface HarnessRegistryOptions {
  settings?: unknown;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export type HarnessListResult =
  | { ok: true; harnesses: HarnessDefinition[] }
  | { ok: false; error: string };

export type HarnessResolveResult =
  | { ok: true; harness: HarnessDefinition }
  | { ok: false; error: string };

export type HarnessLaunchPreparationResult =
  | { ok: true; env: Record<string, string>; args: string[]; notes: string[]; recovery?: HarnessLaunchPreparation['recovery'] }
  | { ok: false; error: string };

interface LoadedPlugin {
  id: string;
  harnesses: HarnessDefinition[];
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseStringArray(raw: unknown, label: string): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: `${label} must be a non-empty array of strings` };
  const value: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) return { ok: false, error: `${label} must be a non-empty array of strings` };
    value.push(item.trim());
  }
  return { ok: true, value };
}

function parseModelAdapter(raw: unknown, label: string): { ok: true; model: HarnessModelAdapter | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, model: null };
  if (!isRecord(raw)) return { ok: false, error: `${label} must be an object or null` };
  const flag = nonEmptyString(raw.flag);
  if (!flag) return { ok: false, error: `${label}.flag must be a non-empty string` };
  let listArgs: string[] | undefined;
  if (raw.listArgs !== undefined) {
    if (!Array.isArray(raw.listArgs) || raw.listArgs.some((part) => typeof part !== 'string' || !part.trim())) {
      return { ok: false, error: `${label}.listArgs must be an array of non-empty strings` };
    }
    listArgs = raw.listArgs.map((part) => String(part).trim());
  }
  if (raw.parse !== undefined && typeof raw.parse !== 'function') {
    return { ok: false, error: `${label}.parse must be a function` };
  }
  if (raw.discover !== undefined && typeof raw.discover !== 'function') {
    return { ok: false, error: `${label}.discover must be a function` };
  }
  const model: HarnessModelAdapter = { flag };
  if (listArgs !== undefined) model.listArgs = listArgs;
  if (typeof raw.parse === 'function') model.parse = raw.parse as HarnessModelAdapter['parse'];
  if (typeof raw.discover === 'function') model.discover = raw.discover as HarnessModelAdapter['discover'];
  return { ok: true, model };
}

function parseReadySpec(raw: unknown, label: string): { ok: true; ready: HarnessReadySpec } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, ready: { type: 'terminal-live' } };
  if (!isRecord(raw)) return { ok: false, error: `${label} must be an object` };
  const type = raw.type ?? 'terminal-live';
  if (type !== 'terminal-live' && type !== 'osc-idle') {
    return { ok: false, error: `${label}.type must be "terminal-live" or "osc-idle"` };
  }
  let app: string | undefined;
  if (raw.app !== undefined) {
    const parsed = nonEmptyString(raw.app);
    if (!parsed) return { ok: false, error: `${label}.app must be a non-empty string` };
    if (type !== 'osc-idle') return { ok: false, error: `${label}.app is only valid when type is "osc-idle"` };
    app = parsed;
  }
  return { ok: true, ready: app ? { type, app } : { type } };
}

function parsePluginHarness(
  raw: unknown,
  label: string,
  pluginId: string,
  pluginDir: string,
): { ok: true; harness: HarnessDefinition } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: `${label} must be an object` };
  const id = nonEmptyString(raw.id);
  if (!id) return { ok: false, error: `${label}.id must be a non-empty string` };
  if (id === PI_HARNESS_ID) return { ok: false, error: `${label}.id must not be the reserved built-in "pi"` };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    return { ok: false, error: `${label}.id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}` };
  }
  const name = raw.name === undefined ? id : nonEmptyString(raw.name);
  if (!name) return { ok: false, error: `${label}.name must be a non-empty string when provided` };
  const run = parseStringArray(raw.run, `${label}.run`);
  if (!run.ok) return run;
  const model = parseModelAdapter(raw.model, `${label}.model`);
  if (!model.ok) return model;
  const ready = parseReadySpec(raw.ready, `${label}.ready`);
  if (!ready.ok) return ready;
  if (raw.prepareLaunch !== undefined && typeof raw.prepareLaunch !== 'function') {
    return { ok: false, error: `${label}.prepareLaunch must be a function` };
  }
  const harness: HarnessDefinition = {
    id,
    name,
    kind: 'external',
    firstClass: false,
    run: run.value,
    supportsModel: model.model !== null,
    modelSource: model.model ? 'plugin' : 'none',
    source: 'plugin',
    pluginId,
    pluginDir,
    model: model.model,
    ready: ready.ready,
  };
  if (typeof raw.prepareLaunch === 'function') {
    harness.prepareLaunch = raw.prepareLaunch as HarnessPrepareLaunch;
  }
  return { ok: true, harness };
}

function parsePluginDefinition(
  raw: unknown,
  label: string,
  pluginDir: string,
): { ok: true; plugin: LoadedPlugin } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: `${label} must export a plugin object` };
  const id = nonEmptyString(raw.id);
  if (!id) return { ok: false, error: `${label}.id must be a non-empty string` };
  if (!Array.isArray(raw.harnesses) || raw.harnesses.length === 0) {
    return { ok: false, error: `${label}.harnesses must be a non-empty array` };
  }
  const harnesses: HarnessDefinition[] = [];
  for (let index = 0; index < raw.harnesses.length; index += 1) {
    const parsed = parsePluginHarness(raw.harnesses[index], `${label}.harnesses[${index}]`, id, pluginDir);
    if (!parsed.ok) return parsed;
    harnesses.push(parsed.harness);
  }
  return { ok: true, plugin: { id, harnesses } };
}

function pluginFromModule(loaded: unknown): unknown {
  if (!isRecord(loaded)) return loaded;
  if ('default' in loaded && loaded.default !== undefined) return loaded.default;
  if ('plugin' in loaded && loaded.plugin !== undefined) return loaded.plugin;
  return loaded;
}

function pluginSpecsFromSettings(settings: unknown): { ok: true; specs: unknown[] } | { ok: false; error: string } {
  if (!isRecord(settings)) return { ok: true, specs: [] };
  const section = settings['pi-hc'];
  if (!isRecord(section) || section[HARNESS_PLUGINS_SETTING] === undefined || section[HARNESS_PLUGINS_SETTING] === null) {
    return { ok: true, specs: [] };
  }
  const raw = section[HARNESS_PLUGINS_SETTING];
  if (!Array.isArray(raw)) {
    return { ok: false, error: `pi-hc.${HARNESS_PLUGINS_SETTING} must be an array of plugin paths, package names or inline plugin objects` };
  }
  return { ok: true, specs: raw };
}

function pluginSpecsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const raw = typeof env[HARNESS_PLUGINS_ENV] === 'string' ? env[HARNESS_PLUGINS_ENV]! : '';
  return raw.split(delimiter).map((part) => part.trim()).filter(Boolean);
}

function looksLikePath(value: string, cwd: string): boolean {
  if (isAbsolute(value) || value.startsWith('.') || value.startsWith('~') || value.startsWith('file://') || value.includes('\\')) {
    return true;
  }
  // Bare package specifiers (including scoped packages and subpaths) resolve through Node;
  // a relative-looking existing file such as `plugins/demo.cjs` is still treated as a path.
  if (value.startsWith('@')) return false;
  return value.includes('/') && existsSync(resolve(cwd, value));
}

function resolvePluginTarget(
  rawSpec: string,
  cwd: string,
): { ok: true; target: string; dir: string } | { ok: false; error: string } {
  let value = rawSpec.trim();
  if (!value) return { ok: false, error: 'plugin specifier must be a non-empty string' };
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = join(homedir(), value.slice(value === '~' ? 1 : 2));
  }
  if (value.startsWith('file://')) {
    try { value = fileURLToPath(value); } catch (error) {
      return { ok: false, error: `invalid file URL "${rawSpec}": ${(error as Error).message}` };
    }
  }
  const localRequire = createRequire(resolve(cwd, '__pi_hc_plugin_loader__.cjs'));
  if (looksLikePath(value, cwd)) {
    const absolute = resolve(cwd, value);
    if (!existsSync(absolute)) return { ok: false, error: `plugin file not found: ${absolute}` };
    return { ok: true, target: absolute, dir: dirname(absolute) };
  }
  try {
    const target = localRequire.resolve(value);
    return { ok: true, target, dir: dirname(target) };
  } catch (localError) {
    try {
      const fallbackRequire = createRequire(import.meta.url);
      const target = fallbackRequire.resolve(value);
      return { ok: true, target, dir: dirname(target) };
    } catch {
      return { ok: false, error: `cannot resolve harness plugin "${rawSpec}" from ${cwd}: ${(localError as Error).message}` };
    }
  }
}

function loadPluginSpec(rawSpec: unknown, label: string, cwd: string): { ok: true; plugin: LoadedPlugin } | { ok: false; error: string } {
  if (isRecord(rawSpec)) {
    return parsePluginDefinition(rawSpec, label, cwd);
  }
  if (typeof rawSpec !== 'string') {
    return { ok: false, error: `${label} must be a plugin path, package name or inline plugin object` };
  }
  const resolved = resolvePluginTarget(rawSpec, cwd);
  if (!resolved.ok) return { ok: false, error: `${label}: ${resolved.error}` };
  let loaded: unknown;
  try {
    const localRequire = createRequire(resolve(cwd, '__pi_hc_plugin_loader__.cjs'));
    loaded = localRequire(resolved.target);
  } catch (error) {
    return { ok: false, error: `${label}: failed to load harness plugin "${rawSpec}": ${(error as Error).message}` };
  }
  return parsePluginDefinition(pluginFromModule(loaded), `${label} (${rawSpec})`, resolved.dir);
}

function loadPluginHarnesses(options: HarnessRegistryOptions = {}): { ok: true; harnesses: HarnessDefinition[] } | { ok: false; error: string } {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const specsResult = pluginSpecsFromSettings(options.settings);
  if (!specsResult.ok) return specsResult;
  const specs: Array<{ raw: unknown; label: string }> = specsResult.specs.map((raw, index) => ({
    raw,
    label: `pi-hc.${HARNESS_PLUGINS_SETTING}[${index}]`,
  }));
  for (const [index, raw] of pluginSpecsFromEnv(env).entries()) {
    specs.push({ raw, label: `${HARNESS_PLUGINS_ENV}[${index}]` });
  }
  const harnesses: HarnessDefinition[] = [];
  const seen = new Map<string, string>();
  for (const { raw, label } of specs) {
    const loaded = loadPluginSpec(raw, label, cwd);
    if (!loaded.ok) return loaded;
    for (const harness of loaded.plugin.harnesses) {
      const existing = seen.get(harness.id);
      if (existing) {
        return {
          ok: false,
          error: `duplicate harness id "${harness.id}" from plugins "${existing}" and "${loaded.plugin.id}"`,
        };
      }
      seen.set(harness.id, loaded.plugin.id);
      harnesses.push(harness);
    }
  }
  return { ok: true, harnesses };
}

/** List Pi followed by every external harness supplied by configured harness plugins. */
export function listHarnesses(options: HarnessRegistryOptions = {}): HarnessListResult {
  const loaded = loadPluginHarnesses(options);
  if (!loaded.ok) return loaded;
  return { ok: true, harnesses: [piHarnessDefinition(), ...loaded.harnesses] };
}

export function resolveHarness(id: string, options: HarnessRegistryOptions = {}): HarnessResolveResult {
  const trimmed = id.trim();
  if (!trimmed) return { ok: false, error: 'harness must be a non-empty string' };
  if (trimmed === PI_HARNESS_ID) return { ok: true, harness: piHarnessDefinition() };
  const listed = listHarnesses(options);
  if (!listed.ok) return { ok: false, error: listed.error };
  const match = listed.harnesses.find((harness) => harness.id === trimmed);
  if (match) return { ok: true, harness: match };
  const available = listed.harnesses.map((harness) => harness.id).join(', ');
  return {
    ok: false,
    error: `unknown harness "${trimmed}"; available harnesses: ${available || PI_HARNESS_ID}. External harnesses are provided by plugins configured in pi-hc.${HARNESS_PLUGINS_SETTING} or ${HARNESS_PLUGINS_ENV}.`,
  };
}

function agentDirFromEnv(env: NodeJS.ProcessEnv): string {
  const override = typeof env.PI_CODING_AGENT_DIR === 'string' ? env.PI_CODING_AGENT_DIR.trim() : '';
  return override || join(homedir(), '.pi', 'agent');
}

function copyStringEnv(raw: unknown, label: string): { ok: true; env: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, env: {} };
  if (!isRecord(raw)) return { ok: false, error: `${label}.env must be an object of string values` };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim() || typeof value !== 'string') {
      return { ok: false, error: `${label}.env must be an object of string values` };
    }
    env[key] = value;
  }
  return { ok: true, env };
}

function copyStringList(raw: unknown, label: string): { ok: true; values: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, values: [] };
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    return { ok: false, error: `${label} must be an array of strings` };
  }
  return { ok: true, values: raw.map((item) => String(item)) };
}

/** Run the plugin's launch preparation hook and normalize its env/args/notes result. */
export async function prepareHarnessLaunch(
  harness: HarnessDefinition,
  opts: { env?: NodeJS.ProcessEnv; agentDir?: string; model?: string | null; taskId?: string } = {},
): Promise<HarnessLaunchPreparationResult> {
  const empty: HarnessLaunchPreparationResult = { ok: true, env: {}, args: [], notes: [] };
  if (harness.kind === 'pi' || !harness.prepareLaunch) return empty;
  const env = opts.env ?? process.env;
  const agentDir = opts.agentDir ?? agentDirFromEnv(env);
  let raw: HarnessLaunchPreparation | void;
  try {
    raw = await harness.prepareLaunch({
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      env,
      harness,
      model: opts.model ?? null,
      pluginDir: harness.pluginDir ?? '',
      agentDir,
    });
  } catch (error) {
    return {
      ok: false,
      error: `harness plugin "${harness.pluginId ?? 'unknown'}" prepareLaunch failed for "${harness.id}": ${(error as Error).message}`,
    };
  }
  if (raw === undefined || raw === null) return empty;
  const label = `harness plugin "${harness.pluginId ?? 'unknown'}" prepareLaunch(${harness.id})`;
  if (!isRecord(raw)) return { ok: false, error: `${label} must return an object or undefined` };
  const envResult = copyStringEnv(raw.env, `${label}.env`);
  if (!envResult.ok) return envResult;
  const argsResult = copyStringList(raw.args, `${label}.args`);
  if (!argsResult.ok) return argsResult;
  const notesResult = copyStringList(raw.notes, `${label}.notes`);
  if (!notesResult.ok) return notesResult;
  let recovery: HarnessLaunchPreparation['recovery'];
  if (raw.recovery !== undefined) {
    const data = raw.recovery;
    if (!isRecord(data) || typeof data.sessionId !== 'string' || !data.sessionId.trim() || /[\r\n\0]/.test(data.sessionId)) {
      return { ok: false, error: `${label}.recovery.sessionId must be a non-empty string` };
    }
    recovery = { sessionId: data.sessionId };
    if (data.resumeArgv !== undefined) {
      const argv = copyStringList(data.resumeArgv, `${label}.recovery.resumeArgv`);
      if (!argv.ok || !argv.values[0]?.trim() || argv.values.some(arg => /[\r\n\0]/.test(arg))) {
        return { ok: false, error: `${label}.recovery.resumeArgv must contain a program and plain string arguments` };
      }
      recovery.resumeArgv = argv.values;
    }
  }
  return { ok: true, env: envResult.env, args: argsResult.values, notes: notesResult.values, ...(recovery ? { recovery } : {}) };
}

