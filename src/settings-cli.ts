/**
 * Non-interactive CLI for `pi-hc.subagent` settings, bundled as `bin/pi-hc-settings.mjs`.
 *
 * This is the only configuration path agents may execute themselves: it reuses the same
 * argument parser and atomic settings writer as `/pi-hc-settings`, preserves unrelated keys,
 * and writes either the system settings file or a project `.pi/settings.json` override. It
 * never edits Pi settings directly anywhere else.
 */
import type { HarnessDefinition } from './harness.ts';
import { listHarnesses, resolveHarness } from './harness-plugins.ts';
import { sanitizeThinkingLevels, parseSubagentSettings, subagentSettingsPath, type ExternalSubagentPolicy } from './subagent-policy.ts';
import {
  commandHelpText,
  formatHarnessesList,
  formatPolicyLines,
  formatPolicyStatus,
  mergePiPolicyPatch,
  parsePolicyCommandArgs,
  type PolicyPatch,
} from './subagent-policy-command.ts';
import {
  draftExternalPolicyFromSettings,
  policySettingsSection,
  projectSettingsPath,
  rawHarnessSection,
  readSettingsObject,
  settingsFileHasSubagentPolicy,
  writePolicySettingsFile,
  type HarnessPolicy,
} from './subagent-policy-store.ts';
import { PI_HARNESS_ID } from './subagent-policy.ts';

export type SettingsScope = 'auto' | 'system' | 'project';

export interface SettingsCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  systemSettingsPath?: string;
  /** Effective Pi settings snapshot for harness plugin discovery (defaults to system + project files). */
  settings?: unknown;
  harnesses?: readonly HarnessDefinition[];
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface ParsedCliArgs {
  scope: SettingsScope;
  cwd: string;
  rest: string[];
}

function parseCliOptions(argv: readonly string[], opts: SettingsCliOptions): { ok: true; parsed: ParsedCliArgs } | { ok: false; error: string } {
  let scope: SettingsScope = 'auto';
  let cwd = opts.cwd ?? process.cwd();
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--scope' || arg === '--scope=auto' || arg === '--scope=system' || arg === '--scope=project') {
      const value = arg === '--scope' ? argv[++index] : arg.slice('--scope='.length);
      if (value !== 'auto' && value !== 'system' && value !== 'project') {
        return { ok: false, error: `--scope must be auto, system or project; got "${value ?? ''}"` };
      }
      scope = value;
      continue;
    }
    if (arg.startsWith('--scope=')) {
      return { ok: false, error: `--scope must be auto, system or project; got "${arg.slice('--scope='.length)}"` };
    }
    if (arg === '--cwd' || arg.startsWith('--cwd=')) {
      const value = arg === '--cwd' ? argv[++index] : arg.slice('--cwd='.length);
      if (!value) return { ok: false, error: '--cwd requires a directory' };
      cwd = value;
      continue;
    }
    rest.push(arg);
  }
  return { ok: true, parsed: { scope, cwd, rest } };
}

function scopeTarget(
  cwd: string,
  scope: SettingsScope,
  opts: SettingsCliOptions,
): { scope: 'system' | 'project'; path: string } {
  const env = opts.env ?? process.env;
  const systemPath = opts.systemSettingsPath ?? subagentSettingsPath(env);
  const projectPath = projectSettingsPath(cwd);
  if (scope === 'system') return { scope: 'system', path: systemPath };
  if (scope === 'project') return { scope: 'project', path: projectPath };
  return settingsFileHasSubagentPolicy(projectPath)
    ? { scope: 'project', path: projectPath }
    : { scope: 'system', path: systemPath };
}

function readCliEffectiveSettings(cwd: string, opts: SettingsCliOptions): unknown {
  if (opts.settings !== undefined) return opts.settings;
  const env = opts.env ?? process.env;
  const systemSettings = readSettingsObject(opts.systemSettingsPath ?? subagentSettingsPath(env)) ?? {};
  const projectSettings = readSettingsObject(projectSettingsPath(cwd)) ?? {};
  const merged: Record<string, unknown> = { ...systemSettings, ...projectSettings };
  const systemRoot = systemSettings['pi-hc'];
  const projectRoot = projectSettings['pi-hc'];
  if ((systemRoot && typeof systemRoot === 'object' && !Array.isArray(systemRoot)) || (projectRoot && typeof projectRoot === 'object' && !Array.isArray(projectRoot))) {
    merged['pi-hc'] = {
      ...(systemRoot && typeof systemRoot === 'object' && !Array.isArray(systemRoot) ? systemRoot as Record<string, unknown> : {}),
      ...(projectRoot && typeof projectRoot === 'object' && !Array.isArray(projectRoot) ? projectRoot as Record<string, unknown> : {}),
    };
  }
  return merged;
}

function harnessOptions(opts: SettingsCliOptions, cwd: string) {
  return {
    settings: readCliEffectiveSettings(cwd, opts),
    env: opts.env ?? process.env,
    cwd,
  };
}

function resolveFromOptions(
  harnessId: string,
  opts: SettingsCliOptions,
  cwd: string,
): { ok: true; harness: HarnessDefinition } | { ok: false; error: string } {
  if (opts.harnesses) {
    const match = opts.harnesses.find((harness) => harness.id === harnessId);
    if (match) return { ok: true, harness: match };
    return {
      ok: false,
      error: `unknown harness "${harnessId}"; available: ${opts.harnesses.map((harness) => harness.id).join(', ')}`,
    };
  }
  return resolveHarness(harnessId, harnessOptions(opts, cwd));
}

function listFromOptions(opts: SettingsCliOptions, cwd: string): { ok: true; harnesses: HarnessDefinition[] } | { ok: false; error: string } {
  if (opts.harnesses) return { ok: true, harnesses: [...opts.harnesses] };
  const listed = listHarnesses(harnessOptions(opts, cwd));
  if (!listed.ok) return { ok: false, error: listed.error };
  return { ok: true, harnesses: listed.harnesses };
}

function readTargetSettings(path: string): Record<string, unknown> {
  return readSettingsObject(path) ?? {};
}

function applyPatch(
  settings: Record<string, unknown>,
  harnessId: string,
  patch: PolicyPatch,
  opts: SettingsCliOptions,
  cwd: string,
): { ok: true; policy: HarnessPolicy } | { ok: false; error: string } {
  const parsed = parseSubagentSettings(settings);
  if (harnessId === PI_HARNESS_ID) {
    const base = parsed.ok && parsed.settings.pi ? parsed.settings.pi : undefined;
    const next = mergePiPolicyPatch(base, patch);
    const validation = parseSubagentSettings({
      'pi-hc': { subagent: { harnesses: { pi: policySettingsSection(PI_HARNESS_ID, next) } } },
    });
    if (!validation.ok || !validation.settings.pi) {
      const reason = !validation.ok && validation.kind === 'invalid' ? validation.error : 'policy is incomplete';
      return { ok: false, error: `无法保存策略: ${reason}` };
    }
    return { ok: true, policy: validation.settings.pi };
  }

  const resolved = resolveFromOptions(harnessId, opts, cwd);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const harness = resolved.harness;
  if (!harness.supportsModel) {
    return {
      ok: false,
      error: `harness "${harness.id}" 不支持模型配置（由 harness 插件决定）；请直接使用 hc_agent harness="${harness.id}"。`,
    };
  }
  if (patch.thinkingLevels !== undefined || patch.contextWindow !== undefined) {
    return { ok: false, error: `harness "${harness.id}" 仅支持 models；thinking/contextWindow 仅适用于 pi harness。` };
  }
  const base = parsed.ok && parsed.settings.external[harnessId]
    ? parsed.settings.external[harnessId]
    : draftExternalPolicyFromSettings(settings, harnessId);
  const next: ExternalSubagentPolicy = { models: patch.models ?? base.models };
  if (next.models.length === 0) {
    return { ok: false, error: `无法保存策略: pi-hc.subagent.harnesses.${harnessId}.models must be a non-empty array of model ids。` };
  }
  const validation = parseSubagentSettings({
    'pi-hc': { subagent: { harnesses: { [harnessId]: policySettingsSection(harnessId, next) } } },
  });
  if (!validation.ok || !validation.settings.external[harnessId]) {
    const reason = !validation.ok && validation.kind === 'invalid' ? validation.error : 'policy is incomplete';
    return { ok: false, error: `无法保存策略: ${reason}` };
  }
  return { ok: true, policy: validation.settings.external[harnessId] };
}

/** A new project override must also respect the Pi policy it would shadow. */
function checkCliThinking(
  current: Record<string, unknown>,
  scope: 'system' | 'project',
  opts: SettingsCliOptions,
  next: Record<string, unknown>,
): void {
  const proposed = rawHarnessSection(next, PI_HARNESS_ID);
  const existing = rawHarnessSection(current, PI_HARNESS_ID);
  let allowed = sanitizeThinkingLevels(existing?.thinkingLevels);
  if (!allowed.length && scope === 'project' && proposed) {
    const system = opts.systemSettingsPath ?? subagentSettingsPath(opts.env);
    allowed = sanitizeThinkingLevels(rawHarnessSection(readSettingsObject(system), PI_HARNESS_ID)?.thinkingLevels);
  }
  if (!allowed.length) return;
  const levels = sanitizeThinkingLevels(proposed?.thinkingLevels);
  if (!levels.length || levels.some(level => !allowed.includes(level))) {
    throw new Error(`CLI cannot expand or reset Pi thinkingLevels (${allowed.join(', ')}). Ask the user to run /pi-hc-settings in Pi.`);
  }
}

function printPolicySaved(
  out: (text: string) => void,
  harnessId: string | null,
  policy: HarnessPolicy | null,
  target: { scope: 'system' | 'project'; path: string },
): void {
  if (policy === null) {
    out(harnessId === null
      ? '已清除 pi-hc.subagent 策略'
      : `已清除 harness "${harnessId}" 的 pi-hc.subagent 策略`);
  } else {
    out(`已保存 harness "${harnessId}" 的 pi-hc.subagent 策略:\n${formatPolicyLines(harnessId!, policy)}`);
  }
  out(`位置: ${target.path}（${target.scope === 'project' ? '项目级覆盖' : '系统级'}）`);
  out('如当前 Pi 会话尚未重新加载设置，请运行 /reload 使配置生效。');
}

export function runSettingsCli(argv: readonly string[], opts: SettingsCliOptions = {}): number {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(`${text}\n`));
  const options = parseCliOptions(argv, opts);
  if (!options.ok) {
    err(`pi-hc-settings: ${options.error}`);
    return 1;
  }
  const { scope, cwd, rest } = options.parsed;
  const parsed = parsePolicyCommandArgs(rest.join(' '));
  try {
    if (parsed.kind === 'help') {
      out(commandHelpText());
      out('');
      out('非交互脚本（AI 自我配置只能通过本脚本，禁止直接编辑 settings 文件）:');
      out('  node bin/pi-hc-settings.mjs [--scope auto|system|project] [--cwd <dir>] harnesses');
      out('  node bin/pi-hc-settings.mjs [--scope ...] show [harness]');
      out('  node bin/pi-hc-settings.mjs [--scope ...] set harness=pi model=<provider/model> thinking=<off..max> [context=<tokens|none>]');
      out('  node bin/pi-hc-settings.mjs [--scope ...] model <provider/model> [--harness <id>]');
      out('  node bin/pi-hc-settings.mjs [--scope ...] reset [harness]（已有 Pi 思考档位只能收紧，放宽或重置请由用户运行 /pi-hc-settings）');
      out('默认写入系统级 <agentDir>/settings.json；若项目 .pi/settings.json 已定义 pi-hc.subagent，自动写入该项目覆盖层。');
      return 0;
    }
    if (parsed.kind === 'invalid') {
      err(`pi-hc-settings: ${parsed.error}`);
      return 1;
    }
    if (parsed.kind === 'interactive') {
      err('pi-hc-settings: 非交互脚本需要一个子命令（help / harnesses / show / set / model / models / thinking / context / reset）；交互式配置请在 Pi 输入框运行 /pi-hc-settings。');
      return 2;
    }
    const target = scopeTarget(cwd, scope, opts);
    const settings = readTargetSettings(target.path);
    if (parsed.kind === 'show') {
      if (parsed.harness && parsed.harness !== PI_HARNESS_ID) {
        const resolved = resolveFromOptions(parsed.harness, opts, cwd);
        if (!resolved.ok) {
          err(`pi-hc-settings: ${resolved.error}`);
          return 1;
        }
      }
      out(formatPolicyStatus(settings, {
        cwd,
        projectTrusted: target.scope === 'project',
        env: opts.env,
        systemSettingsPath: opts.systemSettingsPath,
        ...(parsed.harness ? { harnessId: parsed.harness } : {}),
      }));
      return 0;
    }
    if (parsed.kind === 'harnesses') {
      const listed = listFromOptions(opts, cwd);
      if (!listed.ok) {
        err(`pi-hc-settings: ${listed.error}`);
        return 1;
      }
      out(formatHarnessesList(settings, listed.harnesses));
      return 0;
    }
    const checkWrite = (current: Record<string, unknown>, next: Record<string, unknown>) =>
      checkCliThinking(current, target.scope, opts, next);
    if (parsed.kind === 'reset') {
      if (parsed.harness && parsed.harness !== PI_HARNESS_ID) {
        const resolved = resolveFromOptions(parsed.harness, opts, cwd);
        if (!resolved.ok) {
          err(`pi-hc-settings: ${resolved.error}`);
          return 1;
        }
      }
      const harnessId = parsed.harness ?? null;
      writePolicySettingsFile(target.path, harnessId, null, checkWrite);
      printPolicySaved(out, harnessId, null, target);
      if (target.scope === 'system' && settingsFileHasSubagentPolicy(projectSettingsPath(cwd))) {
        out('注意: 当前项目 .pi/settings.json 也定义了 pi-hc.subagent，且优先于系统设置；如需修改项目策略请加 --scope project。');
      }
      return 0;
    }
    // parsed.kind === 'set'
    const applied = applyPatch(settings, parsed.harness, parsed.patch, opts, cwd);
    if (!applied.ok) {
      err(`pi-hc-settings: ${applied.error}`);
      return 1;
    }
    writePolicySettingsFile(target.path, parsed.harness, applied.policy, checkWrite);
    printPolicySaved(out, parsed.harness, applied.policy, target);
    if (target.scope === 'system' && settingsFileHasSubagentPolicy(projectSettingsPath(cwd))) {
      out('注意: 当前项目 .pi/settings.json 也定义了 pi-hc.subagent，且优先于系统设置；刚写入的系统策略可能被项目覆盖。请使用 --scope project 修改项目策略。');
    }
    return 0;
  } catch (error) {
    err(`pi-hc-settings: ${(error as Error).message}`);
    return 1;
  }
}
